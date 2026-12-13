# pi-gpu-handoff

A [Pi Coding Agent](https://pi.dev) extension for **single-GPU Linux workstations** (e.g., RTX 5080 16 GB + 32 GB RAM) running a local **Basalt** LLM alongside **ComfyUI** (MiniMax H3 video/image, FLUX, Wan, etc.) and **LoRA training**.

When Pi calls a GPU tool, Basalt is idle — so this extension automatically:
1. Acquires a PID-checked GPU lock (`/tmp/pi-gpu.lock`).
2. Evicts **Basalt** (`/unload` by default to free **both VRAM and host RAM**, or `/sleep` on high-RAM machines).
3. Runs your **ComfyUI workflow** or **exclusive GPU shell command** (e.g., LoRA training) while streaming live progress, VRAM HUD (`ctx.ui.setWidget`), and **live KSampler latent preview images** straight into Pi's TUI.
4. Calls ComfyUI `POST /free` (`unload_models: true, free_memory: true`) in a `finally` block so 100% of VRAM + RAM is returned even on error or abort.
5. Lets Basalt auto-reload on Pi's next turn (or explicitly pre-warms it if `BASALT_MODEL` is set).
6. **Multi-Pi session safe:** Hooks `before_agent_start` and `turn_start` so any *other* Pi session automatically pauses (showing `⏳ WAITING FOR GPU`) instead of accidentally waking Basalt mid-render and causing an OOM.

---

## Install

```bash
pi install git:github.com/bilbo290/pi-gpu-handoff
```

Or drop `extensions/gpu-handoff.ts` into `~/.pi/agent/extensions/` and run `/reload` in Pi.

---

## Tools Added to Pi

| Tool | What it does |
| :--- | :--- |
| `comfy_run` | Unloads Basalt, submits an exported ComfyUI API workflow JSON with optional `nodeId.inputName` overrides, streams live step progress + KSampler previews, frees ComfyUI VRAM/RAM, and returns the final image (or `ffmpeg` 2×2 video storyboard) inline. |
| `gpu_exec` | Unloads Basalt, frees ComfyUI, runs any bash command (LoRA training, DiffSynth, etc.) with exclusive GPU access and live streaming `stdout`/`stderr` (`tqdm`-safe), then releases the GPU. |
| `gpu_status` | Read-only check of `nvidia-smi` VRAM/util/temp, `free -h` RAM/swap, and GPU lock state. |

---

## Setup

### 1. Launch ComfyUI with live previews enabled
```bash
python main.py --listen 0.0.0.0 --port 8188 --use-sage-attention --preview-method auto
```
*(Use `--preview-method latent2rgb` for zero extra VRAM overhead, or `taesd` for sharper previews.)*

### 2. Export your ComfyUI workflows (API format)
In ComfyUI, open your workflow (e.g. MiniMax H3 Video / Image) and click **Workflow → Export (API)**, saving into `~/comfy-workflows/`:
- `~/comfy-workflows/h3_video.json`
- `~/comfy-workflows/h3_image.json`

### 3. Environment Variables (Optional)

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `BASALT_URL` | `http://127.0.0.1:8080` | Your Basalt server URL |
| `BASALT_EVICT_PATH` | `/unload` | `/unload` frees VRAM + host RAM (best for 32 GB RAM); `/sleep` keeps weights in RAM for faster wake |
| `BASALT_MODEL` | *(empty)* | Set to your Basalt model name to explicitly warm/reload Basalt before returning to Pi |
| `COMFY_URL` | `http://127.0.0.1:8188` | Your ComfyUI server URL |
| `COMFY_WORKFLOW_DIR` | `~/comfy-workflows` | Default directory for exported ComfyUI API JSON files |
| `COMFY_OUTPUT_DIR` | *(empty)* | Optional path to ComfyUI's `output/` dir (speeds up `ffmpeg` video previews) |
| `GPU_LOCK_FILE` | `/tmp/pi-gpu.lock` | Lock file path for serializing GPU jobs |
| `GPU_CLEAR_MIB` | `1500` | Wait until `nvidia-smi` reports VRAM usage at or below this value before starting |

### 4. Tips for 16 GB VRAM + 32 GB RAM (MiniMax H3)
- Add a **48–64 GB NVMe swapfile** so Linux's OOM killer doesn't terminate ComfyUI while swapping `Qwen3-VL-32B` and the DiT:
  ```bash
  sudo fallocate -l 64G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
  ```
- Use a terminal that supports inline graphics (**Ghostty**, **Kitty**, **WezTerm**, or **iTerm2**) to see live KSampler previews and final renders directly inside Pi.
- Pair with `pi-sidebar-tui` (`pi install npm:pi-sidebar-tui`) or `pi-atelier` for a persistent side panel alongside the live GPU HUD widget.
