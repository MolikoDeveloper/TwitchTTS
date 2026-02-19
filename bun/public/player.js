const statusEl = document.getElementById("status");
const enableAudioBtn = document.getElementById("enable-audio");
const replayLastBtn = document.getElementById("replay-last");
const queue = [];
let playing = false;
let audioEnabled = false;
let receivedCount = 0;
let playedCount = 0;
let lastBlob = null;

const protocol = window.location.protocol === "https:" ? "wss" : "ws";
const ws = new WebSocket(`${protocol}://${window.location.host}/ws`);
ws.binaryType = "arraybuffer";

ws.addEventListener("open", () => {
  statusEl.textContent = "Connected. Click Enable Audio.";
});

ws.addEventListener("close", () => {
  statusEl.textContent = "Disconnected";
});

ws.addEventListener("message", async (event) => {
  let blob;
  if (event.data instanceof ArrayBuffer) {
    blob = new Blob([event.data], { type: "audio/wav" });
  } else if (event.data instanceof Blob) {
    blob = event.data;
  } else {
    statusEl.textContent = "Unsupported WS payload type.";
    return;
  }

  receivedCount += 1;
  lastBlob = blob;
  replayLastBtn.disabled = false;
  const url = URL.createObjectURL(blob);
  queue.push(url);
  if (!audioEnabled) {
    statusEl.textContent = `Audio blocked until click. Queue: ${queue.length} Received: ${receivedCount}`;
    return;
  }
  await playNext();
});

async function playNext() {
  if (!audioEnabled || playing || queue.length === 0) {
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
    playedCount += 1;
    statusEl.textContent = `Playing OK. Queue: ${queue.length} Received: ${receivedCount} Played: ${playedCount}`;
    await playNext();
  };

  audio.onerror = async () => {
    URL.revokeObjectURL(nextUrl);
    playing = false;
    statusEl.textContent = "Audio decode/playback error.";
    await playNext();
  };

  try {
    statusEl.textContent = `Playing... Queue: ${queue.length} Received: ${receivedCount} Played: ${playedCount}`;
    await audio.play();
  } catch (_error) {
    URL.revokeObjectURL(nextUrl);
    playing = false;
    statusEl.textContent = "Playback blocked. Click Enable Audio again.";
    await playNext();
  }
}

enableAudioBtn.addEventListener("click", async () => {
  audioEnabled = true;
  enableAudioBtn.disabled = true;
  statusEl.textContent = `Audio enabled. Queue: ${queue.length}`;
  await playNext();
});

replayLastBtn.addEventListener("click", async () => {
  if (!lastBlob) {
    return;
  }

  const replayUrl = URL.createObjectURL(lastBlob);
  queue.push(replayUrl);
  statusEl.textContent = `Replay queued. Queue: ${queue.length} Received: ${receivedCount} Played: ${playedCount}`;
  await playNext();
});

window.addEventListener(
  "pointerdown",
  async () => {
    if (!audioEnabled) {
      audioEnabled = true;
      enableAudioBtn.disabled = true;
      statusEl.textContent = `Audio enabled. Queue: ${queue.length}`;
      await playNext();
    }
  },
  { once: true },
);
