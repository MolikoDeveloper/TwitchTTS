import io
import gc
import os
import re
import wave
from pathlib import Path
from typing import Callable, Iterator, Optional

import numpy as np


class ModelLoader:
    """Load Qwen TTS once and provide a synthesize method."""

    def __init__(self) -> None:
        self.sample_rate = int(os.getenv("TTS_SAMPLE_RATE", "24000"))
        self.model = None
        self.torch = None
        self.language = os.getenv("TTS_LANGUAGE", "Spanish")
        self.auto_language = os.getenv("TTS_AUTO_LANGUAGE", "false").strip().lower() == "true"
        self.max_text_chars = int(os.getenv("TTS_MAX_TEXT_CHARS", "500"))
        self.max_total_text_chars = int(os.getenv("TTS_MAX_TOTAL_TEXT_CHARS", "4000"))
        self.sentence_chunking = os.getenv("TTS_SENTENCE_CHUNKING", "true").strip().lower() == "true"
        self.max_new_tokens = int(os.getenv("TTS_MAX_NEW_TOKENS", "512"))
        self.clear_cache = os.getenv("TTS_CLEAR_CACHE", "false").strip().lower() == "true"
        self.clear_cache_every = int(os.getenv("TTS_CLEAR_CACHE_EVERY", "0"))
        self.do_sample = os.getenv("TTS_DO_SAMPLE", "false").strip().lower() == "true"
        self.non_streaming_mode = os.getenv("TTS_NON_STREAMING_MODE", "false").strip().lower() == "true"
        self.mps_safe_dtype = os.getenv("TTS_MPS_SAFE_DTYPE", "true").strip().lower() == "true"
        self.models_dir = os.getenv("TTS_MODELS_DIR", "python/models")
        self.model_name = os.getenv("TTS_MODEL_NAME")
        self.model_path = self._resolve_model_path()
        self.voices_dir = os.getenv("TTS_VOICES_DIR", "python/voices")
        self.voice_name = os.getenv("TTS_REF_AUDIO")
        self.voice_map = self._parse_voice_map(os.getenv("TTS_REF_AUDIO_MAP", ""))
        self.ref_audio, self.ref_text = self._resolve_voice_reference()
        self.device_map = os.getenv("TTS_DEVICE_MAP", "auto")
        self.dtype_name = os.getenv("TTS_DTYPE", "float32")
        self.attn_impl = os.getenv("TTS_ATTN_IMPL")
        self.requests_since_cache_clear = 0

    def load(self) -> None:
        import torch
        from qwen_tts import Qwen3TTSModel

        self.torch = torch
        torch.set_grad_enabled(False)
        dtype = self._resolve_dtype(torch, self.dtype_name)
        kwargs = {
            "device_map": self.device_map,
            "dtype": dtype,
        }
        if self.attn_impl:
            kwargs["attn_implementation"] = self.attn_impl

        self.model = Qwen3TTSModel.from_pretrained(self.model_path, **kwargs)

    def synthesize(self, text: str) -> bytes:
        pcm_chunks = list(self.synthesize_stream_pcm(text))
        if not pcm_chunks:
            return b""
        return self.wav_bytes_from_pcm_bytes(b"".join(pcm_chunks), self.sample_rate)

    def plan_text_segments(self, text: str) -> tuple[list[str], int, bool]:
        cleaned_text = " ".join(text.strip().split())
        original_chars = len(cleaned_text)
        if not cleaned_text:
            return [], original_chars, False

        truncated = False
        if self.max_total_text_chars > 0 and len(cleaned_text) > self.max_total_text_chars:
            cleaned_text = cleaned_text[: self.max_total_text_chars]
            truncated = True

        return self._split_text_segments(cleaned_text), original_chars, truncated

    def synthesize_stream_pcm(
        self,
        text: str,
        on_segment_start: Optional[Callable[[int, int, str], None]] = None,
        on_segment_done: Optional[Callable[[int, int], None]] = None,
    ) -> Iterator[bytes]:
        segments, _, _ = self.plan_text_segments(text)
        yield from self.synthesize_stream_pcm_segments(
            segments,
            source_text=text,
            on_segment_start=on_segment_start,
            on_segment_done=on_segment_done,
        )

    def synthesize_stream_pcm_segments(
        self,
        segments: list[str],
        source_text: str = "",
        on_segment_start: Optional[Callable[[int, int, str], None]] = None,
        on_segment_done: Optional[Callable[[int, int], None]] = None,
    ) -> Iterator[bytes]:
        if self.model is None:
            raise RuntimeError("Model not loaded")
        if not segments:
            return

        full_text = source_text.strip() or " ".join(segments)
        language, ref_audio, ref_text = self._resolve_language_and_voice(full_text)

        if ref_audio and ref_text:
            if self.torch is None:
                raise RuntimeError("Torch runtime not available")

            try:
                with self.torch.inference_mode():
                    total_segments = len(segments)
                    for idx, segment_text in enumerate(segments, start=1):
                        if on_segment_start:
                            on_segment_start(idx, total_segments, segment_text)

                        generate_kwargs = {
                            "text": segment_text,
                            "language": language,
                            "ref_audio": ref_audio,
                            "ref_text": ref_text,
                            "do_sample": self.do_sample,
                            "subtalker_dosample": self.do_sample,
                            "max_new_tokens": self.max_new_tokens,
                        }
                        if self.non_streaming_mode:
                            generate_kwargs["non_streaming_mode"] = True
                        if not self.do_sample:
                            # Avoid warnings/instability from inherited generation_config sampling params.
                            generate_kwargs["temperature"] = 1.0
                            generate_kwargs["subtalker_temperature"] = 1.0

                        if not self.non_streaming_mode and hasattr(self.model, "generate_voice_clone_stream"):
                            stream = self.model.generate_voice_clone_stream(**generate_kwargs)
                            for wav_chunk in stream:
                                pcm_bytes = self._to_pcm16_bytes(np.asarray(wav_chunk))
                                if pcm_bytes:
                                    yield pcm_bytes
                        else:
                            wavs, sr = self.model.generate_voice_clone(**generate_kwargs)
                            if sr:
                                self.sample_rate = int(sr)
                            if wavs:
                                pcm_bytes = self._to_pcm16_bytes(np.asarray(wavs[0]))
                                if pcm_bytes:
                                    yield pcm_bytes

                        if on_segment_done:
                            on_segment_done(idx, total_segments)
            finally:
                self._maybe_clear_runtime_cache()
        else:
            raise RuntimeError(
                "Qwen Base model requires voice clone reference. "
                "Set TTS_REF_AUDIO=<voice-folder> (with ref.wav/ref.txt), "
                "or TTS_REF_AUDIO_PATH and TTS_REF_TEXT. "
                "For auto mode use TTS_REF_AUDIO_MAP=es:<voice>,en:<voice>."
            )

    def _resolve_language_and_voice(self, text: str) -> tuple[str, Optional[str], Optional[str]]:
        language = self.language
        ref_audio = self.ref_audio
        ref_text = self.ref_text
        if self.auto_language:
            lang_code = self._detect_language_code(text)
            language = self._code_to_language(lang_code)
            mapped_voice = self.voice_map.get(lang_code)
            if mapped_voice:
                mapped_audio, mapped_text = self._resolve_voice_reference_for_name(mapped_voice)
                if mapped_audio and mapped_text:
                    ref_audio, ref_text = mapped_audio, mapped_text
        return language, ref_audio, ref_text

    def _split_text_segments(self, text: str) -> list[str]:
        if not text:
            return []
        if self.max_text_chars <= 0 or len(text) <= self.max_text_chars:
            return [text]
        if not self.sentence_chunking:
            return self._split_hard(text, self.max_text_chars)

        sentences = re.split(r"(?<=[\.\!\?\;\:])\s+", text)
        segments: list[str] = []
        current = ""
        for sentence in sentences:
            fragment = sentence.strip()
            if not fragment:
                continue

            if len(fragment) > self.max_text_chars:
                if current:
                    segments.append(current)
                    current = ""
                segments.extend(self._split_hard(fragment, self.max_text_chars))
                continue

            if not current:
                current = fragment
                continue

            candidate = f"{current} {fragment}"
            if len(candidate) <= self.max_text_chars:
                current = candidate
                continue

            segments.append(current)
            current = fragment

        if current:
            segments.append(current)
        return segments if segments else self._split_hard(text, self.max_text_chars)

    def _split_hard(self, text: str, max_chars: int) -> list[str]:
        if max_chars <= 0:
            return [text]
        return [part.strip() for part in (text[i : i + max_chars] for i in range(0, len(text), max_chars)) if part.strip()]

    def _resolve_dtype(self, torch_module, dtype_name: str):
        name = (dtype_name or "auto").lower()
        if name in ("auto", ""):
            if torch_module.cuda.is_available():
                return torch_module.bfloat16
            if hasattr(torch_module.backends, "mps") and torch_module.backends.mps.is_available():
                return torch_module.float32 if self.mps_safe_dtype else torch_module.float16
            return torch_module.float32
        if name in ("bfloat16", "bf16"):
            return torch_module.bfloat16
        if name in ("float16", "fp16", "half"):
            return torch_module.float16
        if name in ("float32", "fp32"):
            return torch_module.float32
        raise ValueError(f"Unsupported TTS_DTYPE: {dtype_name}")

    def _to_pcm16(self, arr: np.ndarray) -> np.ndarray:
        if arr.ndim > 1:
            arr = arr[0]
        if arr.dtype != np.float32:
            arr = arr.astype(np.float32)
        arr = np.clip(arr, -1.0, 1.0)
        return (arr * 32767.0).astype(np.int16)

    def _to_pcm16_bytes(self, arr: np.ndarray) -> bytes:
        pcm16 = self._to_pcm16(arr)
        if pcm16.size == 0:
            return b""
        return pcm16.tobytes()

    def _wav_bytes(self, pcm16: np.ndarray, sample_rate: Optional[int]) -> bytes:
        sr = int(sample_rate or self.sample_rate)
        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as wav_file:
            wav_file.setnchannels(1)
            wav_file.setsampwidth(2)
            wav_file.setframerate(sr)
            wav_file.writeframes(pcm16.tobytes())
        return buffer.getvalue()

    def wav_bytes_from_pcm_bytes(self, pcm_bytes: bytes, sample_rate: Optional[int]) -> bytes:
        sr = int(sample_rate or self.sample_rate)
        if not pcm_bytes:
            return b""
        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as wav_file:
            wav_file.setnchannels(1)
            wav_file.setsampwidth(2)
            wav_file.setframerate(sr)
            wav_file.writeframes(pcm_bytes)
        return buffer.getvalue()

    def _resolve_model_path(self) -> str:
        # Highest priority: explicit absolute/relative model path.
        explicit = os.getenv("TTS_MODEL_PATH")
        if explicit:
            return explicit

        # Folder-name based resolution: ./python/models/<TTS_MODEL_NAME>
        if self.model_name:
            return str(Path(self.models_dir) / self.model_name)

        return "python/models/Qwen3-TTS-12Hz-0.6B-Base"

    def _resolve_voice_reference(self) -> tuple[Optional[str], Optional[str]]:
        # Backward-compatible explicit path support.
        explicit_audio = os.getenv("TTS_REF_AUDIO_PATH")
        explicit_text = os.getenv("TTS_REF_TEXT")
        if explicit_audio:
            return explicit_audio, explicit_text

        # Name-based voice folder: python/voices/<voice_name>/ref.wav + ref.txt
        if not self.voice_name:
            return None, explicit_text

        return self._resolve_voice_reference_for_name(self.voice_name)

    def _resolve_voice_reference_for_name(self, voice_name: str) -> tuple[Optional[str], Optional[str]]:
        voice_dir = Path(self.voices_dir) / voice_name
        audio_path = voice_dir / "ref.wav"
        text_path = voice_dir / "ref.txt"

        resolved_text = os.getenv("TTS_REF_TEXT")
        if text_path.exists():
            resolved_text = text_path.read_text(encoding="utf-8").strip()

        return str(audio_path), resolved_text

    def _parse_voice_map(self, raw: str) -> dict[str, str]:
        # Format: es:alberto_es,en:alberto_en
        mapping: dict[str, str] = {}
        if not raw:
            return mapping
        for item in raw.split(","):
            part = item.strip()
            if not part or ":" not in part:
                continue
            key, value = part.split(":", 1)
            k = key.strip().lower()
            v = value.strip()
            if k and v:
                mapping[k] = v
        return mapping

    def _detect_language_code(self, text: str) -> str:
        lower = text.lower()
        spanish_markers = (
            " el ",
            " la ",
            " los ",
            " las ",
            " que ",
            " de ",
            " y ",
            " en ",
            " por ",
            " para ",
            " con ",
            " hola",
            " gracias",
        )
        english_markers = (
            " the ",
            " and ",
            " is ",
            " are ",
            " to ",
            " of ",
            " in ",
            " for ",
            " with ",
            " hello",
            " thanks",
        )
        if any(ch in lower for ch in "áéíóúñ¿¡"):
            return "es"
        if any(marker in f" {lower} " for marker in spanish_markers):
            return "es"
        if any(marker in f" {lower} " for marker in english_markers):
            return "en"

        default = self.language.strip().lower()
        if default.startswith("english"):
            return "en"
        if default.startswith("spanish"):
            return "es"
        return "es"

    def _code_to_language(self, code: str) -> str:
        if code == "en":
            return "English"
        if code == "es":
            return "Spanish"
        return self.language

    def _maybe_clear_runtime_cache(self) -> None:
        if not self.clear_cache:
            return
        self.requests_since_cache_clear += 1
        if self.clear_cache_every > 0 and self.requests_since_cache_clear < self.clear_cache_every:
            return
        self.requests_since_cache_clear = 0
        self._clear_runtime_cache()

    def _clear_runtime_cache(self) -> None:
        if not self.clear_cache or self.torch is None:
            return
        try:
            gc.collect()
            if self.torch.cuda.is_available():
                self.torch.cuda.empty_cache()
            if hasattr(self.torch, "mps") and hasattr(self.torch.mps, "empty_cache"):
                self.torch.mps.empty_cache()
        except Exception:
            # Cache cleanup is best-effort.
            pass
