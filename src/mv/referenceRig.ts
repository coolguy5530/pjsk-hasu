/**
 * The original PJSK dancer as an invisible skeleton: the MV's body clips pose it exactly as the game would
 * (Unity bone paths from the body prefab's root), and the Hasu member copies its pose (transfer.ts). Like
 * uma.cleista.cc's js/mv/reference-rig.js, only the glTF JSON chunk of the body model is read: node names
 * and rest transforms, no meshes.
 */
import * as THREE from "three";
import { sampleSpan } from "./schedule";
import type { BodyClip } from "./format";

interface GltfNode {
  name?: string;
  children?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
  matrix?: number[];
}

/** The JSON chunk of a GLB, reading only as many bytes as it needs. */
async function readGlbJson(url: string): Promise<{ nodes: GltfNode[]; scenes: { nodes: number[] }[]; scene?: number }> {
  const r = await fetch(url);
  if (!r.ok || !r.body) throw new Error(`${url}: HTTP ${r.status}`);
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let needed = 20;
  let bytes = new Uint8Array(0);
  while (received < needed) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`${url}: ended early`);
    chunks.push(value);
    received += value.length;
    if (received < needed) continue;
    bytes = new Uint8Array(received);
    let o = 0;
    for (const c of chunks) {
      bytes.set(c, o);
      o += c.length;
    }
    chunks.length = 0;
    chunks.push(bytes);
    const dv = new DataView(bytes.buffer);
    if (dv.getUint32(0, true) !== 0x46546c67 || dv.getUint32(16, true) !== 0x4e4f534a) throw new Error(`${url}: not a GLB`);
    needed = 20 + dv.getUint32(12, true);
  }
  reader.cancel().catch(() => {});
  return JSON.parse(new TextDecoder().decode(bytes.subarray(20, needed)));
}

export interface ReferenceRig {
  root: THREE.Group;
  /** Unity bone path ("Position/PositionOffset/Hip") -> node */
  byPath: Map<string, THREE.Object3D>;
  /** each node's rest local transform, restored for bones a clip doesn't animate */
  rest: Map<THREE.Object3D, { p: THREE.Vector3; q: THREE.Quaternion; s: THREE.Vector3 }>;
  /** Pose from a body clip at clip time t, with Position scaled to the dancer's height (as the game does). */
  pose(clip: BodyClip, t: number, heightM: number): void;
}

const cache = new Map<string, Promise<GltfNode[] & { roots: number[] }>>();

export async function loadReferenceRig(baseUrl: string): Promise<ReferenceRig> {
  let p = cache.get(baseUrl);
  if (!p) {
    p = readGlbJson(`${baseUrl}/model.glb`).then((g) => Object.assign(g.nodes, { roots: g.scenes[g.scene ?? 0].nodes }));
    p.catch(() => cache.delete(baseUrl));
    cache.set(baseUrl, p);
  }
  const defs = await p;
  const nodes = defs.map((d) => {
    const n = new THREE.Bone();
    n.name = d.name ?? "";
    if (d.matrix) new THREE.Matrix4().fromArray(d.matrix).decompose(n.position, n.quaternion, n.scale);
    else {
      if (d.translation) n.position.fromArray(d.translation);
      if (d.rotation) n.quaternion.fromArray(d.rotation);
      if (d.scale) n.scale.fromArray(d.scale);
    }
    return n;
  });
  defs.forEach((d, i) => d.children?.forEach((c) => nodes[i].add(nodes[c])));
  const root = new THREE.Group();
  for (const i of defs.roots) root.add(nodes[i]);

  // paths are relative to the prefab root (the GLB's single scene node, "body")
  const byPath = new Map<string, THREE.Object3D>();
  const walk = (o: THREE.Object3D, path: string) => {
    for (const c of o.children) {
      const p = path ? `${path}/${c.name}` : c.name;
      byPath.set(p, c);
      walk(c, p);
    }
  };
  for (const top of root.children) walk(top, "");
  const rest = new Map<THREE.Object3D, { p: THREE.Vector3; q: THREE.Quaternion; s: THREE.Vector3 }>();
  for (const n of byPath.values()) rest.set(n, { p: n.position.clone(), q: n.quaternion.clone(), s: n.scale.clone() });

  // the heel offset (Position/OffsetValue -> PositionOffset) stays off: Hasu shoes bring their own height
  const position = byPath.get("Position");
  const qa = new THREE.Quaternion();
  const qb = new THREE.Quaternion();

  return {
    root,
    byPath,
    rest,
    pose(clip, t, heightM) {
      for (const [path, tr] of clip.bones) {
        const n = byPath.get(path);
        if (!n) continue;
        if (tr.pos) {
          const k = tr.pos.length / 3;
          if (k === 1) n.position.fromArray(tr.pos);
          else {
            const { i, j, w } = sampleSpan(k, t, clip.fps, clip.duration);
            n.position.set(
              tr.pos[i * 3] + (tr.pos[j * 3] - tr.pos[i * 3]) * w,
              tr.pos[i * 3 + 1] + (tr.pos[j * 3 + 1] - tr.pos[i * 3 + 1]) * w,
              tr.pos[i * 3 + 2] + (tr.pos[j * 3 + 2] - tr.pos[i * 3 + 2]) * w,
            );
          }
        }
        if (tr.rot) {
          const k = tr.rot.length / 4;
          if (k === 1) n.quaternion.fromArray(tr.rot);
          else {
            const { i, j, w } = sampleSpan(k, t, clip.fps, clip.duration);
            n.quaternion.copy(qa.fromArray(tr.rot, i * 4)).slerp(qb.fromArray(tr.rot, j * 4), w);
          }
        }
        if (tr.scale && tr.scale.length === 3) n.scale.fromArray(tr.scale);
      }
      position?.scale.setScalar(heightM);
      root.updateMatrixWorld(true);
    },
  };
}
