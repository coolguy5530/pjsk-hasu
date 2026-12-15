// Vendored from hasu-web-reader de00712:src/engine/cloth.ts by scripts/sync_hasu.py; don't edit here.
/**
 * Costume secondary physics for Link! Like! Love Live! models (hair, ribbons, neckties, collars,
 * accessories, and both bone-driven and vertex-mesh skirts).
 *
 * Reads the per-costume JSON exported by `scripts/export_live_cloth.py` (`live/cloth/<id>_cloth.json`),
 * covering every catalogued costume:
 *   - `system: "utj"` (203 costumes): UTJ SpringBone (UnityChan SpringBone 1.1) via
 *     `./castSwap/utjSpringBone.ts`.
 *   - `system: "magica2"` (264 costumes): clean-room Position-Based Dynamics (Müller et al. 2007)
 *     particle solver driving both BoneCloth (`type: "bone"`) chains/meshes and MeshCloth
 *     (`type: "mesh"`) vertex skirts, colliding with sphere, uniform/tapered capsule, and plane
 *     body colliders. No third-party solver source is ported or redistributed here; parameters come
 *     from the game's exported costume data and are tuned against Unity PlayMode oracle trajectories.
 */
import * as THREE from "three";
import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import {
  createUtjSpringBonesFromJson,
  type UtjClothJson,
  type UtjSpringBones,
} from "./castSwap/utjSpringBone";

// ---- JSON schema ---------------------------------------------------------------------------------

export interface CurveParam {
  /** Base scalar value. */
  v: number;
  /** Optional 9-knot curve multiplier sampled uniformly over depth t in [0, 1]. */
  c?: number[];
}

export interface MagicaColliderJson {
  path: string;
  type: "sphere" | "capsule" | "plane";
  enabled: boolean;
  center: [number, number, number];
  size: [number, number, number];
  direction?: 0 | 1 | 2;
  reverseDirection?: boolean;
  radiusSeparation?: boolean;
  alignedOnCenter?: boolean;
}

export interface MagicaClothComponentJson {
  name: string;
  path: string;
  type: "bone" | "mesh";
  /** RenderSetupData.BoneConnectionMode: 0 Line, 1 AutomaticMesh, 2 SequentialLoopMesh, 3 SequentialNonLoopMesh */
  connectionMode: number;
  rotationalInterpolation: number;
  rootRotation: number;
  animationPoseRatio: number;
  blendWeight: number;
  gravity: number;
  gravityDirection: [number, number, number];
  gravityFalloff: number;
  damping: CurveParam;
  radius: CurveParam;
  roots?: string[];
  renderers?: string[];
  selection?: {
    maxConnectionDistance: number;
    positions: number[];
    attributes: number[];
  };
  inertia: {
    world: number;
    local: number;
    depth: number;
    centrifugal: number;
    moveLimit: number | null;
    rotLimit: number | null;
    particleLimit: number | null;
    teleportMode: number;
    teleportDistance: number;
    teleportRotation: number;
    /** movementInertiaSmoothing: the body's velocity is smoothed and only the smoothed part is felt. */
    smoothing?: number;
  };
  /** ClothNormalAxis: 0 Right, 1 Up, 2 Forward, 3-5 the inverses. */
  normalAxis?: number;
  /** stablizationTimeAfterReset (s): velocity ramps in over this after a reset. */
  stabilizationTime?: number;
  distance: { stiffness: CurveParam };
  tether: { compression: number };
  bending: { stiffness: number };
  angleRestoration: {
    enabled: boolean;
    stiffness: CurveParam;
    velocityAttenuation: number;
    gravityFalloff: number;
  };
  angleLimit: {
    enabled: boolean;
    limitAngle: CurveParam;
    stiffness: number;
  };
  motion: {
    useMaxDistance: boolean;
    maxDistance: CurveParam;
    useBackstop: boolean;
    backstopRadius: number;
    backstopDistance: CurveParam;
    stiffness: number;
  };
  spring: {
    enabled: boolean;
    power: number;
    limitDistance: number;
    normalLimitRatio: number;
  };
  collision: {
    /** 0 = None, 1 = Point, 2 = Edge */
    mode: number;
    friction: number;
    colliders: number[];
  };
  proxy?: MagicaProxyJson;
}

/**
 * The proxy mesh and constraint data MagicaCloth builds for a cloth from the game's prebuilt data
 * (scripts/unity_cloth_export/ClothTopologyProbe.cs, merged by export_live_cloth.py). Positions are in the
 * cloth component's local glTF space; indices are proxy vertex indices.
 */
export interface MagicaProxyJson {
  pos: number[];
  /** VertexAttribute bits: 1 fixed, 2 move, 0x10 no collision, 0x80 on a triangle; 0 = unused. */
  attr: number[];
  parent: number[];
  depth: number[];
  root: number[];
  tri: number[];
  edges: number[];
  baseLine: { start: number[]; count: number[]; data: number[] };
  /** Per vertex (count << 20 | start) into data / dist; dist < 0 a horizontal link, 0 the same point. */
  distance: { index: number[]; data: number[]; dist: number[] };
  /** Four vertices per pair (triangles hinged on the last two); sign 100 = a volume constraint. */
  bending: { pairs: number[]; rest: number[]; sign: number[] };
}

export interface MagicaClothJson {
  v: number;
  costume: string;
  system: "magica2";
  colliders: MagicaColliderJson[];
  cloths: MagicaClothComponentJson[];
}

export type CostumeClothJson = UtjClothJson | MagicaClothJson;

/** A costume's `_cloth.json`: null when it has none (404); rejects on any other failure, so callers can retry. */
export async function fetchCostumeClothJson(url: string): Promise<CostumeClothJson | null> {
  const r = await fetch(url);
  if (r.ok) return (await r.json()) as CostumeClothJson;
  if (r.status !== 404) throw new Error(`HTTP ${r.status}`);
  return null;
}

/**
 * A world-space capsule from outside the costume (pjsk-hasu: a held guitar's body), segment a-b with radii
 * rA / rB at its ends, taken for one frame. Not the game's: its costumes only collide with their own body.
 */
export interface ExternalCapsuleCollider {
  a: THREE.Vector3;
  b: THREE.Vector3;
  rA: number;
  rB: number;
}

export interface CostumeCloth {
  readonly system: "utj" | "magica2";
  readonly stats: { chains: number; particles: number; meshes: number; colliders: number };
  /**
   * Step physics after the skeleton pose is updated for this frame. `dt <= 0` skips stepping.
   * `extraColliders` push MagicaCloth particles out like the body's colliders (collision mode > 0) this frame;
   * UTJ springs ignore them.
   */
  update(dt: number, extraColliders?: readonly ExternalCapsuleCollider[]): void;
  /** Snap particles back to the current posed rest configuration with zero velocity. */
  reset(): void;
  /** Restore rest transforms / original mesh vertices. */
  dispose(): void;
}

// ---- Path resolution (handles GLTFLoader name sanitizing & duplicate sibling names) -------------

/**
 * Record each node's original glTF name from `gltf.parser.json` into `userData.__origName`.
 * Survives `SkeletonUtils.clone`, allowing unambiguous resolution of duplicate sibling names
 * (`name#1`, `name#2`) exported by `scripts/export_live_cloth.py`.
 */
export function tagGltfOrigNames(gltf: GLTF): void {
  const json = gltf.parser?.json as { nodes?: { name?: string }[] } | undefined;
  const assoc = gltf.parser?.associations;
  if (!json?.nodes || !assoc) return;
  gltf.scene.traverse((o) => {
    const a = assoc.get(o) as { nodes?: number } | undefined;
    if (a?.nodes !== undefined) {
      const n = json.nodes![a.nodes]?.name;
      if (n !== undefined) o.userData.__origName = n;
    }
  });
}

function origNameOf(o: THREE.Object3D): string {
  return typeof o.userData.__origName === "string" ? o.userData.__origName : o.name;
}

function isSyntheticTwin(o: THREE.Object3D): boolean {
  return Boolean(o.userData.toonOutlineOf || o.userData.isOutline || o.userData.isDepthTwin);
}

/**
 * Build a path resolver matching `export_live_cloth.py` / `ClothExport.cs`:
 * paths are relative to the costume prefab root (`3d_costume_<id>`), with duplicate sibling names
 * disambiguated by `#<occ>` (0-based occurrence among earlier same-named siblings).
 */
export function buildCostumePathResolver(model: THREE.Object3D): (path: string) => THREE.Object3D | null {
  const exact = new Map<string, THREE.Object3D>();
  const sanitized = new Map<string, THREE.Object3D>();
  const sanitize = THREE.PropertyBinding.sanitizeNodeName;

  // Determine the prefab root (GLTFLoader wraps the prefab root node inside a Scene group)
  let root: THREE.Object3D = model;
  if (model.children.length === 1 && /^3d_costume_/.test(origNameOf(model.children[0]))) {
    root = model.children[0];
  }
  exact.set("", root);
  sanitized.set("", root);

  const walk = (parent: THREE.Object3D, prefix: string, sanPrefix: string) => {
    const counts = new Map<string, number>();
    const sanCounts = new Map<string, number>();
    for (const ch of parent.children) {
      // Skip outline / depth twin meshes inserted by gameToonMaterial.ts (not prefab hierarchy nodes)
      if (isSyntheticTwin(ch)) continue;
      const raw = origNameOf(ch);
      const occ = counts.get(raw) ?? 0;
      counts.set(raw, occ + 1);
      const seg = occ > 0 ? `${raw}#${occ}` : raw;
      const p = prefix ? `${prefix}/${seg}` : seg;
      exact.set(p, ch);

      const san = sanitize(raw);
      const socc = sanCounts.get(san) ?? 0;
      sanCounts.set(san, socc + 1);
      const sseg = socc > 0 ? `${san}#${socc}` : san;
      const sp = sanPrefix ? `${sanPrefix}/${sseg}` : sseg;
      if (!sanitized.has(sp)) sanitized.set(sp, ch);

      walk(ch, p, sp);
    }
  };
  walk(root, "", "");

  return (path: string) => {
    const hit = exact.get(path);
    if (hit) return hit;
    const sp = path
      .split("/")
      .map((seg) => {
        const hash = seg.lastIndexOf("#");
        if (hash > 0 && /^\d+$/.test(seg.slice(hash + 1))) {
          return `${sanitize(seg.slice(0, hash))}#${seg.slice(hash + 1)}`;
        }
        return sanitize(seg);
      })
      .join("/");
    return sanitized.get(sp) ?? null;
  };
}

// ---- Math helpers --------------------------------------------------------------------------------

function evalCurve(p: CurveParam | undefined, t: number): number {
  if (!p) return 0;
  const c = p.c;
  if (!c || c.length === 0) return p.v;
  const u = Math.max(0, Math.min(1, t)) * (c.length - 1);
  const i = Math.min(c.length - 2, Math.floor(u));
  const f = u - i;
  return p.v * (c[i] + (c[i + 1] - c[i]) * f);
}

const _vA = new THREE.Vector3();
const _vB = new THREE.Vector3();
const _vC = new THREE.Vector3();
const _vD = new THREE.Vector3();
const _vE = new THREE.Vector3();
const _vF = new THREE.Vector3();
const _qA = new THREE.Quaternion();
const _qB = new THREE.Quaternion();
const _mA = new THREE.Matrix4();
const _mB = new THREE.Matrix4();
const _m3 = new THREE.Matrix3();
const _vColA = new THREE.Vector3();
const _bendW = [0, 0, 0, 0];
const _bendX = [0, 0, 0, 0].map(() => new THREE.Vector3());
const _bendG = [0, 0, 0, 0].map(() => new THREE.Vector3());
const _vColB = new THREE.Vector3();

/** A cloth's world-inertia shift for one frame: points move by rot about `about`, then by `vec`. */
interface InertiaShift {
  active: boolean;
  readonly about: THREE.Vector3;
  readonly vec: THREE.Vector3;
  readonly rot: THREE.Quaternion;
}

/** Closest points on segments P0-P1 (param s) and Q0-Q1 (param t). Writes s,t into outST. */
function closestSegments(
  p0x: number, p0y: number, p0z: number,
  p1x: number, p1y: number, p1z: number,
  q0x: number, q0y: number, q0z: number,
  q1x: number, q1y: number, q1z: number,
  out: Float64Array,
): void {
  const d1x = p1x - p0x, d1y = p1y - p0y, d1z = p1z - p0z;
  const d2x = q1x - q0x, d2y = q1y - q0y, d2z = q1z - q0z;
  const rx = p0x - q0x, ry = p0y - q0y, rz = p0z - q0z;
  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;
  let s = 0, t = 0;
  if (a <= 1e-12 && e <= 1e-12) {
    s = 0; t = 0;
  } else if (a <= 1e-12) {
    s = 0; t = Math.max(0, Math.min(1, f / e));
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= 1e-12) {
      t = 0; s = Math.max(0, Math.min(1, -c / a));
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = a * e - b * b;
      s = denom > 1e-12 ? Math.max(0, Math.min(1, (b * f - c * e) / denom)) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0; s = Math.max(0, Math.min(1, -c / a));
      } else if (t > 1) {
        t = 1; s = Math.max(0, Math.min(1, (b - c) / a));
      }
    }
  }
  out[0] = s;
  out[1] = t;
}

const _st = new Float64Array(2);

/** Parameter in [0, 1] of the point on segment a-b closest to (px, py, pz). */
function segmentParam(px: number, py: number, pz: number, a: THREE.Vector3, b: THREE.Vector3): number {
  const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
  const ab2 = abx * abx + aby * aby + abz * abz;
  if (ab2 <= 1e-12) return 0;
  const u = ((px - a.x) * abx + (py - a.y) * aby + (pz - a.z) * abz) / ab2;
  return u < 0 ? 0 : u > 1 ? 1 : u;
}

// ---- Body colliders (sphere, uniform/tapered capsule, plane) ------------------------------------

class PbdCollider {
  readonly type: "sphere" | "capsule" | "plane";
  readonly enabled: boolean;
  // Local-space geometry
  readonly localA = new THREE.Vector3();
  readonly localB = new THREE.Vector3();
  readonly rA: number;
  readonly rB: number;
  // World-space segment this frame and last frame; the steps interpolate between them like the cloth's
  // base pose (MagicaCloth's ColliderManager), `cur` this step and `prev` the step before, which tells a
  // particle's side (see collidePoint)
  readonly worldA = new THREE.Vector3();
  readonly worldB = new THREE.Vector3();
  readonly frameOldA = new THREE.Vector3();
  readonly frameOldB = new THREE.Vector3();
  readonly curA = new THREE.Vector3();
  readonly curB = new THREE.Vector3();
  readonly prevA = new THREE.Vector3();
  readonly prevB = new THREE.Vector3();
  readonly worldNormal = new THREE.Vector3(0, 1, 0);
  worldRA = 0;
  worldRB = 0;
  private hasPrev = false;

  constructor(readonly node: THREE.Object3D, data: MagicaColliderJson) {
    this.type = data.type;
    this.enabled = data.enabled;
    const cx = data.center[0], cy = data.center[1], cz = data.center[2];
    if (data.type === "sphere") {
      this.localA.set(cx, cy, cz);
      this.localB.set(cx, cy, cz);
      this.rA = data.size[0];
      this.rB = data.size[0];
    } else if (data.type === "capsule") {
      const dir = data.direction ?? 1;
      const sign = data.reverseDirection ? -1 : 1;
      const ax = dir === 0 ? sign : 0;
      const ay = dir === 1 ? sign : 0;
      const az = dir === 2 ? sign : 0;
      this.rA = data.size[0];
      this.rB = data.radiusSeparation ? data.size[1] : data.size[0];
      const len = Math.max(data.size[2], this.rA + this.rB);
      if (data.alignedOnCenter !== false) {
        const offA = this.rA - len * 0.5;
        const offB = len * 0.5 - this.rB;
        this.localA.set(cx + ax * offA, cy + ay * offA, cz + az * offA);
        this.localB.set(cx + ax * offB, cy + ay * offB, cz + az * offB);
      } else {
        const offA = this.rA;
        const offB = Math.max(this.rA, len - this.rB);
        this.localA.set(cx + ax * offA, cy + ay * offA, cz + az * offA);
        this.localB.set(cx + ax * offB, cy + ay * offB, cz + az * offB);
      }
    } else {
      // Plane: point at center, normal along local +Y
      this.localA.set(cx, cy, cz);
      this.localB.set(cx, cy, cz);
      this.rA = 0;
      this.rB = 0;
    }
  }

  updateWorld(): void {
    const m = this.node.matrixWorld;
    const sx = Math.hypot(m.elements[0], m.elements[1], m.elements[2]);
    const sy = Math.hypot(m.elements[4], m.elements[5], m.elements[6]);
    const sz = Math.hypot(m.elements[8], m.elements[9], m.elements[10]);
    const s = (sx + sy + sz) / 3 || 1;
    this.frameOldA.copy(this.worldA);
    this.frameOldB.copy(this.worldB);
    this.worldA.copy(this.localA).applyMatrix4(m);
    this.worldB.copy(this.type === "capsule" ? this.localB : this.localA).applyMatrix4(m);
    if (this.type === "capsule") {
      this.worldRA = this.rA * s;
      this.worldRB = this.rB * s;
    } else if (this.type === "sphere") {
      this.worldRA = this.rA * s;
      this.worldRB = this.worldRA;
    } else {
      this.worldNormal.set(m.elements[4], m.elements[5], m.elements[6]).normalize();
    }
    // No history yet, or the body jumped (a stream teleport): nothing to interpolate from
    if (!this.hasPrev || this.frameOldA.distanceToSquared(this.worldA) > 0.25 * s * s) {
      this.frameOldA.copy(this.worldA);
      this.frameOldB.copy(this.worldB);
    }
    this.hasPrev = true;
    this.setStep(1, 1);
  }

  /**
   * Pose at step fraction `fi` of the frame (and the previous step's, at `fiPrev`). `shift` is the cloth's
   * world-inertia shift this frame: last frame's pose moves with the particles, as MagicaCloth's
   * ColliderManager shifts each team's collider history, so the side test compares like with like.
   */
  setStep(fiPrev: number, fi: number, shift?: InertiaShift): void {
    let oa = this.frameOldA, ob = this.frameOldB;
    if (shift?.active) {
      oa = _vColA.copy(oa).sub(shift.about).applyQuaternion(shift.rot).add(shift.about).add(shift.vec);
      ob = _vColB.copy(ob).sub(shift.about).applyQuaternion(shift.rot).add(shift.about).add(shift.vec);
    }
    this.prevA.lerpVectors(oa, this.worldA, fiPrev);
    this.prevB.lerpVectors(ob, this.worldB, fiPrev);
    this.curA.lerpVectors(oa, this.worldA, fi);
    this.curB.lerpVectors(ob, this.worldB, fi);
  }

  /** Forget last frame's pose (after a reset). */
  resetPrev(): void {
    this.hasPrev = false;
  }

  /**
   * Push a single point particle out of this collider. Returns true if a collision occurred.
   * With `prevPos` (the particle's position before this step), a particle that crossed the
   * collider's axis this step (a fast kick sweeping a thigh through the skirt) is pushed back out on
   * the side it came from, measured against the collider's previous pose, instead of out the back.
   */
  collidePoint(pos: Float32Array, idx3: number, pRadius: number, prevPos?: Float32Array): boolean {
    const px = pos[idx3], py = pos[idx3 + 1], pz = pos[idx3 + 2];
    if (this.type === "plane") {
      const d = (px - this.curA.x) * this.worldNormal.x +
                (py - this.curA.y) * this.worldNormal.y +
                (pz - this.curA.z) * this.worldNormal.z;
      if (d < pRadius) {
        const push = pRadius - d;
        pos[idx3] = px + this.worldNormal.x * push;
        pos[idx3 + 1] = py + this.worldNormal.y * push;
        pos[idx3 + 2] = pz + this.worldNormal.z * push;
        return true;
      }
      return false;
    }
    // Sphere or tapered capsule: the closest point q on the segment (a sphere's has zero length)
    const b = this.type === "capsule" ? this.curB : this.curA;
    let u = segmentParam(px, py, pz, this.curA, b);
    const qx = this.curA.x + (b.x - this.curA.x) * u;
    const qy = this.curA.y + (b.y - this.curA.y) * u;
    const qz = this.curA.z + (b.z - this.curA.z) * u;
    let dx = px - qx, dy = py - qy, dz = pz - qz;
    const minD = this.worldRA + (this.worldRB - this.worldRA) * u + pRadius;
    let d2 = dx * dx + dy * dy + dz * dz;
    if (d2 >= minD * minD) return false;
    if (prevPos) {
      const ox = prevPos[idx3], oy = prevPos[idx3 + 1], oz = prevPos[idx3 + 2];
      u = segmentParam(ox, oy, oz, this.prevA, this.prevB);
      const ex = ox - (this.prevA.x + (this.prevB.x - this.prevA.x) * u);
      const ey = oy - (this.prevA.y + (this.prevB.y - this.prevA.y) * u);
      const ez = oz - (this.prevA.z + (this.prevB.z - this.prevA.z) * u);
      if (dx * ex + dy * ey + dz * ez < 0 || d2 < 1e-12) {
        dx = ex; dy = ey; dz = ez;
        d2 = dx * dx + dy * dy + dz * dz;
      }
    }
    if (d2 < 1e-12) return false;
    const scale = minD / Math.sqrt(d2);
    pos[idx3] = qx + dx * scale;
    pos[idx3 + 1] = qy + dy * scale;
    pos[idx3 + 2] = qz + dz * scale;
    return true;
  }

  /** Push a cloth edge (i0, i1) out of a sphere or tapered capsule (mode 2 collision). */
  collideEdge(
    pos: Float32Array, invMass: Float32Array,
    i0: number, i1: number, r0: number, r1: number,
  ): boolean {
    if (this.type === "plane") return false;
    const w0 = invMass[i0], w1 = invMass[i1];
    if (w0 === 0 && w1 === 0) return false;
    const o0 = i0 * 3, o1 = i1 * 3;
    const p0x = pos[o0], p0y = pos[o0 + 1], p0z = pos[o0 + 2];
    const p1x = pos[o1], p1y = pos[o1 + 1], p1z = pos[o1 + 2];
    const bx = this.type === "capsule" ? this.curB.x : this.curA.x;
    const by = this.type === "capsule" ? this.curB.y : this.curA.y;
    const bz = this.type === "capsule" ? this.curB.z : this.curA.z;
    closestSegments(p0x, p0y, p0z, p1x, p1y, p1z, this.curA.x, this.curA.y, this.curA.z, bx, by, bz, _st);
    const s = _st[0], u = _st[1];
    const cx = p0x + (p1x - p0x) * s, cy = p0y + (p1y - p0y) * s, cz = p0z + (p1z - p0z) * s;
    const qx = this.curA.x + (bx - this.curA.x) * u;
    const qy = this.curA.y + (by - this.curA.y) * u;
    const qz = this.curA.z + (bz - this.curA.z) * u;
    const dx = cx - qx, dy = cy - qy, dz = cz - qz;
    const minD = (this.worldRA + (this.worldRB - this.worldRA) * u) + (r0 + (r1 - r0) * s);
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 >= minD * minD || d2 < 1e-12) return false;
    const d = Math.sqrt(d2);
    const corr = minD - d;
    const nx = dx / d, ny = dy / d, nz = dz / d;
    // Skip contacts near a fixed endpoint where dividing by s^2 would launch the free end,
    // and cap lever gain to 1x so edge collisions cannot inject high-frequency impulses.
    if ((w0 === 0 && s < 0.2) || (w1 === 0 && s > 0.8)) return false;
    const k0 = (1 - s) * w0, k1 = s * w1;
    const denom = Math.max(0.25, k0 * (1 - s) + k1 * s);
    const f0 = Math.min(corr, (k0 / denom) * corr);
    const f1 = Math.min(corr, (k1 / denom) * corr);
    pos[o0] += nx * f0; pos[o0 + 1] += ny * f0; pos[o0 + 2] += nz * f0;
    pos[o1] += nx * f1; pos[o1 + 1] += ny * f1; pos[o1 + 2] += nz * f1;
    return true;
  }
}

// ---- Core PBD Cloth System (shared math for BoneCloth & MeshCloth) -------------------------------

// MagicaCloth 2 steps its cloth at a fixed 90 Hz (MagicaSettings.simulationFrequency, at most 3 steps a
// frame) and runs each constraint once per step, in this order: tether, distance, angle, collision,
// distance, motion. At 90 Hz all of its "simulation power" factors are 1. The solver below follows that
// structure and the parameters' meaning; it is our own code, checked against Unity PlayMode recordings
// of the game's cloth (scripts/unity_cloth_export/ClothOracleProbe.cs, scripts/cloth_check.ts oracle).
const SIM_HZ = 90;
const SIM_DT = 1 / SIM_HZ;
const MAX_STEPS_PER_FRAME = 3;
/** Velocity ramp after a reset (MagicaCloth's stablizationTimeAfterReset default). */
const STABILIZATION_TIME = 0.1;
const TETHER_STRETCH_LIMIT = 0.03;
const TETHER_STIFFNESS_WIDTH = 0.3;
const TETHER_VELOCITY_ATTENUATION = 0.7;
const DISTANCE_VELOCITY_ATTENUATION = 0.3;
const DISTANCE_HORIZONTAL_STIFFNESS = 0.5;
/** Mass grows towards the root: 1 + DEPTH_MASS * (1 - depth)^2; fixed particles weigh FIXED_MASS. */
const DEPTH_MASS = 5;
const FIXED_MASS = 50;
const FRICTION_MASS = 3;
const FRICTION_DAMPING = 0.6;
const ANGLE_ITERATIONS = 3;
const ANGLE_LIMIT_PIVOT = 0.4;
const ANGLE_LIMIT_ATTENUATION = 0.9;
/** Display positions are extrapolated at most this far (times the animated distance) from the root. */
const MAX_PREDICTION_RATIO = 1.3;

interface EdgeConstraint {
  a: number;
  b: number;
  restLen: number;
  stiffness: number;
  /** A chain link (parent and child): full distance stiffness; other mesh edges get half. */
  isParentChild: boolean;
  /** Two-hop bending helper (MeshCloth): not a distance constraint. */
  bend?: boolean;
}

const _qC = new THREE.Quaternion();
const _qD = new THREE.Quaternion();
const _vG = new THREE.Vector3();
const _vH = new THREE.Vector3();

/** Shortest rotation from unit vector a to unit vector b, scaled by t (0..1). */
function fromToScaled(ax: number, ay: number, az: number, bx: number, by: number, bz: number, t: number, out: THREE.Quaternion): THREE.Quaternion {
  _vG.set(ax, ay, az); _vH.set(bx, by, bz);
  out.setFromUnitVectors(_vG, _vH);
  if (t < 1) out.slerp(_qIdentity, 1 - t);
  return out;
}
const _qIdentity = new THREE.Quaternion();

/** Proxy vertex v's particle through `map` (-1: none). */
function mapProxy(map: Int32Array, v: number): number {
  return v >= 0 && v < map.length ? map[v] : -1;
}

/**
 * Particle state for one MagicaCloth component (BoneCloth or MeshCloth), advanced a frame at a time.
 * `pos` is the last step's result, `disp` what is shown (extrapolated to the frame time).
 */
class PbdParticleSystem {
  readonly count: number;
  readonly pos: Float32Array;
  /** Shown positions (written to bones / meshes). */
  readonly disp: Float32Array;
  readonly vel: Float32Array;
  /** Where each particle would be without the constraints this step (velocity = (next - velPos) / dt). */
  readonly velPos: Float32Array;
  readonly realVel: Float32Array;
  /** Animated pose this frame (position, rotation as xyzw, outward normal). */
  readonly animPos: Float32Array;
  readonly animRot: Float32Array;
  readonly animNormal: Float32Array;
  /** Animated pose last frame, interpolated with this frame's across the substeps. */
  readonly basePrev: Float32Array;
  readonly baseRotPrev: Float32Array;
  readonly stepBase: Float32Array;
  readonly stepRot: Float32Array;
  /** Positions at the start of the current step (collisions tell which side a particle came from). */
  readonly stepStart: Float32Array;
  readonly friction: Float32Array;
  readonly staticFriction: Float32Array;
  readonly collisionNormal: Float32Array;
  /** 0 = fixed (follows the animation), 1 = simulated. */
  readonly invMass: Float32Array;
  readonly depth: Float32Array;
  readonly parentIdx: Int32Array;
  readonly rootIdx: Int32Array;
  readonly dampingPerParticle: Float32Array;
  readonly radiusPerParticle: Float32Array;
  readonly angleRestoreK: Float32Array;
  readonly angleLimitRad: Float32Array;
  readonly distStiffPerParticle: Float32Array;
  readonly maxDistPerParticle: Float32Array;
  readonly backstopDistPerParticle: Float32Array;
  /** Inverse mass from depth (fixed particles 1 / FIXED_MASS). */
  readonly depthInvMass: Float32Array;
  readonly edges: EdgeConstraint[] = [];
  readonly colliders: PbdCollider[];
  needsReset = true;

  /** Bending pairs (four particles each), rest angle / volume and sign, from the game's proxy mesh. */
  private bendPairs = new Int32Array(0);
  private bendRest = new Float32Array(0);
  private bendSign = new Int8Array(0);
  private fromProxy = false;
  // Distance neighbours (CSR): the game's links, or built from `edges` on first use
  private nStart: Int32Array | null = null;
  private nIdx = new Int32Array(0);
  private nRest = new Float32Array(0);
  private nVertical = new Uint8Array(0);
  /** Particles in chain order (every parent before its children), for the angle constraint. */
  private order = new Int32Array(0);
  // Angle-limit scratch
  private readonly limLen: Float32Array;
  private readonly limLocalPos: Float32Array;
  private readonly limLocalRot: Float32Array;
  private readonly rotBuf: Float32Array;

  // Time (MagicaCloth's team time): simulated time, frame times, and the substep clock
  private time = 0;
  private oldTime = 0;
  private frameOldTime = 0;
  private nowUpdateTime = 0;
  private velocityWeight = 1;
  /** How much of the simulation is shown: blendWeight, faded in with the stabilization ramp after a reset. */
  get shownWeight(): number {
    return Math.max(0, Math.min(1, this.cfg.blendWeight)) * this.velocityWeight;
  }
  // Component (world inertia) and center (local inertia) poses
  private readonly compPos = new THREE.Vector3();
  private readonly compRot = new THREE.Quaternion();
  private readonly centerOldFrame = new THREE.Vector3();
  private readonly centerFrame = new THREE.Vector3();
  private readonly centerRotOldFrame = new THREE.Quaternion();
  private readonly centerRotFrame = new THREE.Quaternion();
  private readonly centerNow = new THREE.Vector3();
  private readonly centerRotNow = new THREE.Quaternion();
  private readonly initLocalGravity = new THREE.Vector3(0, -1, 0);
  private gravityFrameSet = false;
  /** This frame's world-inertia shift, applied to the colliders' previous pose. */
  private readonly colliderShift: InertiaShift = {
    active: false, about: new THREE.Vector3(), vec: new THREE.Vector3(), rot: new THREE.Quaternion(),
  };
  /** Smoothed component velocity (movementInertiaSmoothing). */
  private readonly smoothVel = new THREE.Vector3();
  private stabilizationTime(): number {
    return Math.max(0, this.cfg.stabilizationTime ?? STABILIZATION_TIME);
  }
  /** Animated rotations on the first frame (center rotation is the fixed particles' turn since). */
  private firstRot: Float32Array | null = null;
  /** the model's world scale when the cloth was built (setInitialPose): gravity follows its change since */
  private initScale = 1;

  constructor(
    count: number,
    readonly cfg: MagicaClothComponentJson,
    readonly hostNode: THREE.Object3D,
    colliders: PbdCollider[],
  ) {
    this.count = count;
    const v3 = () => new Float32Array(count * 3);
    this.pos = v3(); this.disp = v3(); this.vel = v3(); this.velPos = v3(); this.realVel = v3();
    this.animPos = v3(); this.animNormal = v3(); this.basePrev = v3(); this.stepBase = v3();
    this.stepStart = v3(); this.collisionNormal = v3(); this.limLocalPos = v3();
    const q4 = () => { const a = new Float32Array(count * 4); for (let i = 3; i < a.length; i += 4) a[i] = 1; return a; };
    this.animRot = q4(); this.baseRotPrev = q4(); this.stepRot = q4(); this.limLocalRot = q4(); this.rotBuf = q4();
    this.friction = new Float32Array(count);
    this.staticFriction = new Float32Array(count);
    this.limLen = new Float32Array(count);
    this.invMass = new Float32Array(count);
    this.depth = new Float32Array(count);
    this.parentIdx = new Int32Array(count).fill(-1);
    this.rootIdx = new Int32Array(count).fill(-1);
    this.dampingPerParticle = new Float32Array(count);
    this.radiusPerParticle = new Float32Array(count);
    this.angleRestoreK = new Float32Array(count);
    this.angleLimitRad = new Float32Array(count).fill(-1);
    this.distStiffPerParticle = new Float32Array(count);
    this.maxDistPerParticle = new Float32Array(count).fill(-1);
    this.backstopDistPerParticle = new Float32Array(count).fill(-1);
    this.depthInvMass = new Float32Array(count);
    this.colliders = colliders;
  }

  bakePerParticleCurves(): void {
    const { cfg } = this;
    for (let i = 0; i < this.count; i++) {
      const t = this.depth[i];
      // MagicaCloth applies 20% of the damping parameter per step (ClothSerializeData.GetClothParameters)
      this.dampingPerParticle[i] = Math.max(0, Math.min(1, evalCurve(cfg.damping, t) * 0.2));
      this.radiusPerParticle[i] = Math.max(0, evalCurve(cfg.radius, t));
      this.distStiffPerParticle[i] = Math.max(0, Math.min(1, evalCurve(cfg.distance.stiffness, t)));
      // Restoration stiffness is the curve times 0.2 per pass (MagicaCloth's AngleConstraint)
      this.angleRestoreK[i] = cfg.angleRestoration.enabled
        ? Math.max(0, Math.min(1, evalCurve(cfg.angleRestoration.stiffness, t) * 0.2))
        : 0;
      if (cfg.angleLimit.enabled) {
        const deg = Math.max(0, Math.min(179, evalCurve(cfg.angleLimit.limitAngle, t)));
        this.angleLimitRad[i] = (deg * Math.PI) / 180;
      }
      // The motion constraint reads its curves at depth squared
      if (cfg.motion.useMaxDistance) this.maxDistPerParticle[i] = Math.max(0, evalCurve(cfg.motion.maxDistance, t * t));
      if (cfg.motion.useBackstop) this.backstopDistPerParticle[i] = Math.max(0, evalCurve(cfg.motion.backstopDistance, t * t));
      const a = 1 - t;
      this.depthInvMass[i] = this.invMass[i] === 0 ? 1 / FIXED_MASS : 1 / (1 + a * a * DEPTH_MASS);
    }
  }

  /** Teleport check on the component transform; a jump resets the cloth. */
  checkTeleport(scale: number): boolean {
    if (this.needsReset) return true;
    const p = _vA.setFromMatrixPosition(this.hostNode.matrixWorld);
    const q = _qA.setFromRotationMatrix(_mA.extractRotation(this.hostNode.matrixWorld));
    const maxD = (this.cfg.inertia.teleportDistance || 0.5) * scale;
    const maxA = ((this.cfg.inertia.teleportRotation || 90) * Math.PI) / 180;
    if (p.distanceToSquared(this.compPos) > maxD * maxD || q.angleTo(this.compRot) > maxA) this.needsReset = true;
    return this.needsReset;
  }

  /**
   * Take the game's topology for this cloth. `map[v]` is the particle for proxy vertex v (-1 = none).
   * Fixed / simulated, parents, roots, depths, distance links, bending pairs and the chain order all come
   * from MagicaCloth's own build.
   */
  applyTopology(px: MagicaProxyJson, map: Int32Array): void {
    const n = this.count;
    const m = (v: number) => mapProxy(map, v);
    // Several proxy vertices can land on one particle: a bone on top of its fixed parent (a skirt's
    // RC_* root and its SP_*_01, held together by a zero-length link). A fixed one pins the particle,
    // and links that would point a particle at itself are dropped.
    const fixed = new Uint8Array(n);
    for (let v = 0; v < map.length; v++) if (map[v] >= 0 && !((px.attr[v] ?? 0) & 2)) fixed[map[v]] = 1;
    for (let v = 0; v < map.length; v++) {
      const i = map[v];
      if (i < 0) continue;
      this.invMass[i] = fixed[i] ? 0 : 1;
      const p = m(px.parent[v] ?? -1), r = m(px.root[v] ?? -1);
      if (p !== i) this.parentIdx[i] = p;
      if (r !== i || fixed[i]) this.rootIdx[i] = r;
      this.depth[i] = fixed[i] ? 0 : px.depth[v] ?? 0;
    }
    // Distance links
    const lists: { j: number; rest: number; vertical: boolean }[][] = Array.from({ length: n }, () => []);
    for (let v = 0; v < map.length; v++) {
      const i = map[v];
      if (i < 0) continue;
      const pack = px.distance.index[v] ?? 0;
      const cnt = (pack >>> 20) & 0xfff, start = pack & 0xfffff;
      for (let k = 0; k < cnt; k++) {
        const j = m(px.distance.data[start + k]);
        if (j < 0 || j === i) continue;
        const d = px.distance.dist[start + k];
        lists[i].push({ j, rest: Math.abs(d), vertical: d >= 0 });
      }
    }
    const start = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) start[i + 1] = start[i] + lists[i].length;
    this.nIdx = new Int32Array(start[n]);
    this.nRest = new Float32Array(start[n]);
    this.nVertical = new Uint8Array(start[n]);
    for (let i = 0; i < n; i++) {
      lists[i].forEach((l, k) => {
        this.nIdx[start[i] + k] = l.j; this.nRest[start[i] + k] = l.rest; this.nVertical[start[i] + k] = l.vertical ? 1 : 0;
      });
    }
    this.nStart = start;
    // Bending pairs
    const pairs: number[] = [], rest: number[] = [], sign: number[] = [];
    for (let k = 0; k * 4 + 3 < px.bending.pairs.length; k++) {
      const q = [0, 1, 2, 3].map((t) => m(px.bending.pairs[k * 4 + t]));
      if (q.some((x) => x < 0) || new Set(q).size < 4) continue;
      pairs.push(...q); rest.push(px.bending.rest[k]); sign.push(px.bending.sign[k]);
    }
    this.bendPairs = Int32Array.from(pairs);
    this.bendRest = Float32Array.from(rest);
    this.bendSign = Int8Array.from(sign);
    // Chain order: the base lines, each from its root down
    const order: number[] = [];
    const seen = new Uint8Array(n);
    for (let b = 0; b < px.baseLine.start.length; b++) {
      for (let k = 0; k < px.baseLine.count[b]; k++) {
        const i = m(px.baseLine.data[px.baseLine.start[b] + k]);
        if (i >= 0 && !seen[i]) { seen[i] = 1; order.push(i); }
      }
    }
    for (let i = 0; i < n; i++) if (!seen[i]) order.push(i);
    this.order = Int32Array.from(order);
    this.fromProxy = true;
    this.bakePerParticleCurves();
  }

  private buildTopology(): void {
    if (this.fromProxy) return;
    const n = this.count;
    const lists: { j: number; rest: number; vertical: boolean }[][] = Array.from({ length: n }, () => []);
    for (const e of this.edges) {
      if (e.bend) continue;
      const vertical = e.isParentChild || this.parentIdx[e.b] === e.a || this.parentIdx[e.a] === e.b;
      lists[e.a].push({ j: e.b, rest: e.restLen, vertical });
      lists[e.b].push({ j: e.a, rest: e.restLen, vertical });
    }
    const start = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) start[i + 1] = start[i] + lists[i].length;
    this.nIdx = new Int32Array(start[n]);
    this.nRest = new Float32Array(start[n]);
    this.nVertical = new Uint8Array(start[n]);
    for (let i = 0; i < n; i++) {
      lists[i].forEach((l, k) => {
        this.nIdx[start[i] + k] = l.j; this.nRest[start[i] + k] = l.rest; this.nVertical[start[i] + k] = l.vertical ? 1 : 0;
      });
    }
    this.nStart = start;
    this.computeDepthAndRoots();
    // Chain order: by depth along the parent links
    const level = new Int32Array(n).fill(-1);
    const levelOf = (i: number): number => {
      if (level[i] >= 0) return level[i];
      const p = this.parentIdx[i];
      level[i] = 0;
      return (level[i] = p < 0 || p === i ? 0 : levelOf(p) + 1);
    };
    const idx = Array.from({ length: n }, (_, i) => i);
    idx.sort((a, b) => levelOf(a) - levelOf(b));
    this.order = Int32Array.from(idx);
  }

  /**
   * MagicaCloth's depth and roots: a simulated particle's root is its nearest fixed ancestor, and its
   * depth the path length to it over the longest such path in the whole cloth (measured on the first
   * frame's animated pose). Re-bakes the depth curves.
   */
  private computeDepthAndRoots(): void {
    const { animPos, invMass, parentIdx } = this;
    const len = new Float32Array(this.count);
    let maxLen = 0;
    for (let i = 0; i < this.count; i++) {
      let root = -1, total = 0;
      if (invMass[i] !== 0) {
        let c = i, p = parentIdx[c], guard = 0;
        while (p >= 0 && p !== c && guard++ < 4096) {
          total += Math.hypot(animPos[c * 3] - animPos[p * 3], animPos[c * 3 + 1] - animPos[p * 3 + 1], animPos[c * 3 + 2] - animPos[p * 3 + 2]);
          root = p;
          if (invMass[p] === 0) break;
          c = p;
          p = parentIdx[c];
        }
      }
      this.rootIdx[i] = root;
      len[i] = total;
      if (total > maxLen) maxLen = total;
    }
    if (maxLen > 1e-8) for (let i = 0; i < this.count; i++) this.depth[i] = Math.min(1, len[i] / maxLen);
    this.bakePerParticleCurves();
  }

  /** Snap to the animated pose with no velocity (first frame, seek, teleport). */
  private resetToAnim(): void {
    this.pos.set(this.animPos); this.disp.set(this.animPos); this.basePrev.set(this.animPos);
    this.baseRotPrev.set(this.animRot);
    this.vel.fill(0); this.realVel.fill(0); this.friction.fill(0); this.staticFriction.fill(0); this.collisionNormal.fill(0);
    this.hostNode.matrixWorld.decompose(this.compPos, this.compRot, _vE);
    this.computeCenter(this.centerFrame, this.centerRotFrame);
    this.centerOldFrame.copy(this.centerFrame); this.centerRotOldFrame.copy(this.centerRotFrame);
    if (!this.gravityFrameSet) {
      // Gravity's direction in the center's frame at the start (for gravityFalloff)
      _vA.set(this.cfg.gravityDirection[0], this.cfg.gravityDirection[1], this.cfg.gravityDirection[2]);
      if (_vA.lengthSq() < 1e-8) _vA.set(0, -1, 0);
      this.initLocalGravity.copy(_vA.normalize()).applyQuaternion(_qA.copy(this.centerRotFrame).invert());
      this.gravityFrameSet = true;
    }
    this.centerNow.copy(this.centerFrame); this.centerRotNow.copy(this.centerRotFrame);
    this.time = this.oldTime = this.frameOldTime = this.nowUpdateTime = 0;
    this.velocityWeight = this.stabilizationTime() > 0 ? 0 : 1;
    this.smoothVel.set(0, 0, 0);
    this.needsReset = false;
  }

  /**
   * The cloth's center: the mean of its fixed particles, turned like them (their animated rotations
   * averaged), so hair roots on the head turn the center with the head even when the cloth component
   * hangs off the hips. Without fixed particles, the component's transform.
   */
  private computeCenter(outPos: THREE.Vector3, outRot: THREE.Quaternion): void {
    let n = 0;
    outPos.set(0, 0, 0);
    let qx = 0, qy = 0, qz = 0, qw = 0;
    const r = this.animRot;
    // Each fixed particle's turn since the first frame (its own axes cancel out, like MagicaCloth's
    // multiplying by the vertex bind pose before averaging)
    if (!this.firstRot) this.firstRot = Float32Array.from(r);
    const r0 = this.firstRot;
    for (let i = 0; i < this.count; i++) {
      if (this.invMass[i] !== 0) continue;
      outPos.x += this.animPos[i * 3]; outPos.y += this.animPos[i * 3 + 1]; outPos.z += this.animPos[i * 3 + 2];
      const q = i * 4;
      _qD.set(r0[q], r0[q + 1], r0[q + 2], r0[q + 3]).invert();
      _qD.premultiply(_qC.set(r[q], r[q + 1], r[q + 2], r[q + 3]));
      // Same hemisphere as the running sum
      const sgn = n === 0 || qx * _qD.x + qy * _qD.y + qz * _qD.z + qw * _qD.w >= 0 ? 1 : -1;
      qx += _qD.x * sgn; qy += _qD.y * sgn; qz += _qD.z * sgn; qw += _qD.w * sgn;
      n++;
    }
    if (n > 0) {
      outPos.multiplyScalar(1 / n);
      outRot.set(qx, qy, qz, qw).normalize();
    } else {
      outPos.setFromMatrixPosition(this.hostNode.matrixWorld);
      this.hostNode.getWorldQuaternion(outRot);
    }
  }

  /** Move every particle with the component by (shiftVec, shiftRot) about `about` (world inertia removed). */
  private shiftAll(about: THREE.Vector3, shiftVec: THREE.Vector3, shiftRot: THREE.Quaternion): void {
    const shiftP = (a: Float32Array) => {
      for (let o = 0; o < a.length; o += 3) {
        _vA.set(a[o] - about.x, a[o + 1] - about.y, a[o + 2] - about.z).applyQuaternion(shiftRot);
        a[o] = about.x + _vA.x + shiftVec.x; a[o + 1] = about.y + _vA.y + shiftVec.y; a[o + 2] = about.z + _vA.z + shiftVec.z;
      }
    };
    const rotV = (a: Float32Array) => {
      for (let o = 0; o < a.length; o += 3) {
        _vA.set(a[o], a[o + 1], a[o + 2]).applyQuaternion(shiftRot);
        a[o] = _vA.x; a[o + 1] = _vA.y; a[o + 2] = _vA.z;
      }
    };
    shiftP(this.pos); shiftP(this.basePrev); shiftP(this.disp);
    rotV(this.vel); rotV(this.realVel);
    for (let o = 0; o < this.baseRotPrev.length; o += 4) {
      _qA.set(this.baseRotPrev[o], this.baseRotPrev[o + 1], this.baseRotPrev[o + 2], this.baseRotPrev[o + 3]).premultiply(shiftRot);
      this.baseRotPrev[o] = _qA.x; this.baseRotPrev[o + 1] = _qA.y; this.baseRotPrev[o + 2] = _qA.z; this.baseRotPrev[o + 3] = _qA.w;
    }
    for (const [p, q] of [[this.centerOldFrame, this.centerRotOldFrame], [this.centerNow, this.centerRotNow]] as const) {
      p.sub(about).applyQuaternion(shiftRot).add(about).add(shiftVec);
      q.premultiply(shiftRot);
    }
  }

  /**
   * No time passed but the body may have moved (a small step back in the stream): carry the cloth with
   * its center, so bones written from the particles stay on the body.
   */
  private followRigidly(): void {
    this.computeCenter(this.centerFrame, this.centerRotFrame);
    const about = _vB.copy(this.centerOldFrame);
    const vec = _vD.copy(this.centerFrame).sub(about);
    const rot = _qC.copy(this.centerRotOldFrame).invert().premultiply(this.centerRotFrame);
    if (vec.lengthSq() > 1e-14 || Math.abs(rot.w) < 1 - 1e-9) this.shiftAll(about, vec, rot);
    for (let i = 0; i < this.count; i++) {
      if (this.invMass[i] !== 0) continue;
      const o = i * 3;
      for (let k = 0; k < 3; k++) this.pos[o + k] = this.disp[o + k] = this.animPos[o + k];
    }
    this.basePrev.set(this.animPos);
    this.baseRotPrev.set(this.animRot);
    this.hostNode.matrixWorld.decompose(this.compPos, this.compRot, _vE);
    this.centerOldFrame.copy(this.centerFrame); this.centerRotOldFrame.copy(this.centerRotFrame);
    this.centerNow.copy(this.centerFrame); this.centerRotNow.copy(this.centerRotFrame);
  }

  /**
   * Take the current animated pose (the costume as built, before any motion) as the cloth's initial
   * pose: the reference its center turns from and gravityFalloff compares against, as MagicaCloth
   * takes the pose the cloth was built in.
   */
  setInitialPose(buildScale: number): void {
    this.initScale = buildScale;
    this.firstRot = Float32Array.from(this.animRot);
    this.computeCenter(_vA, _qA);
    _vB.set(this.cfg.gravityDirection[0], this.cfg.gravityDirection[1], this.cfg.gravityDirection[2]);
    if (_vB.lengthSq() < 1e-8) _vB.set(0, -1, 0);
    this.initLocalGravity.copy(_vB.normalize()).applyQuaternion(_qA.invert());
    this.gravityFrameSet = true;
  }

  /**
   * Advance one frame of `frameDt` seconds: take out the share of the body's motion the cloth shouldn't
   * feel (world inertia and its speed limits), then run the 90 Hz steps and extrapolate the display.
   * Call after `animPos` / `animRot` / `animNormal` hold this frame's animated pose.
   */
  frame(frameDt: number, scale: number): void {
    if (!this.nStart || (!this.fromProxy && this.order.length === 0)) this.buildTopology();
    const wasReset = this.needsReset;
    if (this.needsReset) this.resetToAnim();
    const { cfg } = this;
    this.colliderShift.active = false;
    if (frameDt <= 0) {
      if (!wasReset) this.followRigidly();
      return;
    }

    // World inertia: shift the cloth with the component by (1 - world inertia), more past the limits
    this.hostNode.matrixWorld.decompose(_vB, _qB, _vE);
    const oldCompPos = _vC.copy(this.compPos);
    // movementInertiaSmoothing: only the smoothed velocity is felt; the rest of the move is rigid
    const smoothDelta = _vG.set(0, 0, 0);
    const smoothedOld = _vH.copy(oldCompPos);
    const smoothing = Math.max(0, Math.min(1, cfg.inertia.smoothing ?? 0));
    if (smoothing > 1e-6) {
      const fv = _vA.copy(_vB).sub(oldCompPos).multiplyScalar(1 / frameDt);
      const lim = (cfg.inertia.moveLimit ?? -1) * scale;
      if (lim >= 0 && fv.length() > lim) fv.setLength(lim);
      const avg = Math.max(0, Math.min(1, Math.pow(1 - smoothing, 3) * 0.99 + 0.01));
      this.smoothVel.lerp(fv, avg);
      smoothedOld.copy(_vB).addScaledVector(this.smoothVel, -frameDt);
      smoothDelta.copy(smoothedOld).sub(oldCompPos);
    }
    const shiftVec = _vD.copy(_vB).sub(smoothedOld);
    const shiftRot = _qC.copy(this.compRot).invert().premultiply(_qB); // old -> new
    let moveRatio = 1 - Math.max(0, Math.min(1, cfg.inertia.world));
    let rotRatio = moveRatio;
    const workPos = _vF.copy(smoothedOld).lerp(_vB, moveRatio);
    const workRot = _qD.copy(this.compRot).slerp(_qB, rotRatio);
    const moveLimit = cfg.inertia.moveLimit ?? -1;
    const rotLimit = cfg.inertia.rotLimit ?? -1;
    const speed = workPos.distanceTo(_vB) / frameDt;
    if (moveLimit >= 0 && speed > moveLimit * scale) {
      const r = (speed - moveLimit * scale) / speed;
      moveRatio += (1 - moveRatio) * r;
      workPos.lerp(_vB, r);
    }
    const rotSpeed = (workRot.angleTo(_qB) * 180) / Math.PI / frameDt;
    if (rotLimit >= 0 && rotSpeed > rotLimit) {
      const r = (rotSpeed - rotLimit) / rotSpeed;
      rotRatio += (1 - rotRatio) * r;
      workRot.slerp(_qB, r);
    }
    if (this.velocityWeight < 1) {
      const r = 1 - this.velocityWeight;
      moveRatio += (1 - moveRatio) * r;
      rotRatio += (1 - rotRatio) * r;
    }
    if (moveRatio > 1e-6 || rotRatio > 1e-6 || smoothing > 1e-6) {
      shiftVec.multiplyScalar(moveRatio).add(smoothDelta);
      shiftRot.slerp(_qIdentity, 1 - rotRatio);
      this.shiftAll(oldCompPos, shiftVec, shiftRot);
      const cs = this.colliderShift;
      cs.about.copy(oldCompPos); cs.vec.copy(shiftVec); cs.rot.copy(shiftRot); cs.active = true;
    }
    this.compPos.copy(_vB); this.compRot.copy(_qB);

    // Center for this frame; the steps interpolate from last frame's
    this.computeCenter(this.centerFrame, this.centerRotFrame);

    // Fixed 90 Hz steps
    this.frameOldTime = this.time;
    this.oldTime = this.time;
    this.time += frameDt;
    let steps = Math.floor((this.time - this.nowUpdateTime) / SIM_DT + 1e-6);
    if (steps > MAX_STEPS_PER_FRAME) {
      this.nowUpdateTime = this.time - MAX_STEPS_PER_FRAME * SIM_DT;
      steps = MAX_STEPS_PER_FRAME;
    }
    for (let s = 0; s < steps; s++) this.step(scale);

    this.predictDisplay();
    this.basePrev.set(this.animPos);
    this.baseRotPrev.set(this.animRot);
    this.centerOldFrame.copy(this.centerFrame);
    this.centerRotOldFrame.copy(this.centerRotFrame);
  }

  private step(scale: number): void {
    const { cfg, count, pos, vel, velPos, animPos, animRot, basePrev, baseRotPrev, stepBase, stepRot, invMass } = this;
    const dt = SIM_DT;
    this.nowUpdateTime += dt;
    const span = this.time - this.frameOldTime;
    const fi = span > 0 ? Math.max(0, Math.min(1, (this.nowUpdateTime - this.frameOldTime) / span)) : 1;
    const fiPrev = span > 0 ? Math.max(0, Math.min(1, (this.nowUpdateTime - dt - this.frameOldTime) / span)) : 1;
    for (const c of this.colliders) c.setStep(fiPrev, fi, this.colliderShift);

    // Center this step, and its motion since the last step
    const cOld = _vC.copy(this.centerNow);
    const cOldRot = _qC.copy(this.centerRotNow);
    this.centerNow.copy(this.centerOldFrame).lerp(this.centerFrame, fi);
    this.centerRotNow.copy(this.centerRotOldFrame).slerp(this.centerRotFrame, fi);
    const stepVec = _vD.copy(this.centerNow).sub(cOld);
    const stepRotQ = _qD.copy(cOldRot).invert().premultiply(this.centerRotNow);
    const localMove = 1 - Math.max(0, Math.min(1, cfg.inertia.local));
    const angularVel = (2 * Math.acos(Math.min(1, Math.abs(stepRotQ.w)))) / dt;
    // its own vector: solveBending uses the shared scratch ones before the centrifugal push reads it
    const axis = this.stepAxis.set(stepRotQ.x, stepRotQ.y, stepRotQ.z);
    if (axis.lengthSq() > 1e-12) axis.normalize(); else axis.set(0, 0, 0);
    const depthInertia = Math.max(0, Math.min(1, cfg.inertia.depth));

    // Gravity, weakened by gravityFalloff while the cloth keeps its initial orientation
    const gravDir = _vG.set(cfg.gravityDirection[0], cfg.gravityDirection[1], cfg.gravityDirection[2]);
    if (gravDir.lengthSq() < 1e-8) gravDir.set(0, -1, 0); else gravDir.normalize();
    const nowGrav = _vH.copy(this.initLocalGravity).applyQuaternion(this.centerRotNow);
    const gravityDot = Math.max(0, Math.min(1, nowGrav.dot(gravDir) * 0.5 + 0.5));
    const falloff = Math.max(0, Math.min(1, cfg.gravityFalloff));
    const gravityRatio = cfg.gravity > 1e-6 && falloff > 1e-6 ? (1 - falloff) + (1 - (1 - falloff)) * (1 - gravityDot) : 1;
    const gs = cfg.gravity * gravityRatio * scale / this.initScale;
    const gx = gravDir.x * gs, gy = gravDir.y * gs, gz = gravDir.z * gs;
    if (this.velocityWeight < 1) {
      const st = this.stabilizationTime();
      this.velocityWeight = st > 1e-6 ? Math.min(1, this.velocityWeight + dt / st) : 1;
    }
    const vw = this.velocityWeight;

    for (let i = 0; i < count; i++) {
      const o = i * 3, q = i * 4;
      stepBase[o] = basePrev[o] + (animPos[o] - basePrev[o]) * fi;
      stepBase[o + 1] = basePrev[o + 1] + (animPos[o + 1] - basePrev[o + 1]) * fi;
      stepBase[o + 2] = basePrev[o + 2] + (animPos[o + 2] - basePrev[o + 2]) * fi;
      _qA.set(baseRotPrev[q], baseRotPrev[q + 1], baseRotPrev[q + 2], baseRotPrev[q + 3]);
      _qB.set(animRot[q], animRot[q + 1], animRot[q + 2], animRot[q + 3]);
      _qA.slerp(_qB, fi);
      stepRot[q] = _qA.x; stepRot[q + 1] = _qA.y; stepRot[q + 2] = _qA.z; stepRot[q + 3] = _qA.w;
      this.stepStart[o] = pos[o]; this.stepStart[o + 1] = pos[o + 1]; this.stepStart[o + 2] = pos[o + 2];
      this.collisionNormal[o] = 0; this.collisionNormal[o + 1] = 0; this.collisionNormal[o + 2] = 0;
      if (invMass[i] === 0) {
        pos[o] = velPos[o] = stepBase[o];
        pos[o + 1] = velPos[o + 1] = stepBase[o + 1];
        pos[o + 2] = velPos[o + 2] = stepBase[o + 2];
        continue;
      }
      // Local inertia: carry the particle with the center by (1 - local inertia), more near the root
      const d = this.depth[i];
      const di = depthInertia * (1 - d * d);
      const mv = localMove + (1 - localMove) * di;
      _qB.copy(_qIdentity).slerp(stepRotQ, mv);
      _vA.set(pos[o] - cOld.x, pos[o + 1] - cOld.y, pos[o + 2] - cOld.z).applyQuaternion(_qB);
      const wx = cOld.x + _vA.x + stepVec.x * mv, wy = cOld.y + _vA.y + stepVec.y * mv, wz = cOld.z + _vA.z + stepVec.z * mv;
      velPos[o] = wx; velPos[o + 1] = wy; velPos[o + 2] = wz;
      _vA.set(vel[o], vel[o + 1], vel[o + 2]).applyQuaternion(_qB).multiplyScalar(vw);
      // Damping before gravity, so gravity isn't damped
      const damp = Math.max(0, Math.min(1, 1 - this.dampingPerParticle[i]));
      const vx = _vA.x * damp + gx * dt, vy = _vA.y * damp + gy * dt, vz = _vA.z * damp + gz * dt;
      vel[o] = vx; vel[o + 1] = vy; vel[o + 2] = vz;
      pos[o] = wx + vx * dt; pos[o + 1] = wy + vy * dt; pos[o + 2] = wz + vz * dt;
    }

    this.solveTether();
    this.solveDistance(scale);
    this.solveAngle();
    this.solveBending(scale);
    this.solveCollisions(scale);
    this.solveDistance(scale);
    this.solveMotion(scale);
    // last, so nothing after pulls a particle back into a held prop
    this.solveExternalCollisions(scale);

    // Velocity from the constrained move; friction, speed limit, centrifugal push
    const speedLimit = (cfg.inertia.particleLimit ?? -1) * scale;
    const dynFriction = Math.max(0, Math.min(1, cfg.collision.friction));
    const centrifugal = Math.max(0, cfg.inertia.centrifugal);
    const staticParam = dynFriction * scale;
    for (let i = 0; i < count; i++) {
      const o = i * 3;
      if (invMass[i] !== 0) {
        // Static friction: in contact and sliding slower than the friction (m/s), the grip builds up and
        // the tangential move is taken back; faster, it lets go
        const cnx = this.collisionNormal[o], cny = this.collisionNormal[o + 1], cnz = this.collisionNormal[o + 2];
        let sf = this.staticFriction[i];
        if (this.friction[i] > 1e-8 && cnx * cnx + cny * cny + cnz * cnz > 1e-8 && staticParam > 0) {
          let tx = pos[o] - this.stepStart[o], ty = pos[o + 1] - this.stepStart[o + 1], tz = pos[o + 2] - this.stepStart[o + 2];
          const dn = tx * cnx + ty * cny + tz * cnz;
          tx -= cnx * dn; ty -= cny * dn; tz -= cnz * dn;
          const tv = Math.hypot(tx, ty, tz) / dt;
          sf = tv < staticParam ? Math.min(1, sf + 0.04) : Math.max(0, sf - Math.max((tv - staticParam) / 0.2, 0.05));
          pos[o] -= tx * sf; pos[o + 1] -= ty * sf; pos[o + 2] -= tz * sf;
          velPos[o] -= tx * sf; velPos[o + 1] -= ty * sf; velPos[o + 2] -= tz * sf;
        } else {
          sf = Math.max(0, sf - 0.05);
        }
        this.staticFriction[i] = sf;
        let vx = (pos[o] - velPos[o]) / dt, vy = (pos[o + 1] - velPos[o + 1]) / dt, vz = (pos[o + 2] - velPos[o + 2]) / dt;
        const sq = vx * vx + vy * vy + vz * vz;
        const f = this.friction[i];
        if (f > 1e-6 && dynFriction > 0 && sq > 1e-12) {
          const inv = 1 / Math.sqrt(sq);
          let dot = (this.collisionNormal[o] * vx + this.collisionNormal[o + 1] * vy + this.collisionNormal[o + 2] * vz) * inv;
          dot = 0.5 + 0.5 * dot; dot *= dot; dot = 1 - dot;
          const k = 1 - dot * Math.min(1, f * dynFriction);
          vx *= k; vy *= k; vz *= k;
        }
        this.friction[i] = f * FRICTION_DAMPING;
        const sq2 = vx * vx + vy * vy + vz * vz;
        if (speedLimit >= 0 && sq2 > speedLimit * speedLimit) {
          const s = speedLimit / Math.sqrt(sq2);
          vx *= s; vy *= s; vz *= s;
        }
        if (centrifugal > 1e-6 && angularVel > 1e-6 && sq2 > 1e-12) {
          // Outward push for particles moving with the rotation
          _vA.set(pos[o] - this.centerNow.x, pos[o + 1] - this.centerNow.y, pos[o + 2] - this.centerNow.z);
          _vA.addScaledVector(axis, -_vA.dot(axis));
          const r = _vA.length();
          if (r > 1e-6) {
            _vA.multiplyScalar(1 / r);
            _vB.crossVectors(axis, _vA).normalize();
            const sp = Math.sqrt(vx * vx + vy * vy + vz * vz) || 1;
            const along = Math.max(0, Math.min(1, (vx * _vB.x + vy * _vB.y + vz * _vB.z) / sp));
            const m = 1 + (1 - this.depth[i]);
            const push = m * angularVel * angularVel * r * along * centrifugal * 0.02;
            vx += _vA.x * push; vy += _vA.y * push; vz += _vA.z * push;
          }
        }
        vel[o] = vx * vw; vel[o + 1] = vy * vw; vel[o + 2] = vz * vw;
      }
      this.realVel[o] = (pos[o] - this.stepStart[o]) / dt;
      this.realVel[o + 1] = (pos[o + 1] - this.stepStart[o + 1]) / dt;
      this.realVel[o + 2] = (pos[o + 2] - this.stepStart[o + 2]) / dt;
    }
  }

  /** Keep each particle's distance from its root within (1 - compression .. 1.03) of the animated one. */
  private solveTether(): void {
    const { pos, velPos, stepBase, invMass } = this;
    const compressionLimit = 1 - Math.max(0, Math.min(1, this.cfg.tether.compression));
    const stretchLimit = 1 + TETHER_STRETCH_LIMIT;
    for (let i = 0; i < this.count; i++) {
      const r = this.rootIdx[i];
      if (r < 0 || r === i || invMass[i] === 0) continue;
      const o = i * 3, ro = r * 3;
      const vx = pos[ro] - pos[o], vy = pos[ro + 1] - pos[o + 1], vz = pos[ro + 2] - pos[o + 2];
      const dist = Math.hypot(vx, vy, vz);
      if (dist < 1e-8) continue;
      const calc = Math.hypot(stepBase[o] - stepBase[ro], stepBase[o + 1] - stepBase[ro + 1], stepBase[o + 2] - stepBase[ro + 2]);
      if (calc === 0) continue;
      const ratio = dist / calc;
      let d: number, k: number;
      if (ratio < compressionLimit) {
        d = dist - compressionLimit * calc;
        k = Math.min(1, (compressionLimit - ratio) / TETHER_STIFFNESS_WIDTH);
      } else if (ratio > stretchLimit) {
        d = dist - stretchLimit * calc;
        k = Math.min(1, (ratio - stretchLimit) / TETHER_STIFFNESS_WIDTH);
      } else continue;
      const s = (d * k) / dist;
      pos[o] += vx * s; pos[o + 1] += vy * s; pos[o + 2] += vz * s;
      velPos[o] += vx * s * TETHER_VELOCITY_ATTENUATION;
      velPos[o + 1] += vy * s * TETHER_VELOCITY_ATTENUATION;
      velPos[o + 2] += vz * s * TETHER_VELOCITY_ATTENUATION;
    }
  }

  /** Each particle moves by the mass-weighted average of its edges' corrections (chain links full stiffness). */
  private solveDistance(scale: number): void {
    const { pos, velPos, stepBase, invMass } = this;
    const start = this.nStart!;
    const animRatio = Math.max(0, Math.min(1, this.cfg.animationPoseRatio));
    const inv = (j: number) => (invMass[j] === 0 ? 1 / FIXED_MASS : 1 / (1 / this.depthInvMass[j] + this.friction[j] * FRICTION_MASS));
    for (let i = 0; i < this.count; i++) {
      if (invMass[i] === 0) continue;
      const s0 = start[i], s1 = start[i + 1];
      if (s1 === s0) continue;
      const o = i * 3;
      const im = inv(i);
      const k0 = this.distStiffPerParticle[i];
      let ax = 0, ay = 0, az = 0, cnt = 0;
      for (let c = s0; c < s1; c++) {
        const j = this.nIdx[c], jo = j * 3;
        const k = Math.min(1, this.nVertical[c] ? k0 : k0 * DISTANCE_HORIZONTAL_STIFFNESS);
        const vx = pos[jo] - pos[o], vy = pos[jo + 1] - pos[o + 1], vz = pos[jo + 2] - pos[o + 2];
        if (this.nRest[c] === 0) {
          // Two proxy vertices at the same point: meet halfway
          ax += vx * 0.5; ay += vy * 0.5; az += vz * 0.5;
          cnt++;
          continue;
        }
        const dist = Math.hypot(vx, vy, vz);
        if (dist < 1e-8) continue;
        const baseLen = Math.hypot(stepBase[o] - stepBase[jo], stepBase[o + 1] - stepBase[jo + 1], stepBase[o + 2] - stepBase[jo + 2]);
        const rest = this.nRest[c] * scale + (baseLen - this.nRest[c] * scale) * animRatio;
        const jm = inv(j);
        const f = ((dist - rest) * k) / (dist * (im + jm)) * im;
        ax += vx * f; ay += vy * f; az += vz * f;
        cnt++;
      }
      if (cnt === 0) continue;
      ax /= cnt; ay /= cnt; az /= cnt;
      pos[o] += ax; pos[o + 1] += ay; pos[o + 2] += az;
      velPos[o] += ax * DISTANCE_VELOCITY_ATTENUATION;
      velPos[o + 1] += ay * DISTANCE_VELOCITY_ATTENUATION;
      velPos[o + 2] += az * DISTANCE_VELOCITY_ATTENUATION;
    }
  }

  /**
   * Angle limit and restoration along the chains, parent before child, in three passes: each link is
   * turned towards its animated direction (restoration) and back inside the limit cone around it, about a
   * pivot between the two ends, the ends moving by their (friction) mass.
   */
  private solveAngle(): void {
    const { cfg, pos, velPos, stepBase, stepRot, invMass, order, parentIdx } = this;
    const useLimit = cfg.angleLimit.enabled;
    const useRestore = cfg.angleRestoration.enabled;
    if (!useLimit && !useRestore) return;
    const limitStiff = Math.max(0, Math.min(1, cfg.angleLimit.stiffness));
    const restoreAttn = Math.max(0, Math.min(1, cfg.angleRestoration.velocityAttenuation));
    // Restoration weakens by angleRestoration.gravityFalloff as the cloth turns from its initial orientation
    const nowGrav = _vH.copy(this.initLocalGravity).applyQuaternion(this.centerRotNow);
    _vG.set(cfg.gravityDirection[0], cfg.gravityDirection[1], cfg.gravityDirection[2]);
    if (_vG.lengthSq() < 1e-8) _vG.set(0, -1, 0); else _vG.normalize();
    const gravityDot = Math.max(0, Math.min(1, nowGrav.dot(_vG) * 0.5 + 0.5));
    const rgf = Math.max(0, Math.min(1, cfg.angleRestoration.gravityFalloff));
    const restoreFall = (1 - rgf) + rgf * gravityDot;
    const { rotBuf, limLen, limLocalPos, limLocalRot } = this;
    const fInv = (j: number) => 1 / (1 + this.friction[j] * FRICTION_MASS);

    // Base-pose data per link
    for (let a = 0; a < order.length; a++) {
      const i = order[a];
      const q = i * 4, o = i * 3;
      rotBuf[q] = stepRot[q]; rotBuf[q + 1] = stepRot[q + 1]; rotBuf[q + 2] = stepRot[q + 2]; rotBuf[q + 3] = stepRot[q + 3];
      const p = parentIdx[i];
      if (p < 0 || !useLimit) continue;
      const po = p * 3, pq = p * 4;
      const vlen = Math.hypot(pos[o] - pos[po], pos[o + 1] - pos[po + 1], pos[o + 2] - pos[po + 2]);
      _vA.set(stepBase[o] - stepBase[po], stepBase[o + 1] - stepBase[po + 1], stepBase[o + 2] - stepBase[po + 2]);
      const bl = _vA.length();
      if (vlen < 1e-8 || bl < 1e-8) { limLen[i] = 0; continue; }
      _qA.set(stepRot[pq], stepRot[pq + 1], stepRot[pq + 2], stepRot[pq + 3]).invert();
      _vA.multiplyScalar(1 / bl).applyQuaternion(_qA);
      limLocalPos[o] = _vA.x; limLocalPos[o + 1] = _vA.y; limLocalPos[o + 2] = _vA.z;
      _qB.set(stepRot[q], stepRot[q + 1], stepRot[q + 2], stepRot[q + 3]).premultiply(_qA);
      limLocalRot[q] = _qB.x; limLocalRot[q + 1] = _qB.y; limLocalRot[q + 2] = _qB.z; limLocalRot[q + 3] = _qB.w;
      limLen[i] = vlen;
    }

    for (let it = 0; it < ANGLE_ITERATIONS; it++) {
      const restorePivot = 0.1 + 0.4 * (it / (ANGLE_ITERATIONS - 1));
      for (let a = 0; a < order.length; a++) {
        const i = order[a];
        const p = parentIdx[i];
        if (p < 0 || invMass[i] === 0) continue;
        const o = i * 3, po = p * 3, q = i * 4, pq = p * 4;
        const cMove = invMass[i] !== 0, pMove = invMass[p] !== 0;
        const ci = fInv(i), pi = fInv(p);
        if (useLimit && limLen[i] > 0) {
          let vx = pos[o] - pos[po], vy = pos[o + 1] - pos[po + 1], vz = pos[o + 2] - pos[po + 2];
          let vlen = Math.hypot(vx, vy, vz);
          if (vlen > 1e-8) {
            _qA.set(rotBuf[pq], rotBuf[pq + 1], rotBuf[pq + 2], rotBuf[pq + 3]);
            const tv = _vA.set(limLocalPos[o], limLocalPos[o + 1], limLocalPos[o + 2]).applyQuaternion(_qA);
            const tlen = tv.length();
            if (tlen > 1e-8) {
              tv.multiplyScalar(1 / tlen);
              vx /= vlen; vy /= vlen; vz /= vlen;
              vlen = vlen + (limLen[i] - vlen) * 0.5;
              const maxA = this.angleLimitRad[i] >= 0 ? this.angleLimitRad[i] : Math.PI;
              const cosA = Math.max(-1, Math.min(1, vx * tv.x + vy * tv.y + vz * tv.z));
              const ang = Math.acos(cosA);
              let rx = vx, ry = vy, rz = vz;
              if (ang > maxA) {
                const target = ang + (maxA - ang) * limitStiff;
                // Turn v towards tv until it makes `target` with it
                fromToScaled(vx, vy, vz, tv.x, tv.y, tv.z, ang > 1e-6 ? (ang - target) / ang : 0, _qB);
                _vB.set(vx, vy, vz).applyQuaternion(_qB);
                rx = _vB.x; ry = _vB.y; rz = _vB.z;
              }
              vx *= vlen; vy *= vlen; vz *= vlen; rx *= vlen; ry *= vlen; rz *= vlen;
              const P = ANGLE_LIMIT_PIVOT;
              const px0 = pos[po] + vx * P, py0 = pos[po + 1] + vy * P, pz0 = pos[po + 2] + vz * P;
              const pax = (px0 - rx * P - pos[po]) * pi, pay = (py0 - ry * P - pos[po + 1]) * pi, paz = (pz0 - rz * P - pos[po + 2]) * pi;
              const cax = (px0 + rx * (1 - P) - pos[o]) * ci, cay = (py0 + ry * (1 - P) - pos[o + 1]) * ci, caz = (pz0 + rz * (1 - P) - pos[o + 2]) * ci;
              if (cMove) {
                pos[o] += cax; pos[o + 1] += cay; pos[o + 2] += caz;
                velPos[o] += cax * ANGLE_LIMIT_ATTENUATION; velPos[o + 1] += cay * ANGLE_LIMIT_ATTENUATION; velPos[o + 2] += caz * ANGLE_LIMIT_ATTENUATION;
              }
              if (pMove) {
                pos[po] += pax; pos[po + 1] += pay; pos[po + 2] += paz;
                velPos[po] += pax * ANGLE_LIMIT_ATTENUATION; velPos[po + 1] += pay * ANGLE_LIMIT_ATTENUATION; velPos[po + 2] += paz * ANGLE_LIMIT_ATTENUATION;
              }
              // Carry the link's rotation down the chain
              const nx = pos[o] - pos[po], ny = pos[o + 1] - pos[po + 1], nz = pos[o + 2] - pos[po + 2];
              const nl = Math.hypot(nx, ny, nz);
              if (nl > 1e-8) {
                fromToScaled(tv.x, tv.y, tv.z, nx / nl, ny / nl, nz / nl, 1, _qB);
                _qC.set(limLocalRot[q], limLocalRot[q + 1], limLocalRot[q + 2], limLocalRot[q + 3]).premultiply(_qA).premultiply(_qB);
                rotBuf[q] = _qC.x; rotBuf[q + 1] = _qC.y; rotBuf[q + 2] = _qC.z; rotBuf[q + 3] = _qC.w;
              }
            }
          }
        }
        if (useRestore) {
          const tx = stepBase[o] - stepBase[po], ty = stepBase[o + 1] - stepBase[po + 1], tz = stepBase[o + 2] - stepBase[po + 2];
          const tl = Math.hypot(tx, ty, tz);
          const vx = pos[o] - pos[po], vy = pos[o + 1] - pos[po + 1], vz = pos[o + 2] - pos[po + 2];
          const vl = Math.hypot(vx, vy, vz);
          if (tl < 1e-8 || vl < 1e-8) continue;
          const k = Math.min(1, this.angleRestoreK[i]) * restoreFall;
          fromToScaled(vx / vl, vy / vl, vz / vl, tx / tl, ty / tl, tz / tl, k, _qB);
          const rv = _vB.set(vx, vy, vz).applyQuaternion(_qB);
          const P = restorePivot;
          const px0 = pos[po] + vx * P, py0 = pos[po + 1] + vy * P, pz0 = pos[po + 2] + vz * P;
          const pax = (px0 - rv.x * P - pos[po]) * pi, pay = (py0 - rv.y * P - pos[po + 1]) * pi, paz = (pz0 - rv.z * P - pos[po + 2]) * pi;
          const cax = (px0 + rv.x * (1 - P) - pos[o]) * ci, cay = (py0 + rv.y * (1 - P) - pos[o + 1]) * ci, caz = (pz0 + rv.z * (1 - P) - pos[o + 2]) * ci;
          if (cMove) {
            pos[o] += cax; pos[o + 1] += cay; pos[o + 2] += caz;
            velPos[o] += cax * restoreAttn; velPos[o + 1] += cay * restoreAttn; velPos[o + 2] += caz * restoreAttn;
          }
          if (pMove) {
            pos[po] += pax; pos[po + 1] += pay; pos[po + 2] += paz;
            velPos[po] += pax * restoreAttn; velPos[po + 1] += pay * restoreAttn; velPos[po + 2] += paz * restoreAttn;
          }
        }
      }
    }
  }

  /**
   * Triangle bending: each pair of triangles keeps its rest dihedral angle (signed, so a fold can't flip
   * through), or, for sign 100, its rest volume. Position-based dihedral bending (Mueller et al. 2007);
   * each particle moves by the average of its pairs' corrections.
   */
  private solveBending(scale: number): void {
    const stiff = Math.max(0, Math.min(1, this.cfg.bending.stiffness));
    const np = this.bendRest.length;
    if (stiff < 1e-6 || np === 0) return;
    const { pos, invMass } = this;
    const sum = (this.bendSum ??= new Float32Array(this.count * 3));
    const cnt = (this.bendCnt ??= new Int32Array(this.count));
    sum.fill(0); cnt.fill(0);
    const P = this.bendPairs;
    const w = _bendW, x = _bendX, g = _bendG;
    for (let k = 0; k < np; k++) {
      for (let t = 0; t < 4; t++) {
        const i = P[k * 4 + t];
        x[t].set(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
        const a = 1 - this.depth[i];
        w[t] = invMass[i] === 0 ? 0.01 : 1 / (1 + this.friction[i] * FRICTION_MASS + a * a * DEPTH_MASS);
      }
      let ok = false;
      if (this.bendSign[k] === 100) {
        // Volume of the tetrahedron, kept at rest (both scaled by 1000 against float error; the stored
        // rest already is, and MagicaCloth scales it by the scale ratio linearly). Our space is Unity's
        // with x negated, which flips every cross product: the rest is negated like MagicaCloth does for a
        // negative scale.
        const rest = -this.bendRest[k] * scale;
        const e1 = _vA.subVectors(x[1], x[0]), e2 = _vB.subVectors(x[2], x[0]), e3 = _vC.subVectors(x[3], x[0]);
        const vol = (_vD.crossVectors(e1, e2).dot(e3) / 6) * 1000;
        g[0].crossVectors(_vA.subVectors(x[1], x[2]), _vB.subVectors(x[3], x[2]));
        g[1].crossVectors(_vA.subVectors(x[2], x[0]), _vB.subVectors(x[3], x[0]));
        g[2].crossVectors(_vA.subVectors(x[0], x[1]), _vB.subVectors(x[3], x[1]));
        g[3].crossVectors(_vA.subVectors(x[1], x[0]), _vB.subVectors(x[2], x[0]));
        let lambda = 0;
        for (let t = 0; t < 4; t++) lambda += w[t] * g[t].lengthSq();
        lambda *= 1000;
        if (Math.abs(lambda) >= 1e-6) {
          lambda = (stiff * (rest - vol)) / lambda;
          for (let t = 0; t < 4; t++) g[t].multiplyScalar(lambda * w[t]);
          ok = true;
        }
      } else {
        const e = _vA.subVectors(x[3], x[2]);
        const el = e.length();
        if (el >= 1e-8) {
          const n1 = _vB.crossVectors(_vC.subVectors(x[2], x[0]), _vD.subVectors(x[3], x[0]));
          const n2 = _vE.crossVectors(_vC.subVectors(x[3], x[1]), _vD.subVectors(x[2], x[1]));
          const l1 = n1.lengthSq(), l2 = n2.lengthSq();
          if (l1 > 0 && l2 > 0) {
            n1.multiplyScalar(1 / l1); n2.multiplyScalar(1 / l2);
            g[0].copy(n1).multiplyScalar(el);
            g[1].copy(n2).multiplyScalar(el);
            const ie = 1 / el;
            g[2].copy(n1).multiplyScalar(_vC.subVectors(x[0], x[3]).dot(e) * ie)
              .addScaledVector(n2, _vD.subVectors(x[1], x[3]).dot(e) * ie);
            g[3].copy(n1).multiplyScalar(_vC.subVectors(x[2], x[0]).dot(e) * ie)
              .addScaledVector(n2, _vD.subVectors(x[2], x[1]).dot(e) * ie);
            const u1 = _vC.copy(n1).normalize(), u2 = _vD.copy(n2).normalize();
            let phi = Math.acos(Math.max(-1, Math.min(1, u1.dot(u2))));
            let lambda = 0;
            for (let t = 0; t < 4; t++) lambda += w[t] * g[t].lengthSq();
            if (lambda !== 0) {
              const dirSign = Math.sign(_vF.crossVectors(u1, u2).dot(e));
              phi *= dirSign;
              // Signed rest angle; negated for the mirrored (x-negated) space, as for a negative scale
              const rest = -this.bendRest[k] * (this.bendSign[k] < 0 ? -1 : 1);
              lambda = ((rest - phi) / lambda) * stiff;
              for (let t = 0; t < 4; t++) g[t].multiplyScalar(-w[t] * lambda);
              ok = true;
            }
          }
        }
      }
      if (!ok) continue;
      for (let t = 0; t < 4; t++) {
        const i = P[k * 4 + t];
        sum[i * 3] += g[t].x; sum[i * 3 + 1] += g[t].y; sum[i * 3 + 2] += g[t].z;
        cnt[i]++;
      }
    }
    for (let i = 0; i < this.count; i++) {
      if (invMass[i] === 0 || cnt[i] === 0) continue;
      pos[i * 3] += sum[i * 3] / cnt[i]; pos[i * 3 + 1] += sum[i * 3 + 1] / cnt[i]; pos[i * 3 + 2] += sum[i * 3 + 2] / cnt[i];
    }
  }
  private bendSum: Float32Array | null = null;
  private bendCnt: Int32Array | null = null;

  /** Body colliders: particles (and, in edge mode, links) pushed out; contacts feed the friction. */
  private solveCollisions(scale: number): void {
    const { cfg, pos, invMass } = this;
    if (cfg.collision.mode <= 0 || this.colliders.length === 0) return;
    for (const col of this.colliders) {
      if (!col.enabled) continue;
      for (let i = 0; i < this.count; i++) {
        if (invMass[i] === 0) continue;
        const o = i * 3;
        const bx = pos[o], by = pos[o + 1], bz = pos[o + 2];
        if (col.collidePoint(pos, o, this.radiusPerParticle[i] * scale, this.stepStart)) this.contact(i, bx, by, bz);
      }
      if (cfg.collision.mode === 2) {
        for (const e of this.edges) {
          if (e.bend || (!e.isParentChild && e.stiffness < 0.4)) continue;
          const oa = e.a * 3, ob = e.b * 3;
          const ax = pos[oa], ay = pos[oa + 1], az = pos[oa + 2], bx = pos[ob], by = pos[ob + 1], bz = pos[ob + 2];
          if (col.collideEdge(pos, invMass, e.a, e.b, this.radiusPerParticle[e.a] * scale, this.radiusPerParticle[e.b] * scale)) {
            if (invMass[e.a] !== 0) this.contact(e.a, ax, ay, az);
            if (invMass[e.b] !== 0) this.contact(e.b, bx, by, bz);
          }
        }
      }
    }
  }

  /** the step's rotation axis (the centrifugal push) */
  private readonly stepAxis = new THREE.Vector3();
  /** This frame's capsules from outside the costume (CostumeCloth.update's extraColliders), world space. */
  external: readonly ExternalCapsuleCollider[] | null = null;

  /** Particles pushed out of the external capsules (radius lerped along the segment), as contacts. */
  private solveExternalCollisions(scale: number): void {
    const ext = this.external;
    if (!ext || ext.length === 0 || this.cfg.collision.mode <= 0) return;
    const { pos, invMass } = this;
    for (const c of ext) {
      const abx = c.b.x - c.a.x, aby = c.b.y - c.a.y, abz = c.b.z - c.a.z;
      const rad = this.radiusPerParticle;
      for (let i = 0; i < this.count; i++) {
        if (invMass[i] === 0) continue;
        const o = i * 3;
        const px = pos[o], py = pos[o + 1], pz = pos[o + 2];
        const t = segmentParam(px, py, pz, c.a, c.b);
        const qx = c.a.x + abx * t, qy = c.a.y + aby * t, qz = c.a.z + abz * t;
        const minR = c.rA + (c.rB - c.rA) * t + rad[i] * scale;
        let dx = px - qx, dy = py - qy, dz = pz - qz;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 >= minR * minR) continue;
        // out on the side the particle started the step on (a fast swing can carry it across the axis), as
        // collidePoint does against a body collider's previous pose: away from the closest point, toward the start
        const ex = this.stepStart[o] - qx, ey = this.stepStart[o + 1] - qy, ez = this.stepStart[o + 2] - qz;
        const e2 = ex * ex + ey * ey + ez * ez;
        if (e2 > 1e-12 && (dx * ex + dy * ey + dz * ez < 0 || d2 <= 1e-12)) { dx = ex; dy = ey; dz = ez; }
        const l2 = dx * dx + dy * dy + dz * dz;
        if (l2 <= 1e-12) continue;
        const s = minR / Math.sqrt(l2);
        let nx = qx + dx * s, ny = qy + dy * s, nz = qz + dz * s;
        // the start side can point along the axis near a cap: then straight out of where it landed
        const t2 = segmentParam(nx, ny, nz, c.a, c.b);
        const q2x = c.a.x + abx * t2, q2y = c.a.y + aby * t2, q2z = c.a.z + abz * t2;
        const minR2 = c.rA + (c.rB - c.rA) * t2 + rad[i] * scale;
        const fx = nx - q2x, fy = ny - q2y, fz = nz - q2z;
        const f2 = fx * fx + fy * fy + fz * fz;
        if (f2 < minR2 * minR2 && f2 > 1e-12) {
          const k = minR2 / Math.sqrt(f2);
          nx = q2x + fx * k; ny = q2y + fy * k; nz = q2z + fz * k;
        }
        pos[o] = nx; pos[o + 1] = ny; pos[o + 2] = nz;
        this.contact(i, px, py, pz);
      }
    }
  }

  /** A collider pushed particle i from (bx, by, bz): the push adds no velocity, and it marks a contact. */
  private contact(i: number, bx: number, by: number, bz: number): void {
    const o = i * 3;
    const nx = this.pos[o] - bx, ny = this.pos[o + 1] - by, nz = this.pos[o + 2] - bz;
    this.velPos[o] += nx; this.velPos[o + 1] += ny; this.velPos[o + 2] += nz;
    const l = Math.hypot(nx, ny, nz);
    if (l < 1e-9) return;
    this.friction[i] = 1;
    this.collisionNormal[o] = nx / l; this.collisionNormal[o + 1] = ny / l; this.collisionNormal[o + 2] = nz / l;
  }

  /** Max distance from the animated position, and the backstop sphere behind it along the normal. */
  private solveMotion(scale: number): void {
    const { cfg, pos, stepBase, invMass } = this;
    if (!cfg.motion.useMaxDistance && !cfg.motion.useBackstop) return;
    const bR = Math.max(0, cfg.motion.backstopRadius) * scale;
    for (let i = 0; i < this.count; i++) {
      if (invMass[i] === 0) continue;
      const o = i * 3;
      if (cfg.motion.useMaxDistance) {
        const maxD = this.maxDistPerParticle[i] * scale;
        const dx = pos[o] - stepBase[o], dy = pos[o + 1] - stepBase[o + 1], dz = pos[o + 2] - stepBase[o + 2];
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > maxD * maxD && d2 > 1e-12) {
          const s = maxD / Math.sqrt(d2);
          pos[o] = stepBase[o] + dx * s; pos[o + 1] = stepBase[o + 1] + dy * s; pos[o + 2] = stepBase[o + 2] + dz * s;
        }
      }
      if (cfg.motion.useBackstop && bR > 0) {
        const nx = this.animNormal[o], ny = this.animNormal[o + 1], nz = this.animNormal[o + 2];
        if (nx * nx + ny * ny + nz * nz < 0.25) continue;
        const off = this.backstopDistPerParticle[i] * scale + bR;
        const cx = stepBase[o] - nx * off, cy = stepBase[o + 1] - ny * off, cz = stepBase[o + 2] - nz * off;
        const vx = pos[o] - cx, vy = pos[o + 1] - cy, vz = pos[o + 2] - cz;
        const len = Math.hypot(vx, vy, vz);
        if (len > 1e-8 && len < bR) {
          const s = bR / len;
          pos[o] = cx + vx * s; pos[o + 1] = cy + vy * s; pos[o + 2] = cz + vz * s;
        }
      }
    }
  }

  /**
   * What is shown: the last step extrapolated by its velocity to the frame's time (the steps don't land
   * on frames at 90 Hz vs 60 fps), kept within 1.3x the animated distance from the root.
   */
  private predictDisplay(): void {
    const { pos, disp, realVel, animPos, invMass } = this;
    const interval = this.nowUpdateTime + SIM_DT - this.oldTime;
    const t = interval > 0 ? (this.time - this.oldTime) / interval : 0;
    for (let i = 0; i < this.count; i++) {
      const o = i * 3;
      if (invMass[i] === 0) {
        disp[o] = animPos[o]; disp[o + 1] = animPos[o + 1]; disp[o + 2] = animPos[o + 2];
        continue;
      }
      let fx = pos[o] + realVel[o] * SIM_DT, fy = pos[o + 1] + realVel[o + 1] * SIM_DT, fz = pos[o + 2] + realVel[o + 2] * SIM_DT;
      fx = disp[o] + (fx - disp[o]) * t; fy = disp[o + 1] + (fy - disp[o + 1]) * t; fz = disp[o + 2] + (fz - disp[o + 2]) * t;
      const r = this.rootIdx[i];
      if (r >= 0 && r !== i) {
        const ro = r * 3;
        const lim = Math.hypot(animPos[o] - animPos[ro], animPos[o + 1] - animPos[ro + 1], animPos[o + 2] - animPos[ro + 2]) * MAX_PREDICTION_RATIO;
        const vx = fx - animPos[ro], vy = fy - animPos[ro + 1], vz = fz - animPos[ro + 2];
        const l = Math.hypot(vx, vy, vz);
        if (l > lim && l > 1e-9) {
          const s = lim / l;
          fx = animPos[ro] + vx * s; fy = animPos[ro + 1] + vy * s; fz = animPos[ro + 2] + vz * s;
        }
      }
      disp[o] = fx; disp[o + 1] = fy; disp[o + 2] = fz;
    }
  }
}

// ---- BoneCloth (clothType: 1) --------------------------------------------------------------------

interface BoneNodeEntry {
  node: THREE.Object3D;
  restLocalQ: THREE.Quaternion;
  restLocalPos: THREE.Vector3;
  chainId: number;
  chainDepth: number;
}

class BoneClothSim {
  readonly sys: PbdParticleSystem;
  readonly entries: BoneNodeEntry[] = [];
  /** Each entry's parent entry in the bone hierarchy (-1 for chain roots). */
  private boneParent = new Int32Array(0);

  constructor(
    cfg: MagicaClothComponentJson,
    hostNode: THREE.Object3D,
    /** One per `roots` entry; null where the path didn't resolve (a gap, so its neighbours stay unjoined). */
    rootNodes: (THREE.Object3D | null)[],
    colliders: PbdCollider[],
  ) {
    // Collect selection attributes in world space (at rest) to honor fixed/invalid bone flags
    const selPoints: { pos: THREE.Vector3; attr: number }[] = [];
    if (cfg.selection && cfg.selection.positions.length >= 3) {
      const sp = cfg.selection.positions;
      const sa = cfg.selection.attributes;
      for (let i = 0; i < sa.length && i * 3 + 2 < sp.length; i++) {
        selPoints.push({
          pos: new THREE.Vector3(sp[i * 3], sp[i * 3 + 1], sp[i * 3 + 2]).applyMatrix4(hostNode.matrixWorld),
          attr: sa[i],
        });
      }
    }

    // Build topological list of bone chain nodes
    const chains: number[][] = [];
    const rawParents: number[] = [];
    const rawRoots: number[] = [];

    const visit = (node: THREE.Object3D, parentIdx: number, rootIdx: number, chainId: number, depthIdx: number) => {
      const idx = this.entries.length;
      this.entries.push({
        node,
        restLocalQ: node.quaternion.clone(),
        restLocalPos: node.position.clone(),
        chainId,
        chainDepth: depthIdx,
      });
      rawParents.push(parentIdx);
      rawRoots.push(rootIdx < 0 ? idx : rootIdx);
      chains[chainId].push(idx);

      // Walk bone children (skip colliders / extension helpers / outline twins)
      const boneChildren = node.children.filter(
        (c) => !isSyntheticTwin(c) && !/^Extension_/.test(origNameOf(c)),
      );
      for (const ch of boneChildren) visit(ch, idx, rootIdx < 0 ? idx : rootIdx, chainId, depthIdx + 1);
      return idx;
    };

    rootNodes.forEach((rn, ci) => {
      chains.push([]);
      if (rn) visit(rn, -1, -1, ci, 0);
    });

    const n = this.entries.length;
    this.boneParent = Int32Array.from(rawParents);
    this.sys = new PbdParticleSystem(n, cfg, hostNode, colliders);

    // Rest positions, depths and fixed / simulated (replaced by the game's topology when exported)
    const restWorld: THREE.Vector3[] = this.entries.map((e) => new THREE.Vector3().setFromMatrixPosition(e.node.matrixWorld));
    const maxDepthByChain = chains.map((ch) => Math.max(1, ...ch.map((i) => this.entries[i].chainDepth)));

    for (let i = 0; i < n; i++) {
      const e = this.entries[i];
      const p = rawParents[i];
      const r = rawRoots[i];
      this.sys.parentIdx[i] = p;
      this.sys.rootIdx[i] = r;
      this.sys.depth[i] = e.chainDepth / maxDepthByChain[e.chainId];

      // Determine fixed vs movable
      let isFixed = p < 0;
      if (!isFixed && selPoints.length > 0) {
        let bestD2 = Infinity;
        let bestAttr = 2;
        for (const sp of selPoints) {
          const d2 = restWorld[i].distanceToSquared(sp.pos);
          if (d2 < bestD2) { bestD2 = d2; bestAttr = sp.attr; }
        }
        // Match within 2.5 cm of rest bone position
        if (bestD2 < 0.025 * 0.025 && (bestAttr === 0 || bestAttr === 1)) isFixed = true;
      }
      this.sys.invMass[i] = isFixed ? 0 : 1;

      if (p >= 0) {
        const len = restWorld[i].distanceTo(restWorld[p]);
        this.sys.edges.push({
          a: p, b: i, restLen: len, stiffness: 1.0, isParentChild: true,
        });
      }
    }

    // Lateral connections for mesh-connected BoneCloth (e.g. bone-driven skirts!).
    // connectionMode is MagicaCloth2's RenderSetupData.BoneConnectionMode: 0 Line (chains stay separate),
    // 1 AutomaticMesh, 2 SequentialLoopMesh, 3 SequentialNonLoopMesh. Sequential modes join the roots in
    // their listed order; AutomaticMesh orders them nearest-first (turning back to the other end at a
    // jump over 1.5x the running average spacing) and closes the loop when the last root lies within that
    // distance of the first.
    const cm = cfg.connectionMode;
    const distStiff = Math.max(0.2, Math.min(1, cfg.distance.stiffness.v || 0.8));
    if (cm >= 1 && cm <= 3 && chains.length >= 2) {
      let order = chains.map((_, ci) => ci);
      let loop = cm === 2;
      if (cm === 1) {
        const rootPos = chains.map((ch) => restWorld[ch[0]]);
        const left = new Set(order.filter((ci) => chains[ci].length > 0));
        order = [...left].slice(0, 1);
        let meanDist = 0;
        while (left.size > 0) {
          const cur = order[order.length - 1];
          left.delete(cur);
          let best = -1, bestD = Infinity;
          for (const c of left) {
            const d = rootPos[cur].distanceTo(rootPos[c]);
            if (d < bestD) { bestD = d; best = c; }
          }
          if (best < 0) break;
          if (meanDist === 0 || bestD < meanDist * 1.5) {
            order.push(best);
            meanDist = meanDist === 0 ? bestD : (meanDist + bestD) * 0.5;
          } else {
            order.reverse();
            meanDist = 0;
          }
        }
        loop = order.length >= 3 &&
          rootPos[order[0]].distanceTo(rootPos[order[order.length - 1]]) < meanDist * 1.5;
      }
      // Connect corresponding depths across neighbouring chains
      const byDepth = (ch: number[]) => {
        const map = new Map<number, number>();
        for (const idx of ch) {
          const d = this.entries[idx].chainDepth;
          if (!map.has(d)) map.set(d, idx);
        }
        return map;
      };
      const depthMaps = chains.map(byDepth);
      const countPairs = loop ? order.length : order.length - 1;
      for (let ci = 0; ci < countPairs; ci++) {
        const mA = depthMaps[order[ci]];
        const mB = depthMaps[order[(ci + 1) % order.length]];
        for (const [d, iA] of mA) {
          if (d === 0) continue;
          const iB = mB.get(d);
          if (iB === undefined) continue;
          const len = restWorld[iA].distanceTo(restWorld[iB]);
          if (len > 1e-4) {
            this.sys.edges.push({ a: iA, b: iB, restLen: len, stiffness: distStiff * 0.7, isParentChild: false });
          }
          // Cross-shear edge to parent of neighbor for torsional stability
          const iBPrev = mB.get(d - 1);
          if (iBPrev !== undefined) {
            const dLen = restWorld[iA].distanceTo(restWorld[iBPrev]);
            if (dLen > 1e-4) {
              this.sys.edges.push({ a: iA, b: iBPrev, restLen: dLen, stiffness: distStiff * 0.35, isParentChild: false });
            }
          }
        }
      }
    }

    // The game's topology: proxy vertices are this cloth's bones (matched by rest position)
    const px = cfg.proxy;
    if (px) {
      const nv = Math.floor(px.pos.length / 3);
      const map = new Int32Array(nv).fill(-1);
      let matched = 0, used = 0;
      for (let v = 0; v < nv; v++) {
        if (!px.attr[v]) continue;
        used++;
        _vA.set(px.pos[v * 3], px.pos[v * 3 + 1], px.pos[v * 3 + 2]).applyMatrix4(hostNode.matrixWorld);
        let best = -1, bestD = 1e-4; // within 1 cm
        for (let i = 0; i < n; i++) {
          const d = restWorld[i].distanceToSquared(_vA);
          if (d < bestD) { bestD = d; best = i; }
        }
        if (best >= 0) { map[v] = best; matched++; }
      }
      if (matched === used && used > 0) {
        for (let i = 0; i < n; i++) this.sys.invMass[i] = 0;
        this.sys.edges.length = 0;
        for (let k = 0; k * 2 + 1 < px.edges.length; k++) {
          const a = map[px.edges[k * 2]], b = map[px.edges[k * 2 + 1]];
          if (a < 0 || b < 0 || a === b) continue;
          const isParentChild = rawParents[b] === a || rawParents[a] === b;
          this.sys.edges.push({ a, b, restLen: restWorld[a].distanceTo(restWorld[b]), stiffness: 1, isParentChild });
        }
        this.sys.applyTopology(px, map);
      }
    }

    this.sys.bakePerParticleCurves();
  }

  /** Restore rest local rotations so we read the clean animated pose (not last frame's cloth). */
  restoreRest(): void {
    for (let i = 0; i < this.entries.length; i++) {
      this.entries[i].node.quaternion.copy(this.entries[i].restLocalQ);
      this.entries[i].node.position.copy(this.entries[i].restLocalPos);
    }
  }

  /** Capture current animated world positions & outward normals after skeleton updateWorldMatrix. */
  captureAnim(): void {
    const center = _vD.setFromMatrixPosition(this.sys.hostNode.matrixWorld);
    for (let i = 0; i < this.entries.length; i++) {
      const m = this.entries[i].node.matrixWorld;
      const o = i * 3;
      const px = m.elements[12], py = m.elements[13], pz = m.elements[14];
      this.sys.animPos[o] = px;
      this.sys.animPos[o + 1] = py;
      this.sys.animPos[o + 2] = pz;
      _qA.setFromRotationMatrix(_mA.extractRotation(m));
      const q = i * 4;
      this.sys.animRot[q] = _qA.x; this.sys.animRot[q + 1] = _qA.y; this.sys.animRot[q + 2] = _qA.z; this.sys.animRot[q + 3] = _qA.w;
      // Approximate outward normal radially away from cloth host center (horizontal plane)
      const nx = px - center.x, nz = pz - center.z;
      const nl = Math.hypot(nx, nz);
      if (nl > 1e-4) {
        this.sys.animNormal[o] = nx / nl;
        this.sys.animNormal[o + 1] = 0;
        this.sys.animNormal[o + 2] = nz / nl;
      } else {
        this.sys.animNormal[o] = 0;
        this.sys.animNormal[o + 1] = 0;
        this.sys.animNormal[o + 2] = 0;
      }
    }
  }

  /** Apply solved particle positions back to SP_* bone local quaternions in topological order. */
  /**
   * Write the cloth back to the bones the way MagicaCloth does (VirtualMeshManager's post-simulation line
   * update): down each chain, a simulated child takes its parent's rotation turned so its rest offset
   * points at where it is, then each bone turns towards the mean of its children by rotationalInterpolation
   * (rootRotation for a fixed root). Simulated bones also get their position, so they sit on their
   * particles (bones stretch with the cloth); fixed ones keep the animation.
   */
  applyToBones(): void {
    const blend = this.sys.shownWeight;
    if (blend <= 0) return;
    const { disp, invMass, animRot } = this.sys;
    const n = this.entries.length;
    if (!this.boneChildren) {
      this.boneChildren = Array.from({ length: n }, () => []);
      for (let i = 0; i < n; i++) if (this.boneParent[i] >= 0) this.boneChildren[this.boneParent[i]].push(i);
      this.rotWork = new Float32Array(n * 4);
      this.rotSet = new Uint8Array(n);
    }
    const rot = this.rotWork!, set = this.rotSet!;
    set.fill(0);
    const avgInterp = Math.max(0, Math.min(1, this.sys.cfg.rotationalInterpolation));
    const rootInterp = Math.max(0, Math.min(1, this.sys.cfg.rootRotation));
    const ctv = _vC, cv = _vD, tv = _vE;
    for (let i = 0; i < n; i++) {
      const q = i * 4;
      const r = _qA;
      if (set[i]) r.set(rot[q], rot[q + 1], rot[q + 2], rot[q + 3]);
      else r.set(animRot[q], animRot[q + 1], animRot[q + 2], animRot[q + 3]);
      const kids: number[] = this.boneChildren![i];
      if (kids.length > 0) {
        const sc = _vF.setFromMatrixScale(this.entries[i].node.matrixWorld).x || 1;
        ctv.set(0, 0, 0); cv.set(0, 0, 0);
        for (const c of kids) {
          tv.copy(this.entries[c].restLocalPos).multiplyScalar(sc).applyQuaternion(r);
          ctv.add(tv);
          if (invMass[c] !== 0) {
            _vG.set(disp[c * 3] - disp[i * 3], disp[c * 3 + 1] - disp[i * 3 + 1], disp[c * 3 + 2] - disp[i * 3 + 2]);
            cv.add(_vG);
            _qB.copy(r).multiply(this.entries[c].restLocalQ);
            if (tv.lengthSq() > 1e-12 && _vG.lengthSq() > 1e-12) {
              _qC.setFromUnitVectors(_vH.copy(tv).normalize(), _vG.normalize());
              _qB.premultiply(_qC);
            }
            const cq = c * 4;
            rot[cq] = _qB.x; rot[cq + 1] = _qB.y; rot[cq + 2] = _qB.z; rot[cq + 3] = _qB.w;
            set[c] = 1;
          } else {
            cv.add(tv);
          }
        }
        if (ctv.lengthSq() > 1e-12 && cv.lengthSq() > 1e-12) {
          fromToScaled(ctv.normalize().x, ctv.y, ctv.z, cv.normalize().x, cv.y, cv.z, invMass[i] !== 0 ? avgInterp : rootInterp, _qB);
          r.premultiply(_qB);
        }
      }
      if (blend < 1) {
        _qB.set(animRot[q], animRot[q + 1], animRot[q + 2], animRot[q + 3]).slerp(r, blend);
        r.copy(_qB);
      }
      rot[q] = r.x; rot[q + 1] = r.y; rot[q + 2] = r.z; rot[q + 3] = r.w;
    }
    // Write parents first: simulated bones get local position and rotation, fixed ones only their world
    // rotation (turned by rootRotation), like MagicaCloth's transform write flags
    for (let i = 0; i < n; i++) {
      const e = this.entries[i];
      const parent = e.node.parent;
      if (!parent) continue;
      const moves = invMass[i] !== 0;
      if (!moves && this.boneChildren![i].length === 0) continue;
      if (moves) {
        _mA.copy(parent.matrixWorld).invert();
        _vA.set(disp[i * 3], disp[i * 3 + 1], disp[i * 3 + 2]);
        if (blend < 1) _vA.lerp(_vB.setFromMatrixPosition(e.node.matrixWorld), 1 - blend);
        e.node.position.copy(_vA.applyMatrix4(_mA));
      }
      _qB.setFromRotationMatrix(_mB.extractRotation(parent.matrixWorld)).invert();
      e.node.quaternion.set(rot[i * 4], rot[i * 4 + 1], rot[i * 4 + 2], rot[i * 4 + 3]).premultiply(_qB);
      // This bone alone; the subtree is refreshed once below
      e.node.updateMatrix();
      e.node.matrixWorld.multiplyMatrices(parent.matrixWorld, e.node.matrix);
    }
    for (let i = 0; i < n; i++) {
      const p = this.boneParent[i];
      if (p < 0) this.entries[i].node.updateMatrixWorld(true);
    }
  }
  private boneChildren: number[][] | null = null;
  private rotWork: Float32Array | null = null;
  private rotSet: Uint8Array | null = null;
}

// ---- MeshCloth (clothType: 0, boneless vertex skirts / sleeves / belts) --------------------------

interface ControlSkinBind {
  j0: number; j1: number; j2: number; j3: number;
  w0: number; w1: number; w2: number; w3: number;
  restLocalPos: THREE.Vector3;
  restLocalNormal: THREE.Vector3;
}

interface TargetMeshBinding {
  mesh: THREE.SkinnedMesh;
  /** Sibling meshes (e.g. __outline twin) sharing this mesh's deformed BufferGeometry */
  twins: THREE.Mesh[];
  origGeom: THREE.BufferGeometry;
  clonedGeom: THREE.BufferGeometry;
  posAttr: THREE.BufferAttribute;
  restPos: Float32Array;
  /** Indices of vertices driven by movable cloth particles */
  activeVerts: Int32Array;
  /**
   * Control particles per active vertex (CSR: vertex k uses wIdx/wVal[wStart[k] .. wStart[k + 1]]).
   * Weights are a compactly supported kernel of the rest distance, so they change continuously from
   * vertex to vertex (a nearest-3 set switches abruptly and creased / tore the skirt between columns).
   */
  wStart: Int32Array;
  wIdx: Int32Array;
  wVal: Float32Array;
  /** Cached bone skinning matrices per frame (bones.length * 16) */
  boneMats: Float32Array;
}

/**
 * A cloth-owned copy of a skirt geometry: a new `position`, everything else (index, normals, UVs, skin, morphs,
 * groups) shared with the original, which it remembers (`userData.clothRestGeometry`); freed with
 * releaseClothGeometry.
 */
function clothGeometry(src: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.name = src.name;
  g.setIndex(src.index);
  for (const [name, attr] of Object.entries(src.attributes)) g.setAttribute(name, name === "position" ? attr.clone() : attr);
  g.morphAttributes = src.morphAttributes;
  g.morphTargetsRelative = src.morphTargetsRelative;
  for (const gr of src.groups) g.addGroup(gr.start, gr.count, gr.materialIndex);
  g.setDrawRange(src.drawRange.start, src.drawRange.count);
  g.boundingBox = src.boundingBox?.clone() ?? null;
  g.boundingSphere = src.boundingSphere?.clone() ?? null;
  g.userData = { ...src.userData, clothRestGeometry: src };
  return g;
}

/**
 * Free a cloth geometry's own buffer: the shared attributes, index and morphs are let go first, so disposing it
 * doesn't delete GPU buffers the original (and other copies) still draw with.
 */
function releaseClothGeometry(g: THREE.BufferGeometry): void {
  for (const name of Object.keys(g.attributes)) if (name !== "position") g.deleteAttribute(name);
  g.setIndex(null);
  g.morphAttributes = {};
  g.dispose();
}

class MeshClothSim {
  readonly sys: PbdParticleSystem;
  readonly controlBinds: ControlSkinBind[] = [];
  readonly controlSourceMesh: THREE.SkinnedMesh;
  readonly targets: TargetMeshBinding[] = [];
  /** the costume also has BoneCloth, which moves bones between captureAnim and applyToMeshes */
  afterBones = false;
  /** Particle neighbours (the structural kNN graph), for each particle's local rotation. */
  private readonly adj: number[][];
  /** Per-particle rotation from its animated neighbourhood to its simulated one (quaternion xyzw). */
  private readonly rot: Float32Array;
  /** The same as row-major 3x3 matrices, refreshed by updateRotations. */
  private rotMat = new Float32Array(0);

  constructor(
    cfg: MagicaClothComponentJson,
    hostNode: THREE.Object3D,
    meshes: THREE.SkinnedMesh[],
    colliders: PbdCollider[],
  ) {
    this.controlSourceMesh = meshes[0];
    const sel = cfg.selection;
    const px = cfg.proxy;

    // Particles: the game's proxy vertices when exported, else the painted selection (1 = Fixed, 2 = Move)
    const restWorld: THREE.Vector3[] = [];
    const attrs: number[] = [];
    // proxy vertex -> particle; attribute 0 marks an unused vertex, not a particle (as BoneCloth skips them)
    let proxyMap: Int32Array | null = null;
    if (px) {
      proxyMap = new Int32Array(Math.floor(px.pos.length / 3)).fill(-1);
      for (let v = 0; v < proxyMap.length; v++) {
        if (!px.attr[v]) continue;
        proxyMap[v] = restWorld.length;
        restWorld.push(new THREE.Vector3(px.pos[v * 3], px.pos[v * 3 + 1], px.pos[v * 3 + 2]).applyMatrix4(hostNode.matrixWorld));
        attrs.push(px.attr[v] & 2 ? 2 : 1);
      }
    } else if (sel) {
      const sp = sel.positions, sa = sel.attributes;
      for (let i = 0; i < sa.length && i * 3 + 2 < sp.length; i++) {
        const a = sa[i];
        if (a !== 1 && a !== 2) continue;
        restWorld.push(new THREE.Vector3(sp[i * 3], sp[i * 3 + 1], sp[i * 3 + 2]).applyMatrix4(hostNode.matrixWorld));
        attrs.push(a);
      }
    }

    const n = restWorld.length;
    this.sys = new PbdParticleSystem(n, cfg, hostNode, colliders);
    for (let i = 0; i < n; i++) {
      this.sys.invMass[i] = attrs[i] === 1 ? 0 : 1;
    }

    const adj: number[][] = Array.from({ length: n }, () => []);
    const nnDist = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let best = Infinity;
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const d = restWorld[i].distanceTo(restWorld[j]);
        if (d < best) best = d;
      }
      nnDist[i] = best;
    }
    const sortedNN = Array.from(nnDist).sort((a, b) => a - b);
    const medNN = sortedNN[Math.floor(sortedNN.length * 0.5)] || 0.05;
    const maxEdge = Math.max((sel?.maxConnectionDistance ?? 0) * 1.35, medNN * 1.9);
    const distStiff = Math.max(0.4, Math.min(1, cfg.distance.stiffness.v || 0.9));
    const bendStiff = Math.max(0, Math.min(0.6, (cfg.bending.stiffness || 0.5) * 0.35));

    const edgeSet = new Set<number>();
    const addEdge = (a: number, b: number, stiff: number, bend = false) => {
      const lo = a < b ? a : b, hi = a < b ? b : a;
      const key = lo * n + hi;
      if (edgeSet.has(key)) return;
      edgeSet.add(key);
      const len = restWorld[lo].distanceTo(restWorld[hi]);
      if (len > 1e-4) {
        this.sys.edges.push({ a: lo, b: hi, restLen: len, stiffness: stiff, isParentChild: false, bend });
      }
    };

    if (px && proxyMap) {
      const map = proxyMap;
      const m = (v: number) => mapProxy(map, v);
      // The game's links: proxy edges (for edge collisions) and distance neighbours (for local rotations)
      for (let k = 0; k * 2 + 1 < px.edges.length; k++) {
        const ea = m(px.edges[k * 2]), eb = m(px.edges[k * 2 + 1]);
        if (ea >= 0 && eb >= 0) addEdge(ea, eb, distStiff);
      }
      for (let v = 0; v < map.length; v++) {
        const i = map[v];
        if (i < 0) continue;
        const pack = px.distance.index[v] ?? 0;
        const cnt = (pack >>> 20) & 0xfff, start = pack & 0xfffff;
        for (let k = 0; k < cnt; k++) {
          const j = m(px.distance.data[start + k]);
          if (j >= 0 && j !== i && !adj[i].includes(j)) adj[i].push(j);
        }
      }
      this.sys.applyTopology(px, map);
    } else {
      // Structural edges from proximity (maxConnectionDistance or local kNN spacing)
      for (let i = 0; i < n; i++) {
        const cands: { j: number; d: number }[] = [];
        for (let j = 0; j < n; j++) {
          if (i === j) continue;
          const d = restWorld[i].distanceTo(restWorld[j]);
          if (d <= maxEdge) cands.push({ j, d });
        }
        cands.sort((a, b) => a.d - b.d);
        for (const c of cands.slice(0, 6)) {
          adj[i].push(c.j);
          addEdge(i, c.j, distStiff);
        }
      }

      // 2-hop bending edges (keep cloth panels smooth without folding sharp creases)
      if (bendStiff > 0.02) {
        for (let i = 0; i < n; i++) {
          for (const mid of adj[i]) {
            for (const far of adj[mid]) {
              if (far <= i) continue;
              addEdge(i, far, bendStiff, true);
            }
          }
        }
      }

      // BFS from Fixed (1) particles to compute depth [0, 1], parent, and tether root
      const distHop = new Int32Array(n).fill(-1);
      const queue: number[] = [];
      for (let i = 0; i < n; i++) {
        if (attrs[i] === 1) {
          distHop[i] = 0;
          this.sys.rootIdx[i] = i;
          queue.push(i);
        }
      }
      let head = 0;
      let maxHop = 1;
      while (head < queue.length) {
        const u = queue[head++];
        for (const v of adj[u]) {
          if (distHop[v] >= 0) continue;
          distHop[v] = distHop[u] + 1;
          if (distHop[v] > maxHop) maxHop = distHop[v];
          this.sys.parentIdx[v] = u;
          this.sys.rootIdx[v] = this.sys.rootIdx[u];
          queue.push(v);
        }
      }
      for (let i = 0; i < n; i++) {
        this.sys.depth[i] = distHop[i] >= 0 ? distHop[i] / maxHop : 1;
      }
    }

    // Bind each control particle to the nearest rest vertex on controlSourceMesh for exact LBS animation
    const sm = this.controlSourceMesh;
    sm.updateMatrixWorld(true);
    const smInv = _mA.copy(sm.matrixWorld).invert();
    // its rest geometry: an insert's mesh can still hold the other performer's deformed cloth geometry here
    const smGeom = (sm.geometry.userData.clothRestGeometry as THREE.BufferGeometry | undefined) ?? sm.geometry;
    const smPos = smGeom.getAttribute("position") as THREE.BufferAttribute;
    const smNorm = smGeom.getAttribute("normal") as THREE.BufferAttribute | undefined;
    const smJI = smGeom.getAttribute("skinIndex") as THREE.BufferAttribute;
    const smJW = smGeom.getAttribute("skinWeight") as THREE.BufferAttribute;
    const vCount = smPos.count;

    // Precompute rest vertex positions in world space
    const smWorld = new Float32Array(vCount * 3);
    for (let v = 0; v < vCount; v++) {
      _vA.fromBufferAttribute(smPos, v).applyMatrix4(sm.matrixWorld);
      smWorld[v * 3] = _vA.x; smWorld[v * 3 + 1] = _vA.y; smWorld[v * 3 + 2] = _vA.z;
    }

    for (let i = 0; i < n; i++) {
      const rw = restWorld[i];
      let bestV = 0, bestD2 = Infinity;
      for (let v = 0; v < vCount; v++) {
        const dx = smWorld[v * 3] - rw.x, dy = smWorld[v * 3 + 1] - rw.y, dz = smWorld[v * 3 + 2] - rw.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < bestD2) { bestD2 = d2; bestV = v; }
      }
      const localP = rw.clone().applyMatrix4(smInv);
      const localN = smNorm ? new THREE.Vector3().fromBufferAttribute(smNorm, bestV).normalize() : new THREE.Vector3(0, 0, 1);
      this.controlBinds.push({
        j0: smJI.getX(bestV), j1: smJI.getY(bestV), j2: smJI.getZ(bestV), j3: smJI.getW(bestV),
        w0: smJW.getX(bestV), w1: smJW.getY(bestV), w2: smJW.getZ(bestV), w3: smJW.getW(bestV),
        restLocalPos: localP,
        restLocalNormal: localN,
      });
    }

    this.adj = adj;
    this.rot = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) this.rot[i * 4 + 3] = 1;

    // Bind each target SkinnedMesh's vertex to the control particles within a radius of 1.6x the
    // distance to its 4th nearest, weighted (1 - (d/R)^2)^3: a partition of unity that varies
    // continuously over the surface.
    const influenceCutoff = maxEdge * 1.8;
    const influenceCutoff2 = influenceCutoff * influenceCutoff;
    const nearD2 = new Float64Array(4);
    const vd2 = new Float64Array(n);
    for (const mesh of meshes) {
      mesh.updateMatrixWorld(true);
      // A clone of a costume whose cloth already runs (an insert made with clonePerformer) holds the other's
      // cloth geometry, deformed: its rest is that geometry's original.
      const shared = mesh.geometry;
      const origGeom = (shared.userData.clothRestGeometry as THREE.BufferGeometry | undefined) ?? shared;
      const origAttr = origGeom.getAttribute("position") as THREE.BufferAttribute;
      // A geometry per instance so clones/inserts never overwrite each other's skirt, shared with sibling
      // outline twins so outlines follow the cloth; only `position` is written, so only it is copied.
      const clonedGeom = clothGeometry(origGeom);
      const clonedAttr = clonedGeom.getAttribute("position") as THREE.BufferAttribute;
      const twins: THREE.Mesh[] = [];
      if (mesh.parent) {
        for (const sib of mesh.parent.children) {
          if (sib !== mesh && (sib as THREE.Mesh).isMesh && (sib as THREE.Mesh).geometry === shared) {
            (sib as THREE.Mesh).geometry = clonedGeom;
            twins.push(sib as THREE.Mesh);
          }
        }
      }
      mesh.geometry = clonedGeom;
      const restArr = new Float32Array(origAttr.array as Float32Array);
      const vc = origAttr.count;
      const activeList: number[] = [];
      const wStartList: number[] = [0];
      const wIdxList: number[] = [];
      const wValList: number[] = [];

      for (let v = 0; v < vc; v++) {
        _vA.set(restArr[v * 3], restArr[v * 3 + 1], restArr[v * 3 + 2]).applyMatrix4(mesh.matrixWorld);
        nearD2.fill(Infinity);
        for (let p = 0; p < n; p++) {
          const dd = (vd2[p] = _vA.distanceToSquared(restWorld[p]));
          if (dd >= nearD2[3]) continue;
          let k = 3;
          while (k > 0 && nearD2[k - 1] > dd) { nearD2[k] = nearD2[k - 1]; k--; }
          nearD2[k] = dd;
        }
        if (nearD2[0] > influenceCutoff2) continue;
        const r2 = 2.56 * (Number.isFinite(nearD2[3]) ? nearD2[3] : nearD2[0]) + 1e-10;
        const start = wIdxList.length;
        let wsum = 0;
        let anyMovable = false;
        for (let p = 0; p < n; p++) {
          const q = vd2[p] / r2;
          if (q >= 1) continue;
          const w = (1 - q) ** 3;
          wIdxList.push(p);
          wValList.push(w);
          wsum += w;
          if (attrs[p] === 2) anyMovable = true;
        }
        // Vertices driven only by Fixed particles never move
        if (!anyMovable || wsum <= 0) {
          wIdxList.length = start;
          wValList.length = start;
          continue;
        }
        for (let k = start; k < wValList.length; k++) wValList[k] /= wsum;
        activeList.push(v);
        wStartList.push(wIdxList.length);
      }

      this.targets.push({
        mesh,
        twins,
        origGeom,
        clonedGeom,
        posAttr: clonedAttr,
        restPos: restArr,
        activeVerts: new Int32Array(activeList),
        wStart: new Int32Array(wStartList),
        wIdx: new Int32Array(wIdxList),
        wVal: new Float32Array(wValList),
        boneMats: new Float32Array(mesh.skeleton.bones.length * 16),
      });
    }

    this.sys.bakePerParticleCurves();
  }

  private updateBoneMatrices(target: TargetMeshBinding): void {
    const { mesh, boneMats } = target;
    const bones = mesh.skeleton.bones;
    const invs = mesh.skeleton.boneInverses;
    // Matches Three.js SkinnedMesh skinning: boneWorld * boneInverse * bindMatrix
    for (let b = 0; b < bones.length; b++) {
      _mA.multiplyMatrices(bones[b].matrixWorld, invs[b]).multiply(mesh.bindMatrix);
      boneMats.set(_mA.elements, b * 16);
    }
  }

  captureAnim(): void {
    const t0 = this.targets[0];
    if (!t0) return;
    this.updateBoneMatrices(t0);
    const bm = t0.boneMats;
    const { animPos, animNormal } = this.sys;

    for (let i = 0; i < this.controlBinds.length; i++) {
      const cb = this.controlBinds[i];
      const o0 = cb.j0 * 16, o1 = cb.j1 * 16, o2 = cb.j2 * 16, o3 = cb.j3 * 16;
      const w0 = cb.w0, w1 = cb.w1, w2 = cb.w2, w3 = cb.w3;
      const m00 = bm[o0] * w0 + bm[o1] * w1 + bm[o2] * w2 + bm[o3] * w3;
      const m10 = bm[o0 + 1] * w0 + bm[o1 + 1] * w1 + bm[o2 + 1] * w2 + bm[o3 + 1] * w3;
      const m20 = bm[o0 + 2] * w0 + bm[o1 + 2] * w1 + bm[o2 + 2] * w2 + bm[o3 + 2] * w3;
      const m01 = bm[o0 + 4] * w0 + bm[o1 + 4] * w1 + bm[o2 + 4] * w2 + bm[o3 + 4] * w3;
      const m11 = bm[o0 + 5] * w0 + bm[o1 + 5] * w1 + bm[o2 + 5] * w2 + bm[o3 + 5] * w3;
      const m21 = bm[o0 + 6] * w0 + bm[o1 + 6] * w1 + bm[o2 + 6] * w2 + bm[o3 + 6] * w3;
      const m02 = bm[o0 + 8] * w0 + bm[o1 + 8] * w1 + bm[o2 + 8] * w2 + bm[o3 + 8] * w3;
      const m12 = bm[o0 + 9] * w0 + bm[o1 + 9] * w1 + bm[o2 + 9] * w2 + bm[o3 + 9] * w3;
      const m22 = bm[o0 + 10] * w0 + bm[o1 + 10] * w1 + bm[o2 + 10] * w2 + bm[o3 + 10] * w3;
      const tx = bm[o0 + 12] * w0 + bm[o1 + 12] * w1 + bm[o2 + 12] * w2 + bm[o3 + 12] * w3;
      const ty = bm[o0 + 13] * w0 + bm[o1 + 13] * w1 + bm[o2 + 13] * w2 + bm[o3 + 13] * w3;
      const tz = bm[o0 + 14] * w0 + bm[o1 + 14] * w1 + bm[o2 + 14] * w2 + bm[o3 + 14] * w3;

      const lx = cb.restLocalPos.x, ly = cb.restLocalPos.y, lz = cb.restLocalPos.z;
      const o = i * 3;
      animPos[o] = m00 * lx + m01 * ly + m02 * lz + tx;
      animPos[o + 1] = m10 * lx + m11 * ly + m12 * lz + ty;
      animPos[o + 2] = m20 * lx + m21 * ly + m22 * lz + tz;

      _mA.set(m00, m01, m02, 0, m10, m11, m12, 0, m20, m21, m22, 0, 0, 0, 0, 1);
      _qA.setFromRotationMatrix(_mA);
      const q4 = i * 4;
      this.sys.animRot[q4] = _qA.x; this.sys.animRot[q4 + 1] = _qA.y; this.sys.animRot[q4 + 2] = _qA.z; this.sys.animRot[q4 + 3] = _qA.w;

      const nx = cb.restLocalNormal.x, ny = cb.restLocalNormal.y, nz = cb.restLocalNormal.z;
      const wnx = m00 * nx + m01 * ny + m02 * nz;
      const wny = m10 * nx + m11 * ny + m12 * nz;
      const wnz = m20 * nx + m21 * ny + m22 * nz;
      const nl = Math.hypot(wnx, wny, wnz) || 1;
      animNormal[o] = wnx / nl;
      animNormal[o + 1] = wny / nl;
      animNormal[o + 2] = wnz / nl;
    }
  }

  /** Back to identity rotations (the cloth was snapped to the animated pose). */
  resetRotations(): void {
    for (let i = 0; i < this.rot.length; i += 4) {
      this.rot[i] = 0; this.rot[i + 1] = 0; this.rot[i + 2] = 0; this.rot[i + 3] = 1;
    }
  }

  /**
   * Each movable particle's rotation from its animated neighbourhood to its simulated one: the
   * rotational part of sum (p_j - c_p)(a_j - c_a)^T over the particle and its graph neighbours,
   * extracted iteratively from last frame's rotation (Mueller et al. 2016, "A Robust Method to
   * Extract the Rotational Part of Deformations"). Fixed particles keep the identity.
   */
  private updateRotations(): void {
    const { disp: pos, animPos, invMass, count } = this.sys;
    const { adj, rot } = this;
    if (this.rotMat.length !== count * 9) this.rotMat = new Float32Array(count * 9);
    const rm = this.rotMat;
    for (let i = 0; i < count; i++) {
      const q4 = i * 4;
      if (invMass[i] === 0) {
        rot[q4] = 0; rot[q4 + 1] = 0; rot[q4 + 2] = 0; rot[q4 + 3] = 1;
      } else {
        const nb = adj[i];
        let cpx = pos[i * 3], cpy = pos[i * 3 + 1], cpz = pos[i * 3 + 2];
        let cax = animPos[i * 3], cay = animPos[i * 3 + 1], caz = animPos[i * 3 + 2];
        for (const j of nb) {
          cpx += pos[j * 3]; cpy += pos[j * 3 + 1]; cpz += pos[j * 3 + 2];
          cax += animPos[j * 3]; cay += animPos[j * 3 + 1]; caz += animPos[j * 3 + 2];
        }
        const inv = 1 / (nb.length + 1);
        cpx *= inv; cpy *= inv; cpz *= inv; cax *= inv; cay *= inv; caz *= inv;
        // A = sum p' a'^T, stored by columns (col k = sum p' * a'_k)
        let a00 = 0, a10 = 0, a20 = 0, a01 = 0, a11 = 0, a21 = 0, a02 = 0, a12 = 0, a22 = 0;
        for (let k = -1; k < nb.length; k++) {
          const j = k < 0 ? i : nb[k];
          const px = pos[j * 3] - cpx, py = pos[j * 3 + 1] - cpy, pz = pos[j * 3 + 2] - cpz;
          const ax = animPos[j * 3] - cax, ay = animPos[j * 3 + 1] - cay, az = animPos[j * 3 + 2] - caz;
          a00 += px * ax; a10 += py * ax; a20 += pz * ax;
          a01 += px * ay; a11 += py * ay; a21 += pz * ay;
          a02 += px * az; a12 += py * az; a22 += pz * az;
        }
        _qA.set(rot[q4], rot[q4 + 1], rot[q4 + 2], rot[q4 + 3]);
        for (let it = 0; it < 6; it++) {
          _mA.makeRotationFromQuaternion(_qA);
          const e = _mA.elements; // column-major: col0 = e[0..2], col1 = e[4..6], col2 = e[8..10]
          const ox = (e[1] * a20 - e[2] * a10) + (e[5] * a21 - e[6] * a11) + (e[9] * a22 - e[10] * a12);
          const oy = (e[2] * a00 - e[0] * a20) + (e[6] * a01 - e[4] * a21) + (e[10] * a02 - e[8] * a22);
          const oz = (e[0] * a10 - e[1] * a00) + (e[4] * a11 - e[5] * a01) + (e[8] * a12 - e[9] * a02);
          const den = Math.abs(
            e[0] * a00 + e[1] * a10 + e[2] * a20 + e[4] * a01 + e[5] * a11 + e[6] * a21 +
            e[8] * a02 + e[9] * a12 + e[10] * a22,
          ) + 1e-9;
          const wx = ox / den, wy = oy / den, wz = oz / den;
          const w = Math.hypot(wx, wy, wz);
          if (w < 1e-9) break;
          _qB.setFromAxisAngle(_vA.set(wx / w, wy / w, wz / w), w);
          _qA.premultiply(_qB).normalize();
        }
        rot[q4] = _qA.x; rot[q4 + 1] = _qA.y; rot[q4 + 2] = _qA.z; rot[q4 + 3] = _qA.w;
      }
      _qA.set(rot[q4], rot[q4 + 1], rot[q4 + 2], rot[q4 + 3]);
      const e = _mA.makeRotationFromQuaternion(_qA).elements;
      const r9 = i * 9;
      rm[r9] = e[0]; rm[r9 + 1] = e[4]; rm[r9 + 2] = e[8];
      rm[r9 + 3] = e[1]; rm[r9 + 4] = e[5]; rm[r9 + 5] = e[9];
      rm[r9 + 6] = e[2]; rm[r9 + 7] = e[6]; rm[r9 + 8] = e[10];
    }
  }

  /**
   * Write the solved cloth into each target SkinnedMesh's local `position` attribute: each vertex's
   * world displacement (its particles' positions plus their rotations of its offset, minus where
   * plain skinning puts it) goes through the inverse of its 3x3 linear skinning matrix:
   *   M_skin * (p_rest + M_skin_3x3^-1 * deltaWorld) = M_skin * p_rest + deltaWorld
   * Requires zero shader changes and updates forward, outline, and depth passes simultaneously.
   */
  applyToMeshes(): void {
    const blend = this.sys.shownWeight;
    const { disp: pos, animPos } = this.sys;
    this.updateRotations();
    const rm = this.rotMat;

    for (let ti = 0; ti < this.targets.length; ti++) {
      const t = this.targets[ti];
      // the matrices the GPU skins with: target 0's from captureAnim, unless BoneClothSim.applyToBones moved bones since
      if (ti > 0 || this.afterBones) this.updateBoneMatrices(t);
      const bm = t.boneMats;
      const dst = t.posAttr.array as Float32Array;
      const rest = t.restPos;
      const smJI = t.mesh.geometry.getAttribute("skinIndex") as THREE.BufferAttribute;
      const smJW = t.mesh.geometry.getAttribute("skinWeight") as THREE.BufferAttribute;
      const { activeVerts, wStart, wIdx, wVal } = t;

      for (let k = 0; k < activeVerts.length; k++) {
        const v = activeVerts[k];
        const v3 = v * 3;
        const o0 = smJI.getX(v) * 16, o1 = smJI.getY(v) * 16, o2 = smJI.getZ(v) * 16, o3 = smJI.getW(v) * 16;
        const w0 = smJW.getX(v), w1 = smJW.getY(v), w2 = smJW.getZ(v), w3 = smJW.getW(v);
        const m00 = bm[o0] * w0 + bm[o1] * w1 + bm[o2] * w2 + bm[o3] * w3;
        const m10 = bm[o0 + 1] * w0 + bm[o1 + 1] * w1 + bm[o2 + 1] * w2 + bm[o3 + 1] * w3;
        const m20 = bm[o0 + 2] * w0 + bm[o1 + 2] * w1 + bm[o2 + 2] * w2 + bm[o3 + 2] * w3;
        const m01 = bm[o0 + 4] * w0 + bm[o1 + 4] * w1 + bm[o2 + 4] * w2 + bm[o3 + 4] * w3;
        const m11 = bm[o0 + 5] * w0 + bm[o1 + 5] * w1 + bm[o2 + 5] * w2 + bm[o3 + 5] * w3;
        const m21 = bm[o0 + 6] * w0 + bm[o1 + 6] * w1 + bm[o2 + 6] * w2 + bm[o3 + 6] * w3;
        const m02 = bm[o0 + 8] * w0 + bm[o1 + 8] * w1 + bm[o2 + 8] * w2 + bm[o3 + 8] * w3;
        const m12 = bm[o0 + 9] * w0 + bm[o1 + 9] * w1 + bm[o2 + 9] * w2 + bm[o3 + 9] * w3;
        const m22 = bm[o0 + 10] * w0 + bm[o1 + 10] * w1 + bm[o2 + 10] * w2 + bm[o3 + 10] * w3;
        const m03 = bm[o0 + 12] * w0 + bm[o1 + 12] * w1 + bm[o2 + 12] * w2 + bm[o3 + 12] * w3;
        const m13 = bm[o0 + 13] * w0 + bm[o1 + 13] * w1 + bm[o2 + 13] * w2 + bm[o3 + 13] * w3;
        const m23 = bm[o0 + 14] * w0 + bm[o1 + 14] * w1 + bm[o2 + 14] * w2 + bm[o3 + 14] * w3;

        // The vertex as plain skinning places it, then carried by its particles: each one's
        // displacement plus its neighbourhood's rotation of the vertex's offset from it.
        const rx = rest[v3], ry = rest[v3 + 1], rz = rest[v3 + 2];
        const vx = m00 * rx + m01 * ry + m02 * rz + m03;
        const vy = m10 * rx + m11 * ry + m12 * rz + m13;
        const vz = m20 * rx + m21 * ry + m22 * rz + m23;
        let tx = 0, ty = 0, tz = 0;
        for (let c = wStart[k]; c < wStart[k + 1]; c++) {
          const p = wIdx[c], wt = wVal[c];
          const p3 = p * 3, r9 = p * 9;
          const ux = vx - animPos[p3], uy = vy - animPos[p3 + 1], uz = vz - animPos[p3 + 2];
          tx += wt * (pos[p3] + rm[r9] * ux + rm[r9 + 1] * uy + rm[r9 + 2] * uz);
          ty += wt * (pos[p3 + 1] + rm[r9 + 3] * ux + rm[r9 + 4] * uy + rm[r9 + 5] * uz);
          tz += wt * (pos[p3 + 2] + rm[r9 + 6] * ux + rm[r9 + 7] * uy + rm[r9 + 8] * uz);
        }
        const dx = (tx - vx) * blend, dy = (ty - vy) * blend, dz = (tz - vz) * blend;
        if (dx * dx + dy * dy + dz * dz < 1e-12) {
          dst[v3] = rx; dst[v3 + 1] = ry; dst[v3 + 2] = rz;
          continue;
        }

        _m3.set(m00, m01, m02, m10, m11, m12, m20, m21, m22);
        if (Math.abs(_m3.determinant()) < 1e-4) {
          dst[v3] = rest[v3]; dst[v3 + 1] = rest[v3 + 1]; dst[v3 + 2] = rest[v3 + 2];
          continue;
        }
        _m3.invert();
        const e = _m3.elements;
        dst[v3] = rest[v3] + (e[0] * dx + e[3] * dy + e[6] * dz);
        dst[v3 + 1] = rest[v3 + 1] + (e[1] * dx + e[4] * dy + e[7] * dz);
        dst[v3 + 2] = rest[v3 + 2] + (e[2] * dx + e[5] * dy + e[8] * dz);
      }
      t.posAttr.needsUpdate = true;
    }
  }

  restoreMeshes(): void {
    for (const t of this.targets) {
      (t.posAttr.array as Float32Array).set(t.restPos);
      t.posAttr.needsUpdate = true;
    }
  }

  dispose(): void {
    for (const t of this.targets) {
      t.mesh.geometry = t.origGeom;
      for (const tw of t.twins) tw.geometry = t.origGeom;
      releaseClothGeometry(t.clonedGeom);
    }
  }
}

// ---- Factory -------------------------------------------------------------------------------------

function collectSkinnedMeshes(node: THREE.Object3D): THREE.SkinnedMesh[] {
  const out: THREE.SkinnedMesh[] = [];
  if ((node as THREE.SkinnedMesh).isSkinnedMesh && !isSyntheticTwin(node)) {
    out.push(node as THREE.SkinnedMesh);
  }
  for (const ch of node.children) {
    if ((ch as THREE.SkinnedMesh).isSkinnedMesh && !isSyntheticTwin(ch)) {
      out.push(ch as THREE.SkinnedMesh);
    }
  }
  return out;
}

/**
 * Create a costume physics controller (live viewer, story reader) from a freshly loaded/cloned costume at rest pose
 * and its exported `_cloth.json` (`system: "utj"` or `system: "magica2"`).
 */
export function createCostumeCloth(
  model: THREE.Object3D,
  json: CostumeClothJson,
): CostumeCloth | null {
  const resolve = buildCostumePathResolver(model);

  if (json.system === "utj") {
    const utj: UtjSpringBones | null = createUtjSpringBonesFromJson(model, json, resolve);
    if (!utj) return null;
    return {
      system: "utj",
      stats: {
        chains: utj.managers,
        particles: utj.bones,
        meshes: 0,
        colliders: json.colliders.length,
      },
      update(dt) {
        utj.update(dt);
      },
      reset() {
        utj.reset();
      },
      dispose() {
        utj.reset();
      },
    };
  }

  // MagicaCloth 2 -> clean-room PBD solver
  model.updateMatrixWorld(true);
  const colliders: (PbdCollider | null)[] = json.colliders.map((c) => {
    const node = resolve(c.path);
    return node ? new PbdCollider(node, c) : null;
  });
  const activeColliders = colliders.filter((c): c is PbdCollider => c !== null && c.enabled);

  const boneSims: BoneClothSim[] = [];
  const meshSims: MeshClothSim[] = [];

  for (const cl of json.cloths) {
    const hostNode = resolve(cl.path) ?? model;
    const clColliders = cl.collision.colliders
      .map((i) => colliders[i])
      .filter((c): c is PbdCollider => c !== null && c.enabled);

    if (cl.type === "bone") {
      const roots = (cl.roots ?? []).map((r) => resolve(r));
      if (!roots.some((o) => o !== null)) continue;
      boneSims.push(new BoneClothSim(cl, hostNode, roots, clColliders));
    } else if (cl.type === "mesh" && (cl.proxy ? cl.proxy.attr.filter(Boolean).length >= 3 : (cl.selection?.positions.length ?? 0) >= 3)) {
      const meshes: THREE.SkinnedMesh[] = [];
      for (const rp of cl.renderers ?? []) {
        const node = resolve(rp);
        if (node) meshes.push(...collectSkinnedMeshes(node));
      }
      if (meshes.length === 0) continue;
      meshSims.push(new MeshClothSim(cl, hostNode, meshes, clColliders));
    }
  }

  if (boneSims.length === 0 && meshSims.length === 0) return null;
  // The pose the costume was built in is the cloth's initial pose, at the model's scale then
  const buildScale = _vE.setFromMatrixScale(model.matrixWorld).x || 1;
  for (const b of boneSims) { b.captureAnim(); b.sys.setInitialPose(buildScale); }
  for (const m of meshSims) { m.captureAnim(); m.sys.setInitialPose(buildScale); m.afterBones = boneSims.length > 0; }

  let needsReset = true;

  return {
    system: "magica2",
    stats: {
      chains: boneSims.length,
      particles:
        boneSims.reduce((s, b) => s + b.sys.count, 0) +
        meshSims.reduce((s, m) => s + m.sys.count, 0),
      meshes: meshSims.length,
      colliders: activeColliders.length,
    },
    reset() {
      needsReset = true;
      for (const b of boneSims) b.sys.needsReset = true;
      for (const m of meshSims) {
        m.sys.needsReset = true;
        m.restoreMeshes();
      }
    },
    update(dt, extraColliders) {
      const external = extraColliders?.length ? extraColliders : null;
      for (const b of boneSims) b.sys.external = external;
      for (const m of meshSims) m.sys.external = external;
      // 1. Restore BoneCloth SP_* bones to rest local rotations before reading animated pose
      for (const b of boneSims) b.restoreRest();
      model.updateMatrixWorld(true);
      const scale = _vE.setFromMatrixScale(model.matrixWorld).x || 1;

      if (needsReset) for (const c of activeColliders) c.resetPrev();
      for (const c of activeColliders) c.updateWorld();
      for (const b of boneSims) {
        b.captureAnim();
        if (needsReset) b.sys.needsReset = true;
        b.sys.checkTeleport(scale);
      }
      for (const m of meshSims) {
        m.captureAnim();
        if (needsReset) m.sys.needsReset = true;
        if (m.sys.checkTeleport(scale)) m.resetRotations();
      }
      needsReset = false;
      for (const b of boneSims) b.sys.frame(dt, scale);
      for (const m of meshSims) m.sys.frame(dt, scale);
      for (const c of activeColliders) c.setStep(1, 1);

      // 2. Write solved state back to bones and skirt meshes
      for (const b of boneSims) b.applyToBones();
      for (const m of meshSims) m.applyToMeshes();
    },
    dispose() {
      for (const b of boneSims) b.restoreRest();
      for (const m of meshSims) m.dispose();
    },
  };
}
