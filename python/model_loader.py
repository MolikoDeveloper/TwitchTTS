import io
import gc
import os
import struct
import wave
from pathlib import Path
from typing import Optional

import numpy as np


class ModelLoader:
    """Load Qwen TTS once and provide a synthesize method."""

    def __init__(self) -> None:
        self.sample_rate = 24000
        self.model = None
        self.torch = None
        self.language = os.getenv("TTS_LANGUAGE", "Spanish")
        self.auto_language = os.getenv("TTS_AUTO_LANGUAGE", "false").strip().lower() == "true"
        self.max_text_chars = int(os.getenv("TTS_MAX_TEXT_CHARS", "500"))
        self.max_new_tokens = int(os.getenv("TTS_MAX_NEW_TOKENS", "1024"))
        self.clear_cache = os.getenv("TTS_CLEAR_CACHE", "true").strip().lower() == "true"
        self.do_sample = os.getenv("TTS_DO_SAMPLE", "false").strip().lower() == "true"
        self.non_streaming_mode = os.getenv("TTS_NON_STREAMING_MODE", "true").strip().lower() == "true"
        self.mps_safe_dtype = os.getenv("TTS_MPS_SAFE_DTYPE", "true").strip().lower() == "true"
        self.models_dir = os.getenv("TTS_MODELS_DIR", "python/models")
        self.model_name = os.getenv("TTS_MODEL_NAME")
        self.model_path = self._resolve_model_path()
        self.voices_dir = os.getenv("TTS_VOICES_DIR", "python/voices")
        self.voice_name = os.getenv("TTS_REF_AUDIO")
        self.voice_map = self._parse_voice_map(os.getenv("TTS_REF_AUDIO_MAP", ""))
        self.ref_audio, self.ref_text = self._resolve_voice_reference()
        self.device_map = os.getenv("TTS_DEVICE_MAP", "auto")
        self.dtype_name = os.getenv("TTS_DTYPE", "auto")
        self.attn_impl = os.getenv("TTS_ATTN_IMPL")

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
        if self.model is None:
            raise RuntimeError("Model not loaded")

        cleaned_text = text.strip()
        if not cleaned_text:
            return b""
        if len(cleaned_text) > self.max_text_chars:
            cleaned_text = cleaned_text[: self.max_text_chars]

        language = self.language
        ref_audio = self.ref_audio
        ref_text = self.ref_text
        if self.auto_language:
            lang_code = self._detect_language_code(cleaned_text)
            language = self._code_to_language(lang_code)
            mapped_voice = self.voice_map.get(lang_code)
            if mapped_voice:
                mapped_audio, mapped_text = self._resolve_voice_reference_for_name(mapped_voice)
                if mapped_audio and mapped_text:
                    ref_audio, ref_text = mapped_audio, mapped_text

        if ref_audio and ref_text:
            if self.torch is None:
                raise RuntimeError("Torch runtime not available")

            generate_kwargs = {
                "text": cleaned_text,
                "language": language,
                "ref_audio": ref_audio,
                "ref_text": ref_text,
                "non_streaming_mode": self.non_streaming_mode,
                "do_sample": self.do_sample,
                "subtalker_dosample": self.do_sample,
                "max_new_tokens": self.max_new_tokens,
            }
            if not self.do_sample:
                # Avoid warnings/instability from inherited generation_config sampling params.
                generate_kwargs["temperature"] = 1.0
                generate_kwargs["subtalker_temperature"] = 1.0

            with self.torch.inference_mode():
                wavs, sr = self.model.generate_voice_clone(**generate_kwargs)
        else:
            raise RuntimeError(
                "Qwen Base model requires voice clone reference. "
                "Set TTS_REF_AUDIO=<voice-folder> (with ref.wav/ref.txt), "
                "or TTS_REF_AUDIO_PATH and TTS_REF_TEXT. "
                "For auto mode use TTS_REF_AUDIO_MAP=es:<voice>,en:<voice>."
            )

        first = self._to_pcm16(np.asarray(wavs[0]))
        self._clear_runtime_cache()
        return self._wav_bytes(first, sr)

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
        arr = arr.astype(np.float32)
        arr = np.clip(arr, -1.0, 1.0)
        return (arr * 32767.0).astype(np.int16)

    def _wav_bytes(self, pcm16: np.ndarray, sample_rate: Optional[int]) -> bytes:
        sr = int(sample_rate or self.sample_rate)
        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as wav_file:
            wav_file.setnchannels(1)
            wav_file.setsampwidth(2)
            wav_file.setframerate(sr)
            wav_file.writeframes(pcm16.tobytes())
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
