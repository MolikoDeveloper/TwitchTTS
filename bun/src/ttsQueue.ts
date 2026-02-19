export interface TTSJob {
  text: string;
  source?: string;
}

export type TTSState = "waiting" | "processing" | "finished";

interface QueueOptions {
  maxSize: number;
  onAudio: (audio: Uint8Array, job: TTSJob) => Promise<void> | void;
  synthesize: (job: TTSJob) => Promise<Uint8Array>;
  onStateChange?: (state: TTSState, job: TTSJob, queueSize: number) => void;
}

export class TTSQueue {
  private readonly maxSize: number;
  private readonly onAudio: (audio: Uint8Array, job: TTSJob) => Promise<void> | void;
  private readonly synthesize: (job: TTSJob) => Promise<Uint8Array>;
  private readonly onStateChange?: (state: TTSState, job: TTSJob, queueSize: number) => void;

  private queue: TTSJob[] = [];
  private processing = false;

  constructor(options: QueueOptions) {
    this.maxSize = options.maxSize;
    this.onAudio = options.onAudio;
    this.synthesize = options.synthesize;
    this.onStateChange = options.onStateChange;
  }

  get size(): number {
    return this.queue.length;
  }

  enqueue(job: TTSJob): boolean {
    if (this.queue.length >= this.maxSize) {
      return false;
    }

    this.queue.push(job);
    this.onStateChange?.("waiting", job, this.queue.length);
    this.process().catch((error) => {
      process.stderr.write(`[tts-queue] process error: ${String(error)}\n`);
    });

    return true;
  }

  private async process(): Promise<void> {
    if (this.processing) {
      return;
    }

    this.processing = true;

    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift();
        if (!job) {
          continue;
        }

        this.onStateChange?.("processing", job, this.queue.length);
        try {
          const audio = await this.synthesize(job);
          await this.onAudio(audio, job);
          this.onStateChange?.("finished", job, this.queue.length);
        } catch (error) {
          process.stderr.write(`[tts-queue] job failed: ${String(error)}\n`);
          this.onStateChange?.("finished", job, this.queue.length);
        }
      }
    } finally {
      this.processing = false;
    }
  }
}
