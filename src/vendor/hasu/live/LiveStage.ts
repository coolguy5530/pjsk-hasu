// Hand-written shim, NOT vendored (scripts/sync_hasu.py skips it): the slice of hasu-web-reader's
// src/live/LiveStage.ts that the vendored costumePreview.ts uses (types only), implemented here by MvStage.
import type * as THREE from "three";
import type { FaceJson } from "./face";

/** A worn key's model for the costume picker's preview, outside the stage's scene. */
export interface PreviewModel {
  model: THREE.Object3D;
  face: FaceJson | null;
  copyFaceBones: (() => void) | null;
  faceCostume: string;
  /** Drawn meshes with the exported glTF materials they take their cut-out from (none for outlines: solid). */
  cutouts: { mesh: THREE.Mesh; src: THREE.Material[]; array: boolean }[];
  /** Release what only the preview uses. */
  free: () => void;
  /** The game's SubBoneController for the story motions it plays. */
  subBones: (() => void) | null;
}

export interface LiveStage {
  /** Lend the renderer (canvas and all) to the preview until release(); the stage stops drawing meanwhile. */
  lendRenderer(container: HTMLElement): { renderer: THREE.WebGLRenderer; release: () => void };
  previewModel(key: string): Promise<PreviewModel | null>;
  /** Phones: keep only the shown model. */
  readonly lowMemory: boolean;
}

/** A touch screen (phone or tablet). */
export const isTouch = () => typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;
