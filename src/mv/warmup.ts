/**
 * Get a model onto the GPU before it's drawn, so playback doesn't stop for it: three compiles a material's
 * program and uploads its textures the first time something using them is drawn, a freeze of up to a few
 * hundred ms per costume or stage. As pjsk.cleista.cc's player does (mv-gpu-warmup.js, mv-upload-ahead.js):
 * the programs are compiled up front (three's compileAsync, which links in parallel where the browser has
 * KHR_parallel_shader_compile and only polls), then the textures are uploaded a few per frame within a time
 * budget, so the page keeps drawing meanwhile.
 */
import type * as THREE from "three";

/** ms of texture uploads per frame while loading (the page shows the loading panel then) */
export const UPLOAD_BUDGET_MS = 24;

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

/** Every texture a model's materials use: their own texture properties and their uniforms'. */
export function modelTextures(root: THREE.Object3D): THREE.Texture[] {
  const out = new Set<THREE.Texture>();
  root.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    for (const mat of Array.isArray(m) ? m : m ? [m] : []) {
      for (const v of Object.values(mat)) if ((v as THREE.Texture)?.isTexture) out.add(v as THREE.Texture);
      const uniforms = (mat as THREE.ShaderMaterial).uniforms;
      if (uniforms) {
        for (const u of Object.values(uniforms)) {
          const v = u?.value;
          if ((v as THREE.Texture)?.isTexture) out.add(v as THREE.Texture);
          else if (Array.isArray(v)) for (const x of v) if ((x as THREE.Texture)?.isTexture) out.add(x as THREE.Texture);
        }
      }
    }
  });
  return [...out];
}

export interface WarmProgress {
  /** shader programs compiled (0 / 1 as a phase: compileAsync doesn't count them) */
  compiled: boolean;
  texturesDone: number;
  texturesTotal: number;
}

/**
 * Compile `root`'s programs (lit by `targetScene`'s lights when it's a model not yet in the scene) and upload
 * its textures. `stop()` true abandons it (a newer load, or Skip).
 */
export async function warmUp(
  renderer: THREE.WebGLRenderer,
  root: THREE.Object3D,
  camera: THREE.Camera,
  targetScene: THREE.Scene | null,
  { onProgress, stop }: { onProgress?: (p: WarmProgress) => void; stop?: () => boolean } = {},
): Promise<void> {
  const textures = modelTextures(root);
  const progress: WarmProgress = { compiled: false, texturesDone: 0, texturesTotal: textures.length };
  onProgress?.(progress);
  try {
    await renderer.compileAsync(root, camera, targetScene);
  } catch (e) {
    console.warn("[mv] warm-up compile:", e);
  }
  progress.compiled = true;
  onProgress?.(progress);
  let spent = 0;
  for (const tex of textures) {
    if (stop?.() || renderer.getContext().isContextLost()) return;
    const start = performance.now();
    try {
      renderer.initTexture(tex);
    } catch {
      /* drawn on first use instead */
    }
    progress.texturesDone++;
    spent += performance.now() - start;
    if (spent > UPLOAD_BUDGET_MS) {
      spent = 0;
      onProgress?.(progress);
      await nextFrame();
    }
  }
  onProgress?.(progress);
}
