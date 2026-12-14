#!/usr/bin/env node
// Frames of an MV at exact song times, for comparing against the official 3D MV videos (CLAUDE.md, Testing):
//   node scripts/capture.mjs --url "http://localhost:5174/?mv=474&cast=…" --times 48.96,61.96 --out /tmp/frames
// or every frame of a stretch, for a video (scripts/render_mv.py muxes them with the song):
//   node scripts/capture.mjs --url "…" --from 0 --to 125.7 --fps 60 --out /tmp/frames   (frame_00000.jpg …)
// Needs the dev server (`npm run dev`: the dev handle window.__mvStage only exists in development builds).
// Starts headless Chrome (--no-sandbox: the Claude session's sandbox stops Chrome's own; the GPU through
// ANGLE/Metal; a normal user agent, as Cloudflare in front of Cleista refuses "HeadlessChrome"; the session's
// HTTPS_PROXY, which Chrome doesn't read itself), waits for MvStage's load report to finish, then renders each time at
// the capture size through the stage itself (update + frame, the canvas read back in the same task) and writes
// <out>/<time>.png (or <out>/frame_<n>.jpg, frame n at song time from + n / fps). Every DevTools call is bounded, and Chrome and its profile go when the script ends.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
    out[a.slice(2)] = v;
    i++;
  }
  return out;
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (e) {
  console.error(String(e.message ?? e));
  process.exit(1);
}
const url = args.url;
// recording: every frame from --from to --to at --fps, JPEG at --quality
const recording = args.fps !== undefined;
if (args.times !== undefined && (recording || args.from !== undefined || args.to !== undefined)) {
  console.error("--times or --from/--to/--fps, not both");
  process.exit(1);
}
const fps = Number(args.fps), from = Number(args.from ?? 0), to = Number(args.to);
const quality = Number(args.quality ?? 0.93);
const times = recording
  ? Array.from({ length: Math.max(0, Math.floor((to - from) * fps + 1e-6) + 1) }, (_, n) => +(from + n / fps).toFixed(6))
  : (args.times ?? "").split(",").filter(Boolean).map((x) => Number(x));
const out = args.out ?? "/tmp/mv-frames";
const width = Number(args.width ?? 1280);
const height = Number(args.height ?? 720);
const chrome = args.chrome ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = Number(args.port ?? 9333);
const loadTimeout = Number(args.timeout ?? 240) * 1000;
const badRecording = recording && !(fps > 0 && Number.isFinite(to) && to >= from && quality > 0 && quality <= 1);
if (!url || badRecording || !times.length || times.some((t) => !Number.isFinite(t) || t < 0) || !(width > 0 && height > 0)) {
  console.error("usage: capture.mjs --url <page> (--times t1,t2 | --from s --to s --fps n [--quality 0.93]) [--out dir] [--width 1280 --height 720] [--timeout 240]");
  process.exit(1);
}
mkdirSync(out, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (promise, ms, what) =>
  Promise.race([promise, sleep(ms).then(() => Promise.reject(new Error(`${what} timed out after ${ms / 1000} s`)))]);

const profile = mkdtempSync(join(tmpdir(), "mv-capture-"));
let proc = null;
let ws = null;
const cleanup = () => {
  try { ws?.close(); } catch {}
  try { proc?.kill(); } catch {}
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
};
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { cleanup(); process.exit(130); });

async function main() {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  proc = spawn(chrome, [
    ...(proxy ? [`--proxy-server=${proxy}`, "--proxy-bypass-list=localhost;127.0.0.1;[::1]"] : []),
    "--headless=new", "--no-sandbox", "--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist",
    "--hide-scrollbars", "--mute-audio", "--autoplay-policy=no-user-gesture-required",
    "--user-agent=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, `--window-size=${width},${height}`, "about:blank",
  ], { stdio: "ignore" });
  const exited = new Promise((_, reject) => proc.once("exit", (code) => reject(new Error(`chrome exited (${code})`))));
  exited.catch(() => {});

  let socketUrl = null;
  for (let i = 0; i < 50 && !socketUrl; i++) {
    try {
      const list = await withTimeout(fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()), 2000, "devtools list");
      socketUrl = list.find((t) => t.type === "page")?.webSocketDebuggerUrl ?? null;
    } catch {}
    if (!socketUrl) await sleep(200);
  }
  if (!socketUrl) throw new Error(`chrome didn't start (is port ${port} taken by an old instance?)`);

  ws = new WebSocket(socketUrl);
  await withTimeout(new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error("devtools socket failed")); }), 10000, "devtools socket");
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    // the page's errors and warnings, for a capture that comes out wrong
    if (m.method === "Runtime.exceptionThrown") console.warn("page exception:", m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === "Runtime.consoleAPICalled" && (m.params.type === "error" || m.params.type === "warning"))
      console.warn(`page ${m.params.type}:`, m.params.args.map((x) => x.value ?? x.description ?? "").join(" ").slice(0, 400));
    const p = m.id && pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message));
    else p.resolve(m.result);
  };
  ws.onclose = () => { for (const p of pending.values()) p.reject(new Error("devtools socket closed")); pending.clear(); };
  const send = (method, params = {}, ms = 60000) =>
    withTimeout(Promise.race([exited, new Promise((resolve, reject) => {
      const n = ++id;
      pending.set(n, { resolve, reject });
      ws.send(JSON.stringify({ id: n, method, params }));
    })]), ms, method);
  const evaluate = async (expression, ms) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, ms);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url });

  // MvStage's own load report: ready with no step still active (the stage and props may come in after the dancers)
  const deadline = Date.now() + loadTimeout;
  for (;;) {
    const state = await evaluate(`(() => {
      const s = window.__mvStage, r = s && s.lastReport;
      return JSON.stringify({ dev: !!s, phase: r ? r.phase : null, busy: r ? r.rows.some((x) => x.state === "active") : true, error: r ? r.error : null });
    })()`, 10000).then(JSON.parse).catch(() => ({ dev: false, phase: null, busy: true }));
    if (state.phase === "failed") throw new Error(`the MV failed to load: ${state.error}`);
    if (state.phase === "ready" && !state.busy) break;
    if (Date.now() > deadline) {
      throw new Error(state.dev
        ? `timed out waiting for the MV to load (${JSON.stringify(state)})`
        : "no window.__mvStage: capture needs the dev server (npm run dev), not a production build");
    }
    await sleep(1000);
  }
  // the stage or props given up on for holding the song still come in when ready: wait for them
  const late = JSON.parse(await evaluate(`JSON.stringify(window.__mvStage.lastReport.rows.filter((x) => x.state === "skipped").map((x) => x.key))`, 10000));
  for (const key of late) {
    const field = key === "stage" ? "env" : key === "props" ? "items" : null;
    if (!field) continue;
    while (!(await evaluate(`!!window.__mvStage.${field}`, 10000))) {
      if (Date.now() > deadline) {
        console.warn(`warning: the ${key} didn't load in time; frames without it`);
        break;
      }
      await sleep(1000);
    }
  }
  await sleep(1500);
  console.log("renderer:", await evaluate(`(() => { const g = window.__mvStage.renderer.getContext(); const x = g.getExtension("WEBGL_debug_renderer_info"); return x ? g.getParameter(x.UNMASKED_RENDERER_WEBGL) : "?"; })()`));
  // the capture size, once (setSize reallocates the drawing buffer even when the size is unchanged)
  // pause rAF + App's clock loop so nothing resets stage.time (or cloth physics) between captured frames
  await evaluate(`(() => { const s = window.__mvStage, r = s.renderer; s.capturing = true; r.setPixelRatio(1); r.setSize(${width}, ${height}, false); })()`, 10000);
  if (recording) {
    // Pre-roll 0.5 s of simulation before --from so cloth settles smoothly on frame 0
    const preStart = Math.max(0, from - 0.5);
    const preSteps = Math.max(1, Math.round((from - preStart) * fps));
    await evaluate(`(() => {
      const s = window.__mvStage;
      for (let i = 0; i < ${preSteps}; i++) {
        s.update(${preStart} + i / ${fps});
        s.frame();
      }
    })()`, 60000);
  }
  const started = Date.now();
  for (const [n, t] of times.entries()) {
    const dataUrl = await evaluate(`(() => {
      const s = window.__mvStage, r = s.renderer;
      if (s.lent) throw new Error("the renderer is lent to the costume picker: close it");
      if (r.domElement.width !== ${width} || r.domElement.height !== ${height}) { r.setPixelRatio(1); r.setSize(${width}, ${height}, false); }
      s.camera.aspect = ${width} / ${height}; s.camera.updateProjectionMatrix();
      s.update(${t}); s.frame(); s.frame();
      return r.domElement.toDataURL(${recording ? `"image/jpeg", ${quality}` : `"image/png"`});
    })()`, 60000);
    const file = join(out, recording ? `frame_${String(n).padStart(5, "0")}.jpg` : `${t}.png`);
    writeFileSync(file, Buffer.from(dataUrl.split(",")[1], "base64"));
    if (!recording) console.log(file);
    else if (n % 300 === 0 || n === times.length - 1)
      console.log(`frame ${n + 1} / ${times.length} (t ${t.toFixed(2)} s, ${((Date.now() - started) / 1000).toFixed(0)} s)`);
  }
}

main().then(
  () => { cleanup(); process.exit(0); },
  (e) => { console.error(String(e.message ?? e)); cleanup(); process.exit(1); },
);
