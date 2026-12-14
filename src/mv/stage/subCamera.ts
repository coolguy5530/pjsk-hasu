/**
 * The MV's sub camera (mv/<dir>/camera-render.json, `pjsk-camera-render/1`: Cleista's export of the camera
 * timeline's rigs). The game renders it into a texture the stage's sub-camera monitors (imageType 1) show: in
 * Killer it films the effects set up 50 m off stage (the equaliser, hearts and chat bubbles) for the main monitor.
 *
 * The rig: SubCamera / subCam / subCam/Camera, posed by its schedule's channels (Unity local position, Euler degrees
 * in the channel's rotation order, field of view, enabled), turned into glTF axes like every other camera
 * (position (−x, y, z), rotation (x, −y, −z, w), then 180° about Y since a Unity camera looks along +z), as
 * pjsk.cleista.cc's mv-camera-rig.js does. The vertical field of view is the camera's `field of view`.
 */
import * as THREE from "three";

interface Channel {
  path: string;
  property: string;
  component?: number;
  times: number[];
  values: number[];
  interpolation?: string;
  rotationOrder?: number;
}

interface Schedule {
  start: number;
  duration: number;
  clipIn?: number;
  timeScale?: number;
  preExtrapolation?: number;
  postExtrapolation?: number;
  channels: Channel[];
}

interface RigNode {
  path: string;
  position: number[];
  quaternion: number[];
  scale: number[];
  active?: boolean;
}

interface CameraRenderJson {
  format: "pjsk-camera-render/1";
  rigs: { id: string; nodes: RigNode[]; cameraPath?: string; projectionDefaults?: Record<string, unknown>; schedules: Schedule[] }[];
}

export interface SubCamera {
  camera: THREE.PerspectiveCamera;
  /** Pose the camera for song time t; false while the sub camera is off. */
  update(t: number): boolean;
}

/** Unity RotationOrder -> three's Euler order with the same rotation (Unity's default 4 = ZXY applies Z, X, Y). */
const ORDER: THREE.EulerOrder[] = ["ZYX", "YZX", "XZY", "ZXY", "YXZ", "XYZ"];

function sample(c: Channel, time: number): number {
  const { times, values } = c;
  if (!times.length) return values[0] ?? 0;
  let i = 0;
  while (i + 1 < times.length && times[i + 1] <= time) i++;
  if (c.interpolation === "linear" && i + 1 < times.length && time > times[i]) {
    const k = (time - times[i]) / (times[i + 1] - times[i]);
    return values[i] + (values[i + 1] - values[i]) * k;
  }
  return values[i];
}

export async function loadSubCamera(mvBase: string, aspect: number, signal?: AbortSignal): Promise<SubCamera | null> {
  const r = await fetch(`${mvBase}/camera-render.json`, { signal });
  if (!r.ok) return null;
  const data = (await r.json()) as CameraRenderJson;
  const rig = data.format === "pjsk-camera-render/1" ? data.rigs.find((x) => x.id === "sub") : undefined;
  if (!rig) return null;
  const proj = rig.projectionDefaults ?? {};
  const camera = new THREE.PerspectiveCamera(Number(proj["field of view"] ?? 30), aspect, Number(proj["near clip plane"] ?? 0.01), Number(proj["far clip plane"] ?? 1000));
  const cameraPath = rig.cameraPath ?? "subCam/Camera";
  const chain = (() => {
    const out: RigNode[] = [];
    for (let p: string | null = cameraPath; p !== null; p = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : p === "" ? null : "") {
      const n = rig.nodes.find((x) => x.path === p);
      if (n) out.unshift(n);
    }
    return out;
  })();
  const Y180 = new THREE.Quaternion(0, 1, 0, 0);
  const m = new THREE.Matrix4();
  const local = new THREE.Matrix4();
  const p = new THREE.Vector3();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3();
  const euler = new THREE.Euler();

  return {
    camera,
    update(t) {
      const sch = rig.schedules.find((x) => t >= x.start && t <= x.start + x.duration) ?? rig.schedules[0];
      if (!sch) return false;
      const ct = (Math.min(Math.max(t, sch.start), sch.start + sch.duration) - sch.start) * (sch.timeScale ?? 1) + (sch.clipIn ?? 0);
      const value = (path: string, property: string, component = 0) => {
        const c = sch.channels.find((x) => x.path === path && x.property === property && (x.component ?? 0) === component);
        return c ? sample(c, ct) : undefined;
      };
      m.identity();
      let active = true;
      for (const n of chain) {
        const pos = [0, 1, 2].map((k) => value(n.path, "localPosition", k) ?? n.position[k]);
        const deg = [0, 1, 2].map((k) => value(n.path, "localEulerDeg", k));
        if (deg.every((v) => v !== undefined)) {
          const order = sch.channels.find((x) => x.path === n.path && x.property === "localEulerDeg")?.rotationOrder ?? 4;
          euler.set(...(deg.map((v) => THREE.MathUtils.degToRad(v!)) as [number, number, number]), ORDER[order] ?? "YXZ");
          q.setFromEuler(euler);
        } else q.fromArray(n.quaternion);
        // Unity -> glTF axes
        p.set(-pos[0], pos[1], pos[2]);
        q.set(q.x, -q.y, -q.z, q.w);
        s.fromArray(n.scale);
        m.multiply(local.compose(p, q, s));
        if ((value(n.path, "m_IsActive") ?? (n.active === false ? 0 : 1)) < 0.5) active = false;
      }
      if ((value(cameraPath, "m_Enabled") ?? 1) < 0.5) active = false;
      m.decompose(camera.position, camera.quaternion, s);
      camera.quaternion.multiply(Y180);
      const fov = value(cameraPath, "field of view");
      if (fov !== undefined && fov !== camera.fov) {
        camera.fov = fov;
        camera.updateProjectionMatrix();
      }
      camera.updateMatrixWorld(true);
      return active;
    },
  };
}
