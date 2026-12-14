# Clip Studio — clipping engine evaluation

Checked 2026-12-15 from each repository's GitHub page. Clip Studio wraps engines behind one adapter
interface (`src/lib/clipping/engines`) instead of merging their code, so any engine can be swapped
without touching the app.

| Repository | License | Runs as | HTTP API | Needs | Decision |
|---|---|---|---|---|---|
| [OpenShorts](https://github.com/mutonby/openshorts) | MIT core (`cloud/` is under a separate commercial licence) | Docker Compose (FastAPI + React), ~8 GB RAM, optional NVIDIA GPU | **Yes**: `POST /api/process` (`url`, `acknowledged`, `webhook_url`, `webhook_secret`), signed completion webhook with clip `video_url`/`download_url`, OpenAPI at `/docs`, MCP at `/mcp` | Gemini key for most AI features (moment picker can use a local LLM via `LLM_BASE_URL`), faster-whisper, FFmpeg, MediaPipe, YOLOv8 | **Adapter built** (`openshorts`): optional external engine for face-tracked 9:16 reframing, split layouts and word-level captions. Enabled when `OPENSHORTS_URL` is set and its health check passes. |
| [opensource-clipping](https://github.com/NaufalRizqullah/opensource-clipping) | MIT | CLI, Colab/Kaggle notebooks, Docker; FastAPI backend for its web studio | Yes: `POST /api/jobs`, `GET /api/jobs/:id` (request/response fields not documented on the page) | faster-whisper, Gemini / NVIDIA NIM / vLLM, MediaPipe or YOLO, Pyannote | Not wired yet: the job payload isn't documented, so an adapter would be guesswork. Candidate for the next adapter once its OpenAPI schema is read from a running instance. |
| [AI YouTube Shorts Generator](https://github.com/Anil-matcha/AI-Youtube-Shorts-Generator) | MIT | CLI and Python library | No (the "AI Clipping API" it links to is a separate paid service) | Default mode: paid MuAPI key. Local mode: yt-dlp, faster-whisper, OpenCV, plus an OpenAI/Gemini key | Not wired: no API; downloading YouTube videos with yt-dlp conflicts with YouTube's terms. Its ideas (LLM virality score with hook + reason, chunking for 30 min+ videos, overlap dedup) are already in the native engine. |
| [FunClip](https://github.com/modelscope/FunClip) | MIT code; model weights under their own terms (Apache 2.0 for the defaults) | Gradio UI and CLI, PyTorch | No documented API | FunASR (Paraformer, Chinese-first; English via `-l en`), CAM++ speaker recognition, optional LLM gateways | Not wired: no API and Chinese-first models. Would need a small wrapper service on a GPU host. |
| [AutoClip](https://github.com/artbyjazi/autoclip) | MIT | `autoclip serve` (FastAPI + React) or Docker, pre-1.0 | Not documented | ffmpeg with libass, Whisper, MediaPipe, yt-dlp; optional WhisperX + PyTorch for diarization, Ollama for fully local runs | Not wired: pre-1.0 and no documented API. Its caption styles (bold pop, karaoke fill, clean lower, boxed) informed Clip Studio's caption templates. |
| [ViralCutter](https://github.com/RafaelGodoyEbert/ViralCutter) | **GPL-3.0** | Colab, Windows batch scripts, Gradio UI, CLI (0.8 alpha) | No | WhisperX on an NVIDIA GPU (CUDA 12.4+), insightface (needs Visual Studio C++ build tools), Gemini/GPT-4 or local GGUF models | Not wired: GPL-3.0 copyleft, Windows-centric alpha, no API. |
| [ClipsAI](https://github.com/ClipsAI/clipsai) | MIT | Python library | No | WhisperX, libmagic, ffmpeg, Hugging Face token for Pyannote diarization (resizing) | Not wired directly: library only. Best candidate for speaker-tracked resizing inside a Python GPU worker. |

## What runs today

- **native** (built in, default): FFmpeg loudness, pause and scene-cut analysis; transcript from your
  .srt/.vtt, OpenAI Whisper or Groq Whisper (free tier); candidate windows on sentence boundaries; AI
  titles, hooks, captions, hashtags and a 0–100 score with a reason; FFmpeg render with 9:16 / 1:1 / 16:9
  reframing (auto, crop, blur, fit) and burned-in captions. Runs on Vercel (bundled static FFmpeg) or on
  the worker.
- **youtube** (built in): clips a YouTube link from YouTube's official data (chapters, viewer timestamps,
  retention for your own videos) and plays each clip in YouTube's embedded player. It never downloads
  the video, which keeps it within YouTube's terms.
- **openshorts** (external, optional): see above.

## Not available yet, and why

- Face detection, active-speaker tracking and smart zoom need MediaPipe/YOLO/Pyannote models, which
  don't fit a serverless function. They are available through the OpenShorts engine on a host with
  Docker (and ideally an NVIDIA GPU), or later through a Python worker wrapping ClipsAI.
- Importing videos from TikTok, Instagram or YouTube as files is not done: the engines that do it use
  scrapers (yt-dlp) that break those platforms' terms. Direct links to files you're allowed to use are
  supported.
