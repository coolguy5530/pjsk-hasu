/**
 * The three.js scene: one Hasu performer per dance position, each copying the pose of an invisible PJSK
 * reference rig that the MV's clips drive (transfer.ts), faces from the face clips (faceTransfer.ts), and
 * the MV camera (mvCamera.ts) or a free orbit camera. The page's audio element is the clock: update(t)
 * takes the song time (t = 0 at the start of the audio file, which leads in with fillerSec of filler).
 *
 * Renderer settings follow hasu-web-reader's choreo viewer (LiveStage): stencil on (the toon materials
 * use it), sRGB output, the toon shaders' globals from useLiveLighting().
 */
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { useLiveLighting } from "../vendor/hasu/live/memberToon";
import { loadMvEnvironment, setToonLightDirection, type MvEnvironment } from "./stage/MvEnvironment";
import { loadMvPost, type MvPost } from "./stage/MvPost";
import { loadSubCamera, type SubCamera } from "./stage/subCamera";
import { loadMusicItems, type MusicItems } from "./stage/MusicItems";
import { loadMvEffects, type MvEffects } from "./stage/MvEffects";
import type { BodyClip, CameraClip, FaceClip, MvSong, MvTimeline, ScheduleEntry } from "./format";
import type { MvSource } from "./source";
import { activeEntry, clipTimeOf, variantFor } from "./schedule";
import { loadReferenceRig, type ReferenceRig } from "./referenceRig";
import { createPoseTransfer, type PoseTransfer } from "./transfer";
import { clonePerformer, loadHasuPerformer, type HasuPerformer } from "./hasuPerformer";
import { loadPjskPerformer, PJSK_ORIGINAL, type PjskAssembly, type PjskPerformer } from "./pjskPerformer";
import { FaceDriver } from "./faceTransfer";
import { sampleMvCamera } from "./mvCamera";
import { warmUp } from "./warmup";
import { clipTime } from "./stage/tracks";
import type { LiveStage, PreviewModel } from "../vendor/hasu/live/LiveStage";

export type CameraMode = "mv" | "free";

/** inserts' slot numbers start here (the UI's positions are the mains' 1..n) */
const INSERT_BASE = 1000;
const INSERT_BINDING = /^Character(\d+)_insert$/;
const ORIGIN = new THREE.Vector3();
/**
 * The MV camera's clip planes, the game's main camera's (camera-render.json's `main` rig: 0.1 / 500 in every MV
 * checked). The screen-space MeshFlare glows sit 0.1 m past the near plane at a fixed size, so their size on screen
 * follows it. The free camera gets closer (FREE_NEAR).
 */
const MV_NEAR = 0.1;
const MV_FAR = 500;
const FREE_NEAR = 0.05;
/** the sub camera's target (cameraInfo subCameraCustomWidth / Height) and clear colour (Cleista's SUB_BACKGROUND) */
const SUB_FEED_SIZE = [1280, 768] as const;
const SUB_BACKGROUND = new THREE.Color().setRGB(0.729411780834198, 0.8666666746139526, 1, THREE.LinearSRGBColorSpace);

/** A reference body for positions whose own is a male one (Hasu members take the female clip variants). */
const FALLBACK_BODY = "/export-3d/parts/body/01/0001/ladies_m";

interface Slot {
  /** dance position (1-based); inserts get INSERT_BASE + their roster index */
  position: number;
  /** roster index in the MV data (the props' formation slot) */
  formation: number;
  /** her n in the light tracks' Character<n>AmbientLight (her binding's Character<n>, an insert's main's) */
  lightIndex: number;
  /** her roster binding (Character<n>, Character<n>_insert) */
  binding: string;
  /** an insert: the main position whose dancer it copies (her costume, her height); null for a main */
  parent: number | null;
  /**
   * when she's on stage (her CharacterOverrideTrack clips), null = throughout; each clip's characterPosition (glTF
   * axes) moves her whole rig there (an insert dancing on another set)
   */
  presence: { start: number; end: number; offset: THREE.Vector3 }[] | null;
  heightM: number;
  body: ScheduleEntry[];
  face: ScheduleEntry[];
  bodyBase: string;
  ref: ReferenceRig | null;
  /** the parts the MV dresses its own dancer in (null: the roster names none) */
  assembly: PjskAssembly | null;
  /**
   * a male position's rig and clip variant, fixed at load: his own body and the male clips (true: cast PJSK_ORIGINAL
   * at load) or a female body and clips for a member (false); null for a female position (the same either way)
   */
  ownRig: boolean | null;
  performer: HasuPerformer | null;
  /** the MV's own PJSK dancer (cast PJSK_ORIGINAL), in place of a member */
  pjsk: PjskPerformer | null;
  transfer: PoseTransfer | null;
  faceDriver: FaceDriver | null;
  /** the costume being loaded or shown */
  costume: string | null;
  /** the dress() in flight (an insert waits for its parent's, to clone her model) */
  dressing?: Promise<void>;
  token: number;
}

/** The loading panel's rows (pjsk.cleista.cc's player shows the same steps). */
export type LoadRowKey = "data" | "dancers" | "stage" | "props" | "gpu";
export interface LoadRow {
  key: LoadRowKey;
  state: "waiting" | "active" | "done" | "none" | "skipped" | "failed";
  done?: number;
  total?: number;
  bytes?: number;
  bytesTotal?: number;
}
export interface LoadReport {
  phase: "loading" | "ready" | "failed";
  rows: LoadRow[];
  /** the step that has made no progress for STALL_NOTICE_MS (null: all moving) */
  stalled: LoadRowKey | null;
  error?: string;
}

/** no progress for this long: the panel says which step is stuck */
const STALL_NOTICE_MS = 20_000;
/** an optional part (stage, props) stuck this long stops holding the song; it comes in when it's ready */
const OPTIONAL_STALL_MS = 20_000;

export class MvStage implements LiveStage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(30, 1, MV_NEAR, MV_FAR);
  private controls: OrbitControls;
  private resizeObserver: ResizeObserver;
  private song: MvSong | null = null;
  private timeline: MvTimeline | null = null;
  private slots: Slot[] = [];
  private bodyClips = new Map<string, BodyClip>();
  private faceClips = new Map<string, FaceClip>();
  private cameraClips = new Map<string, CameraClip>();
  private time = 0;
  /** the MV's stage (null: not loaded, none, or failed) */
  private env: MvEnvironment | null = null;
  /** the stage's post effects (glows, overlay, LUT), drawn with it */
  private post: MvPost | null = null;
  /** the performers' props */
  private items: MusicItems | null = null;
  /** the MV's effects (particles, effect meshes), shown with the stage */
  private effects: MvEffects | null = null;
  /** the latest load report (scripts/capture.mjs waits on it through the dev handle) */
  lastReport: LoadReport | null = null;
  /** the MV's sub camera and the frame it renders for the stage's sub-camera monitors */
  private sub: { cam: SubCamera; target: THREE.WebGLRenderTarget } | null = null;
  /** the last finished frame, for the monitors showing the main camera (imageType 0) */
  private mainFeed: THREE.FramebufferTexture | null = null;
  /** stage nodes effects are bound to, by binding and name */
  private effectParents = new Map<string, THREE.Object3D | null>();
  private envAbort: AbortController | null = null;
  /** Skip on the loading panel: stop holding the song for what's still loading */
  private skipLoad: (() => void) | null = null;
  /** textures uploaded / to upload by the warm-ups in flight (the panel's GPU row) */
  private gpu = { done: 0, total: 0 };
  private plainFloor: THREE.Object3D[] = [];
  /** show the MV's stage (and take its character light) when it has one */
  showStage = true;
  /** secondary hair, ribbon, and skirt physics (vendored engine/cloth.ts) */
  cloth = true;
  /** set by scripts/capture.mjs so App's rAF loop stands aside during manual capture */
  capturing = false;
  onStageChange: (state: "loading" | "ready" | "none" | "error") => void = () => {};
  private disposed = false;
  /** The costume picker's preview has the renderer (lendRenderer): the stage doesn't draw. */
  private lent = false;
  readonly lowMemory = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;
  cameraMode: CameraMode = "mv";
  /** called when a costume finishes loading or fails (the UI shows it) */
  onSlotChange: (position: number, state: "loading" | "ready" | "error", message?: string) => void = () => {};

  constructor(private container: HTMLElement, private source: MvSource) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, stencil: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    useLiveLighting();
    container.appendChild(this.renderer.domElement);
    this.renderer.domElement.style.display = "block";

    this.scene.background = new THREE.Color("#0d0f17");
    this.scene.add(new THREE.HemisphereLight("#ffffff", "#2a2f3d", 1.4));
    const floor = new THREE.Mesh(new THREE.CircleGeometry(12, 64), new THREE.MeshBasicMaterial({ color: "#1b2030" }));
    floor.rotation.x = -Math.PI / 2;
    this.scene.add(floor);
    this.plainFloor.push(floor);
    const grid = new THREE.GridHelper(24, 24, "#3a4258", "#262c3c");
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = 0.5;
    this.scene.add(grid);
    this.plainFloor.push(grid);

    this.camera.position.set(0, 1.4, 7);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 1.0, 0);
    this.controls.enableDamping = true;
    this.controls.enabled = false;

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
    if (import.meta.env.DEV) (window as unknown as { __mvStage?: MvStage }).__mvStage = this; // devtools
  }

  private resize() {
    if (this.lent) return;
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /**
   * Lend the renderer, canvas and all, to the costume picker's preview (the vendored costumePreview.ts), as
   * hasu-web-reader's LiveStage does: one WebGL context, so a costume is never uploaded twice.
   */
  lendRenderer(container: HTMLElement): { renderer: THREE.WebGLRenderer; release: () => void } {
    this.lent = true;
    // the preview poses under the venue's base light (LiveStage.lendRenderer); the MV's comes back on release
    useLiveLighting();
    const canvas = this.renderer.domElement;
    container.appendChild(canvas);
    return {
      renderer: this.renderer,
      release: () => {
        if (!this.lent) return;
        this.lent = false;
        if (this.disposed) return;
        this.container.appendChild(canvas);
        this.renderer.setScissorTest(false);
        this.renderer.autoClear = true;
        this.resize();
      },
    };
  }

  /** A costume for the preview, outside the stage's scene. */
  async previewModel(key: string): Promise<PreviewModel | null> {
    const p = await loadHasuPerformer(key);
    if (this.disposed) {
      p.dispose();
      return null;
    }
    return {
      model: p.model, face: p.faceJson, copyFaceBones: p.copyFaceBones, faceCostume: key, cutouts: p.cutouts,
      subBones: p.subBones, free: () => p.dispose(),
    };
  }

  setCameraMode(mode: CameraMode) {
    this.cameraMode = mode;
    this.camera.near = mode === "free" ? FREE_NEAR : MV_NEAR;
    this.camera.updateProjectionMatrix();
    this.controls.enabled = mode === "free";
    if (mode === "free") {
      // orbit from where the MV camera was, around the formation's centre
      const c = this.formationCentre();
      this.controls.target.copy(c);
      this.controls.update();
    }
  }

  private formationCentre(): THREE.Vector3 {
    const c = new THREE.Vector3();
    let n = 0;
    for (const s of this.slots) {
      if (!this.modelOf(s)?.visible) continue; // inserts off stage stay where their last clip put them
      const hips = s.pjsk ? s.pjsk.hips : s.performer?.model.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(`${s.performer.prefix}Hips`));
      if (!hips) continue;
      c.add(hips.getWorldPosition(new THREE.Vector3()));
      n++;
    }
    return n ? c.divideScalar(n) : new THREE.Vector3(0, 1, 0);
  }

  /**
   * Load a song and hold it until it can play without stopping, the way pjsk.cleista.cc's player does: the MV
   * data (clips, camera, reference rigs), then the dancers (each costume loaded and put on the GPU before it's
   * shown), with the stage and props alongside; each step reports to the loading panel. A step without progress
   * for STALL_NOTICE_MS is named as stalled; the stage or props stuck for OPTIONAL_STALL_MS stop holding the
   * song (they come in when ready). skip() stops holding for whatever is still loading. Resolves when the song
   * can play (or false if a newer load replaced it).
   */
  async load(song: MvSong, cast: Map<number, string>, report: (r: LoadReport) => void): Promise<boolean> {
    this.clearSlots();
    this.song = song;
    const current = () => this.song === song && !this.disposed;
    const rows = new Map<LoadRowKey, LoadRow>(
      (["data", "dancers", "stage", "props", "gpu"] as LoadRowKey[]).map((key) => [key, { key, state: "waiting" }]),
    );
    const moved = new Map<LoadRowKey, number>();
    const touch = (key: LoadRowKey) => moved.set(key, performance.now());
    const row = (key: LoadRowKey, patch: Partial<LoadRow>) => {
      Object.assign(rows.get(key)!, patch);
      touch(key);
      send();
    };
    let stalled: LoadRowKey | null = null;
    let phase: LoadReport["phase"] = "loading";
    let error: string | undefined;
    const send = () => {
      if (!current()) return;
      this.lastReport = { phase, rows: [...rows.values()].map((r) => ({ ...r })), stalled, error };
      report(this.lastReport);
    };
    let skipped = false;
    const skip = new Promise<void>((resolve) => (this.skipLoad = () => ((skipped = true), resolve())));
    this.gpu = { done: 0, total: 0 };

    // the watchdog: which active step has gone quiet
    const started = performance.now();
    const optionalGiveUp = new Map<LoadRowKey, () => void>();
    const watch = setInterval(() => {
      if (!current() || phase !== "loading") return clearInterval(watch);
      const now = performance.now();
      const gpu = rows.get("gpu")!;
      // active while uploads are pending; done once caught up (more costumes may still add to it)
      if (this.gpu.total) Object.assign(gpu, { state: this.gpu.done < this.gpu.total ? "active" : "done", done: this.gpu.done, total: this.gpu.total });
      let quiet: LoadRowKey | null = null;
      for (const r of rows.values()) {
        if (r.state !== "active") continue;
        const idle = now - (moved.get(r.key) ?? started);
        if ((r.key === "stage" || r.key === "props") && idle > OPTIONAL_STALL_MS) {
          r.state = "skipped";
          optionalGiveUp.get(r.key)?.();
        } else if (idle > STALL_NOTICE_MS) quiet ??= r.key;
      }
      stalled = quiet;
      send();
    }, 500);

    try {
      row("data", { state: "active" });
      const [timeline, content] = await Promise.all([this.source.timeline(song), this.source.characterContent(song)]);
      if (!current()) return false;
      this.timeline = timeline;
      // the inserts' clips live in character-content (character-clips/…)
      for (const [name, c] of Object.entries(content.clips ?? {})) timeline.clips[name] ??= { ...c, frames: 0, bytes: c.bytes ?? 0 };
      const female = content.roster.find((r) => r.gender === "female" && r.authoredAssembly?.bodyUrl)?.authoredAssembly?.bodyUrl;
      // on stage while a CharacterOverrideTrack clip of hers plays (none: throughout)
      const presenceOf = (formation: number) => {
        const clips = (content.tracks ?? [])
          .filter((tr) => tr.class === "CharacterOverrideTrack" && !tr.muted && tr.formationId === formation)
          .flatMap((tr) => tr.clips);
        const at = (p?: { x: number; y: number; z: number }) => new THREE.Vector3(-(p?.x ?? 0), p?.y ?? 0, p?.z ?? 0);
        return clips.length ? clips.map((c) => ({ start: c.start, end: c.start + c.duration, offset: at(c.characterPosition) })) : null;
      };
      // a member dances a female body's clip; the MV's own dancer (cast at load) keeps hers, male ones included
      type Roster = (typeof content.roster)[number];
      const own = (r?: Roster, position?: number) => !!r && cast.get(position ?? -1) === PJSK_ORIGINAL;
      const bodyBase = (r?: Roster, position?: number) =>
        this.source.referenceBodyUrl((r?.gender === "female" || own(r, position) ? r?.authoredAssembly?.bodyUrl : undefined) ?? female ?? FALLBACK_BODY);
      const assemblyOf = (r?: Roster): PjskAssembly | null =>
        r?.authoredAssembly?.bodyUrl && r.authoredAssembly.faceUrl
          ? {
              bodyUrl: this.source.referenceBodyUrl(r.authoredAssembly.bodyUrl),
              faceUrl: this.source.referenceBodyUrl(r.authoredAssembly.faceUrl),
              heel: r.sourceInfo?.isHeelOffset === 1,
            }
          : null;
      this.slots = song.dancers.map((d, i) => {
        const p = timeline.positions.find((x) => x.position === d.position);
        const roster = content.roster.find((r) => !r.isInsert && r.position === d.position);
        const gender = own(roster, d.position) && roster?.gender === "male" ? "male" : "female";
        return {
          position: d.position,
          formation: roster?.sourceIndex ?? i,
          binding: roster?.binding ?? `Character${i}`,
          lightIndex: Number(/^Character(\d+)$/.exec(roster?.binding ?? "")?.[1] ?? roster?.sourceIndex ?? i),
          parent: null,
          presence: presenceOf(roster?.sourceIndex ?? i),
          heightM: d.heightM,
          body: variantFor(p?.body, gender) ?? [],
          face: variantFor(p?.face, gender) ?? [],
          bodyBase: bodyBase(roster, d.position),
          assembly: assemblyOf(roster),
          ownRig: roster?.gender === "male" ? own(roster, d.position) : null,
          ref: null, performer: null, pjsk: null, transfer: null, faceDriver: null, costume: null, token: 0,
        };
      });
      // inserts: copies of a main dancer (same character; Character<n>_insert names which main when two match)
      const mains = [...this.slots];
      for (const r of content.roster) {
        if (!r.isInsert) continue;
        const same = mains.filter((m) => song.dancers.find((d) => d.position === m.position)?.characterId === r.characterId);
        const n = Number(INSERT_BINDING.exec(r.binding)?.[1]);
        const parent = same.length > 1 && same.includes(mains[n]) ? mains[n] : same[0];
        if (!parent) continue;
        // an insert dances like her parent: the male variant with the MV's own male dancer
        const gender = own(r, parent.position) && r.gender === "male" ? "male" : "female";
        this.slots.push({
          position: INSERT_BASE + r.sourceIndex,
          formation: r.sourceIndex,
          binding: r.binding,
          lightIndex: Number.isFinite(n) ? n : parent.lightIndex,
          parent: parent.position,
          presence: presenceOf(r.sourceIndex),
          heightM: parent.heightM,
          body: variantFor(r.body, gender) ?? [],
          face: variantFor(r.face, gender) ?? [],
          bodyBase: bodyBase(r, parent.position),
          assembly: assemblyOf(r),
          ownRig: r.gender === "male" ? own(r, parent.position) : null,
          ref: null, performer: null, pjsk: null, transfer: null, faceDriver: null, costume: null, token: 0,
        });
      }

      // the stage and props alongside (optional: a song plays without them)
      const optional = (key: LoadRowKey, load: Promise<"done" | "none" | "failed">) =>
        Promise.race([
          load.then((state) => {
            if (rows.get(key)!.state === "active") row(key, { state });
          }),
          new Promise<void>((resolve) => optionalGiveUp.set(key, resolve)),
        ]);
      row("stage", { state: "active" });
      row("props", { state: "active" });
      const stageDone = optional("stage", this.loadEnvironment(song, () => touch("stage")));
      const propsDone = optional("props", this.loadProps(song, () => touch("props")));

      // MV data: every clip the schedules use, the camera, the reference rigs
      const jobs: { label: string; run: () => Promise<void> }[] = [];
      const bodyNames = new Set(this.slots.flatMap((s) => s.body.map((e) => e.clip)));
      const faceNames = new Set(this.slots.flatMap((s) => s.face.map((e) => e.clip)));
      const cameraNames = new Set(timeline.camera.main.map((e) => e.clip));
      for (const c of bodyNames) jobs.push({ label: c, run: async () => void this.bodyClips.set(c, await this.source.bodyClip(song, timeline, c)) });
      for (const c of faceNames) jobs.push({ label: c, run: async () => void this.faceClips.set(c, await this.source.faceClip(song, timeline, c)) });
      for (const c of cameraNames) jobs.push({ label: c, run: async () => void this.cameraClips.set(c, await this.source.cameraClip(song, timeline, c)) });
      for (const s of this.slots) jobs.push({ label: `rig ${s.position}`, run: async () => void (s.ref = await loadReferenceRig(s.bodyBase)) });
      const bytesTotal = [...bodyNames, ...faceNames, ...cameraNames].reduce((n, c) => n + (timeline.clips[c]?.bytes ?? 0), 0);
      let bytes = 0;
      let done = 0;
      row("data", { done, total: jobs.length, bytes, bytesTotal: bytesTotal || undefined });
      this.source.onBytes = (n) => {
        bytes += n;
        rows.get("data")!.bytes = bytes;
        touch("data");
      };
      // a few at a time (the body clips are ~8 MB of JSON each), each retried once
      const queue = [...jobs];
      const worker = async () => {
        for (let j = queue.shift(); j; j = queue.shift()) {
          try {
            await j.run().catch(() => j!.run());
          } catch (e) {
            throw new Error(`${j.label}: ${e}`);
          }
          if (!current()) return;
          row("data", { done: ++done });
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      this.source.onBytes = null;
      if (!current()) return false;
      row("data", { state: "done" });
      // scale-only layers (Position scale keys on a track of their own) aren't body motion
      for (const s of this.slots) s.body = s.body.filter((e) => [...(this.bodyClips.get(e.clip)?.bones.values() ?? [])].some((b) => b.rot));

      // the dancers, each on the GPU before she's shown
      const wears = (s: Slot) => cast.get(s.parent ?? s.position) ?? null;
      const dressed = this.slots.filter(wears);
      let ready = 0;
      row("dancers", { state: dressed.length ? "active" : "none", done: 0, total: dressed.length });
      const dancers = Promise.all(
        this.slots.map((s) =>
          this.dress(s, wears(s), () => touch("dancers")).then(() => {
            if (wears(s) && current()) row("dancers", { done: ++ready });
          }),
        ),
      ).then(() => current() && row("dancers", { state: "done" }));

      // hold the song until everything's in (or Skip)
      await Promise.race([Promise.all([dancers, stageDone, propsDone]), skip]);
      if (!current()) return false;
      const gpu = rows.get("gpu")!;
      Object.assign(gpu, { state: skipped && this.gpu.done < this.gpu.total ? "skipped" : "done", done: this.gpu.done, total: this.gpu.total });
      for (const r of rows.values()) if (r.state === "active" || r.state === "waiting") r.state = skipped ? "skipped" : r.state;
      phase = "ready";
      send();
      return true;
    } catch (e) {
      if (!current()) return false;
      phase = "failed";
      error = String(e);
      send();
      throw e;
    } finally {
      clearInterval(watch);
      this.source.onBytes = null;
      if (this.song === song) this.skipLoad = null;
    }
  }

  /** Stop holding the song for what's still loading (the loading panel's Skip). */
  skip() {
    this.skipLoad?.();
  }

  /** Put a model on the GPU (counted on the panel's GPU row) before it goes into the scene. */
  private async warm(root: THREE.Object3D, stop: () => boolean, onProgress?: () => void) {
    let counted = 0;
    let total = 0;
    await warmUp(this.renderer, root, this.camera, this.scene, {
      stop,
      onProgress: (p) => {
        this.gpu.total += p.texturesTotal - total;
        this.gpu.done += p.texturesDone - counted;
        total = p.texturesTotal;
        counted = p.texturesDone;
        onProgress?.();
      },
    });
  }

  /** The MV's stage (a song without one keeps the plain floor), warmed before it's shown. */
  private async loadEnvironment(song: MvSong, onProgress: () => void): Promise<"done" | "none" | "failed"> {
    this.envAbort = new AbortController();
    const signal = this.envAbort.signal;
    this.onStageChange("loading");
    try {
      const base = this.source.stageBase(song);
      // each counts as progress when it arrives (the watchdog's "quiet")
      const arrived = <T,>(p: Promise<T>) => p.finally(onProgress);
      const [env, post, effects] = await Promise.all([
        arrived(loadMvEnvironment(base, signal)),
        arrived(loadMvPost(base, signal)).catch((e) => {
          if (!signal.aborted) console.warn("[mv] post effects:", e);
          return null;
        }),
        arrived(loadMvEffects(this.source.effectsBase(song), signal)).catch((e) => {
          if (!signal.aborted) console.warn("[mv] effects:", e);
          return null;
        }),
      ]);
      if (this.song !== song || this.disposed || !env) post?.dispose();
      if (this.song !== song || this.disposed) {
        env?.dispose();
        effects?.dispose();
        return "failed";
      }
      if (effects) {
        await this.warm(effects.root, () => this.song !== song, onProgress);
        if (this.song !== song || this.disposed) effects.dispose();
        else {
          this.effects = effects;
          this.scene.add(effects.root);
        }
      }
      if (env) this.post = post;
      if (env?.hasSubMonitors) {
        const cam = await loadSubCamera(this.source.cameraBase(song), SUB_FEED_SIZE[0] / SUB_FEED_SIZE[1], signal).catch(() => null);
        if (cam && this.song === song && !this.disposed) {
          const target = new THREE.WebGLRenderTarget(SUB_FEED_SIZE[0], SUB_FEED_SIZE[1], { depthBuffer: true, colorSpace: THREE.NoColorSpace });
          this.sub = { cam, target };
          env.setSubFeed(target.texture);
        }
      }
      if (!env) {
        this.onStageChange("none");
        return "none";
      }
      env.update(this.time);
      await this.warm(env.root, () => this.song !== song, onProgress);
      if (env.heightFog) await this.warm(env.heightFog.object, () => this.song !== song, onProgress);
      for (const scene of env.lensFlares?.scenes ?? []) await this.warm(scene, () => this.song !== song, onProgress);
      if (this.song !== song || this.disposed) {
        env.dispose();
        return "failed";
      }
      this.env = env;
      this.scene.add(env.root);
      this.applyStageVisibility();
      this.onStageChange("ready");
      return "done";
    } catch (e) {
      if (!signal.aborted) {
        console.warn("[mv] stage:", e);
        this.onStageChange("error");
      }
      return "failed";
    }
  }

  /** The performers' props, warmed before they're shown. */
  private async loadProps(song: MvSong, onProgress: () => void): Promise<"done" | "none" | "failed"> {
    const signal = this.envAbort?.signal;
    try {
      const items = await loadMusicItems(this.source.itemsBase(song), signal);
      onProgress();
      if (this.song !== song || this.disposed) {
        items?.dispose();
        return "failed";
      }
      if (!items) return "none";
      await this.warm(items.root, () => this.song !== song, onProgress);
      if (this.song !== song || this.disposed) {
        items.dispose();
        return "failed";
      }
      this.items = items;
      this.scene.add(items.root);
      return "done";
    } catch (e) {
      if (!signal?.aborted) console.warn("[mv] props:", e);
      return "failed";
    }
  }

  setShowStage(show: boolean) {
    this.showStage = show;
    this.applyStageVisibility();
  }

  private applyStageVisibility() {
    const on = this.showStage && !!this.env;
    if (this.env) this.env.root.visible = on;
    for (const o of this.plainFloor) o.visible = !on;
    this.scene.background = new THREE.Color(on ? "#000000" : "#0d0f17");
    if (!on) useLiveLighting();
  }

  /**
   * Whether dressing `position` in `costume` needs the song loaded again: a male position switching between a member
   * (a female rig and clips) and the MV's own dancer (his rig, the male clips), whose clips weren't fetched.
   */
  needsReload(position: number, costume: string | null): boolean {
    if (!costume) return false;
    const own = costume === PJSK_ORIGINAL;
    return this.slots.some((s) => (s.position === position || s.parent === position) && s.ownRig !== null && s.ownRig !== own);
  }

  /** Whether the MV names parts for the dancer at `position` (the picker's Original tile). */
  hasOriginal(position: number): boolean {
    return !!this.slots.find((s) => s.position === position)?.assembly;
  }

  /**
   * Dress a position in a costume (null = empty). The new costume is loaded and put on the GPU while the old one
   * keeps dancing (pjsk.cleista.cc's swap hold), then they swap. Resolves when it's on (or failed / replaced).
   */
  async setCostume(position: number, costume: string | null) {
    // her inserts (copies of her in some shots) wear the same
    await Promise.all(this.slots.filter((x) => x.position === position || x.parent === position).map((x) => this.dress(x, costume)));
  }

  private dress(s: Slot, costume: string | null, onProgress?: () => void): Promise<void> {
    if (s.costume === costume) return s.dressing ?? Promise.resolve();
    s.dressing = this.dressNow(s, costume, onProgress);
    return s.dressing;
  }

  /**
   * An insert wearing her parent's costume is a clone of the parent's model (the game's insert CharacterModels
   * share their prefabs' meshes and textures; see hasuPerformer.ts), made once the parent's has loaded.
   */
  private async loadFor(s: Slot, costume: string): Promise<HasuPerformer> {
    const parent = s.parent !== null ? this.slots.find((x) => x.position === s.parent) : undefined;
    if (parent) {
      await parent.dressing?.catch(() => {});
      if (parent.performer?.costume === costume) return clonePerformer(parent.performer);
    }
    return loadHasuPerformer(costume);
  }

  private async dressNow(s: Slot, costume: string | null, onProgress?: () => void) {
    const position = s.position;
    s.costume = costume;
    const token = ++s.token;
    if (!costume) {
      this.dropPerformer(s);
      return;
    }
    if (s.parent === null) this.onSlotChange(position, "loading");
    if (costume === PJSK_ORIGINAL) return this.dressOriginal(s, token, onProgress);
    try {
      const performer = await this.loadFor(s, costume);
      onProgress?.();
      if (token !== s.token || this.disposed || !s.ref) {
        performer.dispose();
        return;
      }
      // the rig must be at rest when the transfer measures it (its root at the origin too: see createPoseTransfer)
      s.ref.root.position.set(0, 0, 0);
      const rest = s.ref.rest;
      for (const [n, r] of rest) {
        n.position.copy(r.p);
        n.quaternion.copy(r.q);
        n.scale.copy(r.s);
      }
      const transfer = createPoseTransfer(s.ref, performer.model, performer.prefix, s.heightM);
      if (transfer.missing.length) console.warn(`[mv] ${costume}: no PJSK counterpart for`, transfer.missing);
      await this.warm(performer.model, () => token !== s.token, onProgress);
      if (token !== s.token || this.disposed) {
        performer.dispose();
        return;
      }
      this.dropPerformer(s);
      s.performer = performer;
      s.transfer = transfer;
      s.faceDriver = new FaceDriver(performer);
      this.scene.add(performer.model);
      if (s.parent === null) this.onSlotChange(position, "ready");
    } catch (e) {
      if (token !== s.token) return;
      console.warn(`[mv] ${costume}:`, e);
      if (s.parent === null) this.onSlotChange(position, "error", String(e));
    }
  }

  /** The MV's own dancer in her authored parts (pjskPerformer.ts), posed straight from her reference rig. */
  private async dressOriginal(s: Slot, token: number, onProgress?: () => void) {
    try {
      if (!s.assembly) throw new Error("the MV names no parts for this dancer");
      const pjsk = await loadPjskPerformer(s.assembly);
      onProgress?.();
      if (token !== s.token || this.disposed || !s.ref) {
        pjsk.dispose();
        return;
      }
      await this.warm(pjsk.model, () => token !== s.token, onProgress);
      if (token !== s.token || this.disposed) {
        pjsk.dispose();
        return;
      }
      this.dropPerformer(s);
      s.pjsk = pjsk;
      this.scene.add(pjsk.model);
      if (s.parent === null) this.onSlotChange(s.position, "ready");
    } catch (e) {
      if (token !== s.token) return;
      console.warn(`[mv] PJSK dancer ${s.position}:`, e);
      if (s.parent === null) this.onSlotChange(s.position, "error", String(e));
    }
  }

  /** whoever dances a slot: her model (a member's or the MV's own dancer's) */
  private modelOf(s: Slot): THREE.Object3D | null {
    return s.performer?.model ?? s.pjsk?.model ?? null;
  }

  private dropPerformer(s: Slot) {
    if (s.pjsk) {
      s.pjsk.dispose();
      s.pjsk = null;
    }
    if (!s.performer) return;
    this.scene.remove(s.performer.model);
    s.performer.dispose();
    s.performer = null;
    s.transfer = null;
    s.faceDriver = null;
  }

  private clearSlots() {
    for (const s of this.slots) {
      s.token++;
      this.dropPerformer(s);
    }
    this.slots = [];
    this.bodyClips.clear();
    this.faceClips.clear();
    this.cameraClips.clear();
    this.timeline = null;
    this.envAbort?.abort();
    this.env?.dispose();
    this.env = null;
    this.post?.dispose();
    this.post = null;
    this.sub?.target.dispose();
    this.sub = null;
    this.mainFeed?.dispose();
    this.mainFeed = null;
    this.items?.dispose();
    this.items = null;
    this.effects?.dispose();
    this.effects = null;
    this.effectParents.clear();
    this.applyStageVisibility();
  }

  /**
   * An effect's parent: a dancer's bone on her reference rig (Character<n> by roster index, Character<n>_insert the
   * insert of that binding) or a stage node.
   */
  private effectParent(binding: string, name: string): THREE.Object3D | null {
    const character = /^Character(\d+)(_insert)?(?:_|$)/.exec(binding);
    if (character) {
      const s = character[2]
        ? this.slots.find((x) => x.parent !== null && x.binding === `Character${character[1]}_insert`)
        : this.slots.find((x) => x.parent === null && x.formation === Number(character[1]));
      if (!s?.ref || !(s.performer ?? s.pjsk)?.model.visible) return null;
      return name ? s.ref.root.getObjectByName(name) ?? null : s.ref.root;
    }
    const env = this.env;
    if (!env) return null;
    const key = `${binding}|${name}`;
    if (!this.effectParents.has(key)) {
      let found: THREE.Object3D | null = null;
      const sanitized = THREE.PropertyBinding.sanitizeNodeName(name);
      env.root.traverse((o) => {
        if (!found && String(o.userData.stageId ?? "").startsWith(`${binding}:`) && (o.userData.name === name || o.name === sanitized)) found = o;
      });
      this.effectParents.set(key, found);
    }
    return this.effectParents.get(key) ?? null;
  }

  /** An insert's body clip in charge at t: one spanning t, else the latest still holding (undefined: off stage). */
  private insertEntry(sched: ScheduleEntry[], t: number): ScheduleEntry | null {
    let held: ScheduleEntry | null = null;
    for (const e of sched) {
      if (t >= e.start && t <= e.start + e.duration) return e;
      if (clipTime(e, t) !== undefined && (!held || e.start > held.start)) held = e;
    }
    return held;
  }

  /** Song time to show (seconds from the start of the audio file). */
  update(t: number) {
    this.time = t;
  }

  /** Draw one frame at the time last set by update(). Driven by App's rAF loop (or capture.mjs). */
  frame() {
    if (this.lent) return;
    const t = this.time;
    for (const s of this.slots) {
      const model = this.modelOf(s);
      if (!model || !s.ref || (s.performer && !s.transfer)) continue;
      // on stage while one of her override clips plays (inserts without any: while one of their clips has a say)
      const clip = s.presence?.find((c) => t >= c.start && t < c.end);
      const be = s.presence && !clip ? null : s.parent === null ? activeEntry(s.body, t) : this.insertEntry(s.body, t);
      model.visible = !!be;
      if (!be) {
        s.performer?.afterPose(undefined, false);
        continue;
      }
      const bc = this.bodyClips.get(be.clip);
      const fe = activeEntry(s.face, t);
      const fc = fe ? this.faceClips.get(fe.clip) : undefined;
      if (s.pjsk) {
        // the MV's own dancer: the rig's pose as it is (same body prefab), her own blendshapes
        if (bc) {
          s.ref.root.position.copy(clip?.offset ?? ORIGIN);
          s.ref.pose(bc, clipTimeOf(be, bc.duration, t), s.heightM);
          s.pjsk.pose(s.ref, bc, s.heightM);
        }
        s.pjsk.face(fc ?? null, fe && fc ? clipTimeOf(fe, fc.duration, t) : 0);
        continue;
      }
      if (!s.performer || !s.transfer) continue;
      if (bc) {
        // the override clip's characterPosition: the rig's root (the transfer works in its rest space, so her hips
        // and anything bound to her bones follow)
        s.ref.root.position.copy(clip?.offset ?? ORIGIN);
        s.ref.pose(bc, clipTimeOf(be, bc.duration, t), s.heightM);
        s.transfer.update();
      }
      s.faceDriver?.update(fc ?? null, fe && fc ? clipTimeOf(fe, fc.duration, t) : 0, t);
      s.performer.model.updateMatrixWorld(true);
    }
    let itemColliders: Map<number, import("../vendor/hasu/engine/cloth").ExternalCapsuleCollider[]> | null = null;
    if (this.items) {
      // props at the size they were authored for (the PJSK dancer's height), so they line up with the reference
      // rig; the held parts then move onto the member's hands (contact + arm IK), before sub-bones & cloth step
      // so helper twist bones follow the IK'd arm and ties/skirts collide with held guitars.
      // (the MV's own dancer has no contact: her props stay where the MV put them)
      for (const s of this.slots) this.items.setHeight(s.formation, (s.performer?.model.visible && s.transfer) || s.pjsk?.model.visible ? s.heightM : 0);
      itemColliders = this.items.update(t, (formation) => {
        const s = this.slots.find((x) => x.formation === formation);
        return s?.transfer && s.performer ? s.transfer.contact : null;
      });
    }
    for (const s of this.slots) {
      if (s.pjsk?.model.visible) s.pjsk.afterPose(t, this.cloth);
      if (!s.performer || !s.performer.model.visible) continue;
      s.performer.afterPose(t, this.cloth, itemColliders?.get(s.formation));
    }
    if (this.cameraMode === "mv" && this.timeline) {
      sampleMvCamera(this.camera, this.timeline.camera.main, this.cameraClips, t);
    } else {
      this.controls.update();
      delete this.camera.userData.focusM; // no depth of field off the MV camera
    }
    const env = this.env && this.showStage ? this.env : null;
    if (env) {
      const toLight = env.update(t, this.camera, this.cameraMode === "mv");
      if (toLight) setToonLightDirection(toLight);
    }
    // each member under her character light (neutral without the MV's stage)
    for (const s of this.slots) {
      const performer = s.performer ?? s.pjsk;
      if (!performer) continue;
      performer.setLight(env ? env.characterLight(s.lightIndex, t, s.parent !== null) : null);
      s.pjsk?.setFov(this.camera.fov);
    }
    if (this.effects) {
      this.effects.root.visible = this.showStage;
      if (this.showStage) this.effects.update(t, this.camera, (binding, name) => this.effectParent(binding, name));
    }
    if (env && this.sub) {
      env.cameraPass(true);
      this.renderSubFeed(t);
    }
    env?.cameraPass(false);
    if (this.post && this.env && this.showStage) this.post.render(this.renderer, this.scene, this.camera, t, this.effects ? [this.env.root, this.effects.root] : [this.env.root], this.env.decoration, this.env.heightFog, this.env.lensFlares);
    else this.renderer.render(this.scene, this.camera);
    env?.cameraPass(null);
    if (env?.wantsMainFeed) this.copyMainFeed(env);
  }

  /**
   * The finished frame copied for the monitors showing the main camera: they show it next frame (the game's shared
   * main-camera target; Cleista's feed is the previous frame's output too).
   */
  private copyMainFeed(env: MvEnvironment) {
    const size = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    if (!this.mainFeed || this.mainFeed.image.width !== size.x || this.mainFeed.image.height !== size.y) {
      this.mainFeed?.dispose();
      this.mainFeed = new THREE.FramebufferTexture(size.x, size.y);
      this.mainFeed.colorSpace = THREE.NoColorSpace;
      this.mainFeed.minFilter = this.mainFeed.magFilter = THREE.LinearFilter;
    }
    this.renderer.setRenderTarget(null);
    this.renderer.copyFramebufferToTexture(this.mainFeed);
    env.setMainFeed(this.mainFeed);
  }

  /** The sub camera's frame for the monitors that show it (cleared to the game's sub-camera background). */
  private renderSubFeed(t: number) {
    const { cam, target } = this.sub!;
    if (!cam.update(t)) return;
    const background = this.scene.background;
    const clear = this.renderer.getClearColor(new THREE.Color());
    const alpha = this.renderer.getClearAlpha();
    this.scene.background = null;
    this.renderer.setRenderTarget(target);
    this.renderer.setClearColor(SUB_BACKGROUND, 1);
    this.renderer.clear(true, true, true);
    this.renderer.render(this.scene, cam.camera);
    this.renderer.setRenderTarget(null);
    this.renderer.setClearColor(clear, alpha);
    this.scene.background = background;
  }

  dispose() {
    this.disposed = true;
    this.resizeObserver.disconnect();
    this.clearSlots();
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
