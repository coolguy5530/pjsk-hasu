/**
 * The two blurs of the game's UberPost, as pjsk.cleista.cc recovered them (mv-native-bloom*.js, mv-post.js):
 * - the native bloom (LegacyBloomTrack): the brightness target (what the Brightness shaders write: colour ×
 *   _Intensity × .5, MvEnvironment's brightnessScale; the gains' 2× undoes the .5) at 256 px tall with its mips, the seven levels laid out on one sheet with 7 px margins, a 7-tap
 *   separable blur over the sheet, then the levels summed back with gains 2 × intensity × scatterⁱ / (0.01 ×
 *   Σ scatterʲ) (levels 0–5 drawn, all seven in the sum)
 * - the saturation blur's soft copy of the frame (SaturationBlurTrack): a box-blur chain at 256 px tall and half that
 */
import * as THREE from "three";

const f = Math.fround;
const LEVELS = 7;

/** Post size: 256 px tall at the frame's aspect (ties to even, as the game rounds). */
export function postSize(width: number, height: number) {
  const v = f(f(width / height) * 256);
  const floor = Math.floor(v);
  const frac = v - floor;
  const w = frac < 0.5 ? floor : frac > 0.5 ? floor + 1 : floor + (floor & 1);
  return { width: Math.max(1, w), height: 256 };
}

interface Plan {
  postWidth: number;
  postHeight: number;
  atlasWidth: number;
  atlasHeight: number;
  levels: { x: number; y: number; width: number; height: number }[];
}

function bloomPlan(postWidth: number, postHeight: number): Plan {
  const atlasWidth = postWidth + 14, atlasHeight = 256 + 128 + 28;
  const gapX = f(f(f(1 / postWidth) * 7) * 2), gapY = f(f(f(1 / postHeight) * 7) * 2);
  const levels: Plan["levels"] = [];
  const right = (i: number) => f(levels[i].x + levels[i].width);
  const top = (i: number) => f(levels[i].y + levels[i].height);
  for (let i = 0; i < LEVELS; i++) {
    const pw = Math.trunc(postWidth / 2 ** i), ph = Math.trunc(postHeight / 2 ** i);
    let x = -1, y = -1;
    if (i === 1) y = f(top(0) + gapY);
    else if (i === 2) { x = f(right(1) + gapX); y = f(top(0) + gapY); }
    else if (i === 3) { x = f(right(1) + gapX); y = f(top(2) + gapY); }
    else if (i === 4) { x = f(right(2) + gapX); y = f(top(0) + gapY); }
    else if (i === 5) { x = f(right(4) + gapX); y = f(top(0) + gapY); }
    else if (i === 6) { x = f(right(4) + gapX); y = f(top(5) + gapY); }
    levels.push({ x, y, width: f(f(pw / atlasWidth) * 2), height: f(f(ph / atlasHeight) * 2) });
  }
  return { postWidth, postHeight, atlasWidth, atlasHeight, levels };
}

/** The sheet's quads: to-sheet draws each mip level into its rect; from-sheet reads the rects back full screen. */
function bloomGeometry(plan: Plan, fromSheet: boolean): THREE.BufferGeometry {
  const position = new Float32Array(32 * 3), uv = new Float32Array(32 * 2), level = new Float32Array(32 * 2);
  const index = new Uint16Array(48);
  const corners = [0, 1, 1, 1, 1, 0, 0, 0];
  for (let q = 0; q < 8; q++) {
    const rect = q ? plan.levels[q - 1] : null;
    for (let v = 0; v < 4; v++) {
      const cx = corners[v * 2], cy = corners[v * 2 + 1], i = q * 4 + v;
      const rx = rect ? f(rect.x + (cx ? rect.width : 0)) : cx * 2 - 1;
      const ry = rect ? f(rect.y + (cy ? rect.height : 0)) : cy * 2 - 1;
      position[i * 3] = fromSheet ? cx * 2 - 1 : rx;
      position[i * 3 + 1] = fromSheet ? cy * 2 - 1 : ry;
      uv[i * 2] = fromSheet && rect ? f(f(rx * 0.5) + 0.5) : cx;
      uv[i * 2 + 1] = fromSheet && rect ? f(f(ry * 0.5) + 0.5) : cy;
      level[i * 2] = q ? q - 1 : 0;
      level[i * 2 + 1] = fromSheet ? (q ? 0 : 1) : q ? 1 : 0;
    }
    // the game's index buffer: quad 0 twice, then levels 0–5 (level 6 is only in the gains' sum)
    for (let t = 0; t < 6; t++) index[q * 6 + t] = [0, 1, 2, 0, 2, 3][t] + Math.max(0, q - 1) * 4;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(position, 3));
  g.setAttribute("bloomUv", new THREE.BufferAttribute(uv, 2));
  g.setAttribute("bloomLevel", new THREE.BufferAttribute(level, 2));
  g.setIndex(new THREE.BufferAttribute(index, 1));
  return g;
}

/** Level gains: 2 × intensity × scatterⁱ / (0.01 × Σ scatterʲ). */
function bloomGains(intensity: number, scatter: number, out: Float32Array) {
  let sum = 0;
  for (let i = 0; i < LEVELS; i++) {
    out[i] = f(scatter ** i);
    sum = f(sum + f(out[i] * f(0.01)));
  }
  const inv = f(1 / sum);
  for (let i = 0; i < LEVELS; i++) out[i] = f(2 * f(f(out[i] * inv) * intensity));
  return out;
}

const FULL_VERTEX = `varying vec2 vUv;
void main() { vUv = position.xy * .5 + .5; gl_Position = vec4(position, 1.0); }`;
const SHEET_VERTEX = `attribute vec2 bloomUv; attribute vec2 bloomLevel;
varying vec2 vUv; varying float vBorder; flat varying int vLevel;
void main() { gl_Position = vec4(position, 1.0); vUv = bloomUv; vLevel = int(bloomLevel.x); vBorder = bloomLevel.y; }`;
const TO_SHEET = `uniform sampler2D source; varying vec2 vUv; varying float vBorder; flat varying int vLevel;
void main() { vec4 c = textureLod(source, vUv, float(vLevel)); c.rgb *= vBorder; gl_FragColor = c; }`;
const SHEET_BLUR = `uniform sampler2D source; uniform vec2 direction; varying vec2 vUv;
void main() {
  vec3 c = (texture2D(source, vUv + direction * .65).rgb + texture2D(source, vUv - direction * .65).rgb) * .204;
  c += (texture2D(source, vUv + direction * 2.43).rgb + texture2D(source, vUv - direction * 2.43).rgb) * .198;
  c += (texture2D(source, vUv + direction * 4.37).rgb + texture2D(source, vUv - direction * 4.37).rgb) * .098;
  gl_FragColor = vec4(c, 1.0);
}`;
const FROM_SHEET = `uniform sampler2D source; uniform float gains[7];
varying vec2 vUv; varying float vBorder; flat varying int vLevel;
void main() { gl_FragColor = vec4(texture2D(source, vUv).rgb * gains[vLevel] * (1.0 - vBorder), vBorder); }`;
const BOX_BLUR = `uniform sampler2D source; uniform vec2 texel; uniform float offset; varying vec2 vUv;
void main() {
  vec2 d = texel * offset;
  vec3 c = texture2D(source, vUv + vec2(-d.x, -d.y)).rgb + texture2D(source, vUv + vec2(d.x, -d.y)).rgb
    + texture2D(source, vUv + vec2(-d.x, d.y)).rgb + texture2D(source, vUv + vec2(d.x, d.y)).rgb;
  gl_FragColor = vec4(c * .25, 1.);
}`;

const target = (mips = false) =>
  new THREE.WebGLRenderTarget(1, 1, {
    colorSpace: THREE.NoColorSpace,
    depthBuffer: false,
    minFilter: mips ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: mips,
  });

function pass(vertexShader: string, fragmentShader: string, uniforms: Record<string, THREE.IUniform>, geometry: THREE.BufferGeometry) {
  const material = new THREE.ShaderMaterial({ vertexShader, fragmentShader, uniforms, depthTest: false, depthWrite: false, toneMapped: false, blending: THREE.NoBlending, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  const scene = new THREE.Scene();
  scene.add(mesh);
  return { material, mesh, scene };
}

export interface PostBlur {
  /** the brightness target to draw the bright pass into (post size, depth, mips) */
  bright: THREE.WebGLRenderTarget;
  resize(width: number, height: number): void;
  /** The bloom from `bright` (null when its gains are all 0). */
  bloom(renderer: THREE.WebGLRenderer, intensity: number, scatter: number): THREE.Texture | null;
  /** The saturation blur's soft copy of `source`. */
  soft(renderer: THREE.WebGLRenderer, source: THREE.Texture): THREE.Texture;
  dispose(): void;
}

export function createPostBlur(): PostBlur {
  const bright = new THREE.WebGLRenderTarget(1, 1, {
    colorSpace: THREE.NoColorSpace,
    depthBuffer: true,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: true,
  });
  const sheet = target(), across = target(), output = target();
  const handle = target(), level0 = target(), level1 = target();
  const triangle = new THREE.BufferGeometry();
  triangle.setAttribute("position", new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  const toSheet = pass(SHEET_VERTEX, TO_SHEET, { source: { value: bright.texture } }, new THREE.BufferGeometry());
  const blur = pass(FULL_VERTEX, SHEET_BLUR, { source: { value: null }, direction: { value: new THREE.Vector2() } }, triangle);
  const gains = new Float32Array(LEVELS);
  const fromSheet = pass(SHEET_VERTEX, FROM_SHEET, { source: { value: sheet.texture }, gains: { value: gains } }, new THREE.BufferGeometry());
  fromSheet.material.blending = THREE.CustomBlending;
  fromSheet.material.blendSrc = THREE.OneFactor;
  fromSheet.material.blendDst = THREE.OneMinusSrcAlphaFactor;
  const box = pass(FULL_VERTEX, BOX_BLUR, { source: { value: null }, texel: { value: new THREE.Vector2() }, offset: { value: 0 } }, triangle);
  const camera = new THREE.Camera();
  let plan: Plan | null = null;

  const draw = (renderer: THREE.WebGLRenderer, p: { scene: THREE.Scene }, to: THREE.WebGLRenderTarget) => {
    renderer.setRenderTarget(to);
    renderer.render(p.scene, camera);
  };
  const boxStep = (renderer: THREE.WebGLRenderer, from: THREE.Texture, size: THREE.WebGLRenderTarget, to: THREE.WebGLRenderTarget, offset: number) => {
    box.material.uniforms.source.value = from;
    (box.material.uniforms.texel.value as THREE.Vector2).set(1 / size.width, 1 / size.height);
    box.material.uniforms.offset.value = offset;
    draw(renderer, box, to);
  };

  return {
    bright,
    resize(width, height) {
      const s = postSize(width, height);
      if (plan && plan.postWidth === s.width) return;
      plan = bloomPlan(s.width, s.height);
      bright.setSize(s.width, s.height);
      output.setSize(s.width, s.height);
      sheet.setSize(plan.atlasWidth, plan.atlasHeight);
      across.setSize(plan.atlasWidth, plan.atlasHeight);
      handle.setSize(s.width, s.height);
      level0.setSize(s.width, s.height);
      level1.setSize(Math.max(1, s.width >> 1), Math.max(1, s.height >> 1));
      toSheet.mesh.geometry.dispose();
      fromSheet.mesh.geometry.dispose();
      toSheet.mesh.geometry = bloomGeometry(plan, false);
      fromSheet.mesh.geometry = bloomGeometry(plan, true);
    },
    bloom(renderer, intensity, scatter) {
      if (!plan) return null;
      bloomGains(intensity, scatter, gains);
      if (gains.every((g) => g === 0)) return null;
      const autoClear = renderer.autoClear;
      renderer.autoClear = false;
      draw(renderer, toSheet, sheet);
      const u = blur.material.uniforms;
      u.source.value = sheet.texture;
      (u.direction.value as THREE.Vector2).set(1 / plan.atlasWidth, 0);
      draw(renderer, blur, across);
      u.source.value = across.texture;
      (u.direction.value as THREE.Vector2).set(0, 1 / plan.atlasHeight);
      draw(renderer, blur, sheet);
      draw(renderer, fromSheet, output);
      renderer.autoClear = autoClear;
      return output.texture;
    },
    soft(renderer, source) {
      boxStep(renderer, source, handle, handle, 0);
      boxStep(renderer, handle.texture, handle, level0, 1);
      boxStep(renderer, level0.texture, level0, level1, 1);
      boxStep(renderer, level1.texture, level1, level0, 0.5);
      boxStep(renderer, level0.texture, level0, handle, 0.5);
      return handle.texture;
    },
    dispose() {
      for (const t of [bright, sheet, across, output, handle, level0, level1]) t.dispose();
      for (const p of [toSheet, blur, fromSheet, box]) {
        p.material.dispose();
        p.mesh.geometry.dispose();
      }
    },
  };
}
