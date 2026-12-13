import test from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Socket } from "node:net";

// Minimal stub so Node's native TS runner can import extensions/gpu-handoff.ts without pi installed
import module from "node:module";
const origResolve = (module as any)._resolveFilename;
// Use a custom loader hook via register? Even simpler: test via pure helpers + mock module in node_modules
// Wait: let's check if we can register a tiny module hook using node:module registerHooks!
if (typeof (module as any).registerHooks === "function") {
  (module as any).registerHooks({
    resolve(specifier: string, context: any, nextResolve: any) {
      if (specifier === "typebox") {
        return { shortCircuit: true, url: "data:text/javascript,export const Type = { Object: (x) => x, String: (x) => x, Number: (x) => x, Optional: (x) => x, Record: (k, v, o) => ({ k, v, o }), Any: () => ({}) };" };
      }
      return nextResolve(specifier, context);
    },
  });
}

const ext = await import("../extensions/gpu-handoff.ts");

function makeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  }
  return Buffer.concat([header, payload]);
}

function startMockServer(opts: { failComfy?: boolean } = {}) {
  const events: string[] = [];
  const wsSockets: Socket[] = [];
  let jobDone = false;

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      events.push(`${req.method} ${req.url}`);

      if (req.url === "/unload") {
        res.writeHead(200);
        res.end("ok");
        return;
      }

      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "warmup" }));
        return;
      }

      if (req.url === "/free") {
        res.writeHead(200);
        res.end("freed");
        return;
      }

      if (req.url === "/prompt") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ prompt_id: "job-123" }));

        // Emit WebSocket executing + progress + binary KSampler preview frame, then mark job done
        setTimeout(() => {
          for (const sock of wsSockets) {
            const m1 = JSON.stringify({ type: "executing", data: { node: "3" } });
            const m2 = JSON.stringify({ type: "progress", data: { value: 4, max: 8 } });
            sock.write(makeWsFrame(0x1, Buffer.from(m1)));
            sock.write(makeWsFrame(0x1, Buffer.from(m2)));

            // Binary PREVIEW_IMAGE (event=1, format=2 PNG, payload="FAKEPNG")
            const bin = Buffer.alloc(8 + 7);
            bin.writeUInt32BE(1, 0);
            bin.writeUInt32BE(2, 4);
            bin.write("FAKEPNG", 8);
            sock.write(makeWsFrame(0x2, bin));
          }
          setTimeout(() => {
            jobDone = true;
          }, 30);
        }, 30);
        return;
      }

      if (req.url === "/history/job-123") {
        res.writeHead(200, { "Content-Type": "application/json" });
        if (!jobDone) {
          res.end("{}");
          return;
        }
        if (opts.failComfy) {
          res.end(
            JSON.stringify({
              "job-123": { status: { completed: false, status_str: "error", messages: ["OOM"] } },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            "job-123": {
              status: { completed: true, status_str: "success" },
              outputs: { "9": { images: [{ filename: "h3_out.png", subfolder: "", type: "output" }] } },
            },
          }),
        );
        return;
      }

      if (req.url?.startsWith("/view?")) {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(Buffer.from("FINALPNGDATA"));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  server.on("upgrade", (req, socket: Socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key) return socket.destroy();
    const accept = crypto
      .createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );
    wsSockets.push(socket);
  });

  return new Promise<{ url: string; events: string[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as any;
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        events,
        close: () =>
          new Promise<void>((r) => {
            for (const s of wsSockets) s.destroy();
            server.close(() => r());
          }),
      });
    });
  });
}

test("parseComfyPreviewFrame handles event 1 (JPEG/PNG) and event 4 (with metadata)", () => {
  const f1 = Buffer.alloc(12);
  f1.writeUInt32BE(1, 0);
  f1.writeUInt32BE(1, 4); // JPEG
  f1.write("ABCD", 8);
  const p1 = ext.parseComfyPreviewFrame(f1);
  assert.deepEqual(p1, {
    type: "image",
    mimeType: "image/jpeg",
    data: Buffer.from("ABCD").toString("base64"),
  });

  const meta = Buffer.from(JSON.stringify({ image_type: "image/png" }));
  const f4 = Buffer.alloc(8 + meta.length + 3);
  f4.writeUInt32BE(4, 0);
  f4.writeUInt32BE(meta.length, 4);
  meta.copy(f4, 8);
  f4.write("XYZ", 8 + meta.length);
  const p4 = ext.parseComfyPreviewFrame(f4);
  assert.deepEqual(p4, {
    type: "image",
    mimeType: "image/png",
    data: Buffer.from("XYZ").toString("base64"),
  });
});

test("appendTerminalChunk overwrites tqdm carriage-return lines cleanly", () => {
  let lines: string[] = [];
  lines = ext.appendTerminalChunk(lines, "Starting training\n");
  lines = ext.appendTerminalChunk(lines, "\rStep 1/10");
  lines = ext.appendTerminalChunk(lines, "\rStep 2/10");
  lines = ext.appendTerminalChunk(lines, "\rStep 3/10\nDone\n");
  assert.deepEqual(lines, ["Step 3/10", "Done"]);
});

test("acquireLock blocks concurrent holder and recovers stale PID lock", () => {
  const lockPath = path.join(os.tmpdir(), `pi-gpu-test-${Date.now()}.lock`);
  const release = ext.acquireLock("ComfyUI: h3_video.json", lockPath);
  assert.throws(() => ext.acquireLock("other", lockPath), /already locked/);
  release();

  // Write a stale dead PID
  fs.writeFileSync(lockPath, "99999999");
  const release2 = ext.acquireLock("LoRA train", lockPath);
  const info = ext.readActiveLock(lockPath);
  assert.equal(info?.pid, process.pid);
  assert.equal(info?.task, "LoRA train");
  release2();
  assert.equal(fs.existsSync(lockPath), false);
});

test("multi-session gate pauses other Pi sessions until GPU lock is released", async () => {
  const lockPath = path.join(os.tmpdir(), `pi-gpu-multi-${Date.now()}.lock`);
  const release = ext.acquireLock("ComfyUI: h3_video.json", lockPath);

  const widgets: any[] = [];
  const ctx = {
    hasUI: true,
    ui: { setWidget: (k: string, v: any) => widgets.push([k, v]) },
  };

  // Release the lock after 120ms (simulating Session A finishing)
  setTimeout(() => release(), 120);

  const t0 = Date.now();
  // Simulate Session B (different selfPid) hitting before_agent_start / turn_start
  const waited = await ext.waitForOtherGpuLease(ctx, {
    lockFile: lockPath,
    pollMs: 30,
    selfPid: process.pid + 1,
  });
  const dt = Date.now() - t0;

  assert.equal(waited, true);
  assert.ok(dt >= 100, `expected gate to wait ~120ms, waited ${dt}ms`);
  assert.ok(
    widgets.some(([k, v]) => k === "gpu-hud" && Array.isArray(v) && v[0].includes("WAITING FOR GPU")),
    "expected waiting HUD widget to be shown",
  );
  assert.deepEqual(widgets.at(-1), ["gpu-hud", undefined], "expected waiting HUD to clear on resume");
});

test("comfy_run end-to-end: unloads Basalt, streams KSampler preview, returns image, frees ComfyUI, reloads Basalt", async () => {
  const mock = await startMockServer();
  const wfFile = path.join(os.tmpdir(), `h3-test-${Date.now()}.json`);
  const lockFile = path.join(os.tmpdir(), `pi-gpu-lock-${Date.now()}.lock`);
  fs.writeFileSync(wfFile, JSON.stringify({ "6": { inputs: { text: "old" } } }));

  process.env.BASALT_URL = mock.url;
  process.env.COMFY_URL = mock.url;
  process.env.BASALT_MODEL = "qwen-test";
  process.env.GPU_LOCK_FILE = lockFile;

  const tools = new Map<string, any>();
  ext.default({ registerTool: (t: any) => tools.set(t.name, t) } as any);
  assert.equal(tools.has("comfy_run"), true);
  assert.equal(tools.has("gpu_exec"), true);
  assert.equal(tools.has("gpu_status"), true);

  const updates: any[] = [];
  const widgetCalls: any[] = [];
  const ctx = {
    hasUI: true,
    ui: {
      notify: () => {},
      setWidget: (k: string, v: any) => widgetCalls.push([k, v]),
    },
  };

  try {
    const res = await tools
      .get("comfy_run")
      .execute("t1", { workflow: wfFile, overrides: { "6.text": "new prompt" } }, undefined, (u: any) => updates.push(u), ctx);

    // Basalt unloaded before /prompt, ComfyUI /free called, Basalt reloaded
    assert.ok(mock.events.includes("POST /unload"));
    assert.ok(mock.events.includes("POST /prompt"));
    assert.ok(mock.events.includes("POST /free"));
    assert.ok(mock.events.includes("POST /v1/chat/completions"));
    assert.ok(mock.events.indexOf("POST /unload") < mock.events.indexOf("POST /prompt"));
    assert.ok(mock.events.indexOf("POST /prompt") < mock.events.indexOf("POST /free"));

    // Binary KSampler preview arrived via onUpdate
    const previewUpdate = updates.find((u) =>
      u.content.some((c: any) => c.type === "image" && c.data === Buffer.from("FAKEPNG").toString("base64")),
    );
    assert.ok(previewUpdate, "expected live KSampler binary preview in onUpdate");

    // Final output image returned inline
    assert.equal(res.content[1].type, "image");
    assert.equal(res.content[1].data, Buffer.from("FINALPNGDATA").toString("base64"));

    // HUD cleared and lock released
    assert.deepEqual(widgetCalls.at(-1), ["gpu-hud", undefined]);
    assert.equal(fs.existsSync(lockFile), false);
  } finally {
    await mock.close();
    fs.rmSync(wfFile, { force: true });
    delete process.env.BASALT_MODEL;
  }
});

test("comfy_run error path still frees ComfyUI VRAM and releases GPU lock", async () => {
  const mock = await startMockServer({ failComfy: true });
  const wfFile = path.join(os.tmpdir(), `h3-fail-${Date.now()}.json`);
  const lockFile = path.join(os.tmpdir(), `pi-gpu-lock-fail-${Date.now()}.lock`);
  fs.writeFileSync(wfFile, JSON.stringify({ "6": { inputs: { text: "x" } } }));

  process.env.BASALT_URL = mock.url;
  process.env.COMFY_URL = mock.url;
  process.env.GPU_LOCK_FILE = lockFile;

  const tools = new Map<string, any>();
  ext.default({ registerTool: (t: any) => tools.set(t.name, t) } as any);

  try {
    await assert.rejects(
      () => tools.get("comfy_run").execute("t2", { workflow: wfFile }, undefined, undefined, { hasUI: false }),
      /ComfyUI execution error/,
    );
    assert.ok(mock.events.includes("POST /free"), "ComfyUI /free must run even on error");
    assert.equal(fs.existsSync(lockFile), false, "GPU lock must be released on error");
  } finally {
    await mock.close();
    fs.rmSync(wfFile, { force: true });
  }
});

test("gpu_exec unloads Basalt, frees ComfyUI, streams output, and releases lock", async () => {
  const mock = await startMockServer();
  const lockFile = path.join(os.tmpdir(), `pi-gpu-exec-${Date.now()}.lock`);
  process.env.BASALT_URL = mock.url;
  process.env.COMFY_URL = mock.url;
  process.env.GPU_LOCK_FILE = lockFile;

  const tools = new Map<string, any>();
  ext.default({ registerTool: (t: any) => tools.set(t.name, t) } as any);

  const updates: any[] = [];
  try {
    const res = await tools
      .get("gpu_exec")
      .execute("t3", { command: "echo hello-from-gpu-exec" }, undefined, (u: any) => updates.push(u), { hasUI: false });

    assert.equal(res.details.code, 0);
    assert.match(res.content[0].text, /hello-from-gpu-exec/);
    assert.ok(mock.events.includes("POST /unload"));
    assert.ok(mock.events.includes("POST /free"));
    assert.ok(updates.length > 0);
    assert.equal(fs.existsSync(lockFile), false);
  } finally {
    await mock.close();
  }
});

test("gpu_exec abort terminates running process and releases GPU lock", async () => {
  const mock = await startMockServer();
  const lockFile = path.join(os.tmpdir(), `pi-gpu-abort-${Date.now()}.lock`);
  process.env.BASALT_URL = mock.url;
  process.env.COMFY_URL = mock.url;
  process.env.GPU_LOCK_FILE = lockFile;

  const tools = new Map<string, any>();
  ext.default({ registerTool: (t: any) => tools.set(t.name, t) } as any);

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 150);

  try {
    const cmd = `node -e "setTimeout(() => {}, 10000)"`;
    const res = await tools
      .get("gpu_exec")
      .execute("t4", { command: cmd }, ac.signal, undefined, { hasUI: false });

    assert.notEqual(res.details.code, 0);
    assert.equal(fs.existsSync(lockFile), false, "GPU lock must be released after abort");
  } finally {
    await mock.close();
  }
});
