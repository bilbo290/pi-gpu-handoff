import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function getConfig() {
  return {
    basaltUrl: process.env.BASALT_URL ?? "http://127.0.0.1:8080",
    // Use "/unload" (frees VRAM + host RAM) for 32GB systems, or "/sleep" if you have 96GB+ RAM.
    basaltEvictPath: process.env.BASALT_EVICT_PATH ?? "/unload",
    // Optional: set BASALT_MODEL to explicitly warm/reload Basalt before returning to Pi
    // (prevents HTTP timeouts if Basalt takes >30s to reload from SSD).
    basaltModel: process.env.BASALT_MODEL ?? "",
    comfyUrl: process.env.COMFY_URL ?? "http://127.0.0.1:8188",
    comfyOutputDir: process.env.COMFY_OUTPUT_DIR ?? "",
    workflowDir: process.env.COMFY_WORKFLOW_DIR ?? path.join(os.homedir(), "comfy-workflows"),
    lockFile: process.env.GPU_LOCK_FILE ?? path.join(os.tmpdir(), "pi-gpu.lock"),
    vramClearThresholdMiB: Number(process.env.GPU_CLEAR_MIB ?? "1500"),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface GpuStats {
  usedMiB: number;
  totalMiB: number;
  tempC: number;
  utilPct: number;
}

async function getGpuStats(): Promise<GpuStats | null> {
  try {
    const { stdout } = await execFileAsync("nvidia-smi", [
      "--query-gpu=memory.used,memory.total,temperature.gpu,utilization.gpu",
      "--format=csv,noheader,nounits",
    ]);
    const parts = stdout
      .trim()
      .split("\n")[0]
      .split(",")
      .map((s) => Number.parseInt(s.trim(), 10));
    if (parts.length >= 4 && parts.every(Number.isFinite)) {
      return { usedMiB: parts[0], totalMiB: parts[1], tempC: parts[2], utilPct: parts[3] };
    }
    return null;
  } catch {
    return null;
  }
}

export function renderBar(pct: number, width = 18): string {
  const clamped = Math.max(0, Math.min(100, pct));
  const filled = Math.round((clamped / 100) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

async function updateGpuHud(
  ctx: any,
  taskLabel: string,
  elapsedSec: number,
  step?: { cur: number; max: number },
) {
  if (!ctx?.hasUI) return;
  const stats = await getGpuStats();
  const lines = [`⚡ GPU LEASE (${elapsedSec}s)  •  Basalt: UNLOADED`, `   Task : ${taskLabel}`];
  if (stats) {
    const vramPct = stats.totalMiB > 0 ? (stats.usedMiB / stats.totalMiB) * 100 : 0;
    lines.push(
      `   VRAM : [${renderBar(vramPct)}] ${(stats.usedMiB / 1024).toFixed(1)} / ${(stats.totalMiB / 1024).toFixed(1)} GB  (${stats.utilPct}% util • ${stats.tempC}°C)`,
    );
  }
  if (step && step.max > 0) {
    const pct = (step.cur / step.max) * 100;
    lines.push(`   Step : [${renderBar(pct)}] ${step.cur}/${step.max} (${pct.toFixed(0)}%)`);
  }
  ctx.ui.setWidget("gpu-hud", lines, { placement: "aboveEditor" });
}

function clearGpuHud(ctx: any) {
  if (ctx?.hasUI) ctx.ui.setWidget("gpu-hud", undefined);
}

export interface LockInfo {
  pid: number;
  task: string;
  startedAt: number;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readActiveLock(lockFile = getConfig().lockFile): LockInfo | null {
  if (!fs.existsSync(lockFile)) return null;
  try {
    const raw = fs.readFileSync(lockFile, "utf8").trim();
    let info: LockInfo;
    if (raw.startsWith("{")) {
      const parsed = JSON.parse(raw);
      info = {
        pid: Number(parsed.pid),
        task: typeof parsed.task === "string" ? parsed.task : "GPU job",
        startedAt: Number(parsed.startedAt) || Date.now(),
      };
    } else {
      info = { pid: Number.parseInt(raw, 10), task: "GPU job", startedAt: Date.now() };
    }
    if (!isPidAlive(info.pid)) {
      fs.rmSync(lockFile, { force: true });
      return null;
    }
    return info;
  } catch {
    return null;
  }
}

export function acquireLock(task = "GPU job", lockFile = getConfig().lockFile): () => void {
  const payload = JSON.stringify({ pid: process.pid, task, startedAt: Date.now() });
  const tryCreate = () => {
    const fd = fs.openSync(lockFile, "wx");
    fs.writeFileSync(fd, payload);
    fs.closeSync(fd);
  };

  try {
    tryCreate();
  } catch (err: any) {
    if (err?.code !== "EEXIST") throw err;
    const active = readActiveLock(lockFile);
    if (active) {
      throw new Error(`GPU is already locked by PID ${active.pid} (${active.task}).`);
    }
    fs.rmSync(lockFile, { force: true });
    tryCreate();
  }

  return () => {
    try {
      fs.rmSync(lockFile, { force: true });
    } catch {}
  };
}

/**
 * Multi-Pi session gate: if another live Pi session holds the GPU lock, pause before
 * calling Basalt so we don't accidentally wake Basalt mid-render and trigger an OOM.
 */
export async function waitForOtherGpuLease(
  ctx?: any,
  opts: { lockFile?: string; pollMs?: number; selfPid?: number } = {},
): Promise<boolean> {
  const lockFile = opts.lockFile ?? getConfig().lockFile;
  const pollMs = opts.pollMs ?? 500;
  const selfPid = opts.selfPid ?? process.pid;

  let waited = false;
  const started = Date.now();

  while (true) {
    const active = readActiveLock(lockFile);
    if (!active || active.pid === selfPid) break;
    waited = true;
    const elapsed = Math.floor((Date.now() - started) / 1000);
    if (ctx?.hasUI) {
      ctx.ui.setWidget(
        "gpu-hud",
        [
          `⏳ WAITING FOR GPU (${elapsed}s)  •  Held by PID ${active.pid}`,
          `   Active job: ${active.task}`,
          `   Paused before waking Basalt — will resume automatically when free.`,
        ],
        { placement: "aboveEditor" },
      );
    }
    await sleep(pollMs);
  }

  if (waited) clearGpuHud(ctx);
  return waited;
}

async function evictBasalt(notify?: (msg: string) => void) {
  const cfg = getConfig();
  notify?.(`Evicting Basalt (${cfg.basaltEvictPath}) to free VRAM + RAM...`);
  try {
    await fetch(`${cfg.basaltUrl}${cfg.basaltEvictPath}`, { method: "POST" });
  } catch {
    // Basalt may already be unloaded; verify via nvidia-smi below
  }

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const stats = await getGpuStats();
    if (!stats || stats.usedMiB <= cfg.vramClearThresholdMiB) return;
    await sleep(500);
  }
}

async function reloadBasaltIfConfigured(notify?: (msg: string) => void) {
  const cfg = getConfig();
  if (!cfg.basaltModel) return;
  notify?.(`Reloading Basalt (${cfg.basaltModel})...`);
  await fetch(`${cfg.basaltUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: cfg.basaltModel,
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 1,
    }),
  }).catch(() => {});
}

async function freeComfyUI() {
  const cfg = getConfig();
  try {
    await fetch(`${cfg.comfyUrl}/free`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
    });
  } catch {}
}

async function withGpuLease<T>(
  ctx: any,
  task: string,
  fn: () => Promise<T>,
  opts: { freeComfyOnExit?: boolean; notify?: (msg: string) => void } = {},
): Promise<T> {
  const release = acquireLock(task);
  try {
    await evictBasalt(opts.notify);
    return await fn();
  } finally {
    if (opts.freeComfyOnExit) {
      opts.notify?.("Freeing ComfyUI VRAM + RAM...");
      await freeComfyUI();
      await sleep(250);
    }
    clearGpuHud(ctx);
    await reloadBasaltIfConfigured(opts.notify);
    release();
  }
}

export function applyOverrides(workflow: Record<string, any>, overrides?: Record<string, unknown>) {
  if (!overrides) return workflow;
  for (const [key, value] of Object.entries(overrides)) {
    const dot = key.indexOf(".");
    if (dot === -1) continue;
    const nodeId = key.slice(0, dot);
    const inputName = key.slice(dot + 1);
    if (workflow[nodeId]?.inputs) {
      workflow[nodeId].inputs[inputName] = value;
    }
  }
  return workflow;
}

/**
 * Parses ComfyUI binary WebSocket preview frames:
 * - Event 1 (PREVIEW_IMAGE): [u32 event=1][u32 format: 1=jpeg, 2=png][raw image bytes]
 * - Event 4 (PREVIEW_IMAGE_WITH_METADATA): [u32 event=4][u32 metaLen][utf8 json meta][raw image bytes]
 */
export function parseComfyPreviewFrame(
  buf: ArrayBuffer | Uint8Array,
): { type: "image"; data: string; mimeType: string } | null {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.byteLength <= 8) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eventType = view.getUint32(0, false);

  if (eventType === 1) {
    const imgType = view.getUint32(4, false);
    const mimeType = imgType === 2 ? "image/png" : "image/jpeg";
    const payload = Buffer.from(bytes.buffer, bytes.byteOffset + 8, bytes.byteLength - 8);
    return { type: "image", data: payload.toString("base64"), mimeType };
  }

  if (eventType === 4) {
    const metaLen = view.getUint32(4, false);
    if (bytes.byteLength <= 8 + metaLen) return null;
    let mimeType = "image/jpeg";
    try {
      const metaText = Buffer.from(bytes.buffer, bytes.byteOffset + 8, metaLen).toString("utf8");
      const meta = JSON.parse(metaText);
      if (typeof meta?.image_type === "string" && meta.image_type.includes("/")) {
        mimeType = meta.image_type;
      }
    } catch {}
    const payload = Buffer.from(
      bytes.buffer,
      bytes.byteOffset + 8 + metaLen,
      bytes.byteLength - 8 - metaLen,
    );
    return { type: "image", data: payload.toString("base64"), mimeType };
  }

  return null;
}

/**
 * Appends terminal output to a rolling line buffer while handling carriage returns (\r)
 * so tqdm / progress bars overwrite the current line instead of flooding the buffer.
 */
export function appendTerminalChunk(lines: string[], chunk: string, maxLines = 400): string[] {
  const normalized = chunk.replace(/\r\n/g, "\n");
  const segments = normalized.split("\n");

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (i > 0) {
      // Newline encountered: start a new line if non-empty
      if (seg.includes("\r")) {
        const last = seg.split("\r").pop() ?? "";
        if (last.length > 0) lines.push(last);
      } else if (seg.length > 0) {
        lines.push(seg);
      }
    } else if (seg.includes("\r")) {
      // Carriage return without newline: overwrite the last line in place
      const last = seg.split("\r").pop() ?? "";
      if (last.length > 0) {
        if (lines.length > 0) lines[lines.length - 1] = last;
        else lines.push(last);
      }
    } else if (seg.length > 0) {
      lines.push(seg);
    }
  }

  return lines.length > maxLines ? lines.slice(-Math.floor(maxLines / 2)) : lines;
}

async function fetchComfyOutputPreview(
  item: { filename: string; subfolder?: string; type?: string },
): Promise<{ type: "image"; data: string; mimeType: string } | null> {
  const cfg = getConfig();
  const ext = path.extname(item.filename).toLowerCase();
  const qs = new URLSearchParams({
    filename: item.filename,
    subfolder: item.subfolder ?? "",
    type: item.type ?? "output",
  });

  if ([".png", ".jpg", ".jpeg", ".webp"].includes(ext)) {
    try {
      const res = await fetch(`${cfg.comfyUrl}/view?${qs.toString()}`);
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      const mimeType =
        ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
      return { type: "image", data: buf.toString("base64"), mimeType };
    } catch {
      return null;
    }
  }

  if ([".mp4", ".webm", ".mov", ".mkv"].includes(ext)) {
    const tmpVideo = path.join(os.tmpdir(), `pi-comfy-${Date.now()}${ext}`);
    const tmpGrid = path.join(os.tmpdir(), `pi-comfy-${Date.now()}.jpg`);
    let videoPath = "";
    try {
      if (cfg.comfyOutputDir) {
        const candidate = path.join(cfg.comfyOutputDir, item.subfolder ?? "", item.filename);
        if (fs.existsSync(candidate)) videoPath = candidate;
      }
      if (!videoPath) {
        const res = await fetch(`${cfg.comfyUrl}/view?${qs.toString()}`);
        if (!res.ok) return null;
        fs.writeFileSync(tmpVideo, Buffer.from(await res.arrayBuffer()));
        videoPath = tmpVideo;
      }
      await execFileAsync("ffmpeg", [
        "-y",
        "-i",
        videoPath,
        "-vf",
        "fps=1,scale=384:-1,tile=2x2",
        "-frames:v",
        "1",
        tmpGrid,
      ]);
      const data = fs.readFileSync(tmpGrid).toString("base64");
      return { type: "image", data, mimeType: "image/jpeg" };
    } catch {
      return null;
    } finally {
      fs.rmSync(tmpVideo, { force: true });
      fs.rmSync(tmpGrid, { force: true });
    }
  }

  return null;
}

function waitForWsOpen(ws: WebSocket, timeoutMs = 1500): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.addEventListener("open", done, { once: true });
    ws.addEventListener("error", done, { once: true });
    ws.addEventListener("close", done, { once: true });
  });
}

export default function gpuHandoffExtension(pi: ExtensionAPI) {
  // Multi-Pi session gate: pause other Pi sessions before they wake Basalt while GPU is leased
  if (typeof (pi as any).on === "function") {
    pi.on("before_agent_start", async (_event, ctx) => {
      await waitForOtherGpuLease(ctx);
    });
    pi.on("turn_start", async (_event, ctx) => {
      await waitForOtherGpuLease(ctx);
    });
  }

  // 1. Run ComfyUI workflow with live step progress, KSampler latent previews, and automatic VRAM handoff
  pi.registerTool({
    name: "comfy_run",
    label: "Run ComfyUI Workflow",
    description:
      "Unloads Basalt, runs an exported ComfyUI API workflow JSON (e.g. h3_video.json or h3_image.json) with live KSampler previews, frees ComfyUI VRAM/RAM, and returns output files + inline preview.",
    parameters: Type.Object({
      workflow: Type.String({
        description:
          "Workflow filename in COMFY_WORKFLOW_DIR (e.g. 'h3_video.json') or an absolute path.",
      }),
      overrides: Type.Optional(
        Type.Record(Type.String(), Type.Any(), {
          description:
            "Optional node input overrides as 'nodeId.inputName': value (e.g. {'6.text': 'a cat', '3.seed': 42}).",
        }),
      ),
      timeoutSec: Type.Optional(
        Type.Number({ description: "Max seconds to wait (default 600)." }),
      ),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const cfg = getConfig();
      const wfPath = path.isAbsolute(params.workflow)
        ? params.workflow
        : path.join(cfg.workflowDir, params.workflow);

      if (!fs.existsSync(wfPath)) {
        throw new Error(`Workflow file not found: ${wfPath}`);
      }

      const graph = applyOverrides(JSON.parse(fs.readFileSync(wfPath, "utf8")), params.overrides);
      const timeoutMs = (params.timeoutSec ?? 600) * 1000;
      const wfName = path.basename(wfPath);
      const emit = (text: string, image?: { type: "image"; data: string; mimeType: string }) => {
        const content: any[] = [{ type: "text", text }];
        if (image) content.push(image);
        onUpdate?.({ content });
      };

      const result = await withGpuLease(
        ctx,
        `ComfyUI: ${wfName}`,
        async () => {
          const clientId = `pi-${Date.now()}`;
          const wsUrl = cfg.comfyUrl.replace(/^http/, "ws") + `/ws?clientId=${clientId}`;
          const ws = new WebSocket(wsUrl);
          ws.binaryType = "arraybuffer";
          ws.onerror = () => {};

          const started = Date.now();
          let currentNode = "queued";
          let stepState: { cur: number; max: number } | undefined;
          let lastStatus = `[ComfyUI • 0s] Submitting ${wfName}...`;

          const hudTimer = setInterval(() => {
            const elapsed = Math.floor((Date.now() - started) / 1000);
            updateGpuHud(ctx, `ComfyUI: ${wfName} (${currentNode})`, elapsed, stepState).catch(
              () => {},
            );
          }, 1500);

          ws.onmessage = (ev) => {
            const elapsed = Math.floor((Date.now() - started) / 1000);
            if (typeof ev.data === "string") {
              try {
                const msg = JSON.parse(ev.data);
                if (msg.type === "executing" && msg.data?.node) {
                  currentNode = `node ${msg.data.node}`;
                  stepState = undefined;
                  lastStatus = `[ComfyUI • ${elapsed}s] Running ${currentNode}...`;
                  emit(lastStatus);
                } else if (msg.type === "progress") {
                  stepState = { cur: msg.data.value, max: msg.data.max };
                  lastStatus = `[ComfyUI • ${elapsed}s] ${currentNode}: step ${stepState.cur}/${stepState.max}`;
                  emit(lastStatus);
                }
              } catch {}
              return;
            }

            if (ev.data instanceof ArrayBuffer || ev.data instanceof Uint8Array) {
              const preview = parseComfyPreviewFrame(ev.data);
              if (preview) emit(lastStatus, preview);
            }
          };

          try {
            // Wait briefly for WebSocket handshake so we don't miss early node/preview events
            await waitForWsOpen(ws, 1500);
            emit(lastStatus);

            const res = await fetch(`${cfg.comfyUrl}/prompt`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ prompt: graph, client_id: clientId }),
            });
            if (!res.ok) {
              throw new Error(`ComfyUI /prompt failed (${res.status}): ${await res.text()}`);
            }
            const { prompt_id: promptId } = (await res.json()) as { prompt_id: string };

            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
              if (signal?.aborted) {
                await fetch(`${cfg.comfyUrl}/interrupt`, { method: "POST" }).catch(() => {});
                throw new Error("ComfyUI job aborted.");
              }
              const hRes = await fetch(`${cfg.comfyUrl}/history/${promptId}`);
              if (hRes.ok) {
                const hist = (await hRes.json()) as Record<string, any>;
                const entry = hist[promptId];
                if (entry?.status?.completed) {
                  const items: Array<{ filename: string; subfolder?: string; type?: string }> = [];
                  for (const nodeOut of Object.values<any>(entry.outputs ?? {})) {
                    for (const key of ["images", "videos", "gifs", "audio"]) {
                      for (const item of nodeOut?.[key] ?? []) {
                        items.push(item);
                      }
                    }
                  }
                  const preview = items[0] ? await fetchComfyOutputPreview(items[0]) : null;
                  return {
                    promptId,
                    files: items.map((i) => path.join(i.subfolder || "", i.filename)),
                    preview,
                    elapsedSec: Math.floor((Date.now() - started) / 1000),
                  };
                }
                if (entry?.status?.status_str === "error") {
                  throw new Error(
                    `ComfyUI execution error: ${JSON.stringify(entry.status.messages)}`,
                  );
                }
              }
              await sleep(500);
            }
            throw new Error(`ComfyUI job ${promptId} timed out after ${params.timeoutSec ?? 600}s.`);
          } finally {
            clearInterval(hudTimer);
            try {
              ws.close();
            } catch {}
          }
        },
        { freeComfyOnExit: true, notify: (m) => emit(`[gpu] ${m}`) },
      );

      const content: any[] = [
        {
          type: "text",
          text: `ComfyUI job ${result.promptId} finished in ${result.elapsedSec}s.\nOutputs: ${result.files.join(", ") || "(none reported)"}`,
        },
      ];
      if (result.preview) content.push(result.preview);

      return {
        content,
        details: { promptId: result.promptId, files: result.files, elapsedSec: result.elapsedSec },
      };
    },
  });

  // 2. Run any exclusive GPU shell command (LoRA training, DiffSynth, etc.) with live streaming logs
  pi.registerTool({
    name: "gpu_exec",
    label: "Run Exclusive GPU Command",
    description:
      "Unloads Basalt, frees ComfyUI VRAM, runs a shell command with exclusive GPU access (e.g. LoRA training) while streaming live progress to Pi, then releases the GPU.",
    parameters: Type.Object({
      command: Type.String({ description: "Shell command to run with exclusive GPU access." }),
      cwd: Type.Optional(Type.String({ description: "Working directory." })),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const emit = (text: string) => onUpdate?.({ content: [{ type: "text", text }] });

      const result = await withGpuLease(
        ctx,
        params.command.slice(0, 48),
        async () => {
          emit("[gpu] Freeing ComfyUI VRAM before starting command...");
          await freeComfyUI();

          return await new Promise<{ code: number; tail: string; elapsedSec: number }>(
            (resolve, reject) => {
              const started = Date.now();
              const shortCmd = params.command.slice(0, 48);
              const isWin = process.platform === "win32";
              const shell = isWin ? "cmd.exe" : "bash";
              const shellArgs = isWin ? ["/c", params.command] : ["-lc", params.command];

              const child = spawn(shell, shellArgs, {
                cwd: params.cwd ?? process.cwd(),
                env: { ...process.env, PYTHONUNBUFFERED: "1" },
                detached: !isWin, // own process group on Linux/macOS so abort kills grandchildren too
                stdio: ["ignore", "pipe", "pipe"],
              });

              let lines: string[] = [];
              let lastFlush = 0;

              const flush = (force = false) => {
                const now = Date.now();
                if (!force && now - lastFlush < 500) return;
                lastFlush = now;
                const elapsed = Math.floor((now - started) / 1000);
                const tail = lines.slice(-25).join("\n");
                emit(`[gpu running • ${elapsed}s • Basalt unloaded]\n${tail}`);
                updateGpuHud(ctx, shortCmd, elapsed).catch(() => {});
              };

              const onData = (buf: Buffer) => {
                lines = appendTerminalChunk(lines, buf.toString());
                flush();
              };

              child.stdout.on("data", onData);
              child.stderr.on("data", onData);

              const ticker = setInterval(() => flush(true), 2000);
              let killEscalation: ReturnType<typeof setTimeout> | undefined;

              const killTree = (sig: NodeJS.Signals) => {
                if (!child.pid) return;
                try {
                  if (!isWin) {
                    process.kill(-child.pid, sig);
                  } else {
                    child.kill(sig);
                  }
                } catch {}
              };

              const onAbort = () => {
                emit("[gpu] Aborting process group (SIGTERM)...");
                killTree("SIGTERM");
                killEscalation = setTimeout(() => {
                  emit("[gpu] Process group still alive — sending SIGKILL...");
                  killTree("SIGKILL");
                }, 3000);
              };
              signal?.addEventListener("abort", onAbort, { once: true });

              const cleanupTimers = () => {
                clearInterval(ticker);
                if (killEscalation) clearTimeout(killEscalation);
                signal?.removeEventListener("abort", onAbort);
              };

              child.on("error", (err) => {
                cleanupTimers();
                reject(err);
              });
              child.on("close", (code) => {
                cleanupTimers();
                resolve({
                  code: code ?? -1,
                  tail: lines.slice(-60).join("\n").slice(-4000),
                  elapsedSec: Math.floor((Date.now() - started) / 1000),
                });
              });
            },
          );
        },
        { freeComfyOnExit: false, notify: (m) => emit(`[gpu] ${m}`) },
      );

      return {
        content: [
          {
            type: "text",
            text: `Command exited with code ${result.code} (${result.elapsedSec}s)\n---\n${result.tail}`,
          },
        ],
        details: result,
      };
    },
  });

  // 3. Quick read-only GPU & RAM status check
  pi.registerTool({
    name: "gpu_status",
    label: "GPU & RAM Status",
    description:
      "Checks GPU VRAM/utilization/temperature, host RAM/swap usage, and whether the GPU lock is held.",
    parameters: Type.Object({}),
    async execute() {
      const cfg = getConfig();
      const [gpu, mem] = await Promise.all([
        execFileAsync("nvidia-smi", [
          "--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu",
          "--format=csv,noheader",
        ])
          .then((r) => r.stdout.trim())
          .catch(() => "nvidia-smi unavailable"),
        execFileAsync("free", ["-h"])
          .then((r) => r.stdout.trim())
          .catch(() => "free unavailable"),
      ]);
      const activeLock = readActiveLock(cfg.lockFile);
      const lockText = activeLock
        ? `held by PID ${activeLock.pid} (${activeLock.task})`
        : "free";
      return {
        content: [{ type: "text", text: `GPU: ${gpu}\nLock: ${lockText}\n\n${mem}` }],
        details: { gpu, locked: Boolean(activeLock), activeLock },
      };
    },
  });
}
