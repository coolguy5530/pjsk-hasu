/**
 * The MV's post effects (stage/post.json, `pjsk-mv-post/1`: Cleista's per-frame samples of the timeline's
 * PostEffect tracks), the parts that colour the frame:
 * - MeshFlareParaTrack: up to three soft textured glows, each a camera-facing quad either at a world spot (ZTest on)
 *   or at a screen spot (0.1 m past the near plane, drawn over everything), blended by the track's mode (Killer's
 *   pink glow over the stage is one, additive)
 * - SekaiDofTrack: depth of field around the MV camera's focus distance (its clip's focusM), a 12-tap disc whose size
 *   follows the thin-lens circle of confusion (focalLength mm, aperture); Cleista's depth-based compatibility pass, not
 *   the game's packed CoC route
 * - LegacyBloomTrack (postBlur.ts), SaturationBlurTrack
 * - the native UberPost grade, in its order: ChromaticAberrationTrack (per-channel offsets and a radial scale) and
 *   ScreenDistortionTrack (sine waves or a scrolling noise texture) on the source lookup, bloom, LightOverlayTrack (an
 *   overlay blend with a gradient from darkColor at darkPosition to brightColor at brightPosition; .5 is neutral),
 *   IncidentLightTrack (an added or multiplied colour fading out from a screen spot), the saturation blur,
 *   SaturationTrack, SolarizationTrack, LutTrack (gamma-space LUTs, front and back with their weights)
 * - the finish: DirectionalBlurTrack (directional or radial), FadeOutTrack's fadeOutBeforeProp, VignetteTrack
 * - after the camera decoration: FadeOutTrack's fadeOut (added) and fadeOutLerp (towards white or black); .5 is neutral
 * The formulas are the game's as pjsk.cleista.cc recovered them (mv-post-shaders.js, mv-post-extra-shaders.js,
 * mv-post-math.js, mesh-flare-math.js); everything is gamma space, like the rest of the stage.
 */
import * as THREE from "three";
import { stageLight } from "./MvEnvironment";
import { createPostBlur } from "./postBlur";
import type { HeightFog } from "./heightFog";
import type { LensFlares } from "./lensFlares";

interface PostTrack {
  class: string;
  property: string;
  meshFlareOrder?: number | null;
  selectionPolicy?: string;
  interpolation?: string;
  muted?: boolean;
  /** DirectionalBlurTrack: 0 directional, 1 radial (track-level) */
  paramType?: number;
  values: unknown[];
  weights?: number[];
}

interface LutEntry {
  textureId: string;
  isWholeLut: boolean;
  lutPosition: number[];
  nonLutPosition: number[];
  weight: number;
}

interface PostJson {
  format: "pjsk-mv-post/1";
  fps: number;
  tracks: PostTrack[];
  luts?: { id: string; width: number; height: number; depth: number; raw: string }[];
  meshFlareTextures?: { id: string; order: number; uri: string }[];
  /** ScreenDistortionTrack noise textures (wrapU / wrapV: 0 repeat, 1 clamp, 2 mirror; filterMode 0 point) */
  distortionTextures?: { id: string; uri: string; wrapU?: number; wrapV?: number; filterMode?: number }[];
  postEffectInfo?: { enableMeshFlarePara?: number; SaturationBlurType?: number };
  /** when the camera decoration takes the post effects (EnablePostEffectToCameraDecoration clips) */
  cameraDecorationBoundary?: { schedules?: { start: number; duration: number; muted?: boolean; enabled?: boolean; value?: boolean }[] };
}

type Flare = Partial<{
  meshFlareParaBlendMode: number;
  meshFlareParaColor: number[];
  meshFlareParaPosition: number[];
  meshFlareParaRadius: number[];
  meshFlareParaTheta: number;
  meshFlareParaTiling: number[];
  meshFlareParaZTest: number;
}>;

export interface MvPost {
  /**
   * Draw `scene` through the post effects for song time t (`glowing`: the roots whose stage / effect shaders write
   * the brightness target, the bloom's source: the stage, the effects). The depth of field focuses at
   * `camera.userData.focusM` (the MV camera's; none without it).
   */
  render(
    renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera, t: number, glowing: THREE.Object3D[],
    decoration: THREE.Object3D | null, fog?: HeightFog | null, lens?: LensFlares | null,
  ): void;
  dispose(): void;
}

// mesh-flare-math.js (the game's MeshFlarePara placement)
const FLARE_DISTANCE = Math.fround(0.1);
const FLARE_POSITION_WEIGHT = Math.fround(0.01);
const FLARE_SCALE_WEIGHT = Math.fround(0.1);
const FLARE_COLOR_THRESHOLD = Math.fround(0.001);
/** blend mode -> (src, dst) factors: 0 replace, 1 add, 2 add × alpha, 3 alpha blend, 4 multiply, 5 f·d + d² */
const FLARE_SRC = [THREE.OneFactor, THREE.OneFactor, THREE.SrcAlphaFactor, THREE.SrcAlphaFactor, THREE.DstColorFactor, THREE.DstColorFactor];
const FLARE_DST = [THREE.ZeroFactor, THREE.OneFactor, THREE.OneFactor, THREE.OneMinusSrcAlphaFactor, THREE.ZeroFactor, THREE.DstColorFactor];

const FLARE_VERTEX = `varying vec2 vUv;
uniform vec2 tiling;
void main() {
  vUv = uv * tiling;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
}`;
const FLARE_FRAGMENT = `varying vec2 vUv;
uniform sampler2D flareTexture;
uniform vec3 color;
uniform float multiplyMode;
void main() {
  vec4 s = texture2D(flareTexture, vUv);
  vec4 f = vec4(s.rgb * color, s.a);
  if (multiplyMode > .5) f = 1. + s.a * (f - 1.);
  gl_FragColor = f;
}`;

const GRADE_VERTEX = `varying vec2 vUv;
void main() { vUv = position.xy * .5 + .5; gl_Position = vec4(position.xy, 0., 1.); }`;
/** the screen distortion (grade and finish): sine waves along y, or a noise texture, mixed by useNoiseTexture */
const DISTORTION_GLSL = `uniform sampler2D distortionNoise;
uniform vec4 distortionParams, distortionNoiseParams;
uniform float aspect;
vec2 distortPostUv(vec2 uv) {
  if (distortionParams.x <= 0.) return uv;
  float scale = (1. + 3. * (.5 * sin(2. * uv.y) + .5)) * distortionParams.y;
  vec3 waves = sin(scale * uv.y * vec3(1.1, 2.3, 4.1) + vec3(scale * distortionParams.z) + vec3(.3, .2, .1));
  vec2 waveUv = uv + vec2(dot(waves, vec3(1., .5, .25)) * distortionParams.x, 0.);
  float noise = texture2D(distortionNoise, uv * vec2(aspect, 1.) * distortionNoiseParams.xy + distortionNoiseParams.zw).r;
  vec2 noisyUv = uv + vec2((2. * noise - 1.) * .1 * distortionParams.x);
  return mix(waveUv, noisyUv, distortionParams.w);
}`;
const GRADE_FRAGMENT = `precision highp sampler3D;
uniform sampler2D source, bloomTex, softTex;
uniform float deferDistortion, chromaticType, solarization;
uniform vec2 redOffset, greenOffset, blueOffset;
uniform vec3 channelScale;
uniform float incidentEnabled;
uniform vec3 incidentColor;
uniform vec4 incidentVector;
uniform float bloomOn, bloomScreen, satAlpha, satAmount, satType;
uniform sampler3D lutFront, lutBack;
uniform vec2 lutWeights, lutWhole;
uniform vec4 frontPosition, backPosition;
uniform float saturation;
uniform vec3 brightColor, darkColor;
uniform vec2 brightPosition, darkPosition;
varying vec2 vUv;
${DISTORTION_GLSL}
float spatial(vec2 uv, vec2 from, vec2 to) {
  vec2 axis = from - to;
  return clamp(dot(uv - to, axis) / max(dot(axis, axis), .00001), 0., 1.);
}
vec3 nativeSaturation(vec3 c, float s) {
  if (s == 1.) return c;
  return vec3((s * .701 + .299) * c.r + (.587 - s * .587) * c.g + (.114 - s * .114) * c.b,
    (.299 - s * .299) * c.r + (s * .413 + .587) * c.g + (.114 - s * .114) * c.b,
    (.299 - s * .3) * c.r + (.587 - s * .588) * c.g + (s * .886 + .114) * c.b);
}
vec3 grade(sampler3D lut, vec3 c) { return texture(lut, clamp(c, 0., 1.) * (15. / 16.) + .5 / 16.).rgb; }
void main() {
  vec2 uv = deferDistortion > .5 ? vUv : distortPostUv(vUv);
  vec2 q = 2. * uv - 1.;
  vec2 radial = -q * dot(q, q) / 30. * chromaticType;
  vec3 c = vec3(texture2D(source, uv - redOffset + radial * channelScale.r).r,
    texture2D(source, uv - greenOffset + radial * channelScale.g).g,
    texture2D(source, uv - blueOffset + radial * channelScale.b).b);
  if (bloomOn > .5) {
    vec3 b = texture2D(bloomTex, uv).rgb;
    c = clamp(c + b - c * b * bloomScreen, 0., 1.);
  }
  vec2 p = (2. * vUv - 1.) * vec2(aspect, 1.);
  vec2 axis = brightPosition - darkPosition;
  float len2 = dot(axis, axis);
  float w = len2 > 0. ? clamp(dot(p - darkPosition, axis) / len2, 0., 1.) : 0.;
  vec3 o = mix(darkColor, brightColor, w);
  c = mix(2. * c * o, 1. - 2. * (1. - c) * (1. - o), step(vec3(.5), c));
  if (incidentEnabled > .5) {
    float mode = float(int(incidentVector.w));
    vec3 light = mix(incidentColor, vec3(mode), clamp(length(p - incidentVector.xy) * incidentVector.z, 0., 1.));
    c = (1. - mode) * (c + light) + mode * c * light;
  }
  if (satAlpha > 0.) {
    vec3 s = texture2D(softTex, uv).rgb;
    s = mix(vec3(dot(s, vec3(.299, .587, .114))), s, satAmount);
    if (satType < .5) c = mix(c, s, satAlpha);
    else { vec3 a = c * c * satAlpha, b = s * s * satAlpha; c = max(c, a + b - a * b); }
  }
  c = clamp(c, 0., 1.);
  c = nativeSaturation(c, saturation);
  c = c * (1. - solarization) + (1. - c) * solarization;
  float fw = lutWeights.x * mix(spatial(p, frontPosition.xy, frontPosition.zw), 1., lutWhole.x);
  float bw = lutWeights.y * mix(spatial(p, backPosition.xy, backPosition.zw), 1., lutWhole.y);
  c = mix(mix(c, grade(lutFront, c), fw), grade(lutBack, c), bw);
  gl_FragColor = vec4(c, 1.);
}`;

/** depth of field: a disc of 12 taps, its weight the circle of confusion at the pixel's distance */
const DOF_FRAGMENT = `uniform sampler2D source, depth;
uniform vec2 pixel;
uniform float nearPlane, farPlane, focus, coefficient, disableFore, maxRadius;
varying vec2 vUv;
float distanceAt(vec2 uv) {
  float d = textureLod(depth, uv, 0.).r;
  return nearPlane * farPlane / (farPlane - d * (farPlane - nearPlane));
}
void main() {
  vec3 base = textureLod(source, vUv, 0.).rgb;
  float z = distanceAt(vUv);
  float coc = coefficient * (z - focus) / max(z, .001);
  if (disableFore > .5 && coc < 0.) coc = 0.;
  float amount = clamp(abs(coc), 0., 1.);
  if (amount < .001) { gl_FragColor = vec4(base, 1.); return; }
  vec3 c = base;
  float weight = 1.;
  for (int i = 0; i < 12; i++) {
    float angle = float(i) * 2.399963;
    vec2 uv = vUv + vec2(cos(angle), sin(angle)) * sqrt((float(i) + .5) / 12.) * pixel * maxRadius;
    // a nearer sample behind an out-of-focus background pixel barely counts (no foreground halo)
    float w = distanceAt(uv) < z - .1 && z > focus ? .05 : 1.;
    c += textureLod(source, uv, 0.).rgb * w;
    weight += w;
  }
  gl_FragColor = vec4(mix(base, c / weight, amount), 1.);
}`;

/** the finish: directional / radial blur, the fade before the props, the vignette */
const FINISH_FRAGMENT = `uniform sampler2D source;
uniform vec2 pixel;
uniform float blurType, blurStrength;
uniform vec2 blurDirection, blurCenter, fadeBefore;
uniform vec4 vignetteColorRoundness, vignetteCenterIntensitySmoothness;
varying vec2 vUv;
${DISTORTION_GLSL}
vec3 readFinish(vec2 uv) { return textureLod(source, uv, 0.).rgb; }
void main() {
  vec2 uv = distortPostUv(vUv);
  vec3 color;
  if (blurStrength > 0. && blurType < .5) {
    vec2 delta = blurDirection * pixel;
    color = vec3(0.);
    for (int i = 0; i < 8; ++i) {
      float t = float(i) * .125;
      vec2 offset = delta * t * blurStrength;
      color += (readFinish(uv + offset) + readFinish(uv - offset)) * (t - t * t);
    }
    color *= .380952388;
  } else if (blurStrength > 0. && blurType < 1.5) {
    vec2 delta = ((vUv * 2. - 1.) * vec2(aspect, 1.) - blurCenter) * pixel;
    color = vec3(0.);
    for (int i = 0; i < 16; ++i) {
      float t = float(i) * .0625;
      color += readFinish(uv - delta * t * blurStrength) * (t - t * t);
    }
    color *= .376470596;
  } else color = readFinish(vUv);
  color += fadeBefore.x;
  color = fadeBefore.y >= 0. ? mix(color, vec3(1.), fadeBefore.y) : color * (1. + fadeBefore.y);
  vec4 v = vignetteColorRoundness, w = vignetteCenterIntensitySmoothness;
  if (w.z > 0.) {
    vec2 d = 2. * abs(uv - w.xy) * w.z;
    d.x *= v.w;
    color *= mix(v.rgb, vec3(1.), pow(max(1. - dot(d, d), 0.), w.w));
  }
  gl_FragColor = vec4(color, 1.);
}`;

/** the output fade over the finished frame: c += x, then towards white (y > 0) or black by |y| */
const OUTPUT_FRAGMENT = `uniform sampler2D source;
uniform vec2 fade;
varying vec2 vUv;
void main() {
  vec3 c = texture2D(source, vUv).rgb + fade.x;
  gl_FragColor = vec4(mix(c, vec3(step(0., fade.y)), abs(fade.y)), 1.);
}`;

const finite = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const clamp = THREE.MathUtils.clamp;
/** FadeOutTrack's 0..1 (.5 neutral) as -1..1 */
const signedFade = (v: unknown) => clamp(2 * finite(v, 0.5) - 1, -1, 1);
const vec = (v: unknown, d: number[]) => d.map((x, i) => finite(Array.isArray(v) ? v[i] : undefined, x));

/** A track's sample at frame i (linear tracks interpolate between frames). */
function valueAt(track: PostTrack, frame: number): unknown {
  const v = track.values;
  const i = Math.min(v.length - 1, Math.floor(frame + 1e-4));
  const a = v[i];
  const b = v[Math.min(i + 1, v.length - 1)];
  if (a == null || b == null || track.interpolation !== "linear") return a;
  const k = Math.min(1, Math.max(0, frame - i));
  if (typeof a === "number" && typeof b === "number") return a + (b - a) * k;
  if (Array.isArray(a) && Array.isArray(b)) return a.map((x, j) => x + ((b[j] as number) - x) * k);
  return a;
}

export async function loadMvPost(base: string, signal?: AbortSignal): Promise<MvPost | null> {
  const r = await fetch(`${base}/post.json`, { signal });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`post.json: HTTP ${r.status}`);
  const data = (await r.json()) as PostJson;
  if (data.format !== "pjsk-mv-post/1") throw new Error(`post.json: unknown format ${data.format}`);
  const fps = data.fps || 30;
  const tracks = data.tracks.filter((t) => !t.muted && t.values?.length);

  // the light overlay's positions hold their last positive value between clips
  const held = new Map<PostTrack, unknown[]>();
  for (const t of tracks) {
    if (t.class !== "LightOverlayTrack" || !/Position$/.test(t.property) || !t.weights) continue;
    let last: unknown = null;
    held.set(t, t.values.map((v, i) => (v != null && t.weights![i] > 0 ? (last = v) : last)));
  }

  // the LUTs, distortion noise and flare textures, fetched together
  const luts = new Map<string, THREE.Data3DTexture>();
  const loadLuts = Promise.all(
    (data.luts ?? []).map(async (l) => {
      const res = await fetch(`${base}/${l.raw}`, { signal });
      if (!res.ok) return;
      const tex = new THREE.Data3DTexture(new Uint8Array(await res.arrayBuffer()), l.width, l.height, l.depth);
      tex.format = THREE.RGBAFormat;
      tex.minFilter = tex.magFilter = THREE.LinearFilter;
      tex.wrapS = tex.wrapT = tex.wrapR = THREE.ClampToEdgeWrapping;
      tex.unpackAlignment = 1;
      tex.colorSpace = THREE.NoColorSpace;
      tex.needsUpdate = true;
      luts.set(String(l.id), tex);
    }),
  );
  const loader = new THREE.TextureLoader();
  // the distortion noise (a neutral grey where a texture is missing)
  const noise = new Map<string, THREE.Texture>();
  const WRAP = [THREE.RepeatWrapping, THREE.ClampToEdgeWrapping, THREE.MirroredRepeatWrapping];
  const loadNoise = Promise.all(
    (data.distortionTextures ?? []).map(async (d) => {
      const tex = await loader.loadAsync(`${base}/${d.uri}`).catch(() => null);
      if (!tex) return console.warn(`post: distortion texture ${d.id} failed to load`);
      tex.colorSpace = THREE.NoColorSpace;
      tex.wrapS = WRAP[d.wrapU ?? 0] ?? THREE.RepeatWrapping;
      tex.wrapT = WRAP[d.wrapV ?? 0] ?? THREE.RepeatWrapping;
      tex.minFilter = tex.magFilter = d.filterMode === 0 ? THREE.NearestFilter : THREE.LinearFilter;
      noise.set(String(d.id), tex);
    }),
  );
  const identityLut = (() => {
    const d = new Uint8Array(2 * 2 * 2 * 4);
    for (let z = 0; z < 2; z++) for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) d.set([x * 255, y * 255, z * 255, 255], ((z * 2 + y) * 2 + x) * 4);
    const tex = new THREE.Data3DTexture(d, 2, 2, 2);
    tex.minFilter = tex.magFilter = THREE.LinearFilter;
    tex.needsUpdate = true;
    return tex;
  })();

  const neutralNoise = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
  neutralNoise.needsUpdate = true;

  // mesh flares
  const enabled = !!data.postEffectInfo?.enableMeshFlarePara;
  const flareScene = new THREE.Scene();
  const quad = new THREE.PlaneGeometry(1, 1);
  const loadSlots = Promise.all(
    [0, 1, 2].map(async (order) => {
      const item = data.meshFlareTextures?.find((x) => x.order === order);
      const texture = item ? await loader.loadAsync(`${base}/${item.uri}`).catch(() => null) : null;
      if (texture) texture.colorSpace = THREE.NoColorSpace;
      const material = new THREE.ShaderMaterial({
        vertexShader: FLARE_VERTEX,
        fragmentShader: FLARE_FRAGMENT,
        uniforms: { flareTexture: { value: texture }, color: { value: new THREE.Vector3() }, tiling: { value: new THREE.Vector2(1, 1) }, multiplyMode: { value: 0 } },
        blending: THREE.CustomBlending,
        blendSrc: FLARE_SRC[0],
        blendDst: FLARE_DST[0],
        blendSrcAlpha: THREE.ZeroFactor,
        blendDstAlpha: THREE.OneFactor,
        depthWrite: false,
        depthTest: true,
        depthFunc: THREE.AlwaysDepth,
        transparent: true,
        toneMapped: false,
      });
      const mesh = new THREE.Mesh(quad, material);
      mesh.matrixAutoUpdate = false;
      mesh.frustumCulled = false;
      mesh.visible = false;
      flareScene.add(mesh);
      return { mesh, material, texture, depth: 0 };
    }),
  );
  const [, , slots] = await Promise.all([loadLuts, loadNoise, loadSlots]);

  const placeFlare = (m: THREE.Matrix4, cam: THREE.PerspectiveCamera, aspect: number, f: Flare) => {
    const cw = cam.matrixWorld.elements;
    const tangent = Math.tan((cam.fov * Math.PI) / 360);
    const size = 2 * FLARE_DISTANCE * tangent * FLARE_SCALE_WEIGHT;
    const p = f.meshFlareParaPosition ?? [50, 50, 0];
    const r = f.meshFlareParaRadius ?? [0, 0];
    const zTest = !!f.meshFlareParaZTest;
    const sx = size * r[0], sy = size * r[1];
    const th = ((f.meshFlareParaTheta ?? 0) * Math.PI) / 180;
    const c = Math.cos(th), s = Math.sin(th);
    const e = m.elements;
    for (let i = 0; i < 3; i++) {
      e[i] = (cw[i] * c + cw[4 + i] * s) * sx;
      e[4 + i] = (cw[4 + i] * c - cw[i] * s) * sy;
      e[8 + i] = cw[8 + i];
    }
    e[3] = e[7] = e[11] = 0;
    e[15] = 1;
    if (zTest) {
      // a world spot (Unity -> glTF axes)
      e[12] = -p[0];
      e[13] = p[1];
      e[14] = p[2];
    } else {
      // percent of the screen, just past the near plane
      const depth = cam.near + FLARE_DISTANCE;
      const x = (2 * p[0] * FLARE_POSITION_WEIGHT - 1) * depth * tangent * aspect;
      const y = (2 * p[1] * FLARE_POSITION_WEIGHT - 1) * depth * tangent;
      for (let i = 0; i < 3; i++) e[12 + i] = cw[12 + i] + cw[i] * x + cw[4 + i] * y - cw[8 + i] * depth;
    }
  };

  const distortionUniforms = () => ({
    distortionNoise: { value: neutralNoise as THREE.Texture },
    distortionParams: { value: new THREE.Vector4(0, 5, 0, 0) },
    distortionNoiseParams: { value: new THREE.Vector4(1, 1, 0, 0) },
    aspect: { value: 1 },
  });
  const pass = (fragmentShader: string, uniforms: Record<string, THREE.IUniform>) =>
    new THREE.ShaderMaterial({ vertexShader: GRADE_VERTEX, fragmentShader, uniforms, depthTest: false, depthWrite: false, toneMapped: false });
  const grade = new THREE.ShaderMaterial({
    vertexShader: GRADE_VERTEX,
    fragmentShader: GRADE_FRAGMENT,
    uniforms: {
      ...distortionUniforms(),
      deferDistortion: { value: 0 },
      chromaticType: { value: 0 },
      redOffset: { value: new THREE.Vector2() },
      greenOffset: { value: new THREE.Vector2() },
      blueOffset: { value: new THREE.Vector2() },
      channelScale: { value: new THREE.Vector3() },
      incidentEnabled: { value: 0 },
      incidentColor: { value: new THREE.Vector3() },
      incidentVector: { value: new THREE.Vector4() },
      solarization: { value: 0 },
      source: { value: null },
      bloomTex: { value: null },
      softTex: { value: null },
      bloomOn: { value: 0 },
      bloomScreen: { value: 0 },
      satAlpha: { value: 0 },
      satAmount: { value: 1 },
      satType: { value: data.postEffectInfo?.SaturationBlurType ?? 0 },
      lutFront: { value: identityLut },
      lutBack: { value: identityLut },
      lutWeights: { value: new THREE.Vector2() },
      lutWhole: { value: new THREE.Vector2(1, 1) },
      frontPosition: { value: new THREE.Vector4() },
      backPosition: { value: new THREE.Vector4() },
      saturation: { value: 1 },
      brightColor: { value: new THREE.Vector3(0.5, 0.5, 0.5) },
      darkColor: { value: new THREE.Vector3(0.5, 0.5, 0.5) },
      brightPosition: { value: new THREE.Vector2() },
      darkPosition: { value: new THREE.Vector2() },
    },
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const dof = pass(DOF_FRAGMENT, {
    source: { value: null }, depth: { value: null }, pixel: { value: new THREE.Vector2() }, nearPlane: { value: 0.1 },
    farPlane: { value: 100 }, focus: { value: 10 }, coefficient: { value: 0 }, disableFore: { value: 0 }, maxRadius: { value: 12 },
  });
  const finish = pass(FINISH_FRAGMENT, {
    ...distortionUniforms(),
    source: { value: null }, pixel: { value: new THREE.Vector2() }, blurType: { value: -1 }, blurStrength: { value: 0 },
    blurDirection: { value: new THREE.Vector2(0, 1) }, blurCenter: { value: new THREE.Vector2() }, fadeBefore: { value: new THREE.Vector2() },
    vignetteColorRoundness: { value: new THREE.Vector4(0, 0, 0, 1) }, vignetteCenterIntensitySmoothness: { value: new THREE.Vector4(0.5, 0.5, 0, 0.2) },
  });
  const output = pass(OUTPUT_FRAGMENT, { source: { value: null }, fade: { value: new THREE.Vector2() } });
  const screen = new THREE.Mesh<THREE.BufferGeometry, THREE.Material>(new THREE.PlaneGeometry(2, 2), grade);
  screen.frustumCulled = false;
  const screenScene = new THREE.Scene();
  screenScene.add(screen);
  const screenCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  /** one full-screen pass of `material` into `to` (null: the canvas) */
  const draw = (renderer: THREE.WebGLRenderer, material: THREE.Material, to: THREE.WebGLRenderTarget | null) => {
    screen.material = material;
    renderer.setRenderTarget(to);
    renderer.render(screenScene, screenCamera);
  };

  let target: THREE.WebGLRenderTarget | null = null;
  const decorationScene = new THREE.Scene();
  /** two targets the passes ping-pong through (with depth for the decoration over a faded frame) */
  const work: THREE.WebGLRenderTarget[] = [];

  /**
   * The camera decoration alone into `to` (its parent's transform carried over): over the finished frame (after),
   * or into the scene target without writing depth (before the post effects: the depth of field leaves it sharp).
   */
  const drawDecoration = (renderer: THREE.WebGLRenderer, decoration: THREE.Object3D, camera: THREE.Camera, to: THREE.WebGLRenderTarget | null, after: boolean) => {
    const parent = decoration.parent!;
    parent.updateWorldMatrix(true, false);
    parent.matrixWorld.decompose(decorationScene.position, decorationScene.quaternion, decorationScene.scale);
    decorationScene.add(decoration);
    decoration.visible = true;
    const writes: [THREE.Material, boolean][] = [];
    if (!after)
      decoration.traverse((o) => {
        const m = (o as THREE.Mesh).material;
        for (const x of Array.isArray(m) ? m : m ? [m] : []) {
          writes.push([x, x.depthWrite]);
          x.depthWrite = false;
        }
      });
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(to);
    if (after) renderer.clearDepth();
    renderer.render(decorationScene, camera);
    renderer.autoClear = autoClear;
    for (const [x, w] of writes) x.depthWrite = w;
    parent.add(decoration);
  };
  const size = new THREE.Vector2();
  const u = grade.uniforms;
  const blur = createPostBlur();
  const black = new THREE.MeshBasicMaterial({ color: 0x000000 });
  // a song with LegacyBloomTrack intensity clips falls back to .5 between them, one without to .05 (Cleista's
  // resolveBloomState)
  const bloomDefault = tracks.some((x) => x.class === "LegacyBloomTrack" && x.property === "intensity") ? 0.5 : 0.05;

  /**
   * The brightness target: the stage and effects with the Brightness shaders writing colour × _Intensity × .5
   * (MvEnvironment's brightnessScale) and the
   * rest black; everything else (the members, props) black too, hiding what's behind it.
   */
  const brightPass = (renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, glowing: THREE.Object3D[]) => {
    renderer.setRenderTarget(blur.bright);
    const shown = glowing.map((g) => g.visible);
    for (const g of glowing) g.visible = false;
    scene.overrideMaterial = black;
    renderer.render(scene, camera);
    scene.overrideMaterial = null;
    glowing.forEach((g, i) => (g.visible = shown[i]));
    const others = scene.children.filter((c) => !glowing.includes(c) && c.visible);
    for (const c of others) c.visible = false;
    stageLight.sekaiBright.value = 1;
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.render(scene, camera);
    renderer.autoClear = autoClear;
    stageLight.sekaiBright.value = 0;
    for (const c of others) c.visible = true;
  };

  /** The post state at song time t (the PostEffect tracks' sampled values, by the game's selection rules). */
  const sample = (t: number) => {
    const frame = Math.max(0, t * fps);
    const out: Record<string, Record<string, unknown>> = {};
    const flares: Flare[] = [];
    for (const tr of tracks) {
      let value = valueAt(tr, frame);
      if (tr.weights) {
        const w = tr.weights[Math.min(tr.weights.length - 1, Math.floor(frame + 1e-4))];
        if (!(w > 0)) {
          const h = held.get(tr);
          if (!h) continue;
          value = h[Math.min(h.length - 1, Math.floor(frame + 1e-4))];
        }
      }
      if (value == null) continue;
      if (tr.class === "MeshFlareParaTrack") ((flares[tr.meshFlareOrder ?? 0] ??= {}) as Record<string, unknown>)[tr.property] = value;
      else {
        const o = (out[tr.class] ??= {});
        o[tr.property] = value;
        if (tr.class === "DirectionalBlurTrack" && tr.paramType != null) o.paramType = tr.paramType;
      }
    }
    return { out, flares };
  };

  return {
    render(renderer, scene, camera, t, glowing, decoration, fog = null, lens = null) {
      // the camera decoration: after the post effects (the game's default), before them while a clip says so
      const decorationBefore = (data.cameraDecorationBoundary?.schedules ?? []).some(
        (e) => !e.muted && t >= e.start && t < e.start + e.duration && (e.enabled ?? e.value ?? true),
      );
      const shown = !!decoration && decoration.visible;
      if (shown) decoration.visible = false;
      renderer.getDrawingBufferSize(size);
      if (!target || target.width !== size.x || target.height !== size.y) {
        target?.dispose();
        // depth and stencil (the toon brows' stencil over the hair), the depth readable for the depth of field
        const depthTexture = new THREE.DepthTexture(size.x, size.y, THREE.UnsignedInt248Type);
        depthTexture.format = THREE.DepthStencilFormat;
        target = new THREE.WebGLRenderTarget(size.x, size.y, {
          samples: 4, depthBuffer: true, stencilBuffer: true, colorSpace: THREE.NoColorSpace, depthTexture, resolveStencilBuffer: false,
        });
        for (const w of work) w.dispose();
        work.length = 0;
        for (let i = 0; i < 2; i++) work.push(new THREE.WebGLRenderTarget(size.x, size.y, { depthBuffer: true, colorSpace: THREE.NoColorSpace }));
      }
      blur.resize(size.x, size.y);
      const aspect = size.x / Math.max(1, size.y);
      const { out, flares } = sample(t);

      const bl = out.LegacyBloomTrack ?? {};
      const intensity = typeof bl.intensity === "number" ? bl.intensity : bloomDefault;
      const scatter = typeof bl.scatter === "number" ? bl.scatter : 2;
      if (intensity > 0) brightPass(renderer, scene, camera, glowing);

      const df = out.SekaiDofTrack ?? {};
      const focalM = clamp(finite(df.focalLength, 0), 0, 300) * 0.001;
      const focusM = camera.userData.focusM;
      const focus = Math.max(focalM + 0.001, finite(focusM, 10));
      const coefficient =
        typeof focusM === "number" ? (focalM * focalM * 1000) / (Math.max(0.1, finite(df.aperture, 32)) * (focus - focalM)) : 0;
      const fogging = !!fog?.active, flaring = !!lens?.active;
      target.resolveDepthBuffer = coefficient > 0 || fogging || flaring; // the depth texture: DOF, fog, lens flares

      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      // the height fog over the scene (its depth resolved by the scene pass)
      if (fogging) fog!.draw(renderer, camera, target.depthTexture!, size.x, size.y);
      // the lens flares (the game's event 500, before the post effects)
      if (flaring) lens!.draw(renderer, camera, target.depthTexture!);
      if (shown && decorationBefore) drawDecoration(renderer, decoration!, camera, target, false);

      // the glows, farthest first
      let any = false;
      for (let i = 0; i < 3; i++) {
        const slot = slots[i];
        const f = flares[i];
        slot.mesh.visible = enabled && !!f && !!slot.texture;
        if (!slot.mesh.visible) continue;
        any = true;
        placeFlare(slot.mesh.matrix, camera, aspect, f!);
        slot.mesh.matrixWorld.copy(slot.mesh.matrix);
        const col = f!.meshFlareParaColor ?? [0, 0, 0];
        slot.material.uniforms.color.value.set(...([0, 1, 2].map((k) => (col[k] >= FLARE_COLOR_THRESHOLD ? col[k] : 0)) as [number, number, number]));
        const tl = f!.meshFlareParaTiling ?? [1, 1];
        slot.material.uniforms.tiling.value.set(tl[0], tl[1]);
        const mode = Number.isInteger(f!.meshFlareParaBlendMode) && f!.meshFlareParaBlendMode! >= 0 && f!.meshFlareParaBlendMode! < 6 ? f!.meshFlareParaBlendMode! : 0;
        slot.material.blendSrc = FLARE_SRC[mode];
        slot.material.blendDst = FLARE_DST[mode];
        slot.material.uniforms.multiplyMode.value = mode === 4 ? 1 : 0;
        slot.material.depthFunc = f!.meshFlareParaZTest ? THREE.LessEqualDepth : THREE.AlwaysDepth;
        const e = slot.mesh.matrix.elements, cw = camera.matrixWorld.elements;
        slot.depth = -((e[12] - cw[12]) * cw[8] + (e[13] - cw[13]) * cw[9] + (e[14] - cw[14]) * cw[10]);
      }
      if (any) {
        const order = slots.filter((s) => s.mesh.visible).sort((a, b) => b.depth - a.depth);
        order.forEach((s, k) => (s.mesh.renderOrder = k));
        const autoClear = renderer.autoClear;
        renderer.autoClear = false;
        renderer.render(flareScene, camera);
        renderer.autoClear = autoClear;
      }

      // depth of field
      let current: THREE.Texture = target.texture;
      if (coefficient > 0) {
        const d = dof.uniforms;
        d.source.value = current;
        d.depth.value = target.depthTexture;
        d.pixel.value.set(1 / size.x, 1 / size.y);
        d.nearPlane.value = camera.near;
        d.farPlane.value = camera.far;
        d.focus.value = focus;
        d.coefficient.value = coefficient;
        // on wherever the track has a value (Cleista's resolveDofState)
        d.disableFore.value = df.disableForeBokeh != null ? 1 : 0;
        draw(renderer, dof, work[0]);
        current = work[0].texture;
      }

      // bloom and the saturation blur's soft copy
      const bloomTex = intensity > 0 ? blur.bloom(renderer, intensity, scatter) : null;
      u.bloomOn.value = bloomTex ? 1 : 0;
      u.bloomTex.value = bloomTex;
      u.bloomScreen.value = bl.newBloomBlend === 1 ? 1 : 0;
      const sb = out.SaturationBlurTrack ?? {};
      const satAlpha = typeof sb.satAlpha === "number" ? Math.min(1, Math.max(0, sb.satAlpha)) : 0;
      u.satAlpha.value = satAlpha;
      u.satAmount.value = typeof sb.sat === "number" ? sb.sat : 1;
      u.softTex.value = satAlpha > 0 ? blur.soft(renderer, current) : null;

      // the grade
      const lo = out.LightOverlayTrack ?? {};
      const col3 = (v: unknown) => vec(v, [0.5, 0.5, 0.5]) as [number, number, number];
      const pos2 = (v: unknown) => vec(v, [0, 0]) as [number, number];
      u.brightColor.value.set(...col3(lo.brightColor));
      u.darkColor.value.set(...col3(lo.darkColor));
      u.brightPosition.value.set(...pos2(lo.brightPosition));
      u.darkPosition.value.set(...pos2(lo.darkPosition));
      const sat = Math.fround(clamp(finite(out.SaturationTrack?.saturation, 1), 0, 1));
      u.saturation.value = Math.abs(Math.fround(sat - 1)) > Math.fround(0.01) ? sat : 1;
      u.solarization.value = clamp(finite(out.SolarizationTrack?.solarization, 0), 0, 1);
      const ca = out.ChromaticAberrationTrack ?? {};
      const offset = (v: unknown) => vec(v, [0, 0]).map((x) => x * 0.1) as [number, number];
      u.redOffset.value.set(...offset(ca._offsetR));
      u.greenOffset.value.set(...offset(ca._offsetG));
      u.blueOffset.value.set(...offset(ca._offsetB));
      u.channelScale.value.set(finite(ca._scaleR, 0), finite(ca._scaleG, 0), finite(ca._scaleB, 0));
      u.chromaticType.value = ca._scaleR != null || ca._scaleG != null || ca._scaleB != null ? 1 : 0;
      const il = out.IncidentLightTrack;
      const len = finite(il?.incidentLightLength, 0);
      u.incidentEnabled.value = il && len > 0 ? 1 : 0;
      u.incidentColor.value.set(...(vec(il?.incidentLightColor, [0, 0, 0]) as [number, number, number]));
      u.incidentVector.value.set(...(vec(il?.incidentLightPosition, [0, 0]) as [number, number]), len > 0 ? 1 / (len * len) : 0, finite(il?.incidentLightType, 0));
      // the screen distortion (grade, or the finish under a blur)
      const sd = out.ScreenDistortionTrack ?? {};
      const scroll = vec(sd.noiseUVScrollSpeed, [0, 0]);
      const noiseTex = noise.get(String(sd.noiseTexture ?? "0")) ?? neutralNoise;
      for (const m of [grade, finish]) {
        m.uniforms.distortionParams.value.set(finite(sd.intensity, 0), finite(sd.scale, 5), finite(sd.offset, 0), sd.useNoiseTexture ? 1 : 0);
        m.uniforms.distortionNoiseParams.value.set(...(vec(sd.noiseTextureScale, [1, 1]) as [number, number]), scroll[0] * t, scroll[1] * t);
        m.uniforms.distortionNoise.value = noiseTex;
        m.uniforms.aspect.value = aspect;
      }
      // the finish's blur, fade before the props and vignette
      const db = out.DirectionalBlurTrack ?? {};
      const directional = finite(db.directionalBlurStrength, 0), radialBlur = finite(db.radialBlurStrength, 0);
      const blurType = finite(db.paramType, directional > 0 ? 0 : radialBlur > 0 ? 1 : -1);
      const blurStrength = Math.max(0, blurType === 0 ? directional : blurType === 1 ? radialBlur : 0);
      const angle = (clamp(finite(db.directionalBlurDirection, 0), 0, 360) * Math.PI) / 180;
      const fo = out.FadeOutTrack ?? {};
      const vg = out.VignetteTrack ?? {};
      const vignette = finite(vg.intensity, 0);
      const fu = finish.uniforms;
      fu.blurType.value = blurType;
      fu.blurStrength.value = blurStrength;
      fu.blurDirection.value.set(Math.sin(angle), Math.cos(angle));
      fu.blurCenter.value.set(...(vec(db.radialBlurCenterPosition, [0, 0]) as [number, number]));
      fu.fadeBefore.value.set(signedFade(fo.fadeOutBeforeProp), signedFade(fo.fadeOutBeforePropLerp));
      fu.vignetteColorRoundness.value.set(...(vec(vg.color, [0, 0, 0]) as [number, number, number]), finite(vg.roundness, 1));
      fu.vignetteCenterIntensitySmoothness.value.set(finite(vg.centerX, 0.5), finite(vg.centerY, 0.5), vignette, finite(vg.smoothness, 0.2));
      fu.pixel.value.set(1 / size.x, 1 / size.y);
      u.deferDistortion.value = blurStrength > 0 ? 1 : 0;
      const finishing = blurStrength > 0 || vignette !== 0 || fu.fadeBefore.value.x !== 0 || fu.fadeBefore.value.y !== 0;
      const entries = (out.LutTrack?.template as LutEntry[] | undefined) ?? [];
      const front = entries[0], back = entries[1];
      u.lutFront.value = (front && luts.get(String(front.textureId))) ?? identityLut;
      u.lutBack.value = (back && luts.get(String(back.textureId))) ?? identityLut;
      u.lutWeights.value.set(front && luts.has(String(front.textureId)) ? front.weight : 0, back && luts.has(String(back.textureId)) ? back.weight : 0);
      u.lutWhole.value.set(front?.isWholeLut === false ? 0 : 1, back?.isWholeLut === false ? 0 : 1);
      u.frontPosition.value.set(...pos2(front?.lutPosition), ...pos2(front?.nonLutPosition));
      u.backPosition.value.set(...pos2(back?.lutPosition), ...pos2(back?.nonLutPosition));
      // FadeOut's output fade: the frame (decoration included) into a target first, then the fade pass to the canvas
      const fadeX = signedFade(fo.fadeOut), fadeY = signedFade(fo.fadeOutLerp);
      const fading = fadeX !== 0 || fadeY !== 0;
      const final = fading ? (finishing ? work[0] : work[1]) : null;
      u.source.value = current;
      if (finishing) {
        draw(renderer, grade, work[1]);
        fu.source.value = work[1].texture;
        draw(renderer, finish, final);
      } else draw(renderer, grade, final);

      if (shown && !decorationBefore) drawDecoration(renderer, decoration!, camera, final, true);
      if (shown) decoration!.visible = true;
      if (final) {
        output.uniforms.source.value = final.texture;
        output.uniforms.fade.value.set(fadeX, fadeY);
        draw(renderer, output, null);
      }
      screen.material = grade;
    },
    dispose() {
      target?.dispose();
      for (const w of work) w.dispose();
      for (const m of [dof, finish, output]) m.dispose();
      for (const n of noise.values()) n.dispose();
      neutralNoise.dispose();
      blur.dispose();
      black.dispose();
      for (const s of slots) {
        s.material.dispose();
        s.texture?.dispose();
      }
      quad.dispose();
      grade.dispose();
      screen.geometry.dispose();
      for (const l of luts.values()) l.dispose();
      identityLut.dispose();
    },
  };
}
