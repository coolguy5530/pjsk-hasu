/**
 * PJSK face curves (BS_* blendshape weights) -> the Hasu face's own controller (FaceRig: an expression
 * slot crossfade, six lip-sync weights and a blink), so the Hasu face only ever shows the game's own
 * expression clips.
 *
 * Nothing in either game maps one onto the other, so this mapping is ours (CLAUDE.md, "Faces"):
 * - lip sync: mouth_a/i/u/e/o (+ the *2 variants) -> A/I/U/E/O, Close = what's left;
 * - blink: eye_close;
 * - expression: the strongest PJSK cue picks a Hasu slot by its key (expression_laugh-close for ^^ eyes,
 *   wink-l/-r, laugh-trouble / painful for sad brows, motivation for kime, laugh / smile for smiles),
 *   crossfaded over EXPRESSION_FADE;
 * - gaze: look_left/right/up/down -> the body eye bones (FaceBonesCopier copies them onto the face rig).
 */
import * as THREE from "three";
import type { FaceRig, Mouth } from "../vendor/hasu/live/face";
import type { FaceClip } from "./format";
import type { HasuPerformer } from "./hasuPerformer";
import { sampleSpan } from "./schedule";

const EXPRESSION_FADE = 0.15;
/** eye rotation at look_* = 100 (degrees) */
const LOOK_YAW = 12;
const LOOK_PITCH = 8;

type Cue = "normal" | "laughClose" | "winkL" | "winkR" | "trouble" | "painful" | "motivation" | "laugh" | "smile";
/** Hasu expression keys per cue, first match wins (the keys vary a little by character: Kaho's "laught"). */
const KEYS: Record<Cue, string[]> = {
  normal: ["expression_normal"],
  laughClose: ["expression_laugh-close", "expression_smile-close"],
  winkL: ["expression_wink-l"],
  winkR: ["expression_wink-r"],
  trouble: ["expression_laugh-trouble"],
  painful: ["expression_painful"],
  motivation: ["expression_motivation", "expression_cool"],
  laugh: ["expression_laugh", "expression_laught", "expression_happy"],
  smile: ["expression_smile"],
};

function cueOf(w: (s: string) => number): Cue {
  if (w("BS_eye.eye_wink_L") >= 0.5) return "winkL";
  if (w("BS_eye.eye_wink_R") >= 0.5) return "winkR";
  if (w("BS_eye.eye_happy") >= 0.5) return "laughClose";
  const smile = Math.max(w("BS_mouth.mouth_happy"), w("BS_eyeblow.eyeblow_smile"), w("BS_eyeblow.eyeblow_happy"));
  if (w("BS_eyeblow.eyeblow_sad") >= 0.4) return smile >= 0.3 ? "trouble" : "painful";
  if (Math.max(w("BS_eyeblow.eyeblow_kime"), w("BS_mouth.mouth_kime")) >= 0.6) return "motivation";
  if (smile >= 0.5) return "laugh";
  if (smile >= 0.25) return "smile";
  return "normal";
}

/** A face clip's BS_* weights at clip time t, 0–1 (the clip's 0–100 over 100), into `out` (cleared first). */
export function sampleFaceShapes(clip: FaceClip | null, t: number, out: Map<string, number>): Map<string, number> {
  out.clear();
  if (!clip) return out;
  for (const [name, v] of clip.shapes) {
    if (v.length === 1) out.set(name, v[0] / 100);
    else {
      const { i, j, w } = sampleSpan(v.length, t, clip.fps, clip.duration);
      out.set(name, (v[i] + (v[j] - v[i]) * w) / 100);
    }
  }
  return out;
}

export class FaceDriver {
  private slots = new Map<Cue, number>();
  private next = 0;
  private last = 0;
  private since = -Infinity;
  private lastT = -Infinity;
  private shapes = new Map<string, number>();
  private qa = new THREE.Quaternion();
  private qb = new THREE.Quaternion();
  private euler = new THREE.Euler();

  constructor(private performer: HasuPerformer) {
    const exprs = performer.face?.face.expressions ?? [];
    for (const [cue, keys] of Object.entries(KEYS) as [Cue, string[]][]) {
      for (const k of keys) {
        const e = exprs.find((x) => x.enable && x.key === k);
        if (e) {
          this.slots.set(cue, e.index);
          break;
        }
      }
    }
  }

  /** Apply the face clip at clip time t (song time `songT` for the crossfade clock). */
  update(clip: FaceClip | null, t: number, songT: number) {
    const face: FaceRig | null = this.performer.face;
    sampleFaceShapes(clip, t, this.shapes);
    const w = (s: string) => Math.min(1, Math.max(0, this.shapes.get(s) ?? 0));

    // a jump back (seek) or a long gap restarts the crossfade state
    if (songT < this.lastT || songT - this.lastT > 1) this.since = -Infinity;
    this.lastT = songT;
    const slot = this.slots.get(cueOf(w)) ?? this.slots.get("normal") ?? 0;
    if (slot !== this.next) {
      this.last = this.since === -Infinity ? slot : this.next;
      this.next = slot;
      this.since = songT;
    }
    const fade = this.since === -Infinity ? 1 : Math.min(1, (songT - this.since) / EXPRESSION_FADE);

    const v = (base: string) => w(`BS_mouth.mouth_${base}`) + w(`BS_mouth.mouth_${base}2`);
    const mouth: Mouth = [v("a"), v("i"), v("u"), v("e"), v("o"), 0];
    const sum = mouth[0] + mouth[1] + mouth[2] + mouth[3] + mouth[4];
    if (sum > 1) for (let k = 0; k < 5; k++) mouth[k] /= sum;
    mouth[5] = Math.max(0, 1 - Math.min(1, sum));
    face?.apply({ next: this.next, last: this.last, w: fade }, mouth, w("BS_eye.eye_close"));

    // gaze: the eyes turn about the head's up (yaw, + = her left, +x) and right (pitch, + = down) axes as they
    // were at rest, i.e. the rotation in model space carried into the eye's parent frame
    const yaw = (w("BS_look.look_left") - w("BS_look.look_right")) * LOOK_YAW;
    const pitch = (w("BS_look.look_down") - w("BS_look.look_up")) * LOOK_PITCH;
    this.euler.set(THREE.MathUtils.degToRad(pitch), THREE.MathUtils.degToRad(yaw), 0, "YXZ");
    this.qa.setFromEuler(this.euler);
    for (const e of this.performer.eyes) {
      this.qb.copy(e.frame).invert().multiply(this.qa).multiply(e.frame);
      e.bone.quaternion.copy(this.qb).multiply(e.rest);
    }
  }
}
