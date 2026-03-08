import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { logPythonLine, logger } from "./logger";

interface PendingRequest {
  resolve: (audio: Uint8Array) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface PythonWorkerOptions {
  pythonPath?: string;
  workerScriptPath?: string;
  timeoutMs?: number;
  startupTimeoutMs?: number;
}

interface SynthesizeMeta {
  username?: string;
}

function resolveDefaultPythonPath(): string {
  const candidates = [
    process.env.PYTHON_BIN,
    "python/.venv/bin/python",
    "python/.venv/bin/python3",
    "python/.venv/Scripts/python.exe",
    "python/.venv/Scripts/python",
    "python3",
    "python",
  ].filter(Boolean) as string[];

  for (const candidate of candidates) {
    if (candidate === "python3" || candidate === "python") {
      return candidate;
    }

    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return "python3";
}

export class PythonWorker {
  private readonly log = logger("python-worker");
  private readonly pythonPath: string;
  private readonly workerScriptPath: string;
  private readonly timeoutMs: number;
  private readonly startupTimeoutMs: number;

  private process: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuffer = Buffer.alloc(0);
  private stderrBuffer = "";
  private pending: PendingRequest[] = [];
  private starting: Promise<void> | null = null;
  private stopped = false;
  private ready = false;
  private readyPromise: Promise<void> | null = null;
  private resolveReady: (() => void) | null = null;
  private rejectReady: ((error: Error) => void) | null = null;

  constructor(options: PythonWorkerOptions = {}) {
    this.pythonPath = options.pythonPath ?? resolveDefaultPythonPath();
    this.workerScriptPath = options.workerScriptPath ?? process.env.TTS_WORKER_PATH ?? "python/tts_worker.py";
    this.timeoutMs = options.timeoutMs ?? Number(process.env.TTS_TIMEOUT_MS ?? 15000);
    this.startupTimeoutMs = options.startupTimeoutMs ?? Number(process.env.TTS_STARTUP_TIMEOUT_MS ?? 180000);
  }

  async start(): Promise<void> {
    if (this.process && this.ready) {
      return;
    }

    if (this.starting) {
      return this.starting;
    }

    this.starting = this.spawnWorkerAndWaitReady();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  async synthesize(text: string, meta: SynthesizeMeta = {}): Promise<Uint8Array> {
    if (this.stopped) {
      throw new Error("Python worker is stopped");
    }

    await this.start();
    if (!this.process) {
      throw new Error("Python worker unavailable");
    }

    const payload = Buffer.from(
      JSON.stringify({
        text,
        username: meta.username ?? "",
      }),
      "utf8",
    );
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32LE(payload.length, 0);

    return new Promise<Uint8Array>((resolve, reject) => {
      const timer =
        this.timeoutMs > 0
          ? setTimeout(() => {
              this.rejectOldest(new Error(`TTS worker timeout after ${this.timeoutMs}ms`));
              this.restart().catch((error) => {
                this.log.error(`restart failed: ${String(error)}`);
              });
            }, this.timeoutMs)
          : null;

      this.pending.push({ resolve, reject, timer });
      this.process!.stdin.write(length);
      this.process!.stdin.write(payload);
    });
  }

  async restart(): Promise<void> {
    await this.stop(false);
    await this.start();
  }

  async stop(markStopped = true): Promise<void> {
    if (markStopped) {
      this.stopped = true;
    }

    if (!this.process) {
      return;
    }

    const proc = this.process;
    this.process = null;

    proc.stdout.removeAllListeners();
    proc.stderr.removeAllListeners();
    proc.removeAllListeners();
    proc.kill();

    this.ready = false;
    this.resetReadyPromise();
    this.failAllPending(new Error("Python worker stopped"));
    this.stdoutBuffer = Buffer.alloc(0);
    this.stderrBuffer = "";
  }

  private async spawnWorkerAndWaitReady(): Promise<void> {
    await this.spawnWorker();
    await this.waitUntilReady();
  }

  private async spawnWorker(): Promise<void> {
    this.stopped = false;
    this.ready = false;
    this.createReadyPromise();
    const venvPath = process.env.PYTHON_VENV_PATH ?? "python/.venv";
    const venvBin = process.platform === "win32" ? `${venvPath}/Scripts` : `${venvPath}/bin`;
    const currentPath = process.env.PATH ?? "";
    const pathSep = process.platform === "win32" ? ";" : ":";

    const proc = spawn(this.pythonPath, [this.workerScriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        VIRTUAL_ENV: venvPath,
        PATH: `${venvBin}${pathSep}${currentPath}`,
      },
    });

    this.process = proc;

    proc.stdout.on("data", (chunk: Buffer) => {
      this.handleStdout(chunk);
    });

    proc.stderr.on("data", (chunk: Buffer) => {
      this.handleStderr(chunk);
    });

    proc.on("error", (error) => {
      this.log.error(`process error: ${String(error)}`);
      this.failAllPending(error instanceof Error ? error : new Error(String(error)));
      if (this.rejectReady) {
        this.rejectReady(error instanceof Error ? error : new Error(String(error)));
      }
    });

    proc.on("exit", (code, signal) => {
      const reason = `Python worker exited (code=${String(code)}, signal=${String(signal)})`;
      this.process = null;
      this.ready = false;
      if (this.rejectReady) {
        this.rejectReady(new Error(reason));
      }
      this.resetReadyPromise();
      this.failAllPending(new Error(reason));
      if (!this.stopped) {
        setTimeout(() => {
          this.start().catch((error) => {
            this.log.error(`auto-restart failed: ${String(error)}`);
          });
        }, 500);
      }
    });
  }

  private async waitUntilReady(): Promise<void> {
    if (this.ready) {
      return;
    }
    if (!this.readyPromise) {
      throw new Error("Worker readiness promise unavailable");
    }

    if (this.startupTimeoutMs <= 0) {
      await this.readyPromise;
      return;
    }

    await Promise.race([
      this.readyPromise,
      new Promise<void>((_, reject) => {
        setTimeout(() => {
          reject(new Error(`Python worker startup timeout after ${this.startupTimeoutMs}ms`));
        }, this.startupTimeoutMs);
      }),
    ]);
  }

  private createReadyPromise(): void {
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = () => {
        this.ready = true;
        resolve();
      };
      this.rejectReady = (error: Error) => {
        reject(error);
      };
    });
  }

  private resetReadyPromise(): void {
    this.readyPromise = null;
    this.resolveReady = null;
    this.rejectReady = null;
  }

  private handleStderr(chunk: Buffer): void {
    this.stderrBuffer += chunk.toString("utf8");
    let lineEnd = this.stderrBuffer.indexOf("\n");
    while (lineEnd !== -1) {
      const line = this.stderrBuffer.slice(0, lineEnd);
      this.stderrBuffer = this.stderrBuffer.slice(lineEnd + 1);
      logPythonLine(line);

      if (line.includes("[tts-worker] model loaded")) {
        if (this.resolveReady) {
          this.resolveReady();
          this.resetReadyPromise();
        }
      }

      lineEnd = this.stderrBuffer.indexOf("\n");
    }
  }

  private handleStdout(chunk: Buffer): void {
    this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, chunk]);

    while (this.stdoutBuffer.length >= 4) {
      const audioLength = this.stdoutBuffer.readUInt32LE(0);
      const packetSize = 4 + audioLength;
      if (this.stdoutBuffer.length < packetSize) {
        return;
      }

      const audio = this.stdoutBuffer.subarray(4, packetSize);
      this.stdoutBuffer = this.stdoutBuffer.subarray(packetSize);

      const request = this.pending.shift();
      if (!request) {
        continue;
      }

      if (request.timer) {
        clearTimeout(request.timer);
      }
      if (audioLength === 0) {
        request.reject(
          new Error(
            "TTS worker returned empty audio. Check python stderr (model/ref config).",
          ),
        );
        continue;
      }
      request.resolve(new Uint8Array(audio));
    }
  }

  private rejectOldest(error: Error): void {
    const request = this.pending.shift();
    if (!request) {
      return;
    }
    if (request.timer) {
      clearTimeout(request.timer);
    }
    request.reject(error);
  }

  private failAllPending(error: Error): void {
    while (this.pending.length > 0) {
      const request = this.pending.shift();
      if (!request) {
        continue;
      }
      if (request.timer) {
        clearTimeout(request.timer);
      }
      request.reject(error);
    }
  }
}
