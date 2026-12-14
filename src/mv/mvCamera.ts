/**
 * The MV's own camera (the timeline's main camera clip), sampled like pjsk.cleista.cc's player
 * (mv-schedule.js sampleCamera, mv-camera-drive.js): between two frames that are a cut apart (a jump
 * of more than 0.5 m, 20° or 5° of fov) the camera holds the earlier frame instead of sweeping across.
 * The clip's camera looks along its local +Z (Unity); a three.js camera looks along -Z, hence the Y 180°.
 *
 * Not yet: the game's CameraAdjustment (raising the shots for taller dancers), which Cleista applies.
 */
import * as THREE from "three";
import type { CameraClip, ScheduleEntry } from "./format";
import { activeEntry, clipTimeOf, sampleSpan } from "./schedule";

const Q_Y180 = new THREE.Quaternion(0, 1, 0, 0);
const CUT = { position: 0.5, rotationDeg: 20, fovDeg: 5 };
const qa = new THREE.Quaternion();
const qb = new THREE.Quaternion();

function isCut(c: CameraClip, i: number, j: number): boolean {
  const at = (arr: Float32Array | null, w: number, k: number) => (arr ? Math.min(k, arr.length / w - 1) * w : 0);
  if (c.pos) {
    const a = at(c.pos, 3, i), b = at(c.pos, 3, j);
    if (Math.hypot(c.pos[b] - c.pos[a], c.pos[b + 1] - c.pos[a + 1], c.pos[b + 2] - c.pos[a + 2]) > CUT.position) return true;
  }
  if (c.quat) {
    qa.fromArray(c.quat, at(c.quat, 4, i));
    qb.fromArray(c.quat, at(c.quat, 4, j));
    if ((qa.angleTo(qb) * 180) / Math.PI > CUT.rotationDeg) return true;
  }
  if (c.fovDeg) {
    const n = c.fovDeg.length;
    if (Math.abs(c.fovDeg[Math.min(j, n - 1)] - c.fovDeg[Math.min(i, n - 1)]) > CUT.fovDeg) return true;
  }
  return false;
}

/**
 * Pose `camera` from the main camera schedule at song time t, its focus distance (m, for the depth of field) in
 * `camera.userData.focusM`. Returns false if there's no camera clip.
 */
export function sampleMvCamera(
  camera: THREE.PerspectiveCamera, sched: ScheduleEntry[], clips: Map<string, CameraClip>, t: number,
): boolean {
  const entry = activeEntry(sched, t);
  const clip = entry ? clips.get(entry.clip) : undefined;
  if (!entry || !clip) {
    delete camera.userData.focusM;
    return false;
  }
  const ct = clipTimeOf(entry, clip.duration, t);
  const n = Math.max((clip.pos?.length ?? 0) / 3, (clip.quat?.length ?? 0) / 4, clip.fovDeg?.length ?? 0);
  let { i, j, w } = sampleSpan(n, ct, clip.fps, clip.duration);
  // a frame time exactly on j belongs to j (cameraSpan)
  if (j !== i && ct >= j / clip.fps) {
    i = j;
    j = Math.min(i + 1, n - 1);
    w = 0;
  }
  if (isCut(clip, i, j)) w = 0;
  if (clip.pos) {
    const a = Math.min(i, clip.pos.length / 3 - 1) * 3, b = Math.min(j, clip.pos.length / 3 - 1) * 3;
    camera.position.set(
      clip.pos[a] + (clip.pos[b] - clip.pos[a]) * w,
      clip.pos[a + 1] + (clip.pos[b + 1] - clip.pos[a + 1]) * w,
      clip.pos[a + 2] + (clip.pos[b + 2] - clip.pos[a + 2]) * w,
    );
  }
  if (clip.quat) {
    const a = Math.min(i, clip.quat.length / 4 - 1) * 4, b = Math.min(j, clip.quat.length / 4 - 1) * 4;
    camera.quaternion.copy(qa.fromArray(clip.quat, a)).slerp(qb.fromArray(clip.quat, b), w).multiply(Q_Y180);
  }
  if (clip.focusM) {
    const k = clip.focusM.length;
    const fa = clip.focusM[Math.min(i, k - 1)], fb = clip.focusM[Math.min(j, k - 1)];
    camera.userData.focusM = fa + (fb - fa) * w;
  } else camera.userData.focusM = 10; // Cleista's default
  if (clip.fovDeg) {
    const k = clip.fovDeg.length;
    const fa = clip.fovDeg[Math.min(i, k - 1)], fb = clip.fovDeg[Math.min(j, k - 1)];
    const fov = fa + (fb - fa) * w;
    if (Math.abs(camera.fov - fov) > 1e-3) {
      camera.fov = fov;
      camera.updateProjectionMatrix();
    }
  }
  return true;
}
