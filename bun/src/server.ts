import {
  AudioBroadcaster,
  encodeStreamChunkPacket,
  encodeStreamEndPacket,
  pcm16ToWavChunk,
  streamTopic,
  WS_TOPIC,
  voiceTopic,
} from "./websocket";
import { logger } from "./logger";
import { PythonWorker } from "./pythonWorker";
import { TTSQueue } from "./ttsQueue";
import { startTwitchListener } from "./twitch";

const PORT = Number(process.env.PORT ?? 3000);
const QUEUE_MAX_SIZE = Number(process.env.TTS_QUEUE_MAX ?? 20);
const CURRENT_VOICE = (process.env.TTS_REF_AUDIO ?? "default").trim().toLowerCase();
const CURRENT_VOICE_TOPIC = voiceTopic(CURRENT_VOICE);
const STREAM_SAMPLE_RATE = Number(process.env.TTS_SAMPLE_RATE ?? 24000);
const LOG_STREAM_CHUNKS = (process.env.TTS_LOG_STREAM_CHUNKS ?? "false").trim().toLowerCase() === "true";
const logServer = logger("server");
const logWs = logger("ws");
const logTts = logger("tts");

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
  async fetch(req, server) {
    const url = new URL(req.url);

    if (url.pathname === "/ws") {
      const requestedVoice = url.searchParams.get("voice")?.trim().toLowerCase();
      const baseTopic = requestedVoice ? voiceTopic(requestedVoice) : WS_TOPIC;
      const wantsStream = isTruthyParam(url.searchParams.get("stream"));
      const topic = wantsStream ? streamTopic(baseTopic) : baseTopic;
      const upgraded = server.upgrade(req, { data: { topic } });
      if (upgraded) {
        return undefined;
      }
      return new Response("WebSocket upgrade failed", { status: 400 });
    }

    if (url.pathname === "/health") {
      return Response.json({ status: "ok", queueSize: ttsQueue.size });
    }

    if (url.pathname === "/api/test-tts") {
      if (req.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405 });
      }

      try {
        const payload = (await req.json()) as { text?: unknown; source?: unknown };
        const text = String(payload.text ?? "").trim();
        const source = String(payload.source ?? "test-ui").trim() || "test-ui";

        if (!text) {
          return Response.json({ ok: false, error: "text is required" }, { status: 400 });
        }

        const accepted = ttsQueue.enqueue({ text, source });
        if (!accepted) {
          return Response.json(
            { ok: false, error: "queue is full", queueSize: ttsQueue.size },
            { status: 429 },
          );
        }

        logServer.info(`queued test source=${source} queue=${ttsQueue.size}`);
        return Response.json({ ok: true, queueSize: ttsQueue.size });
      } catch {
        return Response.json({ ok: false, error: "invalid json" }, { status: 400 });
      }
    }

    if (url.pathname === "/") {
      return new Response(Bun.file("bun/public/index.html"));
    }

    if (url.pathname === "/obs") {
      return new Response(Bun.file("bun/public/obs.html"));
    }

    if (url.pathname === "/test") {
      return new Response(Bun.file("bun/public/test.html"));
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

    if (url.pathname === "/test.js") {
      return new Response(Bun.file("bun/public/test.js"), {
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
  synthesize: async (job) => {
    let streamChunkCount = 0;
    let streamPcmBytes = 0;
    const startedAt = performance.now();
    return pythonWorker.synthesize(job.text, {
      username: job.source,
      onChunk: (pcmChunk) => {
        streamChunkCount += 1;
        streamPcmBytes += pcmChunk.length;
        const chunkWav = pcm16ToWavChunk(pcmChunk, STREAM_SAMPLE_RATE);
        const packet = encodeStreamChunkPacket(chunkWav);
        broadcaster.broadcast(packet, streamTopic(WS_TOPIC));
        broadcaster.broadcast(packet, streamTopic(CURRENT_VOICE_TOPIC));
        if (LOG_STREAM_CHUNKS) {
          logWs.debug(
            `stream chunk=${streamChunkCount} pcm_bytes=${pcmChunk.length} total_pcm=${streamPcmBytes}`,
          );
        }
      },
      onEnd: () => {
        const packet = encodeStreamEndPacket();
        broadcaster.broadcast(packet, streamTopic(WS_TOPIC));
        broadcaster.broadcast(packet, streamTopic(CURRENT_VOICE_TOPIC));
        if (LOG_STREAM_CHUNKS) {
          const elapsedMs = performance.now() - startedAt;
          logWs.info(
            `stream end chunks=${streamChunkCount} total_pcm=${streamPcmBytes} elapsed_ms=${elapsedMs.toFixed(0)}`,
          );
        }
      },
    });
  },
  onAudio: async (audio) => {
    const recipientsAll = broadcaster.broadcast(audio, WS_TOPIC);
    const recipientsVoice = broadcaster.broadcast(audio, CURRENT_VOICE_TOPIC);
    logWs.debug(
      `broadcast voice=${CURRENT_VOICE} bytes=${audio.length} recipients_all=${recipientsAll} recipients_voice=${recipientsVoice}`,
    );
  },
  onStateChange: (state, job, queueSize) => {
    const source = job.source ?? "unknown";
    const preview = job.text.slice(0, 64).replaceAll("\n", " ");
    if (state === "finished") {
      logTts.success(`state=${state} source=${source} queue=${queueSize} text="${preview}"`);
      return;
    }
    if (state === "processing") {
      logTts.info(`state=${state} source=${source} queue=${queueSize} text="${preview}"`);
      return;
    }
    logTts.debug(`state=${state} source=${source} queue=${queueSize} text="${preview}"`);
  },
});

function startTwitch(): void {
  startTwitchListener({
    onCommand: (text, username) => {
      const accepted = ttsQueue.enqueue({ text, source: username });
      if (!accepted) {
        logServer.warn(`queue full. dropped message from ${username ?? "unknown"}`);
        return;
      }

      logServer.info(`queued source=${username ?? "unknown"} queue=${ttsQueue.size}`);
    },
  });
}

async function shutdown(signal: string): Promise<void> {
  logServer.warn(`received ${signal}, shutting down`);
  await pythonWorker.stop();
  process.exit(0);
}

process.on("SIGINT", () => {
  shutdown("SIGINT").catch(() => process.exit(1));
});

process.on("SIGTERM", () => {
  shutdown("SIGTERM").catch(() => process.exit(1));
});

logServer.success(`listening on http://localhost:${PORT}`);

async function bootstrap(): Promise<void> {
  const retryMs = Number(process.env.TTS_BOOT_RETRY_MS ?? 3000);

  while (true) {
    try {
      logServer.info("loading TTS worker...");
      await pythonWorker.start();
      logServer.success("TTS worker ready");
      break;
    } catch (error) {
      logServer.error(`worker preload failed: ${String(error)}`);
      logServer.warn(`retrying worker preload in ${retryMs}ms`);
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }

  startTwitch();
  logServer.success("twitch listener ready");
}

bootstrap().catch((error) => {
  logServer.error(`bootstrap fatal error: ${String(error)}`);
  process.exit(1);
});
