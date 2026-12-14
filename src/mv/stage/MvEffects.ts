/**
 * The MV's effects (`pjsk-3d-effects/1`: effects/effects.json + effects.glb + textures, from the song's
 * live_pv/timeline effect bundle): the prefabs the timeline's Live Effect tracks instantiate, i.e. Unity
 * Shuriken particle systems and animated meshes, played as pjsk.cleista.cc plays them (its mv-effects.js and
 * mv-effects-math.js, which recover the game's and libunity's behaviour).
 *
 * Timeline: each entry is a clip that puts its prefab under its binding while it plays (the stage root for the
 * Live Effect tracks, a stage node such as StageDecoration0/L_More_01, the MV camera's `mainCam`, a dancer's
 * bone) and restarts it: clip time = (t − start) · timeScale + clipIn, pre/post-extrapolated within their windows
 * (effectTime; tracks.ts' clipTime holds unscheduled clips forever, an effect clip ends). Muted clips don't play.
 * Clips of one prefab that never overlap share one instance. The prefab's nodes play its animation (position,
 * rotation, scale, GameObject active, renderer enabled, material `_Color` / `_MainTex_ST` channels).
 *
 * Particles are evaluated statelessly from the clip time, so the page can scrub: the simulation clock is
 * (clip time − start delay) · simulation speed, plus one loop when the system prewarms; every particle is a birth
 * (rate-over-time births at the integer crossings of the cumulative emission, burst events per loop) whose
 * per-particle randoms are a hash of (seed, birth id, property). The game's LiveEffectBehaviour resets every
 * system's seed (`seedPolicy` liveEffectReset: seed 0), so sibling systems with the same settings emit the same
 * particles (the rings and glows layered on one another). Motion is analytic, in the system's own (Unity) space:
 * shape point and direction × start speed, Velocity over Lifetime integrated over the normalised age, gravity;
 * Limit Velocity (dampen and drag) is stepped at 60 Hz on the start speed. Size, rotation and colour over
 * lifetime, texture-sheet frames, Birth and Death sub-emitters (children start at the parent particle, inheriting
 * its colour / size). Unity x is negated into glTF axes as the particles are written.
 *
 * Drawn per system in one instanced draw: billboards (view, facing, local- or world-aligned, horizontal,
 * vertical), mesh particles (the renderer's mesh from effects.glb), with Unity's min / max particle size (fractions
 * of the view width), sorting fudge (the sort point moved along the view ray), per-renderer blend / depth / cull.
 * Shading is the game's effect shaders' product, gamma space like the stage (raw textures, no output conversion):
 * texture × particle colour × `_Color` (the shaders that read them; Brightness/Add premultiplies alpha,
 * Soft-Transparent fades near the floor, Uber-Opaque alpha-clips; the Brightness ones × the stage's glow × all-light
 * intensity, and colour × brightnessScale (`_Intensity` × .5, the particles' .5) into the bloom's brightness target). Not played: Noise, Inherit Velocity,
 * orbital / radial velocity, collision / trigger / manual sub-emitters, trails, sprite-mode sheets, mesh emitter
 * shapes (they emit from the shape's centre), world-space simulation (simulated in local space), stretched billboards
 * (drawn as view billboards), particle-system animation channels.
 */
import * as THREE from "three";
import { GLTFLoader, type GLTFParser } from "three/examples/jsm/loaders/GLTFLoader.js";
import { clone as cloneSkinned } from "three/examples/jsm/utils/SkeletonUtils.js";
import { sampleSpan } from "../schedule";
import { brightnessScale, stageLight } from "./MvEnvironment";

// ---------------------------------------------------------------- data

interface Key { time: number; value: number; inSlope?: number; outSlope?: number; weightedMode?: number; inWeight?: number; outWeight?: number }
interface AnimCurve { m_Curve?: Key[] }
interface MinMaxCurve { minMaxState?: number; scalar?: number | null; minScalar?: number; maxCurve?: AnimCurve; minCurve?: AnimCurve }
type Curve = MinMaxCurve | number | null | undefined;
interface Rgba { r: number; g: number; b: number; a: number }
type Gradient = Record<string, number | Rgba | undefined>;
interface MinMaxGradient { minMaxState?: number; minColor?: Rgba; maxColor?: Rgba; minGradient?: Gradient; maxGradient?: Gradient }
interface Vec3 { x: number; y: number; z: number }
interface Burst { time?: number; countCurve?: Curve; cycleCount?: number; repeatInterval?: number; probability?: number }
interface Arc { value?: number; mode?: number; spread?: number }

interface SystemDef {
  id: string;
  node: string;
  name?: string;
  lengthInSec?: number;
  looping?: boolean;
  prewarm?: boolean;
  startDelay?: Curve;
  simulationSpeed?: number;
  scalingMode?: number;
  simulation?: { space?: number; scalingMode?: number; speed?: number };
  seedPolicy?: { kind?: string; value?: number };
  source?: { pathId?: string };
  InitialModule?: {
    startLifetime?: Curve; startSpeed?: Curve; startColor?: MinMaxGradient; startSize?: Curve; startSizeY?: Curve; startSizeZ?: Curve;
    startRotationX?: Curve; startRotationY?: Curve; startRotation?: Curve; randomizeRotationDirection?: number;
    maxNumParticles?: number; size3D?: boolean; rotation3D?: boolean; gravityModifier?: Curve;
  };
  EmissionModule?: { enabled?: boolean; rateOverTime?: Curve; m_Bursts?: Burst[] };
  ShapeModule?: {
    enabled?: boolean; type?: number; angle?: number; length?: number; radius?: number | Arc; arc?: Arc; radiusThickness?: number;
    donutRadius?: number; m_Position?: Vec3; m_Rotation?: Vec3; m_Scale?: Vec3;
    randomDirectionAmount?: number; sphericalDirectionAmount?: number; randomPositionAmount?: number;
  };
  SizeModule?: { enabled?: boolean; curve?: Curve; x?: Curve; y?: Curve; z?: Curve; separateAxes?: boolean };
  RotationModule?: { enabled?: boolean; curve?: Curve; x?: Curve; y?: Curve; separateAxes?: boolean };
  VelocityModule?: { enabled?: boolean; x?: Curve; y?: Curve; z?: Curve; speedModifier?: Curve };
  ColorModule?: { enabled?: boolean; gradient?: MinMaxGradient };
  UVModule?: {
    enabled?: boolean; mode?: number; timeMode?: number; fps?: number; frameOverTime?: Curve; startFrame?: Curve; speedRange?: { x: number; y: number };
    tilesX?: number; tilesY?: number; animationType?: number; rowIndex?: number; rowMode?: number; cycles?: number; flipU?: number; flipV?: number;
  };
  unsupportedModules?: {
    ClampVelocityModule?: { enabled?: boolean; separateAxis?: boolean; magnitude?: Curve; dampen?: number; drag?: Curve; multiplyDragByParticleVelocity?: boolean };
    SubModule?: { enabled?: boolean; subEmitters?: { emitter?: { m_PathID?: string }; type?: number; properties?: number; emitProbability?: number }[] };
  };
  renderer: RendererDef;
}

interface RenderState {
  side?: string; depthWrite?: boolean; depthTest?: boolean; transparent?: boolean;
  blend?: { src?: number; dst?: number; srcAlpha?: number; dstAlpha?: number };
}

interface RendererDef {
  enabled?: boolean;
  renderMode?: number;
  sortMode?: number;
  materials?: (string | null)[];
  materialSlots?: { index: number; material: string; renderQueue?: number; renderState?: RenderState }[];
  mesh?: string;
  m_RenderAlignment?: number;
  m_MinParticleSize?: number;
  m_MaxParticleSize?: number;
  m_Pivot?: Vec3;
  m_Flip?: Vec3;
  m_SortingFudge?: number;
  m_SortingOrder?: number;
}

interface TextureSpec { uri?: string; scale?: number[]; offset?: number[]; sampler?: { m_WrapU?: number; m_WrapV?: number } }

interface MaterialDef {
  name: string;
  shader: string;
  color?: number[];
  renderQueue?: number;
  textures?: Record<string, TextureSpec>;
  floats?: Record<string, number>;
  colors?: Record<string, number[]>;
  shaderProperties?: Record<string, { default?: unknown }>;
}

interface NodeDef {
  id: string;
  active?: boolean;
  rendererEnabled?: boolean;
  rendererMaterials?: { rendererType?: number; materials?: string[]; materialSlots?: { index: number; material: string; renderQueue?: number; renderState?: RenderState }[]; sorting?: { m_SortingOrder?: number } }[];
}

interface Channel {
  node: string;
  property: string;
  values?: (number | number[])[];
  interpolation?: string;
  target?: { property?: string; component?: string; materialName?: string; rendererType?: number; materialIndex?: number | null };
  curve?: { keys?: number[][]; stepped?: boolean; linear?: boolean; coefficients?: number[][] | Record<string, number[]> };
}

interface Animation { duration?: number; fps?: number; loop?: boolean; channels?: Channel[] }

interface Entry {
  id: string;
  binding?: string;
  parentNodeName?: string;
  muted?: boolean;
  start?: number;
  duration?: number;
  clipIn?: number;
  timeScale?: number;
  preExtrapolation?: number;
  postExtrapolation?: number;
  preExtrapolationTime?: number | null;
  postExtrapolationTime?: number | null;
  prefabKey?: string;
  animation?: string | null;
}

interface EffectsJson {
  format: "pjsk-3d-effects/1";
  geometry: string;
  entries: Entry[];
  prefabs: Record<string, { name: string; root: string; systems?: SystemDef[] }>;
  nodes: NodeDef[];
  materials: Record<string, MaterialDef>;
  animations: Record<string, Animation>;
}

export interface MvEffects {
  root: THREE.Object3D;
  /**
   * Show the effects at song time t, `camera` being the camera drawn with (the MainCamera binding, billboards,
   * sorting); `resolveParent` finds a stage node (binding "StageDecoration0", node name) or a dancer's bone
   * ("Character<n>") for entries bound to one (null: not there, the entry isn't shown).
   */
  update(t: number, camera: THREE.PerspectiveCamera, resolveParent?: (binding: string, nodeName: string) => THREE.Object3D | null): void;
  dispose(): void;
}

// ---------------------------------------------------------------- curves, gradients, randoms

const STEPS = 64;
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const mod = (v: number, n: number) => ((v % n) + n) % n;

/** pjsk.cleista.cc's per-particle random (mv-effects-math.js): a hash of seed, birth id and property salt in [0, 1). */
function rnd(seed: number, id: number, salt: number): number {
  let h = (seed ^ Math.imul(id, 0x9e3779b1) ^ Math.imul(salt, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** an AnimationCurve as Bézier segments (Unity's Hermite keys, weighted tangents where a key says so) */
interface CompiledCurve { times: number[]; values: number[]; seg: { step: boolean; weighted: boolean; inv: number; x1: number; x2: number; y0: number; y1: number; y2: number; y3: number }[] }
const compiledCurves = new WeakMap<AnimCurve, CompiledCurve>();

function compileCurve(c: AnimCurve): CompiledCurve {
  let out = compiledCurves.get(c);
  if (out) return out;
  const keys = c.m_Curve ?? [];
  out = { times: keys.map((k) => k.time), values: keys.map((k) => k.value), seg: [] };
  for (let i = 1; i < keys.length; i++) {
    const a = keys[i - 1];
    const b = keys[i];
    const span = b.time - a.time;
    const outSlope = a.outSlope ?? 0;
    const inSlope = b.inSlope ?? 0;
    const step = !Number.isFinite(outSlope) || !Number.isFinite(inSlope);
    const outW = ((a.weightedMode ?? 0) & 2) !== 0;
    const inW = ((b.weightedMode ?? 0) & 1) !== 0;
    const wa = outW ? clamp01(a.outWeight ?? 1 / 3) : 1 / 3;
    const wb = inW ? clamp01(b.inWeight ?? 1 / 3) : 1 / 3;
    const p = a.value + outSlope * span * wa;
    const q = b.value - inSlope * span * wb;
    out.seg.push({
      step, weighted: outW || inW, inv: span > 0 ? 1 / span : 0, x1: wa, x2: 1 - wb,
      y0: a.value, y1: p, y2: q, y3: b.value,
    });
  }
  compiledCurves.set(c, out);
  return out;
}

const bezier = (a: number, b: number, c: number, d: number, u: number) => {
  const v = 1 - u;
  return v * v * v * a + 3 * v * v * u * b + 3 * v * u * u * c + u * u * u * d;
};

/** An AnimationCurve at t, clamped at its ends (an empty curve is `empty`: 1, as the particle modules read it). */
export function curveAt(c: AnimCurve | undefined, t: number, empty = 1): number {
  if (!c) return empty;
  const k = compileCurve(c);
  const n = k.times.length;
  if (!n) return empty;
  if (t <= k.times[0]) return k.values[0];
  if (t >= k.times[n - 1]) return k.values[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (t < k.times[mid]) hi = mid;
    else lo = mid;
  }
  const s = k.seg[lo];
  if (s.step || !s.inv) return k.values[lo];
  const x = (t - k.times[lo]) * s.inv;
  let u = x;
  if (s.weighted) {
    // solve x(u) = x on the weighted Bézier's time axis (monotonic)
    let a = 0;
    let b = 1;
    for (let i = 0; i < 24; i++) {
      const xu = bezier(0, s.x1, s.x2, 1, u);
      if (Math.abs(xu - x) < 1e-7) break;
      if (xu < x) a = u;
      else b = u;
      u = (a + b) / 2;
    }
  }
  return bezier(s.y0, s.y1, s.y2, s.y3, u);
}

/** A MinMaxCurve at normalised time t (rand picks between its two curves / constants). */
function sample(c: Curve, t: number, rand: number, fallback = 0): number {
  if (typeof c === "number") return c;
  if (!c) return fallback;
  const high = c.scalar ?? 1;
  switch (c.minMaxState) {
    case 1:
      return curveAt(c.maxCurve, t) * high;
    case 2: {
      const a = curveAt(c.minCurve, t) * high;
      return a + (curveAt(c.maxCurve, t) * high - a) * rand;
    }
    case 3: {
      const low = c.minScalar ?? high;
      return low + (high - low) * rand;
    }
    default:
      return high;
  }
}

/** start lifetime: an unset constant is Unity's default of 60 s */
const startLifetime = (c: Curve, t: number, rand: number) =>
  c && typeof c === "object" && !c.minMaxState && c.scalar === null ? 60 : sample(c, t, rand, 5);

const integralTables = new WeakMap<MinMaxCurve, Float64Array[]>();

/** ∫₀ˣ of a MinMaxCurve over normalised time (its min and max curves tabulated, rand between them). */
function integral(c: Curve, x: number, rand: number, fallback = 0): number {
  if (typeof c === "number") return c * x;
  if (!c) return fallback * x;
  if (c.minMaxState !== 1 && c.minMaxState !== 2) return sample(c, 0, rand, fallback) * x;
  let tables = integralTables.get(c);
  if (!tables) {
    tables = [0, 1].map((side) => {
      const t = new Float64Array(STEPS + 1);
      let prev = sample(c, 0, side);
      for (let i = 1; i <= STEPS; i++) {
        const v = sample(c, i / STEPS, side);
        t[i] = t[i - 1] + (prev + v) / (2 * STEPS);
        prev = v;
      }
      return t;
    });
    integralTables.set(c, tables);
  }
  const f = clamp01(x) * STEPS;
  const i = Math.min(STEPS - 1, Math.floor(f));
  const w = f - i;
  const a = tables[0][i] + (tables[0][i + 1] - tables[0][i]) * w;
  const b = tables[1][i] + (tables[1][i + 1] - tables[1][i]) * w;
  return a + (b - a) * rand;
}

/** a Gradient's keys (times 0–65535 → 0–1) */
interface CompiledGradient { blend: boolean; ct: number[]; c: number[][]; at: number[]; a: number[] }
const compiledGradients = new WeakMap<Gradient, CompiledGradient>();

function compileGradient(g: Gradient): CompiledGradient {
  let out = compiledGradients.get(g);
  if (out) return out;
  const nc = Number(g.m_NumColorKeys ?? 0);
  const na = Number(g.m_NumAlphaKeys ?? 0);
  const key = (i: number) => (g[`key${i}`] as Rgba | undefined) ?? { r: 1, g: 1, b: 1, a: 1 };
  out = {
    blend: g.m_Mode !== 1,
    ct: Array.from({ length: nc }, (_, i) => Number(g[`ctime${i}`] ?? 0) / 65535),
    c: Array.from({ length: nc }, (_, i) => [key(i).r, key(i).g, key(i).b]),
    at: Array.from({ length: na }, (_, i) => Number(g[`atime${i}`] ?? 0) / 65535),
    a: Array.from({ length: na }, (_, i) => key(i).a),
  };
  compiledGradients.set(g, out);
  return out;
}

/** keys at t: blended (or the first key past t in fixed mode), held beyond the ends */
function keysAt(times: number[], values: number[][], t: number, blend: boolean, out: number[], o: number) {
  const n = times.length;
  if (!n) return;
  let i = 0;
  if (!blend) {
    i = n - 1;
    for (let k = 0; k < n; k++) if (t < times[k]) { i = k; break; }
    for (let c = 0; c < values[i].length; c++) out[o + c] = values[i][c];
    return;
  }
  while (i < n - 1 && t > times[i + 1]) i++;
  const j = Math.min(i + 1, n - 1);
  const w = j === i || t <= times[i] ? 0 : clamp01((t - times[i]) / (times[j] - times[i] || 1));
  for (let c = 0; c < values[i].length; c++) out[o + c] = values[i][c] + (values[j][c] - values[i][c]) * w;
}

function gradientAt(g: Gradient | undefined, t: number, out: number[]) {
  out[0] = out[1] = out[2] = out[3] = 1;
  if (!g) return out;
  const k = compileGradient(g);
  keysAt(k.ct, k.c, t, k.blend, out, 0);
  keysAt(k.at, k.a.map((a) => [a]), t, k.blend, out, 3);
  return out;
}

const lowColor = [1, 1, 1, 1];
const highColor = [1, 1, 1, 1];

/** A MinMaxGradient at t (state 4, random colour: the gradient at rand). */
function colorAt(g: MinMaxGradient | undefined, t: number, rand: number, out: number[]) {
  const c = (x?: Rgba) => [x?.r ?? 1, x?.g ?? 1, x?.b ?? 1, x?.a ?? 1];
  switch (g?.minMaxState) {
    case 1:
      return gradientAt(g.maxGradient, t, out);
    case 4:
      return gradientAt(g.maxGradient, rand, out);
    case 3:
      gradientAt(g.minGradient, t, lowColor);
      gradientAt(g.maxGradient, t, highColor);
      for (let i = 0; i < 4; i++) out[i] = lowColor[i] + (highColor[i] - lowColor[i]) * rand;
      return out;
    case 2: {
      const a = c(g.minColor);
      const b = c(g.maxColor);
      for (let i = 0; i < 4; i++) out[i] = a[i] + (b[i] - a[i]) * rand;
      return out;
    }
    default: {
      const a = c(g?.maxColor);
      for (let i = 0; i < 4; i++) out[i] = a[i];
      return out;
    }
  }
}

/** largest value a curve takes (both sides, every key) */
function curveMax(c: Curve): number {
  if (typeof c === "number") return c;
  if (!c) return 0;
  const high = c.scalar ?? 1;
  if (c.minMaxState === 1 || c.minMaxState === 2) {
    const keys = [...(c.maxCurve?.m_Curve ?? []), ...(c.minMaxState === 2 ? c.minCurve?.m_Curve ?? [] : [])];
    return keys.length ? Math.max(...keys.map((k) => k.value * high)) : high;
  }
  if (c.minMaxState === 3) return Math.max(high, c.minScalar ?? high);
  return high;
}

// ---------------------------------------------------------------- clip time

/** An entry's clip time at song time t (Unity Timeline: clip-in, time scale, extrapolation), null when it isn't playing. */
function effectTime(e: Entry, t: number): number | null {
  if (e.muted || !Number.isFinite(t)) return null;
  const start = e.start ?? 0;
  const duration = e.duration ?? 0;
  if (!(duration > 0)) return null;
  let local = t - start;
  if (local < 0 || local >= duration) {
    const pre = local < 0;
    const mode = (pre ? e.preExtrapolation : e.postExtrapolation) ?? 0;
    const raw = pre ? e.preExtrapolationTime : e.postExtrapolationTime;
    const window = raw === null ? Infinity : raw ?? 0;
    if (!mode || !(window > 0) || (pre ? local < -window : local >= duration + window)) return null;
    if (mode === 1) local = pre ? 0 : duration; // hold
    else if (mode === 2) local = mod(local, duration); // loop
    else if (mode === 3) {
      local = mod(local, 2 * duration); // ping-pong
      if (local > duration) local = 2 * duration - local;
    } // 4: continue
  }
  return local * (e.timeScale ?? 1) + (e.clipIn ?? 0);
}

/** the song-time span an entry has a say in */
function entrySpan(e: Entry): [number, number] {
  const start = e.start ?? 0;
  const end = start + (e.duration ?? 0);
  const pre = e.preExtrapolation ? (e.preExtrapolationTime === null ? Infinity : e.preExtrapolationTime ?? 0) : 0;
  const post = e.postExtrapolation ? (e.postExtrapolationTime === null ? Infinity : e.postExtrapolationTime ?? 0) : 0;
  return [start - pre, end + post];
}

// ---------------------------------------------------------------- emitters

/** sub-emitter link: the child system plays at each parent particle's birth (0) or death (2) */
interface SubLink { child: Emitter; type: number; inherit: number; probability: number }

/** a particle system's schedule and modules, prepared once per system definition */
interface Emitter {
  def: SystemDef;
  seed: number;
  duration: number;
  looping: boolean;
  maxLife: number;
  delay: number;
  speed: number;
  prewarm: number;
  floor: number;
  firstRateId: number;
  rate: Float64Array;
  rateTotal: number;
  bursts: Burst[];
  maxParticles: number;
  /** most particles alive at once from its own emission */
  peak: number;
  capacity: number;
  shape: SystemDef["ShapeModule"] | null;
  shapeRot: number[];
  velocity: SystemDef["VelocityModule"] | null;
  size: SystemDef["SizeModule"] | null;
  rotation: SystemDef["RotationModule"] | null;
  color: SystemDef["ColorModule"] | null;
  uv: SystemDef["UVModule"] | null;
  clamp: NonNullable<SystemDef["unsupportedModules"]>["ClampVelocityModule"] | null;
  flipU: number;
  flipV: number;
  gravity: boolean;
  subs: SubLink[];
  /** started by a parent's sub-emitter module, not by itself */
  isSub: boolean;
  gate: RateGate | null;
}

/** births admitted under a binding max-particles limit (Unity doesn't emit while the system is full) */
interface RateGate { limit: number; next: number; births: number[]; ids: number[]; deaths: number[] }

const on = <T extends { enabled?: boolean }>(m: T | undefined) => (m?.enabled ? m : null);

/** Unity Euler degrees (applied z, x, y) as a 3×3 column matrix */
function eulerMatrix(r: Vec3 | undefined): number[] {
  const [z, x, y] = [r?.z ?? 0, r?.x ?? 0, r?.y ?? 0].map((d) => (d * Math.PI) / 180);
  const out: number[] = [];
  for (const [px, py, pz] of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
    const a = px * Math.cos(z) - py * Math.sin(z);
    const b = px * Math.sin(z) + py * Math.cos(z);
    const c = b * Math.cos(x) - pz * Math.sin(x);
    const d = b * Math.sin(x) + pz * Math.cos(x);
    out.push(a * Math.cos(y) + d * Math.sin(y), c, -a * Math.sin(y) + d * Math.cos(y));
  }
  return out;
}

function prepareEmitter(def: SystemDef): Emitter {
  const init = def.InitialModule ?? {};
  const duration = Math.max(0.001, def.lengthInSec ?? 5);
  const looping = def.looping !== false;
  let maxLife = 0;
  for (let i = 0; i <= STEPS; i++) maxLife = Math.max(maxLife, startLifetime(init.startLifetime, i / STEPS, 0), startLifetime(init.startLifetime, i / STEPS, 1));
  maxLife = Math.min(60, maxLife);
  const prewarm = def.prewarm && looping ? duration : 0;
  // Unity's prewarm leaves the system as if it had played one loop: births back to (loop − lifetime)
  const prewarmStart = prewarm ? duration - maxLife : 0;
  const emission = on(def.EmissionModule);
  const rateCurve = emission?.rateOverTime;
  const rate = new Float64Array(STEPS + 1);
  let prev = Math.max(0, sample(rateCurve, 0, 0.5));
  for (let i = 1; i <= STEPS; i++) {
    const v = Math.max(0, sample(rateCurve, i / STEPS, 0.5));
    rate[i] = rate[i - 1] + ((prev + v) * duration) / (2 * STEPS);
    prev = v;
  }
  const bursts = emission?.m_Bursts ?? [];
  const maxParticles = Math.max(0, init.maxNumParticles ?? 1000);
  // room for the most particles alive at once: the peak rate over a lifetime and the bursts within one
  const loops = looping ? Math.ceil(maxLife / duration) + 1 : 1;
  let burstPeak = 0;
  for (const b of bursts) {
    const interval = Math.max(1 / 60, b.repeatInterval ?? 0.01);
    const cycles = (b.cycleCount ?? 0) > 0 ? b.cycleCount! : Math.ceil(duration / interval);
    burstPeak += Math.max(0, curveMax(b.countCurve)) * Math.min(cycles, Math.ceil(maxLife / interval) + 1) * loops;
  }
  const peak = Math.ceil(Math.max(0, curveMax(rateCurve)) * maxLife * 1.1 + burstPeak) + 4;
  const capacity = Math.max(0, Math.min(4096, maxParticles, peak));
  const shape = on(def.ShapeModule);
  const flip = def.renderer?.m_Flip;
  const uv = on(def.UVModule);
  const em: Emitter = {
    def,
    seed: def.seedPolicy?.kind === "liveEffectReset" ? 0 : (def.seedPolicy?.value ?? hashString(def.id)) >>> 0,
    duration, looping, maxLife,
    delay: sample(def.startDelay, 0, 0.5),
    speed: Math.max(0, def.simulation?.speed ?? def.simulationSpeed ?? 1),
    prewarm,
    floor: prewarmStart < 0 ? prewarmStart : 0,
    firstRateId: 1,
    rate, rateTotal: rate[STEPS], bursts, maxParticles, peak, capacity,
    shape, shapeRot: eulerMatrix(shape?.m_Rotation),
    velocity: on(def.VelocityModule), size: on(def.SizeModule), rotation: on(def.RotationModule),
    color: on(def.ColorModule), uv,
    clamp: def.unsupportedModules?.ClampVelocityModule?.enabled && !def.unsupportedModules.ClampVelocityModule.separateAxis ? def.unsupportedModules.ClampVelocityModule : null,
    flipU: clamp01(flip?.x || uv?.flipU || 0),
    flipV: clamp01(flip?.y || uv?.flipV || 0),
    gravity: curveMax(init.gravityModifier) !== 0 || (typeof init.gravityModifier === "object" && init.gravityModifier?.minMaxState === 3 && (init.gravityModifier.minScalar ?? 0) !== 0),
    subs: [], isSub: false, gate: null,
  };
  if (em.rateTotal > 0 && prewarmStart !== 0) em.firstRateId = prewarmStart > 0 ? Math.max(1, Math.ceil(rateAt(em, prewarmStart) - 1e-9)) : Math.ceil(rateAt(em, prewarmStart) - 1e-9);
  // a max-particles limit the rate would exceed: births are admitted in order (pjsk.cleista.cc's rate gate)
  if (em.rateTotal > 0 && !bursts.length && maxParticles < 1e6) {
    let binding = false;
    for (let i = 0; i <= 32 && !binding; i++) {
      const t = (i / 32) * duration;
      binding = rateAt(em, t + maxLife) - rateAt(em, t) >= maxParticles;
    }
    if (binding) em.gate = { limit: maxParticles, next: em.firstRateId, births: [], ids: [], deaths: [] };
  }
  return em;
}

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** cumulative rate-over-time emission at clock time t (the curve over each loop) */
function rateAt(em: Emitter, t: number): number {
  const cycle = Math.floor(t / em.duration);
  const f = (t / em.duration - cycle) * STEPS;
  const i = Math.min(STEPS - 1, Math.floor(f));
  return cycle * em.rateTotal + em.rate[i] + (em.rate[i + 1] - em.rate[i]) * (f - i);
}

/** the clock time the cumulative emission reaches `amount` */
function birthAt(em: Emitter, amount: number): number {
  const cycle = Math.floor(amount / em.rateTotal);
  const rest = amount - cycle * em.rateTotal;
  let lo = 0;
  let hi = STEPS;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (em.rate[mid] <= rest) lo = mid;
    else hi = mid;
  }
  const f = (rest - em.rate[lo]) / (em.rate[hi] - em.rate[lo] || 1);
  return (cycle + (lo + f) / STEPS) * em.duration;
}

function lifetimeOf(em: Emitter, birth: number, id: number): number {
  return Math.min(60, startLifetime(em.def.InitialModule?.startLifetime, mod(birth, em.duration) / em.duration, rnd(em.seed, id, 1)));
}

function extendGate(em: Emitter, g: RateGate, end: number) {
  for (const last = Math.floor(rateAt(em, end)); g.next <= last; g.next++) {
    const id = g.next;
    const birth = birthAt(em, id);
    let dead = 0;
    while (dead < g.deaths.length && g.deaths[dead] <= birth) dead++;
    if (dead) g.deaths.splice(0, dead);
    if (g.deaths.length >= g.limit) continue;
    const death = birth + lifetimeOf(em, birth, id);
    let at = g.deaths.length;
    while (at > 0 && g.deaths[at - 1] > death) at--;
    g.deaths.splice(at, 0, death);
    g.births.push(birth);
    g.ids.push(id);
  }
}

/** a reusable list of births: clock time, id, burst spread index and count */
class Births {
  n = 0;
  t = new Float64Array(64);
  id = new Float64Array(64);
  si = new Int32Array(64);
  sc = new Int32Array(64);
  order = new Uint32Array(64);
  push(t: number, id: number, si: number, sc: number) {
    if (this.n === this.t.length) {
      const grow = <A extends Float64Array | Int32Array | Uint32Array>(a: A) => {
        const b = new (a.constructor as new (n: number) => A)(a.length * 2);
        b.set(a);
        return b;
      };
      this.t = grow(this.t);
      this.id = grow(this.id);
      this.si = grow(this.si);
      this.sc = grow(this.sc);
      this.order = grow(this.order);
    }
    this.t[this.n] = t;
    this.id[this.n] = id;
    this.si[this.n] = si;
    this.sc[this.n] = sc;
    this.n++;
  }
  /** indices by birth time, oldest first */
  sorted(): Uint32Array {
    for (let i = 0; i < this.n; i++) this.order[i] = i;
    const o = this.order.subarray(0, this.n);
    const t = this.t;
    o.sort((a, b) => t[a] - t[b] || a - b);
    return o;
  }
}

/** Every birth with clock time in [first, last]: burst events per loop, then the rate's integer crossings. */
function collectBirths(em: Emitter, first: number, last: number, out: Births, bursts = true, rate = true) {
  if (!em.looping) last = Math.min(last, em.duration - 1e-9);
  if (last < first) return;
  const { duration, seed } = em;
  if (bursts) {
    for (let bi = 0; bi < em.bursts.length; bi++) {
      const b = em.bursts[bi];
      const interval = Math.max(1 / 60, b.repeatInterval ?? 0.01);
      const cycles = (b.cycleCount ?? 0) > 0 ? b.cycleCount! : Math.ceil(duration / interval);
      const c0 = em.looping ? Math.floor(first / duration) : 0;
      const c1 = em.looping ? Math.floor(last / duration) : 0;
      for (let c = c0; c <= c1; c++) {
        const base = c * duration + (b.time ?? 0);
        const e0 = Math.max(0, Math.ceil((first - base) / interval - 1e-9));
        const e1 = Math.min(cycles - 1, Math.floor((last - base) / interval + 1e-9), Math.ceil((duration - (b.time ?? 0)) / interval) - 1);
        for (let e = e0; e <= e1; e++) {
          const eventId = Math.imul(c, 73856093) ^ Math.imul(bi + 1, 19349663) ^ Math.imul(e, 83492791);
          if (rnd(seed, eventId, 32) >= (b.probability ?? 1)) continue;
          const at = base + e * interval;
          const amount = Math.min(em.maxParticles, Math.max(0, Math.trunc(sample(b.countCurve, mod(at, duration) / duration, rnd(seed, eventId, 33)))));
          for (let i = 0; i < amount; i++) out.push(at, Math.imul(eventId, 31) + i, i, amount);
        }
      }
    }
  }
  if (rate && em.rateTotal > 0) {
    if (em.gate) {
      extendGate(em, em.gate, last);
      const g = em.gate;
      for (let i = 0; i < g.births.length; i++) if (g.births[i] >= first && g.births[i] <= last) out.push(g.births[i], g.ids[i], -1, 0);
    } else {
      const a = Math.max(em.firstRateId, Math.ceil(rateAt(em, first) - 1e-9));
      const z = Math.floor(rateAt(em, last) + 1e-9);
      for (let id = a; id <= z; id++) out.push(birthAt(em, id), id, -1, 0);
    }
  }
}

// ---------------------------------------------------------------- particle state

/** one particle at some clock time, in the system's Unity space */
interface Particle {
  pos: number[];
  size: number[];
  rot: number[];
  color: number[];
  frame: number;
  flipU: boolean;
  flipV: boolean;
  life: number;
}

const newParticle = (): Particle => ({ pos: [0, 0, 0], size: [1, 1, 1], rot: [0, 0, 0], color: [1, 1, 1, 1], frame: 0, flipU: false, flipV: false, life: 0 });

/** what a sub-emitter's particle takes from its parent: where it starts (child space) and inherited colour / size */
interface SubStart { origin: number[]; color: number[] | null; size: number | null }

const SHAPE = new Float64Array(6);

/** the angle of burst particle i of n spread over an arc (Unity's arc / radius spread mode) */
function spreadAngle(arcDeg: number, spread: number, i: number, n: number): number {
  const arc = (arcDeg * Math.PI) / 180;
  let angle = (arc * i) / (arcDeg === 360 ? n : Math.max(n - 1, 1));
  const step = arc * (spread || 0);
  if (step > 0) angle = Math.floor(angle / step) * step;
  return angle;
}

/** Emission point and direction from the Shape module (Unity local), as pjsk.cleista.cc's shapePoint. */
function shapePoint(em: Emitter, id: number, si: number, sc: number, out: Float64Array) {
  const s = em.shape;
  const seed = em.seed;
  let x = 0, y = 0, z = 0, dx = 0, dy = 0, dz = 1;
  if (s) {
    const a = rnd(seed, id, 20), b = rnd(seed, id, 21), c = rnd(seed, id, 22);
    const radius = typeof s.radius === "number" ? s.radius : s.radius?.value ?? 1;
    const arcDeg = s.arc?.value ?? 360;
    const angle = (s.type === 10 || s.type === 11) && s.arc?.mode === 3 && sc > 0 ? spreadAngle(arcDeg, s.arc.spread ?? 0, si, sc) : (a * arcDeg * Math.PI) / 180;
    const thick = clamp01(s.radiusThickness ?? 1);
    const r = radius * Math.sqrt((1 - thick) ** 2 + b * (1 - (1 - thick) ** 2));
    switch (s.type) {
      case 0: case 1: case 2: case 3: { // sphere, hemisphere (and their shells)
        dy = 2 * b - 1;
        if (s.type >= 2) dy = Math.abs(dy);
        const ring = Math.sqrt(1 - dy * dy);
        dx = Math.cos(angle) * ring;
        dz = Math.sin(angle) * ring;
        const radial = radius * (s.type === 1 || s.type === 3 ? 1 : Math.cbrt((1 - thick) ** 3 + c * (1 - (1 - thick) ** 3)));
        x = dx * radial; y = dy * radial; z = dz * radial;
        break;
      }
      case 4: case 7: case 8: case 9: { // cone (base, base shell, volume, volume shell)
        const slope = Math.tan(((s.angle ?? 25) * Math.PI) / 180);
        const cr = s.type === 7 || s.type === 9 ? radius : r;
        x = cr * Math.cos(angle); y = cr * Math.sin(angle);
        const k = radius ? cr / radius : 0;
        dx = k * slope * Math.cos(angle); dy = k * slope * Math.sin(angle);
        const n = Math.hypot(dx, dy, 1);
        dx /= n; dy /= n; dz = 1 / n;
        if (s.type === 8 || s.type === 9) {
          z = c * (s.length ?? 1);
          x += z * slope * k * Math.cos(angle);
          y += z * slope * k * Math.sin(angle);
        }
        break;
      }
      case 5: case 15: case 16: // box volume, shell, edge
        x = a - 0.5; y = b - 0.5; z = c - 0.5;
        if (s.type !== 5) {
          const face = Math.floor(rnd(seed, id, 23) * 3);
          const side = rnd(seed, id, 24) < 0.5 ? -0.5 : 0.5;
          if (face === 0) x = side;
          else if (face === 1) y = side;
          else z = side;
        }
        break;
      case 10: case 11: // circle, circle edge: outwards in the XY plane
        x = (s.type === 11 ? radius : r) * Math.cos(angle);
        y = (s.type === 11 ? radius : r) * Math.sin(angle);
        dx = Math.cos(angle); dy = Math.sin(angle); dz = 0;
        break;
      case 12: { // single-sided edge along X, emitting up (Unity: the object's Y direction)
        const rad = typeof s.radius === "object" ? s.radius : undefined;
        if (rad?.mode === 3 && sc > 0) {
          let along = (radius * si) / Math.max(sc - 1, 1);
          const step = radius * (rad.spread || 0);
          if (step > 0) along = Math.floor(along / step) * step;
          x = 2 * along - radius;
        } else x = (2 * a - 1) * radius;
        dx = 0; dy = 1; dz = 0;
        break;
      }
      case 17: { // donut
        const minorAngle = b * Math.PI * 2;
        const minor = (s.donutRadius ?? 0.2) * Math.sqrt(c);
        x = (radius + minor * Math.cos(minorAngle)) * Math.cos(angle);
        y = (radius + minor * Math.cos(minorAngle)) * Math.sin(angle);
        z = minor * Math.sin(minorAngle);
        dx = Math.cos(minorAngle) * Math.cos(angle); dy = Math.cos(minorAngle) * Math.sin(angle); dz = Math.sin(minorAngle);
        break;
      }
      case 18: // rectangle in XY
        x = a - 0.5; y = b - 0.5;
        break;
      // 6, 13, 14, 19, 20: mesh / renderer / sprite shapes, from the shape's centre
    }
    // spherize / randomise direction, randomise position
    const sph = s.sphericalDirectionAmount || 0;
    const rdir = s.randomDirectionAmount || 0;
    const rpos = s.randomPositionAmount || 0;
    if (sph || rdir || rpos) {
      const uz = rnd(seed, id, 60) * 2 - 1;
      const ua = rnd(seed, id, 61) * Math.PI * 2;
      const ring = Math.sqrt(1 - uz * uz);
      const ux = ring * Math.cos(ua);
      const uy = ring * Math.sin(ua);
      if (sph) {
        const l = Math.hypot(x, y, z) || 1;
        dx += (x / l - dx) * sph; dy += (y / l - dy) * sph; dz += (z / l - dz) * sph;
      }
      if (rdir) {
        dx += (ux - dx) * rdir; dy += (uy - dy) * rdir; dz += (uz - dz) * rdir;
      }
      const l = Math.hypot(dx, dy, dz);
      if (l > 1e-9) { dx /= l; dy /= l; dz /= l; }
      if (rpos) {
        const reach = rpos * Math.cbrt(rnd(seed, id, 62));
        x += ux * reach; y += uy * reach; z += uz * reach;
      }
    }
    const m = em.shapeRot;
    const sx = x * (s.m_Scale?.x ?? 1), sy = y * (s.m_Scale?.y ?? 1), sz = z * (s.m_Scale?.z ?? 1);
    x = m[0] * sx + m[3] * sy + m[6] * sz + (s.m_Position?.x ?? 0);
    y = m[1] * sx + m[4] * sy + m[7] * sz + (s.m_Position?.y ?? 0);
    z = m[2] * sx + m[5] * sy + m[8] * sz + (s.m_Position?.z ?? 0);
    const ex = m[0] * dx + m[3] * dy + m[6] * dz;
    const ey = m[1] * dx + m[4] * dy + m[7] * dz;
    const ez = m[2] * dx + m[5] * dy + m[8] * dz;
    dx = ex; dy = ey; dz = ez;
  }
  out[0] = x; out[1] = y; out[2] = z; out[3] = dx; out[4] = dy; out[5] = dz;
}

/** Limit Velocity over Lifetime on the start speed (scalar limit, dampen per 60 Hz frame, drag), as distance. */
function clampedTravel(em: Emitter, v0: number, age: number, life: number, id: number): number {
  const cv = em.clamp!;
  const steps = Math.min(240, Math.ceil(age * 60));
  if (!steps) return 0;
  const dt = age / steps;
  const sign = v0 < 0 ? -1 : 1;
  let s = Math.abs(v0);
  let d = 0;
  for (let k = 0; k < steps; k++) {
    const n = ((k + 0.5) * dt) / life;
    const limit = sample(cv.magnitude, n, rnd(em.seed, id, 40), Infinity);
    if (s > limit) s -= (s - limit) * (cv.dampen ?? 0);
    const drag = sample(cv.drag, n, rnd(em.seed, id, 41), 0) * (cv.multiplyDragByParticleVelocity ? s : 1);
    if (drag > 0) s /= 1 + drag * dt;
    d += s * dt;
  }
  return sign * d;
}

const AXES = ["x", "y", "z"] as const;
const overLife = [1, 1, 1, 1];

/**
 * Particle (birth, id) at clock time `now`, in the system's Unity space; false when it isn't alive then.
 * Property salts follow pjsk.cleista.cc's (1 lifetime, 2 speed, 3 speed modifier, 5–7 velocity, 8 gravity,
 * 9–11 start size, 12–14 size curve, 15–17 start rotation, 18–20 rotation curve, 25 start colour, 26 colour
 * curve, 27–29 sheet, 30 / 34 flips).
 */
function evaluate(em: Emitter, birth: number, id: number, si: number, sc: number, now: number, up: number[], p: Particle, sub: SubStart | null = null): boolean {
  const { def, seed } = em;
  const init = def.InitialModule ?? {};
  const phase = mod(birth, em.duration) / em.duration;
  const life = Math.min(60, startLifetime(init.startLifetime, phase, rnd(seed, id, 1)));
  const age = now - birth;
  if (!(life > 0) || age < 0 || age >= life) return false;
  const norm = age / life;
  p.life = life;
  shapePoint(em, id, si, sc, SHAPE);
  const speed = sample(init.startSpeed, phase, rnd(seed, id, 2));
  const vel = em.velocity;
  const r3 = rnd(seed, id, 3);
  // travel along the start direction: speed × ∫ speed modifier (Velocity over Lifetime) or × age
  const along = em.clamp ? clampedTravel(em, speed, age, life, id) : speed * (vel ? life * integral(vel.speedModifier, norm, r3, 1) : age);
  const modifier = vel ? sample(vel.speedModifier, norm, r3, 1) : 1;
  const g = em.gravity ? 9.81 * sample(init.gravityModifier, phase, rnd(seed, id, 8)) : 0;
  for (let a = 0; a < 3; a++) {
    let x = SHAPE[a] + SHAPE[a + 3] * along;
    if (vel) x += life * integral(vel[AXES[a]], norm, rnd(seed, id, 5 + a)) * modifier;
    if (g) x -= (up[a] * g * age * age) / 2;
    if (sub) x += sub.origin[a];
    p.pos[a] = x;
  }
  // size: start size × size over lifetime
  const sm = em.size;
  for (let a = 0; a < 3; a++) {
    const start = init.size3D && a ? (a === 1 ? init.startSizeY : init.startSizeZ) : init.startSize;
    const curve = sm ? (sm.separateAxes && a ? sm[AXES[a]] : sm.curve) : undefined;
    let v = sample(start, phase, rnd(seed, id, 9 + (init.size3D ? a : 0)), 1);
    if (sm) v *= sample(curve, norm, rnd(seed, id, 12 + (sm.separateAxes ? a : 0)), 1);
    if (sub?.size != null) v *= sub.size;
    p.size[a] = Math.max(0, v);
  }
  // rotation (radians): start rotation (z, or all three) + ∫ rotation over lifetime
  const flip = init.randomizeRotationDirection && rnd(seed, id, 63) <= init.randomizeRotationDirection ? -1 : 1;
  const rm = em.rotation;
  for (let a = 0; a < 3; a++) {
    const startCurve = a === 0 ? init.startRotationX : a === 1 ? init.startRotationY : init.startRotation;
    let r = a === 2 || init.rotation3D ? flip * sample(startCurve, phase, rnd(seed, id, 15 + a)) : 0;
    if (rm && (a === 2 || rm.separateAxes)) r += life * integral(a === 2 ? rm.curve : a === 0 ? rm.x : rm.y, norm, rnd(seed, id, 18 + a));
    p.rot[a] = r;
  }
  // colour: start colour × colour over lifetime (× the parent's, inherited)
  colorAt(init.startColor, phase, rnd(seed, id, 25), p.color);
  if (em.color) {
    colorAt(em.color.gradient, norm, rnd(seed, id, 26), overLife);
    for (let i = 0; i < 4; i++) p.color[i] *= overLife[i];
  }
  if (sub?.color) for (let i = 0; i < 4; i++) p.color[i] *= sub.color[i];
  // texture sheet frame
  p.frame = 0;
  const uv = em.uv;
  if (uv) {
    const cols = Math.max(1, uv.tilesX ?? 1);
    const rows = Math.max(1, uv.tilesY ?? 1);
    const rowAnim = uv.animationType === 1;
    const frames = rowAnim ? cols : cols * rows;
    const start = sample(uv.startFrame, phase, rnd(seed, id, 27));
    let t: number;
    if (uv.timeMode === 1) {
      const v = Math.abs(speed * modifier);
      t = clamp01((v - (uv.speedRange?.x ?? 0)) / ((uv.speedRange?.y ?? 1) - (uv.speedRange?.x ?? 0) || 1));
    } else t = mod(norm * (uv.cycles ?? 1), 1);
    const anim = uv.timeMode === 2 ? (age * (uv.fps ?? 30)) / frames : sample(uv.frameOverTime, t, rnd(seed, id, 28));
    const row = uv.rowMode === 1 ? Math.floor(rnd(seed, id, 29) * rows) : Math.min(Math.max(uv.rowIndex ?? 0, 0), rows - 1);
    p.frame = Math.floor(mod(start + anim, 1) * frames) + (rowAnim ? row * cols : 0);
  }
  p.flipU = em.flipU > 0 && (em.flipU >= 1 || rnd(seed, id, 30) < em.flipU);
  p.flipV = em.flipV > 0 && (em.flipV >= 1 || rnd(seed, id, 34) < em.flipV);
  return true;
}

// ---------------------------------------------------------------- materials

/** the game's effect shaders that multiply in the particle / vertex colour, and the ones that read `_Color` */
const VERTEX_COLOR = /\/(Default\/(Transparent|Soft-Transparent|Add|ColorMap-Add)|Particle\/(Uber-Transparent|ColorMap-Transparent|Uber-Brightness)|Brightness\/(Add|Transparent|Billboard-Add|Billboard-Transparent)|Particles\/Unlit)$/;
const USES_COLOR = /\/(Default\/(Transparent|Soft-Transparent)|Particle\/(Uber-Transparent|ColorMap-Transparent)|Brightness\/(Transparent|Billboard-Add|Billboard-Transparent)|Particles\/Unlit)$/;

/** UnityEngine.Rendering.BlendMode -> three blend factor */
const BLEND = [
  THREE.ZeroFactor, THREE.OneFactor, THREE.DstColorFactor, THREE.SrcColorFactor, THREE.OneMinusDstColorFactor,
  THREE.SrcAlphaFactor, THREE.OneMinusSrcColorFactor, THREE.DstAlphaFactor, THREE.OneMinusDstAlphaFactor,
  THREE.SrcAlphaSaturateFactor, THREE.OneMinusSrcAlphaFactor,
] as const;

const PARTICLE_VERTEX = /* glsl */ `
attribute vec3 iPos;
attribute vec3 iSize;
attribute vec3 iRot;
attribute vec4 iColor;
attribute vec4 iUv;
uniform vec4 texST;
uniform vec2 sizeLimit;
uniform vec3 pivot;
uniform vec2 scaleSign;
varying vec4 vColor;
varying vec2 vUv;
varying float vWorldY;

// rotate by z, then x, then y (glTF axes)
vec3 turn(vec3 p, vec3 r) {
  vec3 c = cos(r), s = sin(r);
  p = vec3(c.z * p.x - s.z * p.y, s.z * p.x + c.z * p.y, p.z);
  p = vec3(p.x, c.x * p.y - s.x * p.z, s.x * p.y + c.x * p.z);
  return vec3(c.y * p.x + s.y * p.z, p.y, -s.y * p.x + c.y * p.z);
}

// Unity's min / max particle size: fractions of the view width at the particle's depth
float sizeFactor(vec3 center, float size) {
  float width = max(-center.z, 0.0) * 2.0 / projectionMatrix[0][0];
  float s = max(size, sizeLimit.x * width);
  if (sizeLimit.y >= 0.0) s = min(s, sizeLimit.y * width);
  return size > 1e-6 ? s / size : 0.0;
}

void main() {
  vec2 uv0 = uv;
  vec3 scale = vec3(length(modelMatrix[0].xyz), length(modelMatrix[1].xyz), length(modelMatrix[2].xyz));
  vec4 mv;
#ifdef MESH_PARTICLE
  uv0.y = 1.0 - uv0.y;
  mv = modelViewMatrix * vec4(iPos + turn(position * iSize, iRot), 1.0);
#else
  vec4 center = modelViewMatrix * vec4(iPos, 1.0);
  vec2 corner = (position.xy + pivot.xy) * iSize.xy;
  corner *= sizeFactor(center.xyz, max(iSize.x, iSize.y) * scale.x);
  #if defined(LOCAL_ALIGN)
  mv = modelViewMatrix * vec4(iPos + turn(vec3(-corner.x, corner.y, 0.0), -iRot), 1.0);
  #elif defined(WORLD_ALIGN)
  vec3 wc = (modelMatrix * vec4(iPos, 1.0)).xyz;
  mv = viewMatrix * vec4(wc + turn(vec3(-corner.x, corner.y, 0.0), -iRot) * scale.x, 1.0);
  #elif defined(HORIZONTAL)
  // libunity's horizontal billboard: corners on a circle of radius size / 2, in the world XZ plane
  float hc = cos(-iRot.z), hs = sin(-iRot.z);
  vec2 hxy = mat2(hc, hs, -hs, hc) * corner * 0.7071067811865476;
  vec3 hw = (modelMatrix * vec4(iPos, 1.0)).xyz;
  mv = viewMatrix * vec4(hw + vec3(-hxy.x * scale.x, 0.0, hxy.y * scale.z), 1.0);
  #elif defined(VERTICAL)
  vec3 vw = (modelMatrix * vec4(iPos, 1.0)).xyz;
  vec3 toCam = cameraPosition - vw;
  vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), vec3(toCam.x, 0.0, toCam.z) + vec3(0.0, 0.0, 1e-6)));
  mv = viewMatrix * vec4(vw + (right * corner.x * scale.x + vec3(0.0, corner.y * scale.y, 0.0)), 1.0);
  #else
  float c = cos(iRot.z), s = sin(iRot.z);
  vec2 xy = mat2(c, s, -s, c) * corner * scaleSign * scale.xy;
    #ifdef FACING
  // facing the camera's position rather than its plane
  vec3 f = normalize(-center.xyz);
  vec3 r = normalize(cross(vec3(0.0, 1.0, 0.0), f));
  mv = center + vec4(r * xy.x + cross(f, r) * xy.y, 0.0);
    #else
  mv = center;
  mv.xy += xy;
    #endif
  mv.z -= pivot.z * iSize.x * scale.x;
  #endif
#endif
  gl_Position = projectionMatrix * mv;
  // the sheet cell (Unity uv, v up), then the material's _MainTex_ST, sampled from an unflipped texture
  vec2 su = iUv.zw + uv0 * iUv.xy;
  su = su * texST.xy + texST.zw;
  vUv = vec2(su.x, 1.0 - su.y);
  vColor = iColor;
#ifdef SOFT_FLOOR
  vWorldY = (inverse(viewMatrix) * mv).y;
#endif
}`;

const MESH_VERTEX = /* glsl */ `
uniform vec4 texST;
varying vec4 vColor;
varying vec2 vUv;
varying float vWorldY;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * viewMatrix * world;
  vec2 su = vec2(uv.x, 1.0 - uv.y) * texST.xy + texST.zw;
  vUv = vec2(su.x, 1.0 - su.y);
#if defined(USE_COLOR_ALPHA)
  vColor = color;
#elif defined(USE_COLOR)
  vColor = vec4(color, 1.0);
#else
  vColor = vec4(1.0);
#endif
  vWorldY = world.y;
}`;

const FRAGMENT = /* glsl */ `
uniform sampler2D map;
uniform vec4 tint;
uniform vec2 soft;
uniform float alphaClip;
uniform float sekaiGlow, sekaiAll, sekaiBright, sekaiIntensity;
varying vec4 vColor;
varying vec2 vUv;
varying float vWorldY;
void main() {
  vec4 c = tint;
#ifdef PARTICLE_COLOR
  c *= vColor;
#endif
#ifdef USE_MAP
  vec4 tex = texture2D(map, vUv);
  #ifdef ALPHA_CLIP
  if (tex.a < alphaClip) discard;
  #endif
  c *= tex;
#endif
#ifdef SOFT_FLOOR
  c *= clamp(vWorldY * soft.y + soft.x, 0.0, 1.0);
#endif
#ifdef PREMULTIPLY
  c.rgb *= c.a;
#endif
#ifdef GLOW
  c.rgb *= sekaiGlow * sekaiAll;
  // the brightness target (the bloom's source, SV_Target2): colour × sekaiIntensity (MvEnvironment's
  // brightnessScale), the others black
  if (sekaiBright > 0.5) c *= sekaiIntensity;
#else
  if (sekaiBright > 0.5) c.rgb = vec3(0.0);
#endif
  gl_FragColor = c;
}`;

type DrawKind = "billboard" | "mesh-particle" | "mesh";

/** an effect material's animatable state (Unity's per-renderer material copy) */
interface MaterialState { material: THREE.ShaderMaterial; def: MaterialDef; color: number[]; st: number[] }

function tintOf(def: MaterialDef): number[] {
  if (!USES_COLOR.test(def.shader)) return [1, 1, 1, 1];
  const key = def.shaderProperties?._BaseColor && !def.shaderProperties?._Color ? "_BaseColor" : "_Color";
  const c = def.colors?.[key] ?? def.color ?? [1, 1, 1, 1];
  return [c[0] ?? 1, c[1] ?? 1, c[2] ?? 1, c[3] ?? 1];
}

function mainTexture(def: MaterialDef): TextureSpec | undefined {
  return def.textures?._MainTex ?? def.textures?._BaseMap;
}

/** The game's effect shader as a gamma-space ShaderMaterial for a particle draw or an effect mesh. */
function effectMaterial(def: MaterialDef, state: RenderState | undefined, kind: DrawKind, map: THREE.Texture | null, rd?: RendererDef, vertexColors = false): THREE.ShaderMaterial {
  const shader = def.shader ?? "";
  const defines: Record<string, string> = {};
  if (map) defines.USE_MAP = "";
  if (VERTEX_COLOR.test(shader) && (kind !== "mesh" || vertexColors)) defines.PARTICLE_COLOR = "";
  if (/Brightness\/Add$/.test(shader)) defines.PREMULTIPLY = "";
  if (/Soft-Transparent$/.test(shader)) defines.SOFT_FLOOR = "";
  if (/Uber-Opaque$/.test(shader)) defines.ALPHA_CLIP = "";
  if (/\/Brightness\/|Uber-Brightness$/.test(shader)) defines.GLOW = "";
  if (kind === "mesh-particle") defines.MESH_PARTICLE = "";
  if (kind === "billboard") {
    const mode = rd?.renderMode ?? 0;
    const align = rd?.m_RenderAlignment ?? 0;
    if (mode === 2) defines.HORIZONTAL = "";
    else if (mode === 3) defines.VERTICAL = "";
    else if (align === 2) defines.LOCAL_ALIGN = "";
    else if (align === 1) defines.WORLD_ALIGN = "";
    else if (align === 3) defines.FACING = "";
  }
  const spec = mainTexture(def);
  const st = [...(spec?.scale ?? [1, 1]), ...(spec?.offset ?? [0, 0])];
  const soft = def.colors?._Soft ?? [0, 0, 0, 1];
  const pivot = rd?.renderMode === 0 || rd?.renderMode === undefined ? rd?.m_Pivot : undefined;
  const m = new THREE.ShaderMaterial({
    name: def.name,
    defines,
    uniforms: {
      map: { value: map },
      tint: { value: new THREE.Vector4().fromArray(tintOf(def)) },
      texST: { value: new THREE.Vector4().fromArray(st) },
      soft: { value: new THREE.Vector2(soft[2] ?? 0, soft[3] ?? 1) },
      alphaClip: { value: def.floats?._AlphaClip ?? 0 },
      sizeLimit: { value: new THREE.Vector2(rd?.m_MinParticleSize ?? 0, rd?.m_MaxParticleSize ?? -1) },
      pivot: { value: new THREE.Vector3(pivot?.x ?? 0, pivot?.y ?? 0, pivot?.z ?? 0) },
      scaleSign: { value: new THREE.Vector2(1, 1) },
      sekaiGlow: stageLight.sekaiGlow,
      sekaiAll: stageLight.sekaiAll,
      sekaiBright: stageLight.sekaiBright,
      sekaiIntensity: { value: (({ intensity, half }) => (intensity ? def.floats?._Intensity ?? 1 : 1) * (half ? 0.5 : 1))(brightnessScale(shader)) },
    },
    vertexShader: kind === "mesh" ? MESH_VERTEX : PARTICLE_VERTEX,
    fragmentShader: FRAGMENT,
    vertexColors: kind === "mesh" && vertexColors,
    toneMapped: false,
  });
  // blend, depth and culling from the renderer's resolved pass state
  const blend = state?.blend;
  const src = blend?.src !== undefined ? BLEND[blend.src] : THREE.OneFactor;
  const dst = blend?.dst !== undefined ? BLEND[blend.dst] : THREE.ZeroFactor;
  const opaque = src === THREE.OneFactor && dst === THREE.ZeroFactor;
  m.transparent = state?.transparent ?? !opaque;
  if (!opaque) {
    m.blending = THREE.CustomBlending;
    m.blendSrc = src as THREE.BlendingSrcFactor;
    m.blendDst = dst as THREE.BlendingDstFactor;
    if (blend?.srcAlpha !== undefined) m.blendSrcAlpha = BLEND[blend.srcAlpha] as THREE.BlendingSrcFactor;
    if (blend?.dstAlpha !== undefined) m.blendDstAlpha = BLEND[blend.dstAlpha] as THREE.BlendingDstFactor;
  } else m.blending = THREE.NoBlending;
  m.depthWrite = state?.depthWrite ?? opaque;
  m.depthTest = state?.depthTest !== false;
  // billboards face the camera (a local-aligned one is mirrored into glTF axes, which flips its winding)
  m.side = kind === "billboard" || state?.side === "double" ? THREE.DoubleSide : state?.side === "back" ? THREE.BackSide : THREE.FrontSide;
  return m;
}

// ---------------------------------------------------------------- instances

/** one particle system in an instance: its node and its draws */
interface SystemDraw {
  em: Emitter;
  node: THREE.Object3D;
  /** its renderer draws (none for a system that only feeds sub-emitters) */
  meshes: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>[];
  attrs: { pos: THREE.InstancedBufferAttribute; size: THREE.InstancedBufferAttribute; rot: THREE.InstancedBufferAttribute; color: THREE.InstancedBufferAttribute; uv: THREE.InstancedBufferAttribute } | null;
  /** simulation space → effects root, this frame */
  sim: THREE.Matrix4;
  up: number[];
  /** shown this frame (its node chain is active) */
  live: boolean;
  parents: { draw: SystemDraw; link: SubLink }[];
}

interface Instance {
  object: THREE.Object3D;
  authored: THREE.Matrix4;
  nodes: Map<string, THREE.Object3D>;
  rest: { node: THREE.Object3D; p: THREE.Vector3; q: THREE.Quaternion; s: THREE.Vector3; visible: boolean }[];
  materials: { node: string; name: string; state: MaterialState; mesh: THREE.Mesh }[];
  systems: SystemDraw[];
}

interface Lane { prefabKey: string; entries: Entry[]; instance: Instance | null }

const Y180 = new THREE.Matrix4().makeRotationY(Math.PI);
const LIVE_EFFECT = /^(|Effect|Live Effect Track(?: \(\d+\))?)$/;
/** Sekai.CameraDecoration.Distance (m) */
const DECORATION_DISTANCE = 0.15;

export async function loadMvEffects(base: string, signal?: AbortSignal): Promise<MvEffects | null> {
  const r = await fetch(`${base}/effects.json`, { signal });
  if (r.status === 404 || r.status === 403) return null;
  if (!r.ok) throw new Error(`effects.json: HTTP ${r.status}`);
  const data = (await r.json()) as EffectsJson;
  if (data.format !== "pjsk-3d-effects/1") throw new Error(`effects.json: unknown format ${data.format}`);
  const entries = data.entries.filter((e) => !e.muted && data.prefabs[e.prefabKey ?? ""]);
  if (!entries.length) return null;

  // the geometry; its own materials and images are replaced by ours
  const loader = new GLTFLoader().setResourcePath(`${base}/`);
  loader.register((parser: GLTFParser) => {
    parser.loadTextureImage = () => Promise.resolve(null as unknown as THREE.Texture);
    return { name: "pjsk_effects_no_textures" };
  });
  const gltf = await loader.loadAsync(`${base}/${data.geometry}`);
  if (signal?.aborted) throw new DOMException("aborted", "AbortError");
  const templates = new Map<string, THREE.Object3D>();
  const meshTemplates = new Map<string, THREE.Object3D>();
  const sourceMaterials = new Set<THREE.Material>();
  gltf.scene.traverse((o) => {
    if (o.userData.stageId) templates.set(String(o.userData.stageId), o);
    if (o.userData.effectsMesh) meshTemplates.set(String(o.userData.effectsMesh), o);
    const m = (o as THREE.Mesh).material;
    for (const x of Array.isArray(m) ? m : m ? [m] : []) sourceMaterials.add(x);
  });

  // textures, raw (the game multiplies texels as stored)
  const textures = new Map<string, Promise<THREE.Texture | null>>();
  const texLoader = new THREE.TextureLoader();
  const loadTexture = (spec: TextureSpec | undefined): Promise<THREE.Texture | null> => {
    if (!spec?.uri) return Promise.resolve(null);
    const clampU = spec.sampler?.m_WrapU === 1;
    const clampV = spec.sampler?.m_WrapV === 1;
    const key = `${spec.uri}|${clampU}|${clampV}`;
    let p = textures.get(key);
    if (!p) {
      p = texLoader.loadAsync(`${base}/${spec.uri}`).then(
        (tex) => {
          tex.flipY = false;
          tex.colorSpace = THREE.NoColorSpace;
          tex.wrapS = clampU ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
          tex.wrapT = clampV ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
          return tex;
        },
        (e) => {
          console.warn("[mv] effect texture:", spec.uri, e);
          return null;
        },
      );
      textures.set(key, p);
    }
    return p;
  };
  const usedMaterials = new Set<string>();
  for (const e of entries) {
    const prefab = data.prefabs[e.prefabKey!];
    for (const s of prefab.systems ?? []) for (const m of s.renderer?.materials ?? []) if (m) usedMaterials.add(m);
  }
  for (const n of data.nodes) for (const rm of n.rendererMaterials ?? []) for (const m of rm.materials ?? []) usedMaterials.add(m);
  const texOf = new Map<string, THREE.Texture | null>();
  await Promise.all([...usedMaterials].map(async (name) => texOf.set(name, await loadTexture(data.materials[name] ? mainTexture(data.materials[name]) : undefined))));
  if (signal?.aborted) throw new DOMException("aborted", "AbortError");

  const nodeDefs = new Map(data.nodes.map((n) => [n.id, n]));
  const emitters = new Map<string, Emitter[]>();
  /** a prefab's emitters, sub-emitter links resolved by the systems' source path ids */
  const prefabEmitters = (key: string): Emitter[] => {
    let list = emitters.get(key);
    if (list) return list;
    list = (data.prefabs[key].systems ?? []).map(prepareEmitter);
    emitters.set(key, list);
    const byPath = new Map(list.map((em) => [em.def.source?.pathId, em]));
    for (const em of list) {
      const sm = em.def.unsupportedModules?.SubModule;
      if (!sm?.enabled) continue;
      for (const s of sm.subEmitters ?? []) {
        const child = byPath.get(s.emitter?.m_PathID);
        if (!child || child === em || (s.type !== 0 && s.type !== 2)) continue;
        child.isSub = true;
        em.subs.push({ child, type: s.type, inherit: s.properties ?? 0, probability: s.emitProbability ?? 1 });
      }
    }
    // a sub-emitter's particles: its own peak for every parent particle alive
    for (const child of list) {
      if (!child.isSub) continue;
      const parents = list.filter((em) => em.subs.some((l) => l.child === child));
      const total = parents.reduce((n, em) => n + Math.min(em.maxParticles, em.peak) * child.peak, 0);
      child.capacity = Math.max(0, Math.min(4096, child.maxParticles, total));
    }
    return list;
  };

  const root = new THREE.Group();
  root.name = "mv-effects";
  const ownedMaterials = new Set<THREE.Material>();
  const ownedGeometries = new Set<THREE.BufferGeometry>();
  const plane = new THREE.PlaneGeometry(1, 1);
  ownedGeometries.add(plane);

  const buildInstance = (prefabKey: string): Instance | null => {
    const prefab = data.prefabs[prefabKey];
    const template = templates.get(prefab.root);
    if (!template) return null;
    const object = cloneSkinned(template);
    const authored = new THREE.Matrix4().compose(object.position, object.quaternion, object.scale);
    object.matrixAutoUpdate = false;
    const nodes = new Map<string, THREE.Object3D>();
    const rest: Instance["rest"] = [];
    const materials: Instance["materials"] = [];
    object.traverse((o) => {
      const id = o.userData.stageId ? String(o.userData.stageId) : null;
      if (id) {
        nodes.set(id, o);
        o.visible = nodeDefs.get(id)?.active !== false;
        rest.push({ node: o, p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone(), visible: o.visible });
      }
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      // the effect's own meshes: the renderer's slot state and our material
      const ownerId = id ?? (o.parent?.userData.stageId ? String(o.parent.userData.stageId) : "");
      const nodeDef = nodeDefs.get(ownerId);
      const renderer = nodeDef?.rendererMaterials?.find((x) => x.rendererType !== 199);
      const swap = (src: THREE.Material) => {
        const def = data.materials[src.name];
        if (!def) return src;
        const slot = renderer?.materialSlots?.find((x) => x.material === src.name);
        const m = effectMaterial(def, slot?.renderState, "mesh", texOf.get(src.name) ?? null, undefined, !!mesh.geometry.getAttribute("color"));
        ownedMaterials.add(m);
        materials.push({ node: ownerId, name: src.name, mesh, state: { material: m, def, color: tintOf(def), st: [...(m.uniforms.texST.value as THREE.Vector4).toArray()] } });
        mesh.renderOrder = (slot?.renderQueue ?? def.renderQueue ?? 3000) + (renderer?.sorting?.m_SortingOrder ?? 0) / 65536;
        if (nodeDef?.rendererEnabled === false) m.visible = false;
        return m;
      };
      mesh.material = Array.isArray(mesh.material) ? mesh.material.map(swap) : swap(mesh.material);
      mesh.frustumCulled = false;
    });
    // the particle systems: one instanced draw per renderer mesh
    const systems: SystemDraw[] = [];
    const ems = prefabEmitters(prefabKey);
    for (const em of ems) {
      const def = em.def;
      const node = nodes.get(def.node);
      if (!node || !on(def.EmissionModule)) continue;
      const rd = def.renderer ?? {};
      const drawn = rd.enabled !== false && rd.renderMode !== 5 && em.capacity > 0 && (rd.materials ?? []).some((m) => m);
      const feeds = em.subs.length > 0;
      if (!drawn && !feeds) continue;
      const sd: SystemDraw = { em, node, meshes: [], attrs: null, sim: new THREE.Matrix4(), up: [0, 1, 0], live: false, parents: [] };
      if (drawn) {
        const cap = em.capacity;
        const attr = (n: number) => new THREE.InstancedBufferAttribute(new Float32Array(cap * n), n).setUsage(THREE.DynamicDrawUsage);
        sd.attrs = { pos: attr(3), size: attr(3), rot: attr(3), color: attr(4), uv: attr(4) };
        const sources: { geometry: THREE.BufferGeometry; material: string | null }[] = [];
        if (rd.renderMode === 4) {
          meshTemplates.get(rd.mesh ?? "")?.traverse((o) => {
            const m = o as THREE.Mesh;
            if (m.isMesh) sources.push({ geometry: m.geometry, material: (Array.isArray(m.material) ? m.material[0] : m.material)?.name || null });
          });
        } else sources.push({ geometry: plane, material: null });
        for (const src of sources) {
          const matName = (src.material && data.materials[src.material] ? src.material : null) ?? rd.materials?.find((m) => m) ?? null;
          const mdef = matName ? data.materials[matName] : undefined;
          if (!matName || !mdef) continue;
          const slot = rd.materialSlots?.find((x) => x.material === matName) ?? rd.materialSlots?.[0];
          const geometry = new THREE.InstancedBufferGeometry();
          geometry.index = src.geometry.index;
          geometry.setAttribute("position", src.geometry.getAttribute("position"));
          geometry.setAttribute("uv", src.geometry.getAttribute("uv") ?? new THREE.BufferAttribute(new Float32Array(src.geometry.getAttribute("position").count * 2), 2));
          geometry.setAttribute("iPos", sd.attrs.pos);
          geometry.setAttribute("iSize", sd.attrs.size);
          geometry.setAttribute("iRot", sd.attrs.rot);
          geometry.setAttribute("iColor", sd.attrs.color);
          geometry.setAttribute("iUv", sd.attrs.uv);
          geometry.instanceCount = 0;
          geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
          ownedGeometries.add(geometry);
          const material = effectMaterial(mdef, slot?.renderState, rd.renderMode === 4 ? "mesh-particle" : "billboard", texOf.get(matName) ?? null, rd);
          ownedMaterials.add(material);
          const mesh = new THREE.Mesh(geometry, material);
          mesh.name = `mv-particles ${def.name ?? def.id}`;
          mesh.frustumCulled = false;
          mesh.matrixAutoUpdate = false;
          mesh.renderOrder = (slot?.renderQueue ?? mdef.renderQueue ?? 3000) + (rd.m_SortingOrder ?? 0) / 65536;
          root.add(mesh);
          sd.meshes.push(mesh);
        }
      }
      systems.push(sd);
    }
    for (const sd of systems) {
      for (const link of sd.em.subs) {
        const child = systems.find((x) => x.em === link.child);
        if (child) child.parents.push({ draw: sd, link });
      }
    }
    root.add(object);
    return { object, authored, nodes, rest, materials, systems };
  };

  // clips of a prefab that never overlap share an instance
  const lanes: Lane[] = [];
  for (const e of [...entries].sort((a, b) => (a.start ?? 0) - (b.start ?? 0))) {
    const [from] = entrySpan(e);
    const lane = lanes.find((l) => l.prefabKey === e.prefabKey && l.entries.every((x) => entrySpan(x)[1] <= from));
    if (lane) lane.entries.push(e);
    else lanes.push({ prefabKey: e.prefabKey!, entries: [e], instance: null });
  }
  for (const lane of lanes) lane.instance = buildInstance(lane.prefabKey);
  // the GLB's materials we replaced (any we couldn't stay, and are freed with the rest)
  root.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    for (const x of Array.isArray(m) ? m : m ? [m] : []) if (sourceMaterials.delete(x)) ownedMaterials.add(x);
  });
  for (const m of sourceMaterials) m.dispose();

  // ---------------------------------------------------------------- per frame

  const births = new Births();
  const subBirths = new Births();
  const particle = newParticle();
  const parentState = newParticle();
  const subStart: SubStart = { origin: [0, 0, 0], color: [1, 1, 1, 1], size: null };
  const rootInv = new THREE.Matrix4();
  const parentWorld = new THREE.Matrix4();
  const m4 = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scl = new THREE.Vector3();
  const sgn = new THREE.Vector3();
  const vA = new THREE.Vector3();
  const qA = new THREE.Quaternion();
  const qB = new THREE.Quaternion();
  const toChild = new THREE.Matrix4();
  const viewFromSim = new THREE.Matrix4();
  const simFromView = new THREE.Matrix4();

  /** where an entry's prefab goes: its binding's world matrix (null: not there now) */
  const bindingMatrix = (e: Entry, camera: THREE.PerspectiveCamera, resolve?: (b: string, n: string) => THREE.Object3D | null): THREE.Matrix4 | null => {
    const binding = e.binding ?? "";
    const name = e.parentNodeName ?? "";
    if (LIVE_EFFECT.test(binding) && !name) return parentWorld.identity();
    if (binding === "MainCamera" || binding.startsWith("SubCamera")) {
      if (binding !== "MainCamera") return null;
      // Unity's camera looks along its +Z; three's along −Z
      parentWorld.copy(camera.matrixWorld).multiply(Y180);
      if (name === "CameraDecoration") {
        // Sekai.CameraDecoration: 0.15 m ahead of the lens, scaled by 0.15 · tan(vfov / 2)
        const k = DECORATION_DISTANCE * Math.tan((camera.fov * Math.PI) / 360);
        parentWorld.multiply(m4.makeTranslation(0, 0, DECORATION_DISTANCE)).multiply(m4.makeScale(k, k, k));
      }
      return parentWorld;
    }
    const node = resolve?.(binding, name) ?? null;
    if (!node) return null;
    for (let n: THREE.Object3D | null = node; n; n = n.parent) if (!n.visible) return null;
    node.updateWorldMatrix(true, false);
    return parentWorld.copy(node.matrixWorld);
  };

  /** the entry's animation at clip time `local`: node transforms, activity, material channels */
  const animate = (inst: Instance, e: Entry, local: number) => {
    for (const r of inst.rest) {
      r.node.position.copy(r.p);
      r.node.quaternion.copy(r.q);
      r.node.scale.copy(r.s);
      r.node.visible = r.visible;
    }
    for (const m of inst.materials) {
      m.state.color = tintOf(m.state.def);
      const spec = mainTexture(m.state.def);
      m.state.st = [...(spec?.scale ?? [1, 1]), ...(spec?.offset ?? [0, 0])];
      m.state.material.visible = nodeDefs.get(m.node)?.rendererEnabled !== false;
    }
    const anim = e.animation ? data.animations[e.animation] : undefined;
    if (anim?.channels?.length) {
      const fps = anim.fps ?? 30;
      const time = anim.loop && (anim.duration ?? 0) > 0 ? mod(local, anim.duration!) : local;
      for (const ch of anim.channels) {
        const node = inst.nodes.get(ch.node);
        if (ch.property === "material") {
          const v = materialChannel(ch, time, fps);
          if (v === undefined) continue;
          const prop = ch.target?.property ?? "";
          const comp = ch.target?.component ?? "";
          for (const m of inst.materials) {
            if (m.node !== ch.node || (ch.target?.materialName && m.name !== ch.target.materialName)) continue;
            if (prop === "_Color" || prop === "_BaseColor") {
              const i = "rgba".indexOf(comp);
              if (i >= 0 && USES_COLOR.test(m.state.def.shader)) m.state.color[i] = v;
            } else if (prop === "_MainTex_ST" || prop === "_BaseMap_ST") {
              const i = "xyzw".indexOf(comp);
              if (i >= 0) m.state.st[i] = v;
            }
          }
          continue;
        }
        const values = ch.values;
        if (!node || !values?.length) continue;
        if (ch.property === "position" || ch.property === "scale") {
          const { i, j, w } = sampleSpan(values.length, time, fps);
          const a = values[i] as number[];
          const b = values[j] as number[];
          (ch.property === "position" ? node.position : node.scale).set(a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w, a[2] + (b[2] - a[2]) * w);
        } else if (ch.property === "quaternion") {
          const { i, j, w } = sampleSpan(values.length, time, fps);
          node.quaternion.copy(qA.fromArray(values[i] as number[]).slerp(qB.fromArray(values[j] as number[]), w));
        } else if (ch.property === "m_IsActive" || ch.property === "m_Enabled") {
          const active = !!values[Math.min(Math.max(Math.floor(time * fps + 1e-4), 0), values.length - 1)];
          if (ch.property === "m_IsActive") node.visible = active;
          else for (const m of inst.materials) if (m.node === ch.node) m.state.material.visible = active;
        }
      }
    }
    for (const m of inst.materials) {
      (m.state.material.uniforms.tint.value as THREE.Vector4).fromArray(m.state.color);
      (m.state.material.uniforms.texST.value as THREE.Vector4).fromArray(m.state.st);
    }
  };

  /**
   * A system's simulation space: its node, with the scale its scaling mode keeps (Hierarchy: all of it;
   * Local: its own; Shape: none, the shape is scaled instead).
   */
  const simulationMatrix = (sd: SystemDraw, out: THREE.Matrix4) => {
    const mode = sd.em.def.simulation?.scalingMode ?? sd.em.def.scalingMode ?? 0;
    const node = sd.node;
    if (mode !== 1 && mode !== 2) return out.copy(node.matrixWorld);
    m4.copy(node.matrixWorld);
    const own = node.scale;
    if (own.x * own.y * own.z < 0) m4.scale(sgn.set(Math.sign(own.x) || 1, Math.sign(own.y) || 1, Math.sign(own.z) || 1));
    m4.decompose(pos, quat, scl);
    return out.compose(pos, quat, mode === 2 ? scl.set(1, 1, 1) : node.scale);
  };

  /** One instance from a particle: Unity x negated into glTF axes (and the y / z rotations with it). */
  const writeParticle = (sd: SystemDraw, k: number, p: Particle) => {
    const a = sd.attrs!;
    const P = a.pos.array as Float32Array;
    const S = a.size.array as Float32Array;
    const R = a.rot.array as Float32Array;
    const C = a.color.array as Float32Array;
    const U = a.uv.array as Float32Array;
    const i3 = k * 3;
    const i4 = k * 4;
    P[i3] = -p.pos[0]; P[i3 + 1] = p.pos[1]; P[i3 + 2] = p.pos[2];
    S[i3] = p.size[0]; S[i3 + 1] = p.size[1]; S[i3 + 2] = p.size[2];
    R[i3] = p.rot[0]; R[i3 + 1] = -p.rot[1]; R[i3 + 2] = -p.rot[2];
    C[i4] = p.color[0]; C[i4 + 1] = p.color[1]; C[i4 + 2] = p.color[2]; C[i4 + 3] = p.color[3];
    // the sheet cell in Unity uv (row 0 at the top), mirrored for a flipped particle
    const uv = sd.em.uv;
    const cols = uv ? Math.max(1, uv.tilesX ?? 1) : 1;
    const rows = uv ? Math.max(1, uv.tilesY ?? 1) : 1;
    const w = 1 / cols;
    const h = 1 / rows;
    const u0 = (p.frame % cols) * w;
    const v0 = 1 - ((Math.floor(p.frame / cols) % rows) + 1) * h;
    U[i4] = p.flipU ? -w : w;
    U[i4 + 1] = p.flipV ? -h : h;
    U[i4 + 2] = p.flipU ? u0 + w : u0;
    U[i4 + 3] = p.flipV ? v0 + h : v0;
  };

  /** a negative scale on the system mirrors its view billboards (pjsk.cleista.cc's particleScaleSign) */
  const scaleSign = (sd: SystemDraw, out: THREE.Vector2) => {
    const mode = sd.em.def.simulation?.scalingMode ?? sd.em.def.scalingMode ?? 0;
    if (mode === 2) return out.set(1, 1);
    let x = sd.node.scale.x;
    let y = sd.node.scale.y;
    if (mode === 0) for (let n = sd.node.parent; n; n = n.parent) { x *= n.scale.x; y *= n.scale.y; }
    return out.set(x < 0 ? -1 : 1, y < 0 ? -1 : 1);
  };

  /** Every particle of a system alive at clip time `local` (its clock: delay, speed, prewarm), oldest first, up to its capacity. */
  const gather = (sd: SystemDraw, local: number): number => {
    const em = sd.em;
    if (em.isSub) return gatherSub(sd, local);
    const clock = (local - em.delay) * em.speed + em.prewarm;
    if (clock < 0) return 0;
    births.n = 0;
    collectBirths(em, Math.max(em.floor, clock - em.maxLife), clock, births);
    const order = births.sorted();
    let n = 0;
    for (let k = 0; k < order.length && n < em.capacity; k++) {
      const i = order[k];
      if (!evaluate(em, births.t[i], births.id[i], births.si[i], births.sc[i], clock, sd.up, particle)) continue;
      writeParticle(sd, n++, particle);
    }
    return n;
  };

  /**
   * A sub-emitter's particles: for each parent particle, the child system plays from its birth (while it lives)
   * or its death, each child particle starting where the parent particle was then.
   */
  const gatherSub = (sd: SystemDraw, local: number): number => {
    const em = sd.em;
    let n = 0;
    for (const { draw: parent, link } of sd.parents) {
      const pe = parent.em;
      // the parent's clock (the child runs on its parent's)
      const clock = (local - pe.delay) * pe.speed + pe.prewarm;
      if (clock < 0) continue;
      // parent space → child space (both Unity local: mirror, map, mirror back)
      toChild.copy(sd.sim).invert().multiply(parent.sim);
      births.n = 0;
      const reach = link.type === 0 ? pe.maxLife + em.maxLife : pe.maxLife + em.maxLife + em.duration;
      collectBirths(pe, Math.max(pe.floor, clock - reach), clock, births);
      const order = births.sorted();
      for (let k = 0; k < order.length && n < em.capacity; k++) {
        const pi = order[k];
        const pb = births.t[pi];
        const pid = births.id[pi];
        const pl = lifetimeOf(pe, pb, pid);
        if (link.probability < 1 && rnd(pe.seed, pid, 70) >= link.probability) continue;
        // the child's own clock starts at the trigger
        const trigger = link.type === 0 ? pb : pb + pl;
        const childClock = clock - trigger;
        if (childClock < 0) continue;
        subBirths.n = 0;
        const last = link.type === 0 ? Math.min(childClock, pl) : childClock;
        collectBirths(em, Math.max(0, childClock - em.maxLife), last, subBirths, true, link.type === 0);
        const corder = subBirths.sorted();
        for (let c = 0; c < corder.length && n < em.capacity; c++) {
          const ci = corder[c];
          const tb = subBirths.t[ci];
          const at = trigger + tb;
          if (!evaluate(pe, pb, pid, births.si[pi], births.sc[pi], link.type === 0 ? at : Math.min(at, pb + pl - 1e-6), parent.up, parentState)) continue;
          vA.set(-parentState.pos[0], parentState.pos[1], parentState.pos[2]).applyMatrix4(toChild);
          subStart.origin[0] = -vA.x;
          subStart.origin[1] = vA.y;
          subStart.origin[2] = vA.z;
          subStart.color = link.inherit & 1 ? parentState.color : null;
          subStart.size = link.inherit & 2 ? parentState.size[0] : null;
          const cid = (Math.imul(pid | 0, 0x2c1b3c6d) ^ (subBirths.id[ci] | 0)) | 0;
          if (!evaluate(em, tb, cid, subBirths.si[ci], subBirths.sc[ci], childClock, sd.up, particle, subStart)) continue;
          writeParticle(sd, n++, particle);
        }
      }
    }
    return n;
  };

  /** the draws' sort point: the particles' centre pushed along the view ray by the sorting fudge (Unity's sort) */
  const placeSortPoint = (sd: SystemDraw, count: number, camera: THREE.PerspectiveCamera) => {
    const a = sd.attrs!.pos.array as Float32Array;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = 0; i < count; i++) {
      const x = a[i * 3], y = a[i * 3 + 1], z = a[i * 3 + 2];
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
    viewFromSim.multiplyMatrices(camera.matrixWorldInverse, sd.sim);
    vA.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2).applyMatrix4(viewFromSim);
    const depth = -vA.z;
    const near = Math.max(camera.near, 1e-6);
    const key = depth + (sd.em.def.renderer?.m_SortingFudge ?? 0);
    const knee = 2 * near;
    const target = key >= knee ? key : near + (near * knee) / (2 * knee - key);
    if (depth > 1e-9) vA.multiplyScalar(target / depth);
    else vA.set(0, 0, -target);
    simFromView.copy(viewFromSim).invert();
    vA.applyMatrix4(simFromView);
    for (const m of sd.meshes) m.geometry.boundingSphere!.center.copy(vA);
  };

  const hide = (inst: Instance) => {
    inst.object.visible = false;
    for (const sd of inst.systems) for (const m of sd.meshes) m.visible = false;
  };

  let disposed = false;
  return {
    root,
    update(t, camera, resolveParent) {
      if (disposed) return;
      camera.updateMatrixWorld();
      root.updateWorldMatrix(true, false);
      rootInv.copy(root.matrixWorld).invert();
      for (const lane of lanes) {
        const inst = lane.instance;
        if (!inst) continue;
        let entry: Entry | null = null;
        let local: number | null = null;
        for (const e of lane.entries) {
          local = effectTime(e, t);
          if (local !== null) {
            entry = e;
            break;
          }
        }
        const parent = entry ? bindingMatrix(entry, camera, resolveParent) : null;
        if (!entry || local === null || !parent) {
          hide(inst);
          continue;
        }
        animate(inst, entry, local);
        // the prefab root's own (possibly animated) transform, under its binding
        inst.authored.compose(inst.object.position, inst.object.quaternion, inst.object.scale);
        inst.object.matrix.copy(rootInv).multiply(parent).multiply(inst.authored);
        inst.object.visible = true;
        inst.object.updateMatrixWorld(true);
        // systems: their space this frame, then their particles
        for (const sd of inst.systems) {
          let live = true;
          for (let n: THREE.Object3D | null = sd.node; n && live; n = n.parent) {
            if (!n.visible) live = false;
            if (n === inst.object) break;
          }
          sd.live = live;
          simulationMatrix(sd, sd.sim);
          if (sd.em.gravity) {
            sd.node.getWorldQuaternion(qA);
            vA.set(0, 1, 0).applyQuaternion(qA.invert());
            sd.up[0] = -vA.x;
            sd.up[1] = vA.y;
            sd.up[2] = vA.z;
          }
        }
        for (const sd of inst.systems) {
          if (!sd.meshes.length) continue;
          const count = sd.live ? gather(sd, local) : 0;
          for (const m of sd.meshes) {
            m.matrix.multiplyMatrices(rootInv, sd.sim);
            m.geometry.instanceCount = count;
            m.visible = count > 0;
            scaleSign(sd, m.material.uniforms.scaleSign.value as THREE.Vector2);
          }
          if (!count) continue;
          for (const attr of Object.values(sd.attrs!)) {
            attr.clearUpdateRanges();
            attr.addUpdateRange(0, count * attr.itemSize);
            attr.needsUpdate = true;
          }
          placeSortPoint(sd, count, camera);
        }
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      root.removeFromParent();
      for (const m of ownedMaterials) m.dispose();
      for (const g of ownedGeometries) g.dispose();
      gltf.scene.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
      for (const p of textures.values()) p.then((tex) => tex?.dispose());
    },
  };
}

/** a material channel at clip time: its curve (stepped / linear / cubic coefficients) or its frames */
function materialChannel(ch: Channel, time: number, fps: number): number | undefined {
  const curve = ch.curve;
  if (curve?.keys?.length) {
    const keys = curve.keys;
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (keys[mid][0] <= time) lo = mid + 1;
      else hi = mid;
    }
    const i = Math.max(0, lo - 1);
    const [start, value] = keys[i];
    if (i + 1 === keys.length || time <= start || curve.stepped) return value;
    const [end, next] = keys[i + 1];
    const d = time - start;
    if (curve.linear) return value + ((next - value) * d) / (end - start);
    const c = Array.isArray(curve.coefficients) ? curve.coefficients[i] : curve.coefficients?.[String(start)];
    return c ? ((c[0] * d + c[1]) * d + c[2]) * d + value : value;
  }
  const values = ch.values as number[] | undefined;
  if (!values?.length) return undefined;
  const f = Math.max(0, Math.min(values.length - 1, time * fps));
  const i = Math.floor(f);
  const a = values[i];
  const b = values[Math.min(i + 1, values.length - 1)];
  return ch.interpolation === "step" ? a : a + (b - a) * (f - i);
}
