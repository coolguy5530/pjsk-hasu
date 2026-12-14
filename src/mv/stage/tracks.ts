/**
 * The MV's stage tracks (`pjsk-3d-stage/1` tracks / lightTracks: Unity Timeline animation clips baked per
 * target node and property), sampled as Unity's Timeline plays them: clip time = (t − start) · timeScale +
 * clipIn, outside the clip held / looped / ping-ponged / continued per its pre- and post-extrapolation (for
 * up to its extrapolation window), the source clip looped when it loops; overlapping clips of one track
 * crossfade by their ease / blend weights.
 *
 * A track's keys are either `values` (frames at `fps`) or `channels` (one AnimationCurve per component:
 * stepped, linear or cubic segments with precomputed coefficients); rotation channels may be Unity Euler
 * angles (`eulerOrder`). Values are in glTF axes except Euler channels, which are Unity degrees.
 */
export type Value = number | number[];

export interface Channel {
  times: number[];
  values: number[];
  interpolation?: string;
  /** per segment: cubic a, b, c, d in dt = t − times[i] */
  coefficients?: number[][];
}

export interface Track {
  target: string;
  property: string;
  trackId?: string;
  clip?: string;
  fps?: number;
  start?: number;
  duration?: number;
  clipIn?: number;
  timeScale?: number;
  sampleStart?: number;
  sampleDuration?: number;
  sourceDuration?: number;
  sourceLoop?: boolean;
  loopMode?: number;
  interpolation?: string;
  preExtrapolation?: number;
  postExtrapolation?: number;
  preExtrapolationTime?: number | null;
  postExtrapolationTime?: number | null;
  easeIn?: number;
  easeOut?: number;
  blendIn?: number;
  blendOut?: number;
  muted?: boolean;
  outsidePolicy?: string;
  removeStartOffset?: boolean;
  values?: Value[];
  channels?: Channel[];
  eulerOrder?: number;
  /** a GameObject / renderer on-off clip: its keys as Unity stores them ([time, 0 | 1]) */
  sourceActivation?: { clock?: { stop?: number }; keys?: [number, number][] };
}

const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);

/** The clip-local source time at song time t, or undefined when the clip has no say at t. */
export function clipTime(tr: Omit<Track, "channels" | "target" | "property">, t: number): number | undefined {
  if (tr.muted) return undefined;
  const fps = Math.max(0.001, num(tr.fps, 30));
  const start = num(tr.start, 0);
  const duration = Math.max(0, num(tr.duration, ((tr.values?.length ?? 1) - 1) / fps));
  let local = t - start;
  const scheduled = Number.isFinite(tr.sampleDuration) || Number.isFinite(tr.sourceDuration);
  if (local < 0 || local > duration) {
    if (tr.outsidePolicy === "none") return undefined;
    if (!scheduled) local = Math.min(Math.max(local, 0), duration);
    else {
      const pre = local < 0;
      const mode = (pre ? tr.preExtrapolation : tr.postExtrapolation) ?? 0;
      const window = pre ? tr.preExtrapolationTime : tr.postExtrapolationTime;
      if (!mode) return undefined;
      if (typeof window === "number" && Number.isFinite(window) && (pre ? -local > window : local - duration >= window)) return undefined;
      if (!duration) local = 0;
      else if (mode === 1) local = Math.min(Math.max(local, 0), duration); // hold
      else if (mode === 2) local = local < 0 ? duration - (-local % duration) : local % duration; // loop
      else if (mode === 3) {
        const phase = ((local % (2 * duration)) + 2 * duration) % (2 * duration); // ping-pong
        local = duration - Math.abs(phase - duration);
      } else if (mode !== 4) return undefined; // 4: continue
    }
  }
  let source = scheduled ? local * num(tr.timeScale, 1) + num(tr.clipIn, 0) : local;
  const sourceDuration = num(tr.sourceDuration, num(tr.sampleDuration, 0));
  const loops = tr.loopMode === 1 || (tr.loopMode !== 2 && tr.sourceLoop === true);
  if (loops && sourceDuration > 0) source = ((source % sourceDuration) + sourceDuration) % sourceDuration;
  return source;
}

function sampleCurve(c: Channel, time: number): number {
  const { times, values } = c;
  if (!times?.length) return 0;
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] <= time) lo = mid + 1;
    else hi = mid;
  }
  const i = Math.max(0, lo - 1);
  const v = values[i];
  if (time <= times[i] || i === times.length - 1 || c.interpolation === "step" || c.interpolation === "stepped") return v;
  const dt = time - times[i];
  if (c.interpolation === "linear") return v + ((values[i + 1] - v) * dt) / (times[i + 1] - times[i]);
  const p = c.coefficients?.[i];
  return p ? ((p[0] * dt + p[1]) * dt + p[2]) * dt + p[3] : v;
}

const EULER_ORDERS = ["XYZ", "XZY", "YZX", "YXZ", "ZXY", "ZYX"];

/** Unity Euler degrees (applied in `order`) -> a quaternion in glTF axes. */
function eulerToGltf(x: number, y: number, z: number, order: number): number[] {
  let q = [0, 0, 0, 1];
  for (const axis of EULER_ORDERS[order] ?? "ZXY") {
    const half = ((axis === "X" ? x : axis === "Y" ? y : z) * Math.PI) / 360;
    const s = Math.sin(half);
    const a = [axis === "X" ? s : 0, axis === "Y" ? s : 0, axis === "Z" ? s : 0, Math.cos(half)];
    const [bx, by, bz, bw] = q;
    q = [
      a[3] * bx + a[0] * bw + a[1] * bz - a[2] * by,
      a[3] * by - a[0] * bz + a[1] * bw + a[2] * bx,
      a[3] * bz + a[0] * by - a[1] * bx + a[2] * bw,
      a[3] * bw - a[0] * bx - a[1] * by - a[2] * bz,
    ];
  }
  const n = Math.hypot(...q) || 1;
  return [q[0] / n, -q[1] / n, -q[2] / n, q[3] / n];
}

const isStepped = (tr: Track) =>
  tr.interpolation === "step" || ["visible", "active", "rendererEnabled", "enabled"].includes(tr.property);

function normalize(v: number[]): number[] {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

function slerp(a: number[], b: number[], f: number): number[] {
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const sign = dot < 0 ? -1 : 1;
  dot = Math.min(1, Math.abs(dot));
  const angle = Math.acos(dot);
  const s = Math.sin(angle);
  const wa = s > 1e-6 ? Math.sin((1 - f) * angle) / s : 1 - f;
  const wb = s > 1e-6 ? Math.sin(f * angle) / s : f;
  return normalize(a.map((x, n) => x * wa + b[n] * sign * wb));
}

function rawValue(tr: Track, t: number): Value | undefined {
  const ct = clipTime(tr, t);
  if (ct === undefined) return undefined;
  const act = tr.sourceActivation;
  if (act?.keys?.length) {
    const stop = num(act.clock?.stop, Infinity);
    const time = Math.min(Math.max(ct, 0), stop);
    let v = act.keys[0][1];
    for (const [kt, kv] of act.keys) if (kt <= time) v = kv;
    return v;
  }
  if (tr.channels?.length) {
    const time = Math.min(Math.max(0, ct - num(tr.sampleStart, 0)), num(tr.sampleDuration, Infinity));
    if (Number.isInteger(tr.eulerOrder)) {
      const [x, y, z] = tr.channels.slice(0, 3).map((c) => sampleCurve(c, time));
      return eulerToGltf(x, y, z, tr.eulerOrder!);
    }
    if (tr.channels.length === 1) return sampleCurve(tr.channels[0], time);
    const v = tr.channels.map((c) => sampleCurve(c, time));
    return tr.property === "quaternion" ? normalize(v) : v;
  }
  const values = tr.values;
  if (!values?.length) return undefined;
  const fps = Math.max(0.001, num(tr.fps, 30));
  const time = Math.max(0, ct - num(tr.sampleStart, 0));
  const frame = Math.min(values.length - 1, time * fps);
  let i = Math.floor(frame);
  let f = frame - i;
  // a clip whose end falls between its last two frames reaches the last one at its end
  const d = tr.sampleDuration;
  const last = values.length - 1;
  if (typeof d === "number" && last >= 1 && d > (last - 1) / fps && d < last / fps && time > (last - 1) / fps) {
    if (time >= d) [i, f] = [last, 0];
    else [i, f] = [last - 1, (time - (last - 1) / fps) / (d - (last - 1) / fps)];
  }
  const a = values[i];
  const b = values[Math.min(i + 1, last)];
  if (isStepped(tr) || typeof a === "boolean") return Array.isArray(a) ? a.slice() : a;
  if (!Array.isArray(a)) return a + ((b as number) - a) * f;
  if (tr.property === "quaternion") return slerp(a, b as number[], f);
  return a.map((x, n) => x + ((b as number[])[n] - x) * f);
}

const starts = new WeakMap<Track, number[]>();

/** A track's value at song time t (undefined: the clip has no say). */
export function sampleTrack(tr: Track, t: number): Value | undefined {
  const v = rawValue(tr, t);
  if (v === undefined || !tr.removeStartOffset || !Array.isArray(v)) return v;
  let s = starts.get(tr);
  if (!s) {
    const first = tr.channels?.length ? rawValue({ ...tr, start: 0, clipIn: 0, timeScale: 1, removeStartOffset: false }, 0) : tr.values?.[0];
    s = Array.isArray(first) ? first.slice() : [];
    starts.set(tr, s);
  }
  if (tr.property === "position") return v.map((x, n) => x - (s![n] ?? 0));
  // rotation: q0⁻¹ · q
  const [ax, ay, az, aw] = [-s[0], -s[1], -s[2], s[3]];
  const [bx, by, bz, bw] = v;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/** A clip's weight at t from its ease-in/out and blend-in/out (Unity's TimelineClip mix in / out). */
export function clipWeight(tr: Pick<Track, "start" | "duration" | "easeIn" | "easeOut" | "blendIn" | "blendOut">, t: number): number {
  const local = t - num(tr.start, 0);
  const duration = num(tr.duration, 0);
  let w = 1;
  const rampIn = Math.max(num(tr.easeIn, 0), num(tr.blendIn, 0));
  const rampOut = Math.max(num(tr.easeOut, 0), num(tr.blendOut, 0));
  if (rampIn > 0 && local < rampIn) w = Math.min(w, Math.max(0, local / rampIn));
  if (rampOut > 0 && local > duration - rampOut) w = Math.min(w, Math.max(0, (duration - local) / rampOut));
  return w;
}

/** Tracks grouped by (track, target, property), each group by start time. */
export function groupTracks(tracks: Track[] = []): Track[][] {
  const groups = new Map<string, Track[]>();
  for (const tr of tracks) {
    const key = `${tr.trackId ?? ""}|${tr.target}|${tr.property}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(tr);
  }
  return [...groups.values()].map((g) => g.sort((a, b) => num(a.start, 0) - num(b.start, 0)));
}

/**
 * A track whose timeline track carries later clips on other properties keeps holding its last value past its
 * own extrapolation window (the Timeline track is still playing: its last clip's post-extrapolation holds).
 */
export function holdHandedOverTracks(tracks: Track[] = []) {
  const lastStart = new Map<string, number>();
  for (const tr of tracks) lastStart.set(tr.trackId ?? "", Math.max(lastStart.get(tr.trackId ?? "") ?? -Infinity, num(tr.start, 0)));
  for (const g of groupTracks(tracks)) {
    const last = g[g.length - 1];
    if (last.postExtrapolation === 1 && num(last.start, 0) < (lastStart.get(last.trackId ?? "") ?? 0)) last.postExtrapolationTime = null;
  }
}

/** The clip of a group in charge at t: one spanning t, else the last started that still has a say. */
function activeTrack(g: Track[], t: number): Track {
  if (g.length === 1) return g[0];
  for (let i = g.length - 1; i >= 0; i--) {
    const s = num(g[i].start, 0);
    if (t >= s && t <= s + num(g[i].duration, 0)) return g[i];
  }
  let chosen = g[0];
  for (const tr of g) {
    if (num(tr.start, 0) > t) break;
    chosen = tr;
  }
  if (clipTime(chosen, t) !== undefined) return chosen;
  return g.find((tr) => clipTime(tr, t) !== undefined) ?? chosen;
}

/**
 * A group's value at t and its weight (for blending with the node's own value), crossfading overlapping
 * clips by their weights. undefined when no clip has a say.
 */
export function sampleGroup(g: Track[], t: number): { value: Value; weight: number } | undefined {
  const live = g.filter((tr) => t >= num(tr.start, 0) && t <= num(tr.start, 0) + num(tr.duration, 0));
  if (live.length <= 1) {
    const tr = live[0] ?? activeTrack(g, t);
    const value = sampleTrack(tr, t);
    if (value === undefined) return undefined;
    const weight = live.length ? clipWeight(tr, t) : 1;
    return weight > 0 ? { value, weight } : undefined;
  }
  const weights = live.map((tr) => clipWeight(tr, t));
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) return undefined;
  const quaternion = g[0].property === "quaternion";
  let out: Value | undefined;
  live.forEach((tr, i) => {
    const v = sampleTrack(tr, t);
    const w = weights[i] / sum;
    if (v === undefined || !w) return;
    if (!Array.isArray(v)) {
      out = ((out as number | undefined) ?? 0) + v * w;
      return;
    }
    const acc = Array.isArray(out) ? out : new Array(v.length).fill(0);
    const dot = quaternion ? acc.reduce((s, x, n) => s + x * v[n], 0) : 1;
    const sign = dot < 0 ? -1 : 1;
    v.forEach((x, n) => (acc[n] += x * w * sign));
    out = acc;
  });
  if (out === undefined) return undefined;
  return { value: quaternion && Array.isArray(out) ? normalize(out) : out, weight: Math.min(1, sum) };
}

/** `base` towards `value` by weight (quaternions on the short way, renormalised). */
export function blend(base: Value, value: Value, weight: number, quaternion = false): Value {
  if (!(weight < 1)) return value;
  if (!Array.isArray(value) || !Array.isArray(base)) return Number(base) + (Number(value) - Number(base)) * weight;
  const dot = quaternion ? base.reduce((s, x, n) => s + x * value[n], 0) : 1;
  const sign = dot < 0 ? -1 : 1;
  const r = base.map((x, n) => x + (value[n] * sign - x) * weight);
  return quaternion ? normalize(r) : r;
}

/** A Unity bool from an animated float. */
export const animatedBool = (v: number) => Math.abs(v) > 0.001;
