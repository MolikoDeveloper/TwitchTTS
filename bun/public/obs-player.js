const queue = [];
let playing = false;

const protocol = window.location.protocol === "https:" ? "wss" : "ws";
const params = new URLSearchParams(window.location.search);
const voice = params.get("voice");
const stream = params.get("stream");
const streamEnabled = stream === "1" || stream === "true" || stream === "yes" || stream === "on";
const AUDIO_GAP_MS = Math.max(0, Number(params.get("gapMs") ?? (streamEnabled ? 0 : 600)));
const wsParams = new URLSearchParams();
if (voice) {
  wsParams.set("voice", voice);
}
if (streamEnabled) {
  wsParams.set("stream", stream);
}
const wsPath = wsParams.size > 0 ? `/ws?${wsParams.toString()}` : "/ws";
const ws = new WebSocket(`${protocol}://${window.location.host}${wsPath}`);
ws.binaryType = "arraybuffer";

ws.addEventListener("message", async (event) => {
  let bytes;
  if (event.data instanceof ArrayBuffer) {
    bytes = new Uint8Array(event.data);
  } else if (event.data instanceof Blob) {
    bytes = new Uint8Array(await event.data.arrayBuffer());
  } else {
    return;
  }

  // Stream mode packet: [type=2][chunk_wav_bytes]
  if (bytes.length > 1 && bytes[0] === 2) {
    bytes = bytes.subarray(1);
  } else if (bytes.length === 1 && bytes[0] === 3) {
    return;
  }

  const blob = new Blob([bytes], { type: "audio/wav" });

  const url = URL.createObjectURL(blob);
  queue.push(url);
  await playNext();
});

async function playNext() {
  if (playing || queue.length === 0) {
    return;
  }

  playing = true;
  const nextUrl = queue.shift();
  if (!nextUrl) {
    playing = false;
    return;
  }

  const audio = new Audio(nextUrl);
  audio.preload = "auto";

  audio.onended = async () => {
    URL.revokeObjectURL(nextUrl);
    playing = false;
    await waitGap();
    await playNext();
  };

  audio.onerror = async () => {
    URL.revokeObjectURL(nextUrl);
    playing = false;
    await waitGap();
    await playNext();
  };

  try {
    await audio.play();
  } catch (_error) {
    URL.revokeObjectURL(nextUrl);
    playing = false;
  }
}

async function waitGap() {
  if (AUDIO_GAP_MS <= 0) {
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, AUDIO_GAP_MS));
}
