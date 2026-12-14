/**
 * PJSK reference rig pose -> Hasu costume pose, every frame (phase 1's RigTransferDriver).
 *
 * PJSK's Avatars are Generic, so there are no muscles to retarget through. This is the transfer
 * uma.cleista.cc does (js/mv/uma-retarget.js; hasu-web-reader ported it the other way round as
 * src/engine/castSwap/pjskRetarget.ts): each mapped Hasu bone takes the PJSK bone's root-space rotation
 * times a constant correction measured at rest,
 *
 *   correction = sourceRest⁻¹ · align(target bone direction → source bone direction) · targetRest
 *
 * so the rest poses needn't match. The hips take the PJSK hips' position: the formation (the Position
 * node) as authored, the hips' offset from it scaled to the Hasu member's own hip height. Hasu's twist
 * and helper bones then follow from the arms and legs (the game's SubBoneController, run by the
 * performer), and the face rig from the head (FaceBonesCopier).
 *
 * Phase 3 replaces this with muscles baked by Unity's humanoid retargeting (CLAUDE.md).
 */
import * as THREE from "three";
import type { ReferenceRig } from "./referenceRig";

/** Hasu body bone suffix (after the costume prefix, e.g. `KahDeA_`) -> PJSK bone name */
export const BONE_MAP: Record<string, string> = {
  Hips: "Hip",
  Spine_01: "Waist",
  Spine_02: "Spine",
  Spine_03: "Chest",
  Neck: "Neck",
  Head: "Head",
};
for (const [h, p] of [
  ["L", "Left"],
  ["R", "Right"],
] as const) {
  Object.assign(BONE_MAP, {
    [`${h}Shoulder`]: `${p}_Shoulder`,
    [`${h}Arm`]: `${p}_Arm`,
    [`${h}ForeArm`]: `${p}_Elbow`,
    [`${h}Hand`]: `${p}_Wrist`,
    [`${h}UpLeg`]: `${p}_Thigh`,
    [`${h}Leg`]: `${p}_Knee`,
    [`${h}Foot`]: `${p}_Ankle`,
    [`${h}ToeBase`]: `${p}_Toe`,
  });
  for (const f of ["Thumb", "Index", "Middle", "Ring", "Pinky"]) {
    for (const s of ["01", "02", "03"]) BONE_MAP[`${h}Hand${f}_${s}`] = `${p}_${f}_${s}`;
  }
}

/** PJSK bone -> the child that gives its direction (for the rest alignment) */
const NEXT: Record<string, string> = { Hip: "Waist", Waist: "Spine", Spine: "Chest", Chest: "Neck", Neck: "Head" };
for (const side of ["Left", "Right"]) {
  for (const [a, b] of [
    ["Shoulder", "Arm"],
    ["Arm", "Elbow"],
    ["Elbow", "Wrist"],
    ["Wrist", "Middle_01"],
    ["Thigh", "Knee"],
    ["Knee", "Ankle"],
    ["Ankle", "Toe"],
  ]) {
    NEXT[`${side}_${a}`] = `${side}_${b}`;
  }
  for (const f of ["Thumb", "Index", "Middle", "Ring", "Pinky"]) {
    NEXT[`${side}_${f}_01`] = `${side}_${f}_02`;
    NEXT[`${side}_${f}_02`] = `${side}_${f}_03`;
  }
}

interface Pair {
  source: THREE.Object3D;
  target: THREE.Object3D;
  correction: THREE.Quaternion;
}

/** A PJSK bone and the Hasu bone that copies it (target root rotation = source root rotation × correction). */
export interface BonePair {
  source: THREE.Object3D;
  target: THREE.Object3D;
  correction: THREE.Quaternion;
}

/** 2-bone arm rig on the target Hasu model for analytic prop-contact IK. */
export interface ArmRig {
  upper: THREE.Object3D;
  elbow: THREE.Object3D;
  wrist: THREE.Object3D;
}

/** Target torso frame for keeping held instruments (guitars) clear of the chest/tie. */
export interface TorsoFrame {
  waist: THREE.Object3D;
  chest: THREE.Object3D;
  /** Unit forward direction (+chest front) in `chest`'s local space, measured at rest. */
  chestForwardLocal: THREE.Vector3;
}

export interface PoseTransfer {
  /** the wrists (Left, Right), head, arm IK rigs, and torso frame for MusicItems contact */
  contact: {
    hands: [BonePair, BonePair] | null;
    head: BonePair | null;
    arms: [ArmRig, ArmRig] | null;
    torso: TorsoFrame | null;
  };
  /** Copy the reference rig's current pose (already posed and matrix-updated) onto the Hasu model. */
  update(): void;
  /** Hasu bones with no PJSK counterpart found (diagnostics). */
  missing: string[];
  /** Hasu rest hip height / PJSK rest hip height (at the dancer's height). */
  scale: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();

/** Rotation of `node` relative to `root` (from world matrices, which must be current). */
function rootQ(rootInv: THREE.Matrix4, node: THREE.Object3D, out: THREE.Quaternion): THREE.Quaternion {
  _m.multiplyMatrices(rootInv, node.matrixWorld).decompose(_v, out, _s);
  return out.normalize();
}

function rootP(rootInv: THREE.Matrix4, node: THREE.Object3D, out: THREE.Vector3): THREE.Vector3 {
  return out.setFromMatrixPosition(node.matrixWorld).applyMatrix4(rootInv);
}

/**
 * Set up the transfer from `ref` (at rest: call before posing it, with Position at the dancer's height, its root at
 * the origin) onto `model` (at rest, as loaded). `prefix` is the costume's bone prefix (`KahDeA_`). The transfer
 * measures in the root's frame at setup (kept, not re-read), so moving `ref.root` afterwards (an override clip's
 * characterPosition) moves the member's hips with it.
 */
export function createPoseTransfer(ref: ReferenceRig, model: THREE.Object3D, prefix: string, heightM: number): PoseTransfer {
  const position = ref.byPath.get("Position");
  position?.scale.setScalar(heightM);
  ref.root.updateMatrixWorld(true);
  model.updateMatrixWorld(true);
  const srcInv = ref.root.matrixWorld.clone().invert();
  const tgtInv = model.matrixWorld.clone().invert();

  const sourceByName = new Map<string, THREE.Object3D>();
  for (const [path, n] of ref.byPath) if (path.startsWith("Position")) sourceByName.set(path.split("/").pop()!, n);
  const name = THREE.PropertyBinding.sanitizeNodeName;
  const toTarget = Object.fromEntries(Object.entries(BONE_MAP).map(([h, p]) => [p, h]));
  const target = (pjsk: string) => (toTarget[pjsk] ? model.getObjectByName(name(prefix + toTarget[pjsk])) ?? null : null);

  const pairs: Pair[] = [];
  const missing: string[] = [];
  for (const [suffix, pjsk] of Object.entries(BONE_MAP)) {
    const s = sourceByName.get(pjsk);
    const t = model.getObjectByName(name(prefix + suffix));
    if (!s || !t) {
      missing.push(suffix);
      continue;
    }
    const sRest = rootQ(srcInv, s, new THREE.Quaternion());
    const tRest = rootQ(tgtInv, t, new THREE.Quaternion());
    const align = new THREE.Quaternion();
    const sc = NEXT[pjsk] ? sourceByName.get(NEXT[pjsk]) : undefined;
    const tc = NEXT[pjsk] ? target(NEXT[pjsk]) : null;
    if (sc && tc) {
      const sd = rootP(srcInv, sc, new THREE.Vector3()).sub(rootP(srcInv, s, new THREE.Vector3())).normalize();
      const td = rootP(tgtInv, tc, new THREE.Vector3()).sub(rootP(tgtInv, t, new THREE.Vector3())).normalize();
      align.setFromUnitVectors(td, sd);
    }
    pairs.push({ source: s, target: t, correction: sRest.clone().invert().multiply(align).multiply(tRest).normalize() });
  }
  const depth = (n: THREE.Object3D) => {
    let d = 0;
    for (let p = n.parent; p; p = p.parent) d++;
    return d;
  };
  pairs.sort((a, b) => depth(a.target) - depth(b.target));

  const srcHip = sourceByName.get("Hip");
  const tgtHip = model.getObjectByName(name(prefix + "Hips"));
  if (!srcHip || !tgtHip || !position) throw new Error(`pose transfer: no hips (${prefix})`);
  const srcHipH = rootP(srcInv, srcHip, new THREE.Vector3()).y - rootP(srcInv, position, new THREE.Vector3()).y;
  const tgtHipH = rootP(tgtInv, tgtHip, new THREE.Vector3()).y;
  const scale = tgtHipH / srcHipH;

  // the root-space rotation each target node has this frame, filled parents first
  const frameQ = new Map<THREE.Object3D, THREE.Quaternion>();
  const qOf = (n: THREE.Object3D | null): THREE.Quaternion => {
    if (!n || n === model) return new THREE.Quaternion();
    let q = frameQ.get(n);
    if (!q) {
      q = qOf(n.parent).clone().multiply(n.quaternion);
      frameQ.set(n, q);
    }
    return q;
  };
  const anchor = new THREE.Vector3();
  const hip = new THREE.Vector3();
  const parentInv = new THREE.Matrix4();

  const pairOf = (pjsk: string) => {
    const s = sourceByName.get(pjsk);
    const p = pairs.find((x) => x.source === s);
    return p ? { source: p.source, target: p.target, correction: p.correction } : null;
  };
  const lw = pairOf("Left_Wrist");
  const rw = pairOf("Right_Wrist");
  const armOf = (side: "Left" | "Right"): ArmRig | null => {
    const u = pairOf(`${side}_Arm`)?.target;
    const e = pairOf(`${side}_Elbow`)?.target;
    const w = pairOf(`${side}_Wrist`)?.target;
    return u && e && w ? { upper: u, elbow: e, wrist: w } : null;
  };
  const lArm = armOf("Left");
  const rArm = armOf("Right");

  // Compute the Hasu model's rest forward vector from Ankle -> ToeBase (coordinate-system independent),
  // then express it in Spine_03 (Chest)'s local space so torso clearance tracks leaning/twisting accurately.
  const chestTarget = pairOf("Chest")?.target ?? pairOf("Spine")?.target ?? null;
  const waistTarget = pairOf("Waist")?.target ?? tgtHip;
  let torso: TorsoFrame | null = null;
  if (chestTarget && waistTarget) {
    const foot = pairOf("Left_Ankle")?.target;
    const toe = pairOf("Left_Toe")?.target;
    const fwdWorld = new THREE.Vector3(0, 0, 1);
    if (foot && toe) {
      const fp = new THREE.Vector3().setFromMatrixPosition(foot.matrixWorld);
      const tp = new THREE.Vector3().setFromMatrixPosition(toe.matrixWorld);
      fwdWorld.subVectors(tp, fp);
      fwdWorld.y = 0;
      if (fwdWorld.lengthSq() > 1e-6) fwdWorld.normalize();
      else fwdWorld.set(0, 0, 1);
    }
    const chestQInv = chestTarget.getWorldQuaternion(new THREE.Quaternion()).invert();
    const chestForwardLocal = fwdWorld.clone().applyQuaternion(chestQInv).normalize();
    torso = { waist: waistTarget, chest: chestTarget, chestForwardLocal };
  }

  return {
    contact: {
      hands: lw && rw ? [lw, rw] : null,
      head: pairOf("Head"),
      arms: lArm && rArm ? [lArm, rArm] : null,
      torso,
    },
    missing,
    scale,
    update() {
      frameQ.clear();
      for (const { source, target: t, correction } of pairs) {
        const q = rootQ(srcInv, source, new THREE.Quaternion()).multiply(correction);
        t.quaternion.copy(_q.copy(qOf(t.parent)).invert().multiply(q)).normalize();
        frameQ.set(t, q);
      }
      // hips: the formation spot as authored, the hips' offset from it at the member's own size
      rootP(srcInv, position, anchor);
      rootP(srcInv, srcHip, hip).sub(anchor).multiplyScalar(scale).add(anchor);
      tgtHip.parent!.updateWorldMatrix(true, false);
      parentInv.multiplyMatrices(tgtInv, tgtHip.parent!.matrixWorld).invert();
      tgtHip.position.copy(hip.applyMatrix4(parentInv));
    },
  };
}
