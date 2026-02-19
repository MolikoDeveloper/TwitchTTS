import {
  AudioBroadcaster,
  WS_TOPIC,
  encodeStreamChunkPacket,
  splitWavIntoChunks,
  streamTopic,
  voiceTopic,
} from "./websocket";
import { PythonWorker } from "./pythonWorker";
import { TTSQueue } from "./ttsQueue";
import { startTwitchListener } from "./twitch";

const PORT = Number(process.env.PORT ?? 3000);
const QUEUE_MAX_SIZE = Number(process.env.TTS_QUEUE_MAX ?? 20);
const CURRENT_VOICE = (process.env.TTS_REF_AUDIO ?? "default").trim().toLowerCase();
const CURRENT_VOICE_TOPIC = voiceTopic(CURRENT_VOICE);
const STREAM_CHUNK_MS = Number(process.env.WS_STREAM_CHUNK_MS ?? 800);

interface WSClientData {
  topic: string;
}

const pythonWorker = new PythonWorker();

function isTruthyParam(value: string | null): boolean {
  if (!value) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

const server = Bun.serve<WSClientData>({
  port: PORT,
  fetch(req, server) {
    const url = new URL(req.url);

    if (url.pathname === "/ws") {
      const requestedVoice = url.searchParams.get("voice")?.trim().toLowerCase();
      const baseTopic = requestedVoice ? voiceTopic(requestedVoice) : WS_TOPIC;
      const topic = isTruthyParam(url.searchParams.get("stream")) ? streamTopic(baseTopic) : baseTopic;
      const upgraded = server.upgrade(req, { data: { topic } });
      if (upgraded) {
        return undefined;
      }
      return new Response("WebSocket upgrade failed", { status: 400 });
    }

    if (url.pathname === "/health") {
      return Response.json({ status: "ok", queueSize: ttsQueue.size });
    }

    if (url.pathname === "/") {
      return new Response(Bun.file("bun/public/index.html"));
    }

    if (url.pathname === "/obs") {
      return new Response(Bun.file("bun/public/obs.html"));
    }

    if (url.pathname === "/player.js") {
      return new Response(Bun.file("bun/public/player.js"), {
        headers: {
          "content-type": "application/javascript; charset=utf-8",
        },
      });
    }

    if (url.pathname === "/obs-player.js") {
      return new Response(Bun.file("bun/public/obs-player.js"), {
        headers: {
          "content-type": "application/javascript; charset=utf-8",
        },
      });
    }

    return new Response("Not Found", { status: 404 });
  },
  websocket: {
    open(ws) {
      ws.subscribe(ws.data.topic);
    },
    message() {
      // Frontend is receive-only for this project.
    },
    close() {
      // Bun unsubscribes automatically on close.
    },
  },
});

const broadcaster = new AudioBroadcaster(server);

const ttsQueue = new TTSQueue({
  maxSize: QUEUE_MAX_SIZE,
  synthesize: async (job) => pythonWorker.synthesize(job.text, { username: job.source }),
  onAudio: async (audio) => {
    const recipientsAll = broadcaster.broadcast(audio, WS_TOPIC);
    const recipientsVoice = broadcaster.broadcast(audio, CURRENT_VOICE_TOPIC);
    const chunks = splitWavIntoChunks(audio, STREAM_CHUNK_MS);
    let streamRecipientsAll = 0;
    let streamRecipientsVoice = 0;
    for (const chunk of chunks) {
      const packet = encodeStreamChunkPacket(chunk);
      streamRecipientsAll = broadcaster.broadcast(packet, streamTopic(WS_TOPIC));
      streamRecipientsVoice = broadcaster.broadcast(packet, streamTopic(CURRENT_VOICE_TOPIC));
    }
    process.stderr.write(
      `[ws] broadcast voice=${CURRENT_VOICE} bytes=${audio.length} recipients_all=${recipientsAll} recipients_voice=${recipientsVoice} stream_chunks=${chunks.length} stream_recipients_all=${streamRecipientsAll} stream_recipients_voice=${streamRecipientsVoice}\n`,
    );
  },
  onStateChange: (state, job, queueSize) => {
    const source = job.source ?? "unknown";
    const preview = job.text.slice(0, 64).replaceAll("\n", " ");
    process.stderr.write(
      `[tts] state=${state} source=${source} queue=${queueSize} text="${preview}"\n`,
    );
  },
});

function startTwitch(): void {
  startTwitchListener({
    onCommand: (text, username) => {
      const accepted = ttsQueue.enqueue({ text, source: username });
      if (!accepted) {
        process.stderr.write(`[server] queue full. dropped message from ${username ?? "unknown"}\n`);
        return;
      }

      process.stderr.write(
        `[server] queued source=${username ?? "unknown"} queue=${ttsQueue.size}\n`,
      );
    },
  });
}

async function shutdown(signal: string): Promise<void> {
  process.stderr.write(`[server] received ${signal}, shutting down\n`);
  await pythonWorker.stop();
  process.exit(0);
}

process.on("SIGINT", () => {
  shutdown("SIGINT").catch(() => process.exit(1));
});

process.on("SIGTERM", () => {
  shutdown("SIGTERM").catch(() => process.exit(1));
});

process.stderr.write(`[server] listening on http://localhost:${PORT}\n`);

async function bootstrap(): Promise<void> {
  const retryMs = Number(process.env.TTS_BOOT_RETRY_MS ?? 3000);

  while (true) {
    try {
      process.stderr.write("[server] loading TTS worker...\n");
      await pythonWorker.start();
      process.stderr.write("[server] TTS worker ready\n");
      break;
    } catch (error) {
      process.stderr.write(`[server] worker preload failed: ${String(error)}\n`);
      process.stderr.write(`[server] retrying worker preload in ${retryMs}ms\n`);
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }

  startTwitch();
  process.stderr.write("[server] twitch listener ready\n");
}

bootstrap().catch((error) => {
  process.stderr.write(`[server] bootstrap fatal error: ${String(error)}\n`);
  process.exit(1);
});
