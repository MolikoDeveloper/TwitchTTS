const textEl = document.getElementById("text");
const sourceEl = document.getElementById("source");
const sendBtn = document.getElementById("send");
const statusEl = document.getElementById("status");

const params = new URLSearchParams(window.location.search);
const stream = params.get("stream");
const streamEnabled = stream === "1" || stream === "true" || stream === "yes" || stream === "on";
const queue = [];
const MAX_QUEUE = streamEnabled ? 0 : 8;
const AUDIO_GAP_MS = Math.max(0, Number(params.get("gapMs") ?? (streamEnabled ? 0 : 600)));
let playing = false;
let received = 0;
let played = 0;

const protocol = window.location.protocol === "https:" ? "wss" : "ws";
const wsPath = streamEnabled ? `/ws?stream=${encodeURIComponent(stream ?? "1")}` : "/ws";
const ws = new WebSocket(`${protocol}://${window.location.host}${wsPath}`);
ws.binaryType = "arraybuffer";

ws.addEventListener("open", () => {
  setStatus(`WS conectado. Listo para pruebas. gap=${AUDIO_GAP_MS}ms`);
});

ws.addEventListener("close", () => {
  setStatus("WS desconectado.");
});

ws.addEventListener("message", async (event) => {
  let bytes;
  if (event.data instanceof ArrayBuffer) {
    bytes = new Uint8Array(event.data);
  } else if (event.data instanceof Blob) {
    bytes = new Uint8Array(await event.data.arrayBuffer());
  } else {
    return;
  }

  if (bytes.length > 1 && bytes[0] === 2) {
    bytes = bytes.subarray(1);
  } else if (bytes.length === 1 && bytes[0] === 3) {
    return;
  }
  if (bytes.length < 44) {
    return;
  }

  const url = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
  pushUrl(url);
  received += 1;
  setStatus(`Recibidos: ${received} | Reproducidos: ${played} | Cola: ${queue.length}`);
  await playNext();
});

sendBtn.addEventListener("click", async () => {
  const text = String(textEl.value ?? "").trim();
  const source = String(sourceEl.value ?? "").trim() || "test-ui";

  if (!text) {
    setStatus("Ingresa un texto.");
    return;
  }

  sendBtn.disabled = true;
  try {
    const res = await fetch("/api/test-tts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, source }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      setStatus(`Error al encolar: ${body.error ?? res.statusText}`);
      return;
    }

    setStatus(`Encolado OK. queue=${body.queueSize}`);
  } catch (error) {
    setStatus(`Error de red: ${String(error)}`);
  } finally {
    sendBtn.disabled = false;
  }
});

function pushUrl(url) {
  if (MAX_QUEUE > 0 && queue.length >= MAX_QUEUE) {
    const dropped = queue.shift();
    if (dropped) {
      URL.revokeObjectURL(dropped);
    }
  }
  queue.push(url);
}

async function playNext() {
  if (playing || queue.length === 0) {
    return;
  }

  const url = queue.shift();
  if (!url) {
    return;
  }

  playing = true;
  const audio = new Audio(url);
  audio.preload = "auto";

  audio.onended = async () => {
    URL.revokeObjectURL(url);
    playing = false;
    played += 1;
    setStatus(`Recibidos: ${received} | Reproducidos: ${played} | Cola: ${queue.length}`);
    await waitGap();
    await playNext();
  };

  audio.onerror = async () => {
    URL.revokeObjectURL(url);
    playing = false;
    setStatus("Error decodificando audio.");
    await waitGap();
    await playNext();
  };

  try {
    await audio.play();
  } catch {
    URL.revokeObjectURL(url);
    playing = false;
    setStatus("Autoplay bloqueado. Haz click en la página y vuelve a intentar.");
  }
}

function setStatus(text) {
  statusEl.textContent = text;
}

async function waitGap() {
  if (AUDIO_GAP_MS <= 0) {
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, AUDIO_GAP_MS));
}
