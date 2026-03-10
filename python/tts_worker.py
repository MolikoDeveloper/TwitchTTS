import json
import os
import struct
import sys
import time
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


def estimate_pcm_duration_seconds(pcm_bytes: int, sample_rate: int) -> float:
    if pcm_bytes <= 0 or sample_rate <= 0:
        return 0.0
    return float(pcm_bytes / (sample_rate * 2.0))


def main() -> None:
    model = ModelLoader()
    log_error(f"[tts-worker] loading model from: {model.model_path}")
    model.load()
    log_error("[tts-worker] model loaded")
    warmup_enabled = os.getenv("TTS_WARMUP", "false").strip().lower() == "true"
    warmup_text = os.getenv("TTS_WARMUP_TEXT", "hola").strip()
    if warmup_enabled and warmup_text:
        warmup_started = time.perf_counter()
        try:
            for _ in model.synthesize_stream_pcm(warmup_text):
                pass
            warmup_ms = (time.perf_counter() - warmup_started) * 1000.0
            log_error(f"[tts-worker] warmup done ms={warmup_ms:.0f}")
        except Exception as exc:
            log_error(f"[tts-worker] warmup failed: {exc}")
    log_error("[tts-worker] ready")
    log_chunks = os.getenv("TTS_LOG_CHUNKS", "true").strip().lower() == "true"
    log_chunk_every = max(1, int(os.getenv("TTS_LOG_CHUNK_EVERY", "1")))

    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    req_id = 0

    while True:
        length_bytes = read_exact(stdin, 4)
        if length_bytes is None:
            break

        payload_length = struct.unpack("<I", length_bytes)[0]
        payload_bytes = read_exact(stdin, payload_length)
        if payload_bytes is None:
            break

        try:
            req_id += 1
            started_at = time.perf_counter()
            payload = json.loads(payload_bytes.decode("utf-8"))
            text = str(payload.get("text", "")).strip()
            username = str(payload.get("username", "")).strip()
            segments, original_chars, truncated = model.plan_text_segments(text)
            planned_chars = sum(len(segment) for segment in segments)
            log_error(
                f"[tts-worker] req={req_id} start chars={original_chars} planned_chars={planned_chars} "
                f"segments={len(segments)} truncated={str(truncated).lower()} user={sanitize_username(username)}"
            )
            save_enabled = bool(os.getenv("SAVE_AUDIO", "").strip())
            save_chunks: list[bytes] = []
            chunk_count = 0
            total_pcm_bytes = 0
            segment_idx = 0
            segment_total = len(segments)
            segment_started_at = 0.0
            segment_chunk_count = 0
            segment_pcm_bytes = 0
            if not segments:
                stdout.write(struct.pack("<I", 0))
                stdout.flush()
            else:
                def on_segment_start(current: int, total: int, segment_text: str) -> None:
                    nonlocal segment_idx, segment_total, segment_started_at, segment_chunk_count, segment_pcm_bytes
                    segment_idx = current
                    segment_total = total
                    segment_started_at = time.perf_counter()
                    segment_chunk_count = 0
                    segment_pcm_bytes = 0
                    progress = int(((current - 1) / total) * 100.0)
                    log_error(
                        f"[tts-worker] req={req_id} seg={current}/{total} start chars={len(segment_text)} "
                        f"progress={progress}%"
                    )

                def on_segment_done(current: int, total: int) -> None:
                    seg_ms = (time.perf_counter() - segment_started_at) * 1000.0 if segment_started_at > 0 else 0.0
                    seg_audio_sec = estimate_pcm_duration_seconds(segment_pcm_bytes, model.sample_rate)
                    progress = int((current / total) * 100.0)
                    log_error(
                        f"[tts-worker] req={req_id} seg={current}/{total} done chunks={segment_chunk_count} "
                        f"pcm_bytes={segment_pcm_bytes} audio_s={seg_audio_sec:.2f} seg_ms={seg_ms:.0f} "
                        f"progress={progress}%"
                    )

                for pcm_chunk in model.synthesize_stream_pcm_segments(
                    segments,
                    source_text=text,
                    on_segment_start=on_segment_start,
                    on_segment_done=on_segment_done,
                ):
                    if not pcm_chunk:
                        continue
                    total_pcm_bytes += len(pcm_chunk)
                    chunk_count += 1
                    segment_chunk_count += 1
                    segment_pcm_bytes += len(pcm_chunk)
                    if save_enabled:
                        save_chunks.append(pcm_chunk)
                    stdout.write(struct.pack("<I", len(pcm_chunk)))
                    stdout.write(pcm_chunk)
                    stdout.flush()
                    if log_chunks and chunk_count % log_chunk_every == 0:
                        seg_progress = 0
                        if segment_total > 0 and segment_idx > 0:
                            seg_progress = int(((segment_idx - 1) / segment_total) * 100.0)
                        log_error(
                            f"[tts-worker] req={req_id} chunk={chunk_count} seg={segment_idx}/{segment_total} "
                            f"chunk_bytes={len(pcm_chunk)} total_pcm={total_pcm_bytes} progress>={seg_progress}%"
                        )

                stdout.write(struct.pack("<I", 0))
                stdout.flush()

                if save_enabled and save_chunks:
                    wav_audio = model.wav_bytes_from_pcm_bytes(b"".join(save_chunks), model.sample_rate)
                    maybe_save_audio(wav_audio, username)

            elapsed_ms = (time.perf_counter() - started_at) * 1000.0
            audio_sec = estimate_pcm_duration_seconds(total_pcm_bytes, model.sample_rate)
            rtf = (elapsed_ms / 1000.0 / audio_sec) if audio_sec > 0 else 0.0
            log_error(
                f"[tts-worker] req={req_id} done chunks={chunk_count} pcm_bytes={total_pcm_bytes} "
                f"audio_s={audio_sec:.2f} gen_ms={elapsed_ms:.0f} rtf={rtf:.2f}"
            )
        except Exception as exc:
            elapsed_ms = (time.perf_counter() - started_at) * 1000.0 if "started_at" in locals() else 0.0
            log_error(f"[tts-worker] req={req_id} failed after {elapsed_ms:.0f}ms: {exc}")
            stdout.write(struct.pack("<I", 0))
            stdout.flush()


if __name__ == "__main__":
    main()
