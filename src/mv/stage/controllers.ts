/**
 * The stage's light controllers (stage.json `controllers`, the game's components on stage nodes), as
 * pjsk.cleista.cc's mv-stage-controllers.js plays them:
 * - ShaderProperty: its renderer's `_Color` = colour × intensity (both animated by `color.r/g/b/a` and `intensity`
 *   tracks on its node: the spotlights', downlights' and beams' colours); `autoDisableRenderer` hides the renderer
 *   while that alpha is ~0. Only shaders that read `_Color` show it (the beams' Brightness/Transparent), as in the game.
 * - ShaderPropertyGroup: while its `overrideColor` / `overrideIntensity` switches are on (parameters, animated by
 *   tracks), its colour / intensity replace its properties'; once a switch is off, a property without tracks of its own
 *   keeps the group's value from the last override.
 * - LookAtAxis: the node turned to the camera about one axis (in Unity space, its ZXY Euler angles with the others
 *   zeroed), so flat beam cards keep facing the camera.
 * A controller's `behaviourEnabled` track switches it on and off (a ShaderProperty off leaves its renderer's colour).
 * Not played: controllerTracks (ShaderPropertyControlGroup colour / intensity tracks; none in the MVs sampled).
 */
import * as THREE from "three";
import { animatedBool, groupTracks, sampleGroup, type Track } from "./tracks";

export interface ControllerDef {
  node: string;
  name?: string;
  class: string;
  enabled?: boolean;
  parameters?: {
    color?: { r: number; g: number; b: number; a: number };
    intensity?: number;
    autoDisableRenderer?: number;
    overrideColor?: number;
    overrideIntensity?: number;
    axis?: number;
  };
  references?: { properties?: string[] };
}

/** A controller's own animated values: its colour, intensity and on / off. */
interface Animated {
  def: ControllerDef;
  initialColor: number[];
  initialIntensity: number;
  colorTracks: { g: Track[]; channel: number }[];
  intensityTracks: Track[][];
  enabledTracks: Track[][];
}

interface PropertyState extends Animated {
  color: number[];
  intensity: number;
  enabled: boolean;
  /** color × intensity: the renderer's `_Color` */
  output: number[];
  autoDisable: boolean;
}

interface GroupState extends Animated {
  targets: PropertyState[];
  switches: { g: Track[]; key: "overrideColor" | "overrideIntensity" }[];
  /** when each override was on (for the hold) */
  intervals: { color: [number, number][]; intensity: [number, number][] };
}

export interface StageControllers {
  /** the nodes whose renderer takes a ShaderProperty's colour */
  propertyIds: string[];
  /** whether there are LookAtAxis nodes to aim */
  hasLook: boolean;
  /** Controller values at song time t. */
  update(t: number): void;
  /** A ShaderProperty's `_Color` now (after update), or null while it's off. */
  colorOf(id: string): number[] | null;
  /** A ShaderProperty's colour and intensity now (after update; while it's off, its sampled values), or null without one. */
  valuesOf(id: string): { color: number[]; intensity: number } | null;
  /** Whether autoDisableRenderer hides a ShaderProperty's renderer now. */
  hidden(id: string): boolean;
  /** Turn the LookAtAxis nodes to the camera (the stage's matrices current). */
  aim(camera: THREE.Camera): void;
}

const STEP = 1 / 60;
const rgba = (c?: { r: number; g: number; b: number; a: number }) => (c ? [c.r, c.g, c.b, c.a] : [1, 1, 1, 1]);
const CHANNEL: Record<string, number> = { "color.r": 0, "color.g": 1, "color.b": 2, "color.a": 3 };

/** The controller's colour (into `color`) and intensity at t: its own tracks over its parameters. */
function sampleValues(a: Animated, t: number, color: number[]): number {
  for (let c = 0; c < 4; c++) color[c] = a.initialColor[c];
  let intensity = a.initialIntensity;
  for (const { g, channel } of a.colorTracks) {
    const r = sampleGroup(g, t);
    if (r && typeof r.value === "number") color[channel] = r.value;
  }
  for (const g of a.intensityTracks) {
    const r = sampleGroup(g, t);
    if (r && typeof r.value === "number") intensity = r.value;
  }
  return intensity;
}

function sampleEnabled(a: Animated, t: number): boolean {
  let on = a.def.enabled !== false;
  for (const g of a.enabledTracks) {
    const r = sampleGroup(g, t);
    if (r && typeof r.value === "number") on = animatedBool(r.value);
  }
  return on;
}

export function createStageControllers(
  defs: ControllerDef[], tracks: Track[] | undefined, nodeOf: (id: string) => THREE.Object3D | undefined,
): StageControllers {
  const byTarget = new Map<string, Track[][]>();
  for (const g of groupTracks(tracks)) {
    const id = String(g[0].target);
    if (!byTarget.has(id)) byTarget.set(id, []);
    byTarget.get(id)!.push(g);
  }
  const animated = (d: ControllerDef): Animated => {
    const own = byTarget.get(String(d.node)) ?? [];
    return {
      def: d,
      initialColor: rgba(d.parameters?.color),
      initialIntensity: d.parameters?.intensity ?? 1,
      colorTracks: own.filter((g) => CHANNEL[g[0].property] !== undefined).map((g) => ({ g, channel: CHANNEL[g[0].property] })),
      intensityTracks: own.filter((g) => g[0].property === "intensity"),
      enabledTracks: own.filter((g) => g[0].property === "behaviourEnabled"),
    };
  };

  const properties = new Map<string, PropertyState>();
  for (const d of defs) {
    if (d.class !== "ShaderProperty" || !nodeOf(String(d.node))) continue;
    const a = animated(d);
    properties.set(String(d.node), {
      ...a, color: [...a.initialColor], intensity: a.initialIntensity, enabled: d.enabled !== false, output: [0, 0, 0, 0],
      autoDisable: !!d.parameters?.autoDisableRenderer,
    });
  }

  const switchesAt = (g: GroupState, t: number) => {
    const on = { overrideColor: !!g.def.parameters?.overrideColor, overrideIntensity: !!g.def.parameters?.overrideIntensity };
    for (const { g: tr, key } of g.switches) {
      const r = sampleGroup(tr, t);
      if (r && typeof r.value === "number") on[key] = animatedBool(r.value);
    }
    return on;
  };
  const groups: GroupState[] = [];
  for (const d of defs) {
    if (d.class !== "ShaderPropertyGroup") continue;
    const own = byTarget.get(String(d.node)) ?? [];
    const g: GroupState = {
      ...animated(d),
      targets: (d.references?.properties ?? []).map((x) => properties.get(String(x))).filter((x): x is PropertyState => !!x),
      switches: own
        .filter((x) => x[0].property === "overrideColor" || x[0].property === "overrideIntensity")
        .map((x) => ({ g: x, key: x[0].property as "overrideColor" | "overrideIntensity" })),
      intervals: { color: [], intensity: [] },
    };
    if (g.switches.length || g.enabledTracks.length) {
      // the override intervals, stepped at 60 Hz over the switch tracks' span
      let end = 0;
      for (const tr of [...g.switches.map((x) => x.g), ...g.enabledTracks]) for (const x of tr) end = Math.max(end, (x.start ?? 0) + (x.duration ?? 0));
      const open: { color: number | null; intensity: number | null } = { color: null, intensity: null };
      for (let i = 0, n = Math.ceil(end / STEP) + 1; i <= n; i++) {
        const t = Math.min(i * STEP, end + STEP);
        const on = switchesAt(g, t);
        const enabled = sampleEnabled(g, t);
        for (const [field, flag] of [["color", "overrideColor"], ["intensity", "overrideIntensity"]] as const) {
          const live = enabled && on[flag];
          if (live && open[field] === null) open[field] = t;
          else if (!live && open[field] !== null) {
            g.intervals[field].push([open[field]!, t]);
            open[field] = null;
          }
        }
      }
      for (const field of ["color", "intensity"] as const) if (open[field] !== null) g.intervals[field].push([open[field]!, Infinity]);
    }
    groups.push(g);
  }
  /** the last moment an override was on, up to t (its value then is held) */
  const lastOverride = (intervals: [number, number][], t: number) => {
    let last: number | null = null;
    for (const [start, end] of intervals) {
      if (start > t) break;
      last = Math.min(t, end - STEP / 2);
    }
    return last;
  };

  const look = defs
    .filter((d) => d.class === "LookAtAxis" && d.enabled !== false && nodeOf(String(d.node)))
    .map((d) => ({ node: nodeOf(String(d.node))!, axis: d.parameters?.axis ?? 1 }));
  const depth = (n: THREE.Object3D) => {
    let k = 0;
    for (let p: THREE.Object3D | null = n; p; p = p.parent) k++;
    return k;
  };
  look.sort((a, b) => depth(a.node) - depth(b.node));
  const pos = new THREE.Vector3(), cam = new THREE.Vector3(), dir = new THREE.Vector3(), right = new THREE.Vector3(), up = new THREE.Vector3();
  const basis = new THREE.Matrix4(), q = new THREE.Quaternion(), parent = new THREE.Quaternion(), euler = new THREE.Euler();
  const groupColor = [0, 0, 0, 0];

  return {
    propertyIds: [...properties.keys()],
    hasLook: look.length > 0,
    update(t) {
      for (const p of properties.values()) {
        p.intensity = sampleValues(p, t, p.color);
        p.enabled = sampleEnabled(p, t);
      }
      for (const g of groups) {
        const live = sampleEnabled(g, t);
        const on = switchesAt(g, t);
        const intensityNow = sampleValues(g, t, groupColor);
        const colorNow = [...groupColor];
        for (const target of g.targets) {
          // on now: the group's values; off: a target without its own tracks keeps the last override's
          if (live && on.overrideColor) target.color = [...colorNow];
          else if (!target.colorTracks.length) {
            const last = lastOverride(g.intervals.color, t);
            if (last !== null) {
              sampleValues(g, last, groupColor);
              target.color = [...groupColor];
            }
          }
          if (live && on.overrideIntensity) target.intensity = intensityNow;
          else if (!target.intensityTracks.length) {
            const last = lastOverride(g.intervals.intensity, t);
            if (last !== null) target.intensity = sampleValues(g, last, groupColor);
          }
        }
      }
      for (const p of properties.values()) for (let c = 0; c < 4; c++) p.output[c] = p.color[c] * p.intensity;
    },
    colorOf(id) {
      const p = properties.get(id);
      return p && p.enabled ? p.output : null;
    },
    valuesOf(id) {
      const p = properties.get(id);
      return p ? { color: p.color, intensity: p.intensity } : null;
    },
    hidden(id) {
      const p = properties.get(id);
      return !!p && p.enabled && p.autoDisable && !(p.output[3] > 0.009999999776482582);
    },
    aim(camera) {
      camera.getWorldPosition(cam);
      for (const { node, axis } of look) {
        node.getWorldPosition(pos);
        // in Unity space (x negated): the node's +z away from the camera, kept to the one axis
        dir.set(-(pos.x - cam.x), pos.y - cam.y, pos.z - cam.z);
        if (dir.lengthSq() < 1e-12) continue;
        dir.normalize();
        right.crossVectors(up.set(0, 1, 0), dir);
        if (right.lengthSq() < 1e-12) right.set(1, 0, 0);
        right.normalize();
        up.crossVectors(dir, right).normalize();
        q.setFromRotationMatrix(basis.makeBasis(right, up, dir));
        if (node.parent) {
          node.parent.getWorldQuaternion(parent);
          parent.set(parent.x, -parent.y, -parent.z, parent.w);
        } else parent.identity();
        q.premultiply(parent.invert());
        // Unity's ZXY Euler (its eulerAngles), three's "YXZ"
        euler.setFromQuaternion(q, "YXZ");
        const all = axis !== 0 && axis !== 1 && axis !== 2;
        euler.set(all || axis === 0 ? euler.x : 0, all || axis === 1 ? euler.y : 0, all || axis === 2 ? euler.z : 0, "YXZ");
        q.setFromEuler(euler);
        node.quaternion.set(q.x, -q.y, -q.z, q.w);
        node.updateMatrixWorld(true);
      }
    },
  };
}
