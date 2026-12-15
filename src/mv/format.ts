/**
 * The PJSK 3D MV data this site plays, in the formats of Cleista's exports (assets.cleista.cc/stage3d/,
 * the data behind pjsk.cleista.cc and uma.cleista.cc). Phase 3 replaces the source with our own exporter
 * writing the same shapes (see CLAUDE.md, "MV data").
 *
 * Space: everything is already in glTF axes (Unity x negated: pos (-x, y, z), quat (x, -y, -z, w)).
 */

/** mv/index.json */
export interface MvIndex {
  format: "pjsk-3d-mv-index/1";
  songs: MvSong[];
}

export interface MvSong {
  musicId: number;
  /** folder under mv/ ("0002") */
  dir: string;
  title: string;
  titleEn?: string;
  /** seconds of filler before the song starts in the audio file */
  fillerSec: number;
  duration: number;
  dancers: MvDancer[];
  /** default vocal assetbundle name ("0002_01") */
  vocal: string;
  vocals: { type: string; ab: string }[];
  bpm?: number;
}

export interface MvDancer {
  /** 1-based dance position (masterdata musicVideoCharacters.dancePriority) */
  position: number;
  characterId: number;
  unit: string;
  gender: "female" | "male";
  /** clip variants the timeline has for this position ("default", or "female"/"male") */
  variants: string[];
  heightM: number;
}

/** One clip placement on a timeline track (Unity TimelineClip). */
export interface ScheduleEntry {
  clip: string;
  start: number;
  duration: number;
  clipIn: number;
  timeScale: number;
  /** 1 = hold the edge frame outside the clip */
  preExtrapolation: number;
  postExtrapolation: number;
  trackId?: string;
  /** how long the clip holds its edge frame outside itself (null / absent: for as long as nothing else plays) */
  preExtrapolationTime?: number | null;
  postExtrapolationTime?: number | null;
  sourceDuration?: number;
  sourceLoop?: boolean;
}

/** mv/<dir>/timeline.json */
export interface MvTimeline {
  format: "pjsk-3d-mv/1";
  musicId: number;
  fps: number;
  duration: number;
  timing: { fillerSec: number };
  positions: {
    position: number;
    characterId: number;
    unit: string;
    /** schedules per variant ("default" / "female" / "male") */
    body: Record<string, ScheduleEntry[]>;
    face: Record<string, ScheduleEntry[]>;
  }[];
  camera: { main: ScheduleEntry[] };
  clips: Record<string, { file: string; kind: string; duration: number; frames: number; bytes: number }>;
}

/** mv/<dir>/clips/motion_*.json and face_*.json (`pjsk-3d-motion/1`) */
export interface MotionJson {
  format: "pjsk-3d-motion/1";
  fps: number;
  clips: Record<
    string,
    {
      duration: number;
      /** body clips: local transforms by Unity bone path; one frame = constant */
      bones?: Record<string, { pos?: number[][]; rot?: number[][]; scale?: number[][] }>;
      /** face clips: blendshape weights 0-100 by name (BS_mouth.mouth_a, …) */
      shapes?: Record<string, number[]>;
    }
  >;
}

/** mv/<dir>/clips/main_camera_*.json (`pjsk-3d-camera/1`) */
export interface CameraJson {
  format: "pjsk-3d-camera/1";
  fps: number;
  duration: number;
  /** pos/quat in glTF axes for a camera looking along local +Z (three.js cameras need a local Y 180°) */
  tracks: { pos?: number[][]; quat?: number[][]; fovDeg?: number[]; focusM?: number[] };
}

/** mv/<dir>/character-content.json, the parts we read */
export interface CharacterContent {
  roster: {
    /** the performer's index in the MV data (Character<n> or Character<n>_insert binding order) */
    sourceIndex: number;
    binding: string;
    /** an insert: an extra copy of a dancer for some shots (a second Ichika at the drums), with clips of its own */
    isInsert?: boolean;
    position: number | null;
    characterId: number;
    gender: string;
    /** the parts the MV dresses her in ("/export-3d/parts/body/22/9003/ladies_s", "/export-3d/parts/face/22/9003") */
    authoredAssembly?: { bodyUrl?: string; faceUrl?: string; accessoryUrls?: string[]; recolorUrls?: string[] };
    sourceInfo?: { isHeelOffset?: number; defaultHeelOffset?: number };
    /** inserts: their schedules (mains' are in the timeline) */
    body?: Record<string, ScheduleEntry[]>;
    face?: Record<string, ScheduleEntry[]>;
  }[];
  /** the clips the inserts use (character-clips/…) */
  clips?: Record<string, { file: string; kind: string; duration: number; bytes?: number }>;
  /**
   * CharacterOverrideTrack per performer (formationId = roster index): while one of its clips plays, that
   * performer is on stage, at the clip's characterPosition (Unity metres from where she was authored); a performer
   * whose track has clips is off stage between them (an insert swapping in for her); one with none is on throughout
   */
  tracks?: {
    class: string; formationId: number; isInsert?: boolean; muted?: boolean;
    clips: { start: number; duration: number; characterPosition?: { x: number; y: number; z: number } }[];
  }[];
}

/** A body clip decoded to typed arrays once (the JSON is ~8 MB of nested arrays). */
export interface BodyClip {
  duration: number;
  fps: number;
  /** per bone path: frames of [x,y,z] / [x,y,z,w] (length 1 = constant) */
  bones: Map<string, { pos?: Float32Array; rot?: Float32Array; scale?: Float32Array }>;
}

export interface FaceClip {
  duration: number;
  fps: number;
  shapes: Map<string, Float32Array>;
}

export interface CameraClip {
  duration: number;
  fps: number;
  pos: Float32Array | null;
  quat: Float32Array | null;
  fovDeg: Float32Array | null;
  /** focus distance (m), the depth of field's */
  focusM: Float32Array | null;
}
