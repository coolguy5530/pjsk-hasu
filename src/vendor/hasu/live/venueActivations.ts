// Vendored from hasu-web-reader ab6e705:src/live/venueActivations.ts by scripts/sync_hasu.py; don't edit here.
/**
 * The show timelines' ActivationTracks on venue objects (renderers.json "activations", export_live_lighting.py):
 * bound by name, the track name being the object's scene path. BGP's Overture keeps the venue's neon flowers
 * (Sc_bg039_props/Densyoku_Flower) off and brings its own (timelineProps.ts); the curtain shadow walls, the back screens (monita),
 * The Buds' clouds and the mirror ball are switched per segment. Timeline 1.7.7: while its sub-timeline plays the
 * object is active only inside the track's clips (ActivationMixerPlayable.ProcessFrame: SetActive(hasInput)), a
 * track without clips keeping it off throughout (ActivationTrack.CanCompileClips); when the timeline stops,
 * m_PostPlaybackState sets it active (0), inactive (1), back to its state before (2, Revert) or leaves it (3).
 * The DMX fixtures' own parts follow dmx.json's activations (dmx.ts); objects the venue export left out (inactive
 * in the scene) can't be shown.
 */
import type * as THREE from "three";

export interface ActivationJson {
  path: string;
  clips: [number, number][];
  post: number;
  window: [number, number | null];
}

interface Segment {
  start: number;
  timeline: string;
}

export class VenueActivations {
  /** path -> the venue objects it switches (the node, and static-batched renderers under it) with their scene state */
  private objects = new Map<string, { o: THREE.Object3D; on: boolean }[]>();
  /** path -> timeline -> its tracks on that path */
  private tracks = new Map<string, Map<string, ActivationJson[]>>();

  /**
   * `venue`: the loaded GLB scene; `segments`: index.json timelines in start order; `activations`: each timeline's
   * (renderers.json). Built after batchVenue, with every object in its scene state: the batches include the
   * renderers shown then and follow their visibility afterwards.
   */
  constructor(venue: THREE.Object3D, private segments: Segment[], activations: Record<string, ActivationJson[] | undefined>) {
    for (const [tl, list] of Object.entries(activations)) {
      for (const a of list ?? []) {
        let byTl = this.tracks.get(a.path);
        if (!byTl) this.tracks.set(a.path, (byTl = new Map()));
        byTl.set(tl, [...(byTl.get(tl) ?? []), a]);
      }
    }
    const root = venue.children[0];
    if (!root) return;
    const paths = [...this.tracks.keys()];
    const add = (path: string, o: THREE.Object3D) => {
      let list = this.objects.get(path);
      if (!list) this.objects.set(path, (list = []));
      list.push({ o, on: o.visible });
    };
    // group nodes by their path (glTF node names; the root node, the stage id, isn't in it)
    const visit = (o: THREE.Object3D, path: string) => {
      for (const c of o.children) {
        const name = (c.userData.name as string | undefined) ?? c.name;
        if (!name || c.userData.renderer) continue;
        const p = path ? `${path}/${name}` : name;
        if (this.tracks.has(p)) add(p, c);
        visit(c, p);
      }
    };
    visit(root, "");
    // static-batched renderers (export_live_stage.py "(batched)" nodes at the root): by their renderer path
    for (const c of root.children) {
      const r = c.userData.renderer as string | undefined;
      if (!r) continue;
      for (const p of paths) if (r === p || r.startsWith(`${p}/`)) add(p, c);
    }
  }

  /** Paths some timeline switches, for the venue particle systems (VenueEffects.setActivation). */
  get trackedPaths(): string[] {
    return [...this.tracks.keys()];
  }

  /** The tracked paths the venue export has no object for (inactive in the scene). */
  get missing(): string[] {
    return [...this.tracks.keys()].filter((p) => !this.objects.has(p));
  }

  /**
   * Whether the object at `path` is active at live time t, and since when (the live time it was last switched on,
   * when a particle system restarts; -Infinity: on from the start, its scene state). `initial`: its scene state
   * (false: stored inactive, like The Buds' pt_Snow systems).
   */
  stateAt(path: string, t: number, initial = true): { on: boolean; since: number } {
    let state = { on: initial, since: -Infinity };
    const byTl = this.tracks.get(path);
    if (!byTl) return state;
    for (let i = 0; i < this.segments.length && this.segments[i].start <= t; i++) {
      const seg = this.segments[i];
      const tracks = byTl.get(seg.timeline);
      if (!tracks?.length) continue;
      const next = this.segments[i + 1]?.start ?? Infinity;
      // one sub-timeline's tracks at a time (they share its window and post-playback state), in the order they start
      const groups = new Map<string, ActivationJson[]>();
      for (const a of tracks) {
        const k = `${a.window[0]}|${a.window[1]}|${a.post}`;
        groups.set(k, [...(groups.get(k) ?? []), a]);
      }
      for (const list of [...groups.values()].sort((a, b) => a[0].window[0] - b[0].window[0])) {
        const [w0, w1] = list[0].window;
        // the sub-timeline's window, cut at the next segment, when this timeline stops
        const winStart = seg.start + w0;
        const winEnd = Math.min(seg.start + (w1 ?? Infinity), next);
        const activeAt = (at: number) => list.some((a) => a.clips.some(([s0, s1]) => seg.start + s0 <= at && at < seg.start + s1));
        /** the start of the clip that has it on at `at` (back-to-back clips keep it on without a restart) */
        const onSince = (at: number) => {
          let s = at;
          for (let moved = true; moved; ) {
            moved = false;
            for (const a of list) {
              for (const [s0, s1] of a.clips) {
                if (seg.start + s0 < s && s <= seg.start + s1 + 1e-6) {
                  s = seg.start + s0;
                  moved = true;
                }
              }
            }
          }
          return s;
        };
        /** on from `s` on: unchanged if it was already on and stayed on since the window began (no restart) */
        const onFrom = (s: number) => (state.on && s <= winStart + 1e-6 ? state : { on: true, since: s });
        if (t < winStart) return state;
        if (t < winEnd) return activeAt(t) ? onFrom(onSince(t)) : { on: false, since: t };
        // the timeline stopped: its post-playback state (0 Active, 1 Inactive, 2 Revert, 3 LeaveAsIs)
        const final = activeAt(winEnd - 1e-4);
        const left = final ? onFrom(onSince(winEnd - 1e-4)) : { on: false, since: winEnd };
        const post = list[0].post;
        if (post === 0) state = final ? left : { on: true, since: winEnd };
        else if (post === 1) state = { on: false, since: winEnd };
        else if (post === 3) state = left;
        else state = !state.on ? state : final ? left : { on: true, since: winEnd }; // Revert: back to its state before
      }
    }
    return state;
  }

  /** Show or hide the venue objects for live time t; whether any changed. */
  update(t: number): boolean {
    let changed = false;
    for (const [path, list] of this.objects) {
      const on = this.stateAt(path, t).on;
      for (const e of list) {
        const v = on && e.on;
        if (e.o.visible !== v) {
          e.o.visible = v;
          changed = true;
        }
      }
    }
    return changed;
  }
}
