import { logger } from "./logger";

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
  private readonly log = logger("tts-queue");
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
      this.log.error(`process error: ${String(error)}`);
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
          this.log.error(`job failed: ${String(error)}`);
          this.onStateChange?.("finished", job, this.queue.length);
        }
      }
    } finally {
      this.processing = false;
    }
  }
}
