/**
 * Timeline sampling, with the semantics of pjsk.cleista.cc's player (js/stage3d/mv-schedule.js), which
 * follow Unity's TimelineClip: clip time = (t − start) · timeScale + clipIn, held at the edges.
 */
import type { ScheduleEntry } from "./format";

/** The entry playing at t: the last one starting at or before t (the first one before any starts). */
export function activeEntry(sched: ScheduleEntry[] | undefined, t: number): ScheduleEntry | null {
  if (!sched?.length) return null;
  let lo = 0;
  let hi = sched.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sched[mid].start <= t) lo = mid + 1;
    else hi = mid;
  }
  return sched[Math.max(0, lo - 1)];
}

export function clipTimeOf(entry: ScheduleEntry, clipDuration: number, t: number): number {
  const raw = (t - entry.start) * (entry.timeScale || 1) + (entry.clipIn || 0);
  return Math.min(Math.max(raw, 0), clipDuration);
}

/**
 * The frames around t: indices i, j and the weight of j. A clip whose duration ends between its last two
 * frames (the exporter samples past the end) reaches the last frame at the duration, not one frame later.
 */
export function sampleSpan(n: number, t: number, fps: number, duration?: number): { i: number; j: number; w: number } {
  if (n >= 2 && duration !== undefined && duration > (n - 2) / fps && duration < (n - 1) / fps && t > (n - 2) / fps) {
    const previous = (n - 2) / fps;
    if (t >= duration) return { i: n - 1, j: n - 1, w: 0 };
    return { i: n - 2, j: n - 1, w: Math.min(1, (t - previous) / (duration - previous)) };
  }
  const f = t * fps;
  const i = Math.min(Math.max(Math.floor(f), 0), n - 1);
  return { i, j: Math.min(i + 1, n - 1), w: Math.min(Math.max(f - i, 0), 1) };
}

/** Body clip variant for a performer: the only one, else by gender. Hasu members are all "female". */
export function variantFor<T>(byVariant: Record<string, T> | undefined, gender: "female" | "male" = "female"): T | null {
  if (!byVariant) return null;
  if (byVariant.default) return byVariant.default;
  return byVariant[gender] ?? byVariant.female ?? byVariant.male ?? Object.values(byVariant)[0] ?? null;
}
