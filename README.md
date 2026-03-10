# TTS Streaming (Bun + Python Worker + Qwen3-TTS)

Twitch chat command `!sp <texto>` -> Bun queue -> Python worker (streaming PCM) -> WebSocket -> frontend/OBS playback queue.

## Quick Start (Bun + Python venv)

1. Install deps

```bash
bun install
bun run py:setup
```

On Windows, make sure:

- You have Python 3.11+ installed and on PATH (the setup scripts will pick it or the one in `PYTHON_BIN`).
- SoX is installed and on PATH (needed for audio):  
  - Chocolatey: `choco install sox.portable`  
  - Scoop: `scoop install sox`  
  - Manual: download SoX for Windows (14.4.2), unzip, add the folder to `PATH`.

2. Download model (example)

```bash
bun run hg:qwen_tts_0.6_base
```

3. Configure `.env` (minimal)

```env
TWITCH_CHANNELS=your_channel
TTS_MODEL_NAME=Qwen3-TTS-12Hz-0.6B-Base
TTS_VOICES_DIR=python/voices
TTS_REF_AUDIO=alberto_es
```

4. Add voice reference files

- `python/voices/alberto_es/ref.wav`
- `python/voices/alberto_es/ref.txt`

5. Run

```bash
bun run dev
```

Open:

- `http://localhost:3000` (debug player UI)
- `http://localhost:3000/obs` (audio-only for OBS)
- `http://localhost:3000/test` (enviar texto de prueba sin Twitch)

## OBS URLs

- `http://localhost:3000/obs` -> all voices
- `http://localhost:3000/obs?voice=alberto_es` -> voice topic filter
- `http://localhost:3000/obs?stream=1` -> chunked transport/playback mode
- `http://localhost:3000/obs?voice=alberto_es&stream=1` -> filter + stream mode

## Command Behavior

- Trigger: `!sp <text>`
- Queue is strictly sequential (single inference at a time)
- If no Twitch auth is set, IRC runs anonymous read-only

## Voice References

Default folder convention:

- `python/voices/<voice_name>/ref.wav`
- `python/voices/<voice_name>/ref.txt`

Set voice by name:

```env
TTS_REF_AUDIO=alberto_es
```

### Auto language + auto voice switch (es/en)

```env
TTS_AUTO_LANGUAGE=true
TTS_REF_AUDIO_MAP=es:alberto_es,en:alberto_en
```

Expected folders:

- `python/voices/alberto_es/ref.wav` + `ref.txt`
- `python/voices/alberto_en/ref.wav` + `ref.txt`

## Save Generated Audio

Optional:

```env
SAVE_AUDIO=temp
```

Behavior:

- empty/unset: do not save
- `SAVE_AUDIO=path/file.wav`: overwrite that single file
- `SAVE_AUDIO=some_dir`: save as `<username>_<YYYYMMDD_HHMMSS>.wav`

## Important Environment Variables

Core:

- `TWITCH_CHANNELS`
- `TTS_MODEL_NAME` or `TTS_MODEL_PATH`
- `TTS_REF_AUDIO` (or explicit `TTS_REF_AUDIO_PATH` + `TTS_REF_TEXT`)

Queue/timeout:

- `TTS_QUEUE_MAX` (default `20`)
- `TTS_TIMEOUT_MS` (default `15000`, set `0` to disable)
- `TTS_STARTUP_TIMEOUT_MS` (default `180000`, set `0` to disable)
- `TTS_BOOT_RETRY_MS` (default `3000`)

Streaming/WebSocket:

- `TTS_SAMPLE_RATE` (default `24000`)

Performance/stability:

- `TTS_DTYPE` (`auto|bfloat16|float16|float32`, default `float32`)
- `TTS_MAX_TEXT_CHARS` (default `500`, per-segment max when sentence chunking is enabled)
- `TTS_MAX_TOTAL_TEXT_CHARS` (default `4000`, hard safety cap)
- `TTS_SENTENCE_CHUNKING` (default `true`)
- `TTS_MAX_NEW_TOKENS` (default `512`)
- `TTS_CLEAR_CACHE` (default `false`)
- `TTS_CLEAR_CACHE_EVERY` (default `0`, disabled)
- `TTS_DO_SAMPLE` (default `false`)
- `TTS_NON_STREAMING_MODE` (default `false`)
- `TTS_MPS_SAFE_DTYPE` (default `true`)
- `TTS_WARMUP` (default `false`)
- `TTS_WARMUP_TEXT` (default `hola`)
- `TTS_LOG_CHUNKS` (default `true`)
- `TTS_LOG_CHUNK_EVERY` (default `1`)
- `TTS_LOG_STREAM_CHUNKS` (default `false`)
- `PYTORCH_ENABLE_MPS_FALLBACK` (default `1`)

Paths:

- `PYTHON_BIN`
- `PYTHON_VENV_PATH`
- `TTS_WORKER_PATH`
- `TTS_MODELS_DIR` (default `python/models`)
- `TTS_VOICES_DIR` (default `python/voices`)

## Model Download Scripts

- `bun run hg:qwen_tts_tokenizer_12hz`
- `bun run hg:qwen_tts_0.6_base`
- `bun run hg:qwen_tts_0.6_customvoice`
- `bun run hg:qwen_tts_1.7_base`
- `bun run hg:qwen_tts_1.7_customvoice`
- `bun run hg:qwen_tts_1.7_voicedesign`

## Notes for Mac mini M4

Stable baseline:

```env
PYTORCH_ENABLE_MPS_FALLBACK=1
TTS_DTYPE=float32
TTS_DO_SAMPLE=false
TTS_NON_STREAMING_MODE=false
TTS_MAX_NEW_TOKENS=512
TTS_MPS_SAFE_DTYPE=true
TTS_MAX_TEXT_CHARS=300
TTS_CLEAR_CACHE=false
TTS_WARMUP=false
```

If RAM is still high, reduce `TTS_MAX_TEXT_CHARS` further.

## Troubleshooting

- `No module named ...`: run `bun run py:setup`
- Browser autoplay blocked: click once in `/` player UI
- `probability tensor contains inf/nan`: use M4 baseline above
- First message lost at startup: already handled by preload + ready bootstrap
