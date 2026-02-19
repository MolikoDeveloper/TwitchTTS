import json
import os
import struct
import sys
from datetime import datetime
from pathlib import Path
from typing import Optional

from model_loader import ModelLoader


def read_exact(buffer, size: int) -> Optional[bytes]:
    data = b""
    while len(data) < size:
        chunk = buffer.read(size - len(data))
        if not chunk:
            return None
        data += chunk
    return data


def log_error(message: str) -> None:
    sys.stderr.write(message + "\n")
    sys.stderr.flush()


def sanitize_username(value: str) -> str:
    cleaned = "".join(ch for ch in value if ch.isalnum() or ch in ("_", "-")).strip()
    return cleaned or "unknown"


def maybe_save_audio(audio: bytes, username: str = "") -> None:
    target = os.getenv("SAVE_AUDIO", "").strip()
    if not target or not audio:
        return

    path = Path(target)
    try:
        # If SAVE_AUDIO ends in .wav, write exactly there (overwrite).
        # Otherwise treat it as a directory and create timestamped files.
        if path.suffix.lower() == ".wav":
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(audio)
            return

        path.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        safe_user = sanitize_username(username)
        out_file = path / f"{safe_user}_{stamp}.wav"
        out_file.write_bytes(audio)
    except Exception as exc:
        log_error(f"[tts-worker] failed saving audio: {exc}")


def main() -> None:
    model = ModelLoader()
    log_error(f"[tts-worker] loading model from: {model.model_path}")
    model.load()
    log_error("[tts-worker] model loaded")

    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer

    while True:
        length_bytes = read_exact(stdin, 4)
        if length_bytes is None:
            break

        payload_length = struct.unpack("<I", length_bytes)[0]
        payload_bytes = read_exact(stdin, payload_length)
        if payload_bytes is None:
            break

        try:
            payload = json.loads(payload_bytes.decode("utf-8"))
            text = str(payload.get("text", "")).strip()
            username = str(payload.get("username", "")).strip()
            if not text:
                audio = b""
            else:
                audio = model.synthesize(text)
                maybe_save_audio(audio, username)

            stdout.write(struct.pack("<I", len(audio)))
            stdout.write(audio)
            stdout.flush()
        except Exception as exc:
            log_error(f"[tts-worker] failed request: {exc}")
            stdout.write(struct.pack("<I", 0))
            stdout.flush()


if __name__ == "__main__":
    main()
