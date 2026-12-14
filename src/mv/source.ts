/**
 * Where the MV data comes from. Phase 1: Cleista's exports on assets.cleista.cc (CORS *), the same files
 * uma.cleista.cc plays, and the song audio and jackets from Cleista's copy of the game's asset files.
 * Phase 3 adds a BucketSource for our own exports (CLAUDE.md, "MV data").
 */
import type {
  BodyClip, CameraClip, CameraJson, CharacterContent, FaceClip, MotionJson, MvIndex, MvSong, MvTimeline,
} from "./format";

export interface MvSource {
  readonly name: string;
  /** called with each chunk's size as MV files download (the loading panel's byte count) */
  onBytes: ((bytes: number) => void) | null;
  index(): Promise<MvIndex>;
  timeline(song: MvSong): Promise<MvTimeline>;
  characterContent(song: MvSong): Promise<CharacterContent>;
  bodyClip(song: MvSong, timeline: MvTimeline, clip: string): Promise<BodyClip>;
  faceClip(song: MvSong, timeline: MvTimeline, clip: string): Promise<FaceClip>;
  cameraClip(song: MvSong, timeline: MvTimeline, clip: string): Promise<CameraClip>;
  /** Base URL of a PJSK reference body (holds model.glb and model.json) for an authored body path. */
  referenceBodyUrl(bodyUrl: string): string;
  /** folder holding the MV's stage.json / stage.glb (stage/MvEnvironment.ts) */
  stageBase(song: MvSong): string;
  /** folder holding the MV's music-items/items.json (stage/MusicItems.ts) */
  itemsBase(song: MvSong): string;
  /** folder holding the MV's effects.json / effects.glb (stage/MvEffects.ts) */
  effectsBase(song: MvSong): string;
  /** folder holding the MV's camera-render.json (the camera rigs: stage/subCamera.ts) */
  cameraBase(song: MvSong): string;
  audioUrl(vocalAb: string): string;
  jacketUrl(song: MvSong): string;
}

const CLEISTA = "https://assets.cleista.cc/stage3d/";
/**
 * Cleista's copy of the game's JP asset files (the same mp3/webp as storage.sekai.best, which answers 403 to
 * pages on other sites: it checks the Referer).
 */
const CLEISTA_ASSETS = "https://assets.cleista.cc/jp/";

/** frames of [x, y, z(, w)] -> one flat array */
function flatten(frames: number[][] | undefined, width: number): Float32Array | undefined {
  if (!frames?.length) return undefined;
  const out = new Float32Array(frames.length * width);
  frames.forEach((f, i) => out.set(f.slice(0, width), i * width));
  return out;
}

/** fetch + JSON.parse, reporting each chunk to `onBytes` */
async function json<T>(url: string, onBytes?: ((n: number) => void) | null, signal?: AbortSignal): Promise<T> {
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  if (!onBytes || !r.body) return (await r.json()) as T;
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    onBytes(value.length);
  }
  const all = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  return JSON.parse(new TextDecoder().decode(all)) as T;
}

export class CleistaSource implements MvSource {
  readonly name = "cleista";
  onBytes: ((bytes: number) => void) | null = null;
  private cache = new Map<string, Promise<unknown>>();

  private once<T>(key: string, load: () => Promise<T>): Promise<T> {
    let p = this.cache.get(key) as Promise<T> | undefined;
    if (!p) {
      p = load();
      p.catch(() => this.cache.delete(key)); // retry next time
      this.cache.set(key, p);
    }
    return p;
  }

  private clipUrl(song: MvSong, timeline: MvTimeline, clip: string): string {
    const file = timeline.clips[clip]?.file ?? `clips/${clip}.json`;
    return `${CLEISTA}mv/${song.dir}/${file}`;
  }

  index() {
    return this.once("index", () => json<MvIndex>(`${CLEISTA}mv/index.json`));
  }

  timeline(song: MvSong) {
    return this.once(`tl:${song.dir}`, () => json<MvTimeline>(`${CLEISTA}mv/${song.dir}/timeline.json`));
  }

  characterContent(song: MvSong) {
    return this.once(`cc:${song.dir}`, () => json<CharacterContent>(`${CLEISTA}mv/${song.dir}/character-content.json`));
  }

  bodyClip(song: MvSong, timeline: MvTimeline, clip: string) {
    return this.once(`body:${song.dir}:${clip}`, async () => {
      const m = await json<MotionJson>(this.clipUrl(song, timeline, clip), this.onBytes);
      const c = m.clips[clip] ?? Object.values(m.clips)[0];
      const bones: BodyClip["bones"] = new Map();
      for (const [path, tr] of Object.entries(c.bones ?? {})) {
        bones.set(path, { pos: flatten(tr.pos, 3), rot: flatten(tr.rot, 4), scale: flatten(tr.scale, 3) });
      }
      return { duration: c.duration, fps: m.fps || 30, bones };
    });
  }

  faceClip(song: MvSong, timeline: MvTimeline, clip: string) {
    return this.once(`face:${song.dir}:${clip}`, async () => {
      const m = await json<MotionJson>(this.clipUrl(song, timeline, clip), this.onBytes);
      const c = m.clips[clip] ?? Object.values(m.clips)[0];
      const shapes: FaceClip["shapes"] = new Map();
      for (const [name, v] of Object.entries(c.shapes ?? {})) shapes.set(name, Float32Array.from(v));
      return { duration: c.duration, fps: m.fps || 30, shapes };
    });
  }

  cameraClip(song: MvSong, timeline: MvTimeline, clip: string) {
    return this.once(`cam:${song.dir}:${clip}`, async () => {
      const c = await json<CameraJson>(this.clipUrl(song, timeline, clip), this.onBytes);
      return {
        duration: c.duration,
        fps: c.fps || 30,
        pos: flatten(c.tracks.pos, 3) ?? null,
        quat: flatten(c.tracks.quat, 4) ?? null,
        fovDeg: c.tracks.fovDeg ? Float32Array.from(c.tracks.fovDeg) : null,
        focusM: c.tracks.focusM ? Float32Array.from(c.tracks.focusM) : null,
      };
    });
  }

  referenceBodyUrl(bodyUrl: string): string {
    // "/export-3d/parts/body/01/0001/ladies_m" -> <cleista>/parts/body/01/0001/ladies_m
    return CLEISTA + bodyUrl.replace(/^\/(pjsk-)?export-3d\//, "");
  }

  stageBase(song: MvSong): string {
    return `${CLEISTA}mv/${song.dir}/stage`;
  }

  itemsBase(song: MvSong): string {
    return `${CLEISTA}mv/${song.dir}/music-items`;
  }

  effectsBase(song: MvSong): string {
    return `${CLEISTA}mv/${song.dir}/effects`;
  }

  cameraBase(song: MvSong): string {
    return `${CLEISTA}mv/${song.dir}`;
  }

  audioUrl(vocalAb: string): string {
    return `${CLEISTA_ASSETS}music/long/${vocalAb}/${vocalAb}.mp3`;
  }

  jacketUrl(song: MvSong): string {
    const id = String(song.musicId).padStart(3, "0");
    return `${CLEISTA_ASSETS}music/jacket/jacket_s_${id}/jacket_s_${id}.webp`;
  }
}
