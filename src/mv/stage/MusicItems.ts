/**
 * The MV's props (the game's MusicItems: instruments, mics, flags…, `pjsk-3d-music-items/1`:
 * music-items/items.json + models/<id>.glb). Each performer's item is its own little rig with a
 * Position / PositionOffset root like a dancer's, played by its MusicItem<n>_0 timeline track; the
 * Position track is the dancer's formation track, and the game scales Position to the dancer's height
 * (`height` adjustment: cm × 0.01) and lifts PositionOffset by her heel (`heel`; off here, as for the
 * members). Props keep the size they were authored for (the PJSK dancer's height, which MvStage passes), so
 * they line up with the reference rig the contact step measures from.
 *
 * Curves are Unity AnimationCurves in Unity space (stepped, linear, or cubic segments), converted to glTF
 * axes as they're written. Played: transforms, GameObject active, renderer enabled, the activation track.
 * Not yet: UV scroll, opacity controllers, material curves, morphs.
 *
 * Contact: the clips put a prop where the PJSK dancer's hand was, and the Hasu member's hand is elsewhere
 * (other proportions). As uma.cleista.cc does (its music-item-contact.js), a held part authored within reach
 * of a PJSK hand moves with the member's hand: the rigid move that takes the PJSK wrist onto hers (position,
 * and rotation through the pose transfer's correction); a guitar is anchored on the fretting (left) hand and
 * turned to the line between her hands; a hat or mask follows her head. Held parts are found by the node
 * names the game's item prefabs use (HELD). No IK brings her other hand onto the prop yet.
 * Materials: unlit and gamma-space like the stage's (MvEnvironment.ts); the game draws them with its toon
 * shader.
 */
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { clone as cloneSkinned } from "three/examples/jsm/utils/SkeletonUtils.js";
import { clipTime, type Track } from "./tracks";
import type { ArmRig, BonePair, TorsoFrame } from "../transfer";
import type { ExternalCapsuleCollider } from "../../vendor/hasu/engine/cloth";

/** Held parts of the game's item prefabs by node name, and how they're held (the names uma.cleista.cc lists). */
const HELD: Record<string, "hand" | "guitar" | "head"> = {
  Guitar: "guitar", Vortex_wireless: "guitar", SilkHat: "head", Mask: "head",
  Pick: "hand", Left_stick: "hand", Right_stick: "hand", mic: "hand", Stick: "hand", Fan: "hand",
  Handle01: "hand", BaseballBat: "hand", joint_Brush_01: "hand", pipette_01: "hand", test_tube_01: "hand",
  pen_01: "hand", Card: "hand", PaperPlanes: "hand", flag_base: "hand", blowgun: "hand", transmitter: "hand",
  mic_main_01: "hand",
};
/** a held part further than this from the hand it would follow is lying about, not held */
const HOLD_REACH = 0.35;
/** maximum guitar twist (radians) from PJSK→Hasu two-hand alignment (~12°) */
const MAX_GUITAR_TWIST = (12 * Math.PI) / 180;
/** maximum forward chest-clearance push for a guitar (metres) */
const MAX_CHEST_PUSH = 0.09;

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Local-space guitar geometry measured from the skinned mesh at load time. */
interface GuitarGeom {
  /** Full guitar axis (butt to headstock) in `Guitar` bone local space. */
  axisA: THREE.Vector3;
  axisB: THREE.Vector3;
  /** Back-face body points (local space) checked against the torso capsule. */
  backPoints: THREE.Vector3[];
  /** Body capsule colliders in `Guitar` local space (exposed to CostumeCloth). */
  colliders: { a: THREE.Vector3; b: THREE.Vector3; r: number }[];
}

/** The performer's bones a prop held at a formation slot follows. */
export interface Contact {
  hands: [BonePair, BonePair] | null;
  head: BonePair | null;
  arms?: [ArmRig, ArmRig] | null;
  torso?: TorsoFrame | null;
}

interface Curve {
  keys: [number, number][];
  stepped?: boolean;
  linear?: boolean;
  /** by key time: cubic a, b, c (d is the key's value) in dt */
  coefficients?: Record<string, number[]>;
}

interface ItemChannel {
  path: string;
  property: string;
  curves: Curve[];
  source?: { customType?: number };
}

interface ItemClip extends Omit<Track, "channels"> {
  name?: string;
  file?: string;
  channels?: ItemChannel[];
}

interface ItemsJson {
  format: "pjsk-3d-music-items/1";
  items: { sourceIndex: number; itemIndex: number; model: string; formationId: number }[];
  models: {
    id: string;
    glb: string;
    materials: Record<string, { textures?: Record<string, { uri?: string; scale?: number[]; offset?: number[] }>; transparent?: boolean; alphaTest?: number; side?: string; color?: number[] }>;
    nodes: { path: string; nodeIndex: number; active?: boolean; rendererEnabled?: boolean }[];
    adjustmentNodes?: { path: string; kind: string }[];
  }[];
  tracks: { sourceIndex: number; itemIndex: number; class: string; muted?: boolean; clips?: ItemClip[] }[];
}

/** Unity's Euler orders by an AnimationCurve's customType (default YXZ: Unity's ZXY, read in three's terms) */
const EULER_ORDERS: THREE.EulerOrder[] = ["ZYX", "YZX", "XZY", "ZXY", "YXZ", "XYZ"];
const DEG = Math.PI / 180;

/** a curve's cubic coefficients by key time (the JSON keys are the times as Python wrote them: "0.0") */
const coefficientMaps = new WeakMap<Curve, Map<number, number[]>>();
function coefficientsAt(c: Curve, t0: number): number[] | undefined {
  let m = coefficientMaps.get(c);
  if (!m) {
    m = new Map(Object.entries(c.coefficients ?? {}).map(([k, v]) => [Math.fround(Number(k)), v]));
    coefficientMaps.set(c, m);
  }
  return m.get(Math.fround(t0));
}

function sampleCurve(c: Curve, time: number): number {
  const keys = c.keys;
  if (!keys.length) return 0;
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (keys[mid][0] <= time) lo = mid + 1;
    else hi = mid;
  }
  const i = Math.max(0, lo - 1);
  const [t0, v0] = keys[i];
  if (i === keys.length - 1 || time <= t0 || c.stepped) return v0;
  const span = keys[i + 1][0] - t0;
  if (!(span > 0)) return v0;
  const dt = time - t0;
  if (c.linear) return v0 + ((keys[i + 1][1] - v0) * dt) / span;
  const p = coefficientsAt(c, t0);
  return p ? ((p[0] * dt + p[1]) * dt + p[2]) * dt + v0 : v0;
}

interface NodeState {
  node: THREE.Object3D;
  rest: { p: THREE.Vector3; q: THREE.Quaternion; s: THREE.Vector3 };
  active: boolean;
  enabled: boolean;
  activeNow: boolean;
  enabledNow: boolean;
  meshes: THREE.Mesh[];
}

interface Instance {
  formationId: number;
  root: THREE.Object3D;
  /** its held parts: the node the move applies to (the part's nearest drawing ancestor) and how it's held */
  held: { node: THREE.Object3D; mode: "hand" | "guitar" | "head"; guitar?: GuitarGeom | null }[];
  states: Map<string, NodeState>;
  /** the dancer's height in metres (the `height` adjustment); null = nobody dances that formation slot */
  height: number | null;
  adjustments: { state: NodeState; kind: string }[];
  animation: ItemClip[][];
  activation: ItemClip[] | null;
}

export interface MusicItems {
  root: THREE.Object3D;
  debug(): unknown;
  /** the dancer at a formation slot is this tall (m; 0 = nobody there): the game's height adjustment */
  setHeight(formationId: number, heightM: number): void;
  /** pose the props for song time t; `contact` gives the performer's bones at a formation slot. Returns per-formation world-space prop colliders for cloth. */
  update(t: number, contact?: (formationId: number) => Contact | null): Map<number, ExternalCapsuleCollider[]>;
  dispose(): void;
}

function itemMaterial(def: ItemsJson["models"][number]["materials"][string], map: THREE.Texture | null) {
  const m = new THREE.MeshBasicMaterial({
    map,
    transparent: def.transparent === true,
    alphaTest: def.alphaTest ?? 0,
    side: def.side === "double" ? THREE.DoubleSide : def.side === "back" ? THREE.BackSide : THREE.FrontSide,
  });
  const c = def.color ?? [1, 1, 1];
  m.color.setRGB(c[0], c[1], c[2], THREE.LinearSRGBColorSpace);
  m.toneMapped = false;
  m.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace("#include <colorspace_fragment>", "");
  };
  m.customProgramCacheKey = () => "pjsk-stage-gamma";
  return m;
}

export async function loadMusicItems(base: string, signal?: AbortSignal): Promise<MusicItems | null> {
  const r = await fetch(`${base}/items.json`, { signal });
  if (!r.ok) return null;
  const data = (await r.json()) as ItemsJson;
  if (data.format !== "pjsk-3d-music-items/1" || !data.items?.length) return null;

  const loader = new GLTFLoader();
  const texLoader = new THREE.TextureLoader();
  const textures = new Set<THREE.Texture>();
  const materials = new Set<THREE.Material>();
  const templates = new Map<string, { scene: THREE.Object3D; def: ItemsJson["models"][number] }>();
  await Promise.all(
    data.models.map(async (def) => {
      const gltf = await loader.loadAsync(`${base}/${def.glb}`);
      gltf.scene.traverse((o) => {
        const a = gltf.parser.associations.get(o) as { nodes?: number } | undefined;
        if (a?.nodes !== undefined) o.userData.itemNode = a.nodes;
      });
      // the game's materials by name
      const made = new Map<string, THREE.Material>();
      await Promise.all(
        Object.entries(def.materials).map(async ([name, md]) => {
          const spec = md.textures?._MainTex;
          let map: THREE.Texture | null = null;
          if (spec?.uri) {
            map = await texLoader.loadAsync(`${base}/${spec.uri}`);
            map.flipY = false;
            map.colorSpace = THREE.NoColorSpace;
            map.wrapS = map.wrapT = THREE.RepeatWrapping;
            const s = spec.scale ?? [1, 1];
            const o = spec.offset ?? [0, 0];
            map.repeat.set(s[0], s[1]);
            map.offset.set(o[0], 1 - s[1] - o[1]);
            textures.add(map);
          }
          const m = itemMaterial(md, map);
          materials.add(m);
          made.set(name, m);
        }),
      );
      gltf.scene.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.frustumCulled = false;
        const swap = (src: THREE.Material) => {
          const m = made.get(src.name);
          if (!m) return src;
          src.dispose();
          return m;
        };
        mesh.material = Array.isArray(mesh.material) ? mesh.material.map(swap) : swap(mesh.material);
      });
      templates.set(def.id, { scene: gltf.scene, def });
    }),
  );

  // clips kept in their own files
  const files = new Map<string, Promise<{ channels?: ItemChannel[] }>>();
  for (const tr of data.tracks) {
    for (const c of tr.clips ?? []) {
      if (c.file && !files.has(c.file)) {
        files.set(c.file, fetch(`${base}/${c.file}`, { signal }).then((x) => (x.ok ? x.json() : {})));
      }
    }
  }
  for (const tr of data.tracks) {
    for (const c of tr.clips ?? []) if (c.file && !c.channels) c.channels = (await files.get(c.file)!).channels ?? [];
  }

  const root = new THREE.Group();
  root.name = "mv-music-items";
  const instances: Instance[] = [];
  for (const item of data.items) {
    const tpl = templates.get(item.model);
    if (!tpl) continue;
    const scene = cloneSkinned(tpl.scene);
    const byIndex = new Map<number, THREE.Object3D>();
    scene.traverse((o) => {
      if (o.userData.itemNode !== undefined) byIndex.set(o.userData.itemNode, o);
    });
    const states = new Map<string, NodeState>();
    for (const nd of tpl.def.nodes) {
      const node = byIndex.get(nd.nodeIndex);
      if (!node) continue;
      const active = nd.active !== false;
      const enabled = nd.rendererEnabled !== false;
      states.set(nd.path, {
        node, active, enabled, activeNow: active, enabledNow: enabled,
        rest: { p: node.position.clone(), q: node.quaternion.clone(), s: node.scale.clone() },
        meshes: (node as THREE.Mesh).isMesh ? [node as THREE.Mesh] : (node.children.filter((c) => (c as THREE.Mesh).isMesh && c.userData.itemNode === undefined) as THREE.Mesh[]),
      });
    }
    // a held part's mover: the part itself or its nearest ancestor that draws (a skin's bone or a mesh's node)
    const skinBones = new Set<THREE.Object3D>();
    scene.traverse((o) => {
      if ((o as THREE.SkinnedMesh).isSkinnedMesh) for (const b of (o as THREE.SkinnedMesh).skeleton.bones) skinBones.add(b);
    });
    const draws = (n: THREE.Object3D) => {
      if (skinBones.has(n)) return true;
      let mesh = false;
      n.traverse((c) => (mesh ||= (c as THREE.Mesh).isMesh));
      return mesh;
    };
    const measureGuitar = (bone: THREE.Object3D): GuitarGeom | null => {
      const box = new THREE.Box3();
      const verts: THREE.Vector3[] = [];
      const toBone = new THREE.Matrix4();
      const p = new THREE.Vector3();
      scene.traverse((o) => {
        const mesh = o as THREE.SkinnedMesh;
        if (!mesh.isSkinnedMesh) return;
        const idx = mesh.skeleton.bones.indexOf(bone as THREE.Bone);
        if (idx < 0) return;
        toBone.multiplyMatrices(mesh.skeleton.boneInverses[idx], mesh.bindMatrix);
        const pos = mesh.geometry.attributes.position;
        const si = mesh.geometry.attributes.skinIndex;
        const sw = mesh.geometry.attributes.skinWeight;
        for (let i = 0; i < pos.count; i++) {
          let w = 0;
          for (let k = 0; k < 4; k++) if (si.getComponent(i, k) === idx) w += sw.getComponent(i, k);
          if (w > 0.5) {
            const v = p.fromBufferAttribute(pos, i).applyMatrix4(toBone).clone();
            box.expandByPoint(v);
            verts.push(v);
          }
        }
      });
      if (box.isEmpty() || verts.length < 4) return null;
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const dims: [0 | 1 | 2, number][] = [[0, size.x], [1, size.y], [2, size.z]];
      dims.sort((a, b) => b[1] - a[1]);
      const longAx = dims[0][0], widthAx = dims[1][0], thickAx = dims[2][0];
      const getC = (v: THREE.Vector3, ax: 0 | 1 | 2) => (ax === 0 ? v.x : ax === 1 ? v.y : v.z);
      const setC = (v: THREE.Vector3, ax: 0 | 1 | 2, val: number) => {
        if (ax === 0) v.x = val; else if (ax === 1) v.y = val; else v.z = val;
      };
      const axisA = center.clone();
      const axisB = center.clone();
      setC(axisA, longAx, getC(box.min, longAx));
      setC(axisB, longAx, getC(box.max, longAx));

      // Identify which half of longAx is the wide guitar body (vs narrow neck/headstock)
      const longMin = getC(box.min, longAx), longMax = getC(box.max, longAx);
      const longMid = (longMin + longMax) * 0.5;
      let loWMin = Infinity, loWMax = -Infinity, hiWMin = Infinity, hiWMax = -Infinity;
      for (const v of verts) {
        const l = getC(v, longAx), w = getC(v, widthAx);
        if (l < longMid) { if (w < loWMin) loWMin = w; if (w > loWMax) loWMax = w; }
        else { if (w < hiWMin) hiWMin = w; if (w > hiWMax) hiWMax = w; }
      }
      const bodyAtLow = (loWMax - loWMin) >= (hiWMax - hiWMin);
      const bodyCut = bodyAtLow ? longMin + (longMax - longMin) * 0.45 : longMax - (longMax - longMin) * 0.45;
      const bodyBox = new THREE.Box3();
      for (const v of verts) {
        const l = getC(v, longAx);
        if (bodyAtLow ? l <= bodyCut : l >= bodyCut) bodyBox.expandByPoint(v);
      }
      const bMin = bodyBox.min, bMax = bodyBox.max;
      const bCenter = bodyBox.getCenter(new THREE.Vector3());
      const bSize = bodyBox.getSize(new THREE.Vector3());
      const thickSpan = getC(bSize, thickAx);
      const halfThick = Math.max(0.015, thickSpan * 0.5);

      // Sample points on the body's central plane (center + 4 corners/horns) for torso clearance
      const backPoints: THREE.Vector3[] = [bCenter.clone()];
      const lFrac = [0.22, 0.78], wFrac = [0.2, 0.8];
      for (const lf of lFrac) {
        for (const wf of wFrac) {
          const sp = bCenter.clone();
          setC(sp, longAx, getC(bMin, longAx) + getC(bSize, longAx) * lf);
          setC(sp, widthAx, getC(bMin, widthAx) + getC(bSize, widthAx) * wf);
          backPoints.push(sp);
        }
      }

      // Two body capsules spanning the width at lower & upper body (including upper horn) for cloth collision
      const wSpan = getC(bSize, widthAx);
      const colR = Math.max(0.025, halfThick * 1.15);
      const wInset = Math.min(wSpan * 0.35, colR * 0.75);
      const makeCol = (lf: number) => {
        const a = bCenter.clone(), b = bCenter.clone();
        const lv = getC(bMin, longAx) + getC(bSize, longAx) * lf;
        setC(a, longAx, lv); setC(b, longAx, lv);
        setC(a, widthAx, getC(bMin, widthAx) + wInset);
        setC(b, widthAx, getC(bMax, widthAx) - wInset);
        return { a, b, r: colR };
      };
      return {
        axisA,
        axisB,
        backPoints,
        colliders: [makeCol(0.32), makeCol(0.76)],
      };
    };

    const held: Instance["held"] = [];
    scene.traverse((o) => {
      const mode = HELD[o.name];
      if (!mode) return;
      let n: THREE.Object3D | null = o;
      while (n && n !== scene && !draws(n)) n = n.parent;
      const node = n && n !== scene ? n : o;
      if (!held.some((h) => h.node === node)) {
        held.push({ node, mode, guitar: mode === "guitar" ? measureGuitar(node) : null });
      }
    });
    const tracks = data.tracks.filter((t) => !t.muted && t.sourceIndex === item.sourceIndex && t.itemIndex === item.itemIndex);
    const animation = tracks.filter((t) => /Animation/.test(t.class)).map((t) => t.clips ?? []);
    const act = tracks.find((t) => /Activation/.test(t.class));
    instances.push({
      formationId: item.formationId,
      root: scene,
      held,
      states,
      height: null,
      adjustments: (tpl.def.adjustmentNodes ?? []).flatMap((a) => (states.get(a.path) ? [{ state: states.get(a.path)!, kind: a.kind }] : [])),
      animation,
      activation: act ? act.clips ?? [] : null,
    });
    root.add(scene);
  }

  const euler = new THREE.Euler();
  const m = {
    authored: new THREE.Matrix4(), delta: new THREE.Matrix4(), tmp: new THREE.Matrix4(), parentInv: new THREE.Matrix4(),
    q: new THREE.Quaternion(), qs: new THREE.Quaternion(), qId: new THREE.Quaternion(),
    from: new THREE.Vector3(), to: new THREE.Vector3(),
    a: new THREE.Vector3(), b: new THREE.Vector3(), p: new THREE.Vector3(), one: new THREE.Vector3(1, 1, 1),
    l: [new THREE.Vector3(), new THREE.Vector3()], r: [new THREE.Vector3(), new THREE.Vector3()],
    seg: new THREE.Line3(), closest: new THREE.Vector3(),
    waist: new THREE.Vector3(), chest: new THREE.Vector3(), fwd: new THREE.Vector3(),
    sp: new THREE.Vector3(), cp: new THREE.Vector3(), diff: new THREE.Vector3(),
    // 2-bone analytic arm IK scratch
    ikA: new THREE.Vector3(), ikB: new THREE.Vector3(), ikC: new THREE.Vector3(),
    ikDir: new THREE.Vector3(), ikPole: new THREE.Vector3(), ikEnd: new THREE.Vector3(),
    ikFrom: new THREE.Vector3(), ikTo: new THREE.Vector3(), ikGoal: new THREE.Vector3(),
    ikQ: new THREE.Quaternion(), ikWorldQ: new THREE.Quaternion(), ikParentQ: new THREE.Quaternion(), ikWristQ: new THREE.Quaternion(),
  };

  /** 2-bone analytic arm IK (Cleista keyboard-contact.js style, without mutating bone rest lengths). */
  const solveArmIK = (arm: ArmRig, goalWorld: THREE.Vector3) => {
    const { upper, elbow, wrist } = arm;
    upper.updateWorldMatrix(true, true);
    upper.getWorldPosition(m.ikA);
    elbow.getWorldPosition(m.ikB);
    wrist.getWorldPosition(m.ikC);
    wrist.getWorldQuaternion(m.ikWristQ);
    const l1 = m.ikA.distanceTo(m.ikB);
    const l2 = m.ikB.distanceTo(m.ikC);
    if (l1 < 1e-4 || l2 < 1e-4) return;
    m.ikDir.subVectors(goalWorld, m.ikA);
    const rawDist = m.ikDir.length();
    if (rawDist < 1e-5) return;
    const minDist = Math.abs(l1 - l2) + 1e-4;
    const maxDist = (l1 + l2) * 0.999;
    const d = Math.max(minDist, Math.min(maxDist, rawDist));
    m.ikDir.divideScalar(rawDist);
    // Keep elbow pole in the existing bend plane
    m.ikPole.subVectors(m.ikB, m.ikA).addScaledVector(m.ikDir, -m.ikPole.dot(m.ikDir));
    if (m.ikPole.lengthSq() < 1e-10) m.ikPole.set(0, 0, -1).addScaledVector(m.ikDir, -m.ikDir.z);
    m.ikPole.normalize();
    const x = (l1 * l1 - l2 * l2 + d * d) / (2 * d);
    const h = Math.sqrt(Math.max(0, l1 * l1 - x * x));
    m.ikEnd.copy(m.ikA).addScaledVector(m.ikDir, x).addScaledVector(m.ikPole, h);
    m.ikGoal.copy(m.ikA).addScaledVector(m.ikDir, d);

    const aimBone = (node: THREE.Object3D, child: THREE.Object3D, targetPos: THREE.Vector3) => {
      node.getWorldPosition(m.ikFrom);
      child.getWorldPosition(m.ikTo);
      m.ikTo.sub(m.ikFrom).normalize();
      m.ikFrom.subVectors(targetPos, m.ikFrom).normalize();
      m.ikQ.setFromUnitVectors(m.ikTo, m.ikFrom);
      node.getWorldQuaternion(m.ikWorldQ);
      m.ikQ.multiply(m.ikWorldQ);
      if (node.parent) {
        node.parent.getWorldQuaternion(m.ikParentQ).invert();
        node.quaternion.copy(m.ikParentQ.multiply(m.ikQ)).normalize();
      } else {
        node.quaternion.copy(m.ikQ).normalize();
      }
      node.updateWorldMatrix(false, true);
    };
    aimBone(upper, elbow, m.ikEnd);
    aimBone(elbow, wrist, m.ikGoal);
    // Preserve authored wrist world orientation
    if (wrist.parent) {
      wrist.parent.getWorldQuaternion(m.ikParentQ).invert();
      wrist.quaternion.copy(m.ikParentQ.multiply(m.ikWristQ)).normalize();
      wrist.updateWorldMatrix(false, true);
    }
  };

  /** Clamp a quaternion's rotation angle to `maxAngle` radians. */
  const clampQuat = (q: THREE.Quaternion, maxAngle: number) => {
    const w = Math.max(-1, Math.min(1, q.w));
    const angle = 2 * Math.acos(Math.abs(w));
    if (angle > maxAngle && angle > 1e-6) {
      const sign = w < 0 ? -1 : 1;
      m.qs.set(q.x * sign, q.y * sign, q.z * sign, Math.abs(w));
      q.copy(m.qId).slerp(m.qs, maxAngle / angle);
    }
  };

  /** Move an instance's held parts from the PJSK dancer's hands (or head) onto the member's. */
  const holdOn = (it: Instance, c: Contact, outColliders: ExternalCapsuleCollider[]) => {
    it.root.updateWorldMatrix(true, true);
    for (const { node, mode, guitar } of it.held) {
      if (!node.visible || !node.parent) continue;
      m.authored.copy(node.matrixWorld);
      m.p.setFromMatrixPosition(m.authored);
      let pair: BonePair | null = null;
      m.q.identity();
      let rhDist = Infinity;
      if (mode === "head") pair = c.head;
      else if (c.hands) {
        const [lh, rh] = c.hands;
        lh.source.getWorldPosition(m.l[0]);
        rh.source.getWorldPosition(m.l[1]);
        pair = mode === "guitar" || m.p.distanceTo(m.l[0]) < m.p.distanceTo(m.l[1]) ? lh : rh;
        if (mode === "guitar") {
          lh.target.getWorldPosition(m.r[0]);
          rh.target.getWorldPosition(m.r[1]);
          // Distance from authored right hand to the guitar segment: guards against right-arm strumming flourishes
          if (guitar) {
            m.seg.start.copy(guitar.axisA).applyMatrix4(m.authored);
            m.seg.end.copy(guitar.axisB).applyMatrix4(m.authored);
            rhDist = m.seg.closestPointToPoint(m.l[1], true, m.closest).distanceTo(m.l[1]);
          } else {
            rhDist = m.p.distanceTo(m.l[1]);
          }
          m.a.subVectors(m.l[1], m.l[0]);
          m.b.subVectors(m.r[1], m.r[0]);
          const sepSrc = m.a.length();
          const sepTgt = m.b.length();
          // Only align to right hand when it is actually near the guitar and well-separated from the fretting hand
          const wReach = smoothstep(0.32, 0.14, rhDist);
          const wSep = smoothstep(0.18, 0.30, Math.min(sepSrc, sepTgt));
          const wRot = wReach * wSep;
          if (wRot > 1e-3 && sepSrc > 0.03 && sepTgt > 0.03) {
            m.q.setFromUnitVectors(m.a.divideScalar(sepSrc), m.b.divideScalar(sepTgt));
            clampQuat(m.q, MAX_GUITAR_TWIST);
            if (wRot < 0.999) {
              m.qs.copy(m.q);
              m.q.copy(m.qId).slerp(m.qs, wRot);
            }
          }
        }
      }
      if (!pair) continue;
      pair.source.getWorldPosition(m.from);
      pair.target.getWorldPosition(m.to);
      if (mode !== "guitar" && m.p.distanceTo(m.from) > HOLD_REACH) continue;
      if (mode !== "guitar") {
        // the hand's own turn: target rotation · correction⁻¹ · source rotation⁻¹
        pair.target.getWorldQuaternion(m.q);
        m.q.multiply(m.qs.copy(pair.correction).invert()).multiply(pair.source.getWorldQuaternion(m.qs).invert()).normalize();
      }
      m.delta.compose(m.to, m.q, m.one).multiply(m.tmp.makeTranslation(-m.from.x, -m.from.y, -m.from.z));

      // Torso clearance for guitars: keep the body & upper horn out of the member's chest/tie/waist
      let chestPush = 0;
      if (mode === "guitar" && guitar && c.torso) {
        m.tmp.multiplyMatrices(m.delta, m.authored);
        c.torso.waist.getWorldPosition(m.waist);
        c.torso.chest.getWorldPosition(m.chest);
        c.torso.chest.getWorldQuaternion(m.qs);
        m.fwd.copy(c.torso.chestForwardLocal).applyQuaternion(m.qs).normalize();
        const segLenSq = m.waist.distanceToSquared(m.chest);
        for (const bp of guitar.backPoints) {
          m.sp.copy(bp).applyMatrix4(m.tmp);
          const u = segLenSq > 1e-8
            ? Math.max(-0.2, Math.min(1.15, m.diff.subVectors(m.sp, m.waist).dot(m.a.subVectors(m.chest, m.waist)) / segLenSq))
            : 0.5;
          m.cp.copy(m.waist).lerp(m.chest, Math.max(0, Math.min(1, u)));
          m.diff.subVectors(m.sp, m.cp);
          const fwdDist = m.diff.dot(m.fwd);
          const latSq = Math.max(0, m.diff.lengthSq() - fwdDist * fwdDist);
          // Only push points laterally overlapping the torso width (~18 cm) and inside chest depth (~13 cm)
          const torsoDepth = 0.115 + 0.015 * Math.max(0, Math.min(1, u));
          if (latSq < 0.18 * 0.18 && fwdDist < torsoDepth && fwdDist > -0.16) {
            chestPush = Math.max(chestPush, torsoDepth - fwdDist);
          }
        }
        chestPush = Math.min(MAX_CHEST_PUSH, chestPush);
        if (chestPush > 1e-4) {
          m.delta.elements[12] += m.fwd.x * chestPush;
          m.delta.elements[13] += m.fwd.y * chestPush;
          m.delta.elements[14] += m.fwd.z * chestPush;
        }
      }

      m.tmp.multiplyMatrices(m.delta, m.authored);
      m.parentInv.copy(node.parent.matrixWorld).invert();
      m.tmp.premultiply(m.parentInv).decompose(node.position, node.quaternion, node.scale);
      node.updateWorldMatrix(false, true);

      // 2-bone arm IK after guitar placement (Cleista secondary right-arm IK + left-arm IK when pushed clear of chest)
      if (mode === "guitar" && c.hands && c.arms) {
        if (chestPush > 1e-3) {
          m.ikGoal.copy(m.l[0]).applyMatrix4(m.delta);
          solveArmIK(c.arms[0], m.ikGoal);
        }
        // Pull right hand onto the guitar's transformed strumming point when strumming (and smoothly blend off during flourishes)
        const wIk = Math.max(smoothstep(0.42, 0.18, rhDist), chestPush > 1e-3 ? smoothstep(0.55, 0.25, rhDist) : 0);
        if (wIk > 1e-3) {
          m.ikGoal.copy(m.l[1]).applyMatrix4(m.delta);
          if (wIk < 0.999) m.ikGoal.lerpVectors(m.r[1], m.ikGoal, wIk);
          solveArmIK(c.arms[1], m.ikGoal);
        }
      }

      // Expose world-space guitar body capsule colliders for CostumeCloth (so ties/skirts don't clip through the guitar)
      if (mode === "guitar" && guitar) {
        const mw = node.matrixWorld;
        const sx = Math.hypot(mw.elements[0], mw.elements[1], mw.elements[2]);
        const sy = Math.hypot(mw.elements[4], mw.elements[5], mw.elements[6]);
        const sz = Math.hypot(mw.elements[8], mw.elements[9], mw.elements[10]);
        const sc = (sx + sy + sz) / 3 || 1;
        for (const col of guitar.colliders) {
          outColliders.push({
            a: col.a.clone().applyMatrix4(mw),
            b: col.b.clone().applyMatrix4(mw),
            rA: col.r * sc,
            rB: col.r * sc,
          });
        }
      }
    }
  };
  const write = (s: NodeState, ch: ItemChannel, value: number[]) => {
    const n = s.node;
    switch (ch.property) {
      case "position":
        n.position.set(-value[0], value[1], value[2]);
        break;
      case "scale":
        n.scale.set(value[0], value[1], value[2]);
        break;
      case "quaternion":
        n.quaternion.set(value[0], -value[1], -value[2], value[3]).normalize();
        break;
      case "euler":
        euler.set(value[0] * DEG, -value[1] * DEG, -value[2] * DEG, EULER_ORDERS[ch.source?.customType ?? 4] ?? "YXZ");
        n.quaternion.setFromEuler(euler);
        break;
      case "active":
        s.activeNow = value[0] !== 0;
        break;
      case "rendererEnabled":
        s.enabledNow = value[0] !== 0;
        break;
    }
  };

  return {
    root,
    debug: () => instances.map((it) => ({ formation: it.formationId, held: it.held.map((h) => `${h.node.name}:${h.mode}`), visible: it.root.visible, height: it.height })),
    setHeight(formationId, heightM) {
      for (const it of instances) if (it.formationId === formationId) it.height = heightM;
    },
    update(t, contact) {
      const collidersByFormation = new Map<number, ExternalCapsuleCollider[]>();
      for (const it of instances) {
        for (const s of it.states.values()) {
          s.node.position.copy(s.rest.p);
          s.node.quaternion.copy(s.rest.q);
          s.node.scale.copy(s.rest.s);
          s.activeNow = s.active;
          s.enabledNow = s.enabled;
        }
        for (const clips of it.animation) {
          // the clip in charge (the latest one with a say; crossfades between clips aren't blended yet)
          let clip: ItemClip | null = null;
          let ct: number | undefined;
          for (const c of clips) {
            const x = clipTime(c, t);
            if (x !== undefined && (!clip || (c.start ?? 0) >= (clip.start ?? 0))) {
              clip = c;
              ct = x;
            }
          }
          if (!clip || ct === undefined) continue;
          for (const ch of clip.channels ?? []) {
            const s = it.states.get(ch.path);
            if (s) write(s, ch, ch.curves.map((c) => sampleCurve(c, ct!)));
          }
        }
        // the game's adjustments after the clips: her height on Position, no heel lift
        for (const { state, kind } of it.adjustments) {
          if (kind === "height" && it.height) state.node.scale.setScalar(it.height);
          else if (kind === "heel") state.node.position.y = 0;
        }
        // an empty formation spot (height 0) has no prop either
        const on = !!it.height && (!it.activation || it.activation.some((c) => t >= (c.start ?? 0) && t < (c.start ?? 0) + (c.duration ?? 0)));
        it.root.visible = on;
        for (const s of it.states.values()) {
          s.node.visible = s.activeNow;
          for (const mesh of s.meshes) mesh.visible = s.activeNow && s.enabledNow;
        }
        const c = on && it.held.length ? contact?.(it.formationId) : null;
        if (c) {
          let list = collidersByFormation.get(it.formationId);
          if (!list) {
            list = [];
            collidersByFormation.set(it.formationId, list);
          }
          holdOn(it, c, list);
        }
      }
      return collidersByFormation;
    },
    dispose() {
      root.removeFromParent();
      root.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
      for (const m of materials) m.dispose();
      for (const x of textures) x.dispose();
    },
  };
}
