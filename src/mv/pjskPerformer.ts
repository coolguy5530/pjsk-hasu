/**
 * The original PJSK dancer, as the MV authored her (character-content's `authoredAssembly`: the body and face/hair
 * parts Cleista exports under parts/), drawn the way pjsk.cleista.cc's player draws a character (js/stage3d/loader.js
 * assembleCharacter): the face part's chain copied from the body's each frame (character-face-sync.js), the body's
 * constraints and extra bones, the game's Toon-v3 / Eye-Base / Eye-Highlight programs and the outline hull as
 * toon-material.js and outline.js recover them, the face SDF shadow (character-head-light-math.js), and the parts'
 * UTJ springs (hair, ribbons, skirt) on the vendored SpringBone port.
 *
 * The pose is the reference rig's (the same body prefab the clips drive), copied bone by bone; the face clip's BS_*
 * curves are the face mesh's own blendshapes. Her light is the MV's Character<n>AmbientLight / RimLight, which is
 * what the game's character program reads natively.
 *
 * Not yet: accessory parts and recolour packs (authored assemblies with them load without), the eyelash / eyebrow
 * ghosts drawn through the hair, the eye-light tracks (eyeLight_* clips), the hair shadow normal (useHairShadow),
 * fog, and the bloom's brightness output (characters draw black there, as the members do).
 */
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { clone as cloneSkinned } from "three/examples/jsm/utils/SkeletonUtils.js";
import { createUtjSpringBones, type UtjSpringBones } from "../vendor/hasu/engine/castSwap/utjSpringBone";
import { toonGlobals } from "../vendor/hasu/engine/gameToonMaterial";
import type { BodyClip, FaceClip } from "./format";
import type { ReferenceRig } from "./referenceRig";
import { sampleFaceShapes } from "./faceTransfer";
import type { CharacterLight } from "./stage/MvEnvironment";

/** The cast token (and cast value) for "the original PJSK dancer". */
export const PJSK_ORIGINAL = "pjsk";

export interface PjskAssembly {
  /** parts base URLs (…/parts/body/22/9003/ladies_s, …/parts/face/22/9003) */
  bodyUrl: string;
  faceUrl: string;
  /** sourceInfo.isHeelOffset: the heel lift (Position/OffsetValue onto PositionOffset) */
  heel: boolean;
}

export interface PjskPerformer {
  model: THREE.Object3D;
  /** the body's hips (the free camera's formation centre) */
  hips: THREE.Object3D | null;
  /** Copy the reference rig's pose (posed from `clip` at height `heightM`), the rig root's offset included. */
  pose(ref: ReferenceRig, clip: BodyClip, heightM: number): void;
  /** The face clip at clip time t (null: neutral). */
  face(clip: FaceClip | null, t: number): void;
  /** After the pose: extra bones, constraints, the face chain, springs (song time t; undefined = hold). */
  afterPose(t?: number, springsOn?: boolean): void;
  setLight(light: CharacterLight | null): void;
  /** the camera's vertical fov (degrees): the outline width follows it (outline.js updateOutlineFov) */
  setFov(fovDeg: number): void;
  dispose(): void;
}

// ---- the parts' sidecars (pjsk-3d-part-sidecar/1), the fields read here ----

type Xyz = { x?: number; y?: number; z?: number };
interface MaterialParams {
  role?: string;
  shader?: string;
  floats?: Record<string, number>;
  colors?: Record<string, number[]>;
  textures?: Record<string, string>;
}
interface Limits { active: number; min: number; max: number }
interface Components {
  springBones?: {
    m_Enabled: number; node: string; pivotNode?: string; stiffnessForce: number; dragForce: number; SpringConstant?: number;
    springForce: Xyz; angularStiffness: number; yAngleLimits: Limits; zAngleLimits: Limits; radius: number;
    lengthLimitTargets?: string[]; sphereColliders?: string[]; capsuleColliders?: string[]; colliderFlag?: number;
  }[];
  springManagers?: {
    m_Enabled: number; node: string; isPaused: number; simulationFrameRate: number; dynamicRatio: number; gravity: Xyz;
    bounce: number; friction: number; enableAngleLimits: number; enableCollision: number; enableLengthLimits: number;
    collideWithGround: number; springBones: string[];
  }[];
  colliders?: { m_Enabled: number; node: string; class: string; radius: number; height?: number }[];
  extraBones?: { m_Enabled: number; node: string; referenceBone: string; coefficient: number; axisX: number; axisY: number }[];
  constraints?: ConstraintDef[];
  eyes?: { node: string; baseTiling?: Tiling; highlightTiling?: Tiling }[];
}
type Tiling = { TileX: number; TileY: number; Sample: number };
interface ConstraintDef {
  type: string; node: string; m_Enabled: number; m_Active: boolean; m_Weight?: number;
  m_Sources?: { sourceTransform: string; weight?: number }[];
  m_RotationAtRest?: Xyz; m_RotationOffset?: Xyz; m_RotationOffsets?: Xyz[];
  m_TranslationAtRest?: Xyz; m_TranslationOffset?: Xyz; m_TranslationOffsets?: Xyz[];
  m_AimVector?: Xyz; m_UpVector?: Xyz; m_WorldUpVector?: Xyz; m_WorldUpObject?: string;
}
interface Part {
  rootNode: number;
  materials: Record<string, MaterialParams>;
  components?: Components;
}
interface Sidecar {
  name?: string;
  parts: Record<string, Part>;
  textures?: Record<string, { file: string; role?: string }>;
}

const json = async <T>(url: string): Promise<T> => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return (await r.json()) as T;
};

// the GLBs embed their textures too; the sidecar's WebP files are the ones used (loader.js skipGltfTextureImages)
const loader = new GLTFLoader().register((parser) => {
  parser.loadTextureImage = () => Promise.resolve(null as unknown as THREE.Texture);
  return { name: "PJSK_skip_gltf_texture_images" };
});
const texLoader = new THREE.TextureLoader();

/** Unity Euler degrees (ZXY) -> glTF quaternion (x mirrored), loader.js unityEulerToQuat */
function unityEulerToQuat(e: Xyz = {}): THREE.Quaternion {
  const RAD = Math.PI / 180;
  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), (e.y ?? 0) * RAD);
  q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), (e.x ?? 0) * RAD));
  q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), (e.z ?? 0) * RAD));
  return new THREE.Quaternion(q.x, -q.y, -q.z, q.w);
}
const unityVec = (v: Xyz = {}) => new THREE.Vector3(-(v.x ?? 0), v.y ?? 0, v.z ?? 0);

/**
 * Unity bone paths under a part's prefab root (loader.js buildPathMap), as child-index routes from the scene,
 * so a clone of the scene (same hierarchy) resolves them too.
 */
function buildPathRoutes(gltf: { parser: { json: { nodes: { name?: string; children?: number[] }[] }; associations: Map<object, { nodes?: number }> }; scene: THREE.Object3D }, rootIndex: number) {
  const byIndex = new Map<number, THREE.Object3D>();
  gltf.scene.traverse((o) => {
    const a = gltf.parser.associations.get(o);
    if (a?.nodes !== undefined) byIndex.set(a.nodes, o);
  });
  const route = (o: THREE.Object3D) => {
    const r: number[] = [];
    for (let n = o; n !== gltf.scene && n.parent; n = n.parent) r.unshift(n.parent.children.indexOf(n));
    return r;
  };
  const nodes = gltf.parser.json.nodes;
  const map = new Map<string, number[]>();
  const walk = (idx: number, prefix: string) => {
    for (const c of nodes[idx]?.children ?? []) {
      const name = nodes[c]?.name;
      if (!name) continue;
      const path = prefix ? `${prefix}/${name}` : name;
      const o = byIndex.get(c);
      if (o) map.set(path, route(o));
      walk(c, path);
    }
  };
  walk(rootIndex, "");
  return map;
}

function resolveRoutes(scene: THREE.Object3D, routes: Map<string, number[]>) {
  const map = new Map<string, THREE.Object3D>();
  for (const [path, r] of routes) {
    let n: THREE.Object3D | undefined = scene;
    for (const i of r) n = n?.children[i];
    if (n) map.set(path, n);
  }
  return map;
}

// ---- character-skin.js: the skin ramp by the head's character ----

const VIRTUAL_SINGER = ["#fef6ec", "#e4c5cc", "#cc98a3"];
const LIGHT = ["#fff5e8", "#f4b6cd", "#e982a5"];
const WARM = ["#feefe0", "#efafbb", "#e07889"];
const WARM_RED = ["#feefe0", "#eca9aa", "#da7071"];
const LIGHT_RED = ["#fff5e8", "#f4b6bc", "#e9828b"];
const SKIN: Record<number, string[]> = {
  1: LIGHT, 2: LIGHT, 3: LIGHT, 4: LIGHT, 5: WARM, 6: LIGHT, 7: WARM, 8: LIGHT, 9: LIGHT, 10: WARM, 11: WARM_RED,
  12: LIGHT_RED, 13: WARM_RED, 14: LIGHT, 15: LIGHT, 16: LIGHT_RED, 17: LIGHT, 18: WARM, 19: LIGHT, 20: LIGHT,
  21: VIRTUAL_SINGER, 22: VIRTUAL_SINGER, 23: VIRTUAL_SINGER, 24: VIRTUAL_SINGER, 25: VIRTUAL_SINGER, 26: VIRTUAL_SINGER,
};
function skinColors(faceUrl: string): Record<string, number[]> | null {
  const m = /\/(?:face|hair)\/(\d+)\//.exec(faceUrl + "/");
  let id = m ? Number(m[1]) : 0;
  if (id >= 27 && id <= 31) id = 21;
  const codes = SKIN[id];
  if (!codes) return null;
  const hex = (c: string) => {
    const n = parseInt(c.slice(1), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
  };
  return { _DefaultSkinColor: hex(codes[0]), _Shadow1SkinColor: hex(codes[1]), _Shadow2SkinColor: hex(codes[2]) };
}

// ---- toon-material.js / outline.js / character-lighting.js (fog, ghosts and the brightness target left out) ----

/** The character's globals, shared by all her materials (createStageGlobals, at RUNTIME_DEFAULTS). */
function createGlobals() {
  return {
    lightDir: { value: new THREE.Vector3(-0.6124, 0.7071, 0.3536) },
    shadowColor: { value: new THREE.Vector3(1, 1, 1) },
    shadowThreshold: { value: 0.40625 },
    ambientColor: { value: new THREE.Vector3(0.5, 0.5, 0.5) },
    ambientIntensity: { value: 1 },
    allLightIntensity: { value: 1 },
    characterLighting: { value: 0 },
    specularColor: { value: new THREE.Vector4(1, 1, 1, 1) },
    rimColor: { value: new THREE.Vector4(1, 1, 1, 0) },
    rimDir: { value: new THREE.Vector3(1, 0, 0) },
    rimRange: { value: 9 },
    rimEdgeSmoothness: { value: 0.001 },
    rimLightInfluence: { value: 1 },
    rimUseShadowColor: { value: 1 },
    shadowRimColor: { value: new THREE.Vector4(0, 0, 0, 0) },
    rimShadowSharpness: { value: 0.5 },
    headDot: { value: new THREE.Vector4(1, 0, 0, 0) },
    fadeMode: { value: 1 },
    shadowTexWeight: { value: 1 },
    shadowWidth: { value: 0 },
    outlineColor: { value: new THREE.Vector4(0, 0, 0, 1) },
    outlineBlending: { value: 0.5 },
    // outline.js createOutlineGlobals (OUTLINE_FEATURE): width 0.04–0.95 cm from 0.45 m to 20 m, scaled by the fov curve
    outlineWidth: { value: new THREE.Vector2(0.04 * 0.01, 0.95 * 0.01) },
    outlineFactor: { value: new THREE.Vector3(0.45, 1 / (20 - 0.45), 1) },
  };
}
type Globals = ReturnType<typeof createGlobals>;

/** outline.js evaluateFovCurve: the outline's distance ramp scaled by fov / curve(fov) */
function fovCurve(x: number) {
  const k0 = { t: -0.0137634, v: 27.8125, slope: -0.132145 };
  const k1 = { t: 100.923, v: -0.0362062, slope: -0.57136 };
  if (x <= k0.t) return k0.v;
  if (x >= k1.t) return k1.v;
  const dt = k1.t - k0.t;
  const t = (x - k0.t) / dt;
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * k0.v + (t3 - 2 * t2 + t) * k0.slope * dt + (-2 * t3 + 3 * t2) * k1.v + (t3 - t2) * k1.slope * dt;
}

const GRADE_GLSL = `
  uniform float uHueSinAngle, uHueCosAngle, uSaturation, uValue, uContrast;
  vec3 gradeColor(vec3 c) {
    vec3 h = c.zxy * 0.57735002;
    h = c.zxy * 0.57735002 - h.zxy;
    h = h * uHueSinAngle;
    h = c * uHueCosAngle + h;
    float g = dot(vec3(0.57735002), c) * 0.57735002;
    h = g * (1.0 - uHueCosAngle) + h;
    vec3 v = h - 0.5;
    v = v * (uContrast * 2.0) + (uValue * 2.0 - 1.0);
    v = v + 0.5;
    float luma = dot(v, vec3(0.22, 0.707, 0.071));
    return (uSaturation * 2.0) * (v - luma) + luma;
  }
`;

const CHARACTER_LIGHT_GLSL = `
  uniform vec3 uAmbientColor;
  uniform float uAmbientIntensity;
  uniform float uAllLightIntensity;
  uniform vec4 uPartsAmbientColor;
  uniform float uCharacterLighting;
  vec3 characterLightColor(vec3 c) {
    if (uCharacterLighting < 0.5) return c;
    vec3 mulPart = 2.0 * c * uAmbientColor;
    vec3 scrPart = 1.0 - 2.0 * (1.0 - c) * (1.0 - uAmbientColor);
    vec3 hl = vec3(c.r >= 0.5 ? scrPart.r : mulPart.r, c.g >= 0.5 ? scrPart.g : mulPart.g, c.b >= 0.5 ? scrPart.b : mulPart.b);
    vec3 a = hl * uAmbientIntensity * uAllLightIntensity;
    vec3 screen = 1.0 - 2.0 * (1.0 - a) * (1.0 - uPartsAmbientColor.rgb);
    return mix(screen, a * uPartsAmbientColor.rgb, uPartsAmbientColor.a);
  }
`;

const TOON_VERT = `
  #include <common>
  #include <morphtarget_pars_vertex>
  #include <skinning_pars_vertex>
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  varying vec2 vUv;
  varying vec2 vUv1;
  varying vec4 vColor;
  attribute vec2 uv1;
  void main() {
    #include <beginnormal_vertex>
    #include <morphnormal_vertex>
    #include <skinbase_vertex>
    #include <skinnormal_vertex>
    #include <begin_vertex>
    #include <morphtarget_vertex>
    #include <skinning_vertex>
    vec4 wp = modelMatrix * vec4(transformed, 1.0);
    vWorldPos = wp.xyz;
    vWorldNormal = normalize(mat3(modelMatrix) * objectNormal);
    vUv = uv;
    vUv1 = uv1;
    #ifdef USE_COLOR_ALPHA
    vColor = color;
    #else
    vColor = vec4(color, 1.0);
    #endif
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const TOON_FRAG = `
  precision highp float;
  uniform sampler2D uMainTex;
  uniform sampler2D uShadowTex;
  uniform sampler2D uValueTex;
  #ifdef USE_FACE_SDF
  uniform sampler2D uFaceShadowTex;
  #endif
  uniform vec3 uLightDir;
  uniform vec3 uShadowColor;
  uniform float uShadowThreshold;
  uniform float uShadowTexWeight;
  uniform float uShadowWidth;
  uniform float uFadeMode;
  uniform vec4 uHeadDot;
  uniform vec3 uDefaultSkinColor;
  uniform vec3 uShadow1SkinColor;
  uniform vec3 uShadow2SkinColor;
  uniform vec4 uSpecularColor;
  uniform float uSpecularPower;
  uniform vec3 uAmbientColor;
  uniform float uAmbientIntensity;
  uniform float uAllLightIntensity;
  uniform vec4 uPartsAmbientColor;
  uniform vec4 uRimColor;
  uniform vec3 uRimDir;
  uniform float uRimRange;
  uniform float uRimEdgeSmoothness;
  uniform float uRimLightInfluence;
  uniform float uRimUseShadowColor;
  uniform vec4 uShadowRimColor;
  uniform float uRimShadowSharpness;
  uniform float uRimThreshold;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  varying vec2 vUv;
  varying vec2 vUv1;
  varying vec4 vColor;
  ${GRADE_GLSL}
  float gammaToLinear(float value) {
    if (value <= 0.04045) return value / 12.92;
    if (value < 1.0) return pow((value + 0.055) / 1.055, 2.4);
    return pow(value, 2.2);
  }
  float smooth01(float x) { x = clamp(x, 0.0, 1.0); return x * x * (3.0 - 2.0 * x); }
  void main() {
    vec4 c = texture2D(uMainTex, vUv);
    vec3 s = texture2D(uShadowTex, vUv).rgb;
    vec4 v = texture2D(uValueTex, vUv);
    float nLen = length(vWorldNormal);
    vec3 n = nLen > 1e-5 ? vWorldNormal / nLen : vec3(0.0);
    vec3 viewDir = normalize(cameraPosition - vWorldPos);
    // the toon step
    float wrapDot = dot(uLightDir, n) * 0.5 + 0.5;
    float lit01 = clamp(wrapDot + v.z * 2.0 - 1.0, 0.0, 1.0);
    float shadowMask = 0.0;
    if (uFadeMode < 0.5) {
      float edge = uShadowThreshold * (1.0 - uShadowWidth);
      shadowMask = 1.0 - smooth01((lit01 - edge) / max(uShadowThreshold - edge, 1e-5));
    } else if (uFadeMode < 1.5) {
      float width = (1.0 - uShadowThreshold) * uShadowWidth;
      shadowMask = 1.0 - smooth01((lit01 - uShadowThreshold) / max(width, 1e-5));
    }
    #ifdef USE_FACE_SDF
    // the face SDF, straight or mirrored by the side the light is on (uHeadDot.x), against the head-space light (y)
    float sdfV = uHeadDot.x > 0.0 ? texture2D(uFaceShadowTex, vUv1).r : texture2D(uFaceShadowTex, vUv1 * vec2(-1.0, 1.0)).r;
    float faceThreshold = uHeadDot.y;
    float sdfShadow = 0.0;
    if (uFadeMode < 0.5) sdfShadow = smooth01((faceThreshold - sdfV) / max(uShadowWidth * (1.0 - sdfV), 1e-5));
    else if (uFadeMode < 1.5) sdfShadow = 1.0 - smooth01((sdfV - faceThreshold) / max(uShadowWidth * (1.0 - faceThreshold), 1e-5));
    shadowMask = max(shadowMask, sdfShadow);
    #endif
    vec3 shadowAlbedo = mix(c.rgb, s, uShadowTexWeight);
    vec3 baseCol = mix(gradeColor(c.rgb), shadowAlbedo * uShadowColor, shadowMask);
    // the two-step skin ramp on the shadow-mixed red
    float sr = mix(c.r, mix(c.r, s.r, uShadowTexWeight), shadowMask);
    vec3 skin1 = uShadowColor * uShadow1SkinColor;
    vec3 skin2 = uShadowColor * uShadow2SkinColor;
    vec3 skinCol = mix(skin2, mix(skin1, uDefaultSkinColor, clamp(sr * 2.0 - 1.0, 0.0, 1.0)), clamp(sr * 2.0, 0.0, 1.0));
    baseCol = mix(baseCol, gradeColor(skinCol), v.x >= 0.5 ? 1.0 : 0.0);
    // SekaiCharacterRimLight
    vec3 rimC = uRimColor.rgb * uRimColor.a;
    vec3 rimDirN = normalize(uRimDir);
    float dRim = dot(n, rimDirN);
    float lo = uRimShadowSharpness - 1.0;
    float hi = 1.0 - uRimShadowSharpness;
    float tShadowRim = smooth01((dRim - lo) / max(hi - lo, 1e-5));
    rimC = mix(rimC, uShadowRimColor.rgb * uShadowRimColor.a, tShadowRim * step(0.5, uRimUseShadowColor));
    float rimPower = (10.0 - uRimRange) * log2(1.0 - max(dot(n, viewDir), 0.0));
    float fres = rimPower <= 127.0 ? exp2(rimPower) : 0.0;
    float rimInfluence = gammaToLinear(uRimLightInfluence);
    fres = mix(fres, fres * max(dot(viewDir, uRimDir), 0.0), rimInfluence);
    fres = mix(fres, fres * (dRim < 0.05 ? 1.0 : -1.0), rimInfluence);
    baseCol += rimC * smooth01((fres - uRimThreshold) / max(uRimEdgeSmoothness, 1e-5)) * vColor.g;
    // Blinn specular, masked by ValueTex alpha
    if (uSpecularPower > 0.0) {
      vec3 h = normalize(viewDir + uLightDir);
      baseCol += uSpecularColor.rgb * uSpecularColor.a * pow(max(dot(h, n), 0.0), 10.0 / uSpecularPower) * v.w;
    }
    // the character ambient: hard light (0.5 grey = none), the intensities, the parts ambient
    vec3 mulPart = 2.0 * baseCol * uAmbientColor;
    vec3 scrPart = 1.0 - 2.0 * (1.0 - baseCol) * (1.0 - uAmbientColor);
    vec3 hl = vec3(baseCol.r >= 0.5 ? scrPart.r : mulPart.r, baseCol.g >= 0.5 ? scrPart.g : mulPart.g, baseCol.b >= 0.5 ? scrPart.b : mulPart.b);
    vec3 A = hl * uAmbientIntensity * uAllLightIntensity;
    vec3 scrB = 1.0 - 2.0 * (1.0 - A) * (1.0 - uPartsAmbientColor.rgb);
    gl_FragColor = vec4(mix(scrB, A * uPartsAmbientColor.rgb, uPartsAmbientColor.a), c.a);
  }
`;

const EYE_VERT = `
  #include <common>
  #include <morphtarget_pars_vertex>
  #include <skinning_pars_vertex>
  varying vec2 vUv;
  void main() {
    #include <beginnormal_vertex>
    #include <morphnormal_vertex>
    #include <skinbase_vertex>
    #include <skinnormal_vertex>
    #include <begin_vertex>
    #include <morphtarget_vertex>
    #include <skinning_vertex>
    vUv = uv;
    gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(transformed, 1.0);
  }
`;

const EYE_FRAG = `
  precision highp float;
  uniform sampler2D uMainTex;
  uniform vec4 uTintColor;
  uniform float uLightInfluence;
  uniform vec2 uUvOffset;
  varying vec2 vUv;
  ${CHARACTER_LIGHT_GLSL}
  void main() {
    // character-eye-controls.js eyeControlUv: the tile picked by the eye's tiling
    vec2 uv = vec2(vUv.x, 1.0 - vUv.y) + uUvOffset;
    vec4 c = texture2D(uMainTex, vec2(uv.x, 1.0 - uv.y));
    gl_FragColor = c * uTintColor;
    gl_FragColor.rgb = mix(gl_FragColor.rgb, characterLightColor(gl_FragColor.rgb), uLightInfluence);
  }
`;

const OUTLINE_VERT = `
  #include <common>
  #include <morphtarget_pars_vertex>
  #include <skinning_pars_vertex>
  uniform vec2 uOutlineWidth;
  uniform vec3 uOutlineFactor;
  uniform float uOutlineOffset;
  varying vec2 vUv;
  varying vec3 vShadeNormal;
  void main() {
    #include <beginnormal_vertex>
    #include <morphnormal_vertex>
    #include <skinbase_vertex>
    #include <skinnormal_vertex>
    vec3 shadeNormal = mat3(modelMatrix) * objectNormal;
    float shadeLength = length(shadeNormal);
    vShadeNormal = shadeLength > 1e-5 ? shadeNormal / shadeLength : vec3(0.0);
    #include <begin_vertex>
    #include <morphtarget_vertex>
    #include <skinning_vertex>
    vec4 wp = modelMatrix * vec4(transformed, 1.0);
    float t = clamp((length(wp.xyz - cameraPosition) - uOutlineFactor.x) * uOutlineFactor.y, 0.0, 1.0);
    t = min(t * uOutlineFactor.z, 1.0);
    float width = mix(uOutlineWidth.x, uOutlineWidth.y, t);
    // zero-length normals (mouth interior, hair card tips) don't extrude
    float nl = length(objectNormal);
    vec3 hullDir = nl > 1e-5 ? objectNormal / nl : vec3(0.0);
    transformed += hullDir * width * color.r;
    vUv = uv;
    gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(transformed, 1.0);
    gl_Position += projectionMatrix * viewMatrix * vec4(cameraPosition, 1.0) * (-0.01 * uOutlineOffset * color.b);
  }
`;

const OUTLINE_FRAG = `
  precision highp float;
  uniform sampler2D uMainTex;
  uniform sampler2D uShadowTex;
  uniform sampler2D uValueTex;
  uniform vec3 uLightDir;
  uniform vec3 uShadowColor;
  uniform float uShadowThreshold;
  uniform float uShadowTexWeight;
  uniform float uShadowWidth;
  uniform float uFadeMode;
  uniform vec3 uDefaultSkinColor;
  uniform vec3 uShadow1SkinColor;
  uniform vec3 uShadow2SkinColor;
  uniform vec4 uOutlineColor;
  uniform float uOutlineBlending;
  varying vec2 vUv;
  varying vec3 vShadeNormal;
  ${GRADE_GLSL}
  ${CHARACTER_LIGHT_GLSL}
  float smooth01(float x) { x = clamp(x, 0.0, 1.0); return x * x * (3.0 - 2.0 * x); }
  void main() {
    vec4 c = texture2D(uMainTex, vUv);
    float shadowR = texture2D(uShadowTex, vUv).r;
    vec3 v = texture2D(uValueTex, vUv).rgb;
    float lit01 = clamp(v.z * 2.0 - 1.0 + dot(uLightDir, vShadeNormal) * 0.5 + 0.5, 0.0, 1.0);
    float shadowMask = 0.0;
    if (uFadeMode < 0.5) {
      float edge = uShadowThreshold * (1.0 - uShadowWidth);
      shadowMask = 1.0 - smooth01((lit01 - edge) / max(uShadowThreshold - edge, 1e-5));
    } else if (uFadeMode < 1.5) {
      float width = (1.0 - uShadowThreshold) * uShadowWidth;
      shadowMask = 1.0 - smooth01((lit01 - uShadowThreshold) / max(width, 1e-5));
    }
    float sr = shadowMask * (shadowR - c.r) * uShadowTexWeight + c.r;
    vec3 skin1 = uShadowColor * uShadow1SkinColor;
    vec3 skin2 = uShadowColor * uShadow2SkinColor;
    vec3 skinCol = mix(skin2, mix(skin1, uDefaultSkinColor, clamp(sr * 2.0 - 1.0, 0.0, 1.0)), clamp(sr * 2.0, 0.0, 1.0));
    vec3 base = mix(gradeColor(c.rgb), gradeColor(skinCol), v.x >= 0.5 ? 1.0 : 0.0);
    gl_FragColor = vec4(mix(uOutlineColor.rgb * uOutlineColor.a, characterLightColor(base), uOutlineBlending), 1.0);
  }
`;

const v3 = (a: number[] | undefined, d: number[]) => new THREE.Vector3().fromArray(a ?? d);
const v4 = (a: number[] | undefined, d: number[]) => new THREE.Vector4(...(a ?? d).slice(0, 3), (a ?? d)[3] ?? 1);

/** The surface uniforms a toon mesh and its outline share. */
function surfaceUniforms(p: MaterialParams, tex: Record<string, THREE.Texture>, g: Globals) {
  const f = p.floats ?? {};
  const col = p.colors ?? {};
  const t = p.textures ?? {};
  return {
    uMainTex: { value: tex[t._MainTex] ?? null },
    uShadowTex: { value: tex[t._ShadowTex] ?? null },
    uValueTex: { value: tex[t._ValueTex] ?? null },
    uLightDir: g.lightDir,
    uShadowColor: g.shadowColor,
    uShadowThreshold: g.shadowThreshold,
    uShadowTexWeight: f._ShadowTexWeight === undefined || f._ShadowTexWeight === 1 ? g.shadowTexWeight : { value: f._ShadowTexWeight },
    uShadowWidth: f._ShadowWidth ? { value: f._ShadowWidth } : g.shadowWidth,
    uFadeMode: g.fadeMode,
    uDefaultSkinColor: { value: v3(col._DefaultSkinColor, [0.992188, 0.960938, 0.921875]) },
    uShadow1SkinColor: { value: v3(col._Shadow1SkinColor, [0.890625, 0.769531, 0.796875]) },
    uShadow2SkinColor: { value: v3(col._Shadow2SkinColor, [0.796875, 0.59375, 0.636719]) },
    uHueSinAngle: { value: f._HueSinAngle ?? 0 },
    uHueCosAngle: { value: f._HueCosAngle ?? 1 },
    uSaturation: { value: f._Saturation ?? 0.5 },
    uValue: { value: f._Value ?? 0.5 },
    uContrast: { value: f._Contrast ?? 0.5 },
    uAmbientColor: g.ambientColor,
    uAmbientIntensity: g.ambientIntensity,
    uAllLightIntensity: g.allLightIntensity,
    uCharacterLighting: g.characterLighting,
    uPartsAmbientColor: { value: v4(col._PartsAmbientColor, [1, 1, 1, 1]) },
  };
}

function toonMaterial(p: MaterialParams, tex: Record<string, THREE.Texture>, g: Globals) {
  const f = p.floats ?? {};
  const sdf = (f._UseFaceSDF ?? 0) >= 0.5 && p.textures?._FaceShadowTex ? tex[p.textures._FaceShadowTex] : null;
  return new THREE.ShaderMaterial({
    name: p.role ?? "toon",
    vertexShader: TOON_VERT,
    fragmentShader: TOON_FRAG,
    uniforms: {
      ...surfaceUniforms(p, tex, g),
      ...(sdf ? { uFaceShadowTex: { value: sdf } } : {}),
      uHeadDot: g.headDot,
      // the Toon (v1) program has no specular
      uSpecularColor: g.specularColor,
      uSpecularPower: { value: p.shader === "Sekai/Live/Character/Toon" ? 0 : f._SpecularPower ?? 0 },
      uRimColor: g.rimColor,
      uRimDir: g.rimDir,
      uRimRange: g.rimRange,
      uRimEdgeSmoothness: g.rimEdgeSmoothness,
      uRimLightInfluence: g.rimLightInfluence,
      uRimUseShadowColor: g.rimUseShadowColor,
      uShadowRimColor: g.shadowRimColor,
      uRimShadowSharpness: g.rimShadowSharpness,
      uRimThreshold: { value: f._RimThreshold ?? 0.2 },
    },
    vertexColors: true,
    defines: sdf ? { USE_FACE_SDF: "" } : {},
  });
}

function eyeMaterial(p: MaterialParams, tex: Record<string, THREE.Texture>, g: Globals, highlight: boolean, tiling: Tiling | undefined) {
  const f = p.floats ?? {};
  // character-eye-math.js eyeTileOffset as recovered (row by TileY; every tiling in the data is square: 2×2, 5×5)
  const tx = Math.trunc(tiling?.TileX ?? 0), ty = Math.trunc(tiling?.TileY ?? 0), s = Math.trunc(tiling?.Sample ?? 0);
  const offset = tx && ty ? new THREE.Vector2((s % tx) / tx, 1 - Math.trunc(s / ty) / ty) : new THREE.Vector2();
  const m = new THREE.ShaderMaterial({
    name: p.role ?? "eye",
    vertexShader: EYE_VERT,
    fragmentShader: EYE_FRAG,
    uniforms: {
      uMainTex: { value: tex[p.textures?._MainTex ?? ""] ?? null },
      uTintColor: { value: v4(p.colors?._TintColor, [1, 1, 1, 1]) },
      uLightInfluence: { value: (highlight ? f._LightInfluenceForEyeHighlight : f._LightInfluence) ?? 1 },
      uUvOffset: { value: offset },
      uAmbientColor: g.ambientColor,
      uAmbientIntensity: g.ambientIntensity,
      uAllLightIntensity: g.allLightIntensity,
      uCharacterLighting: g.characterLighting,
      uPartsAmbientColor: { value: v4(p.colors?._PartsAmbientColor, [1, 1, 1, 1]) },
    },
  });
  if (highlight) {
    m.transparent = true;
    m.depthWrite = false;
    m.blending = THREE.AdditiveBlending;
  }
  return m;
}

/** outline.js createOutlineMesh: the back-face hull, sharing the mesh's skeleton and morphs. */
function outlineMesh(src: THREE.Mesh, p: MaterialParams, tex: Record<string, THREE.Texture>, g: Globals) {
  const mat = new THREE.ShaderMaterial({
    name: `${p.role ?? "toon"}-outline`,
    vertexShader: OUTLINE_VERT,
    fragmentShader: OUTLINE_FRAG,
    uniforms: {
      ...surfaceUniforms(p, tex, g),
      uOutlineWidth: g.outlineWidth,
      uOutlineFactor: g.outlineFactor,
      uOutlineOffset: { value: 0 },
      uOutlineColor: g.outlineColor,
      uOutlineBlending: g.outlineBlending,
    },
    vertexColors: true,
    side: THREE.BackSide,
  });
  const s = src as THREE.SkinnedMesh;
  let mesh: THREE.Mesh;
  if (s.isSkinnedMesh) {
    const skinned = new THREE.SkinnedMesh(s.geometry, mat);
    skinned.bind(s.skeleton, s.bindMatrix);
    mesh = skinned;
  } else {
    mesh = new THREE.Mesh(src.geometry, mat);
    mesh.position.copy(src.position);
    mesh.quaternion.copy(src.quaternion);
    mesh.scale.copy(src.scale);
  }
  if (src.morphTargetInfluences) {
    mesh.morphTargetInfluences = src.morphTargetInfluences;
    mesh.morphTargetDictionary = src.morphTargetDictionary;
  }
  mesh.frustumCulled = false;
  mesh.renderOrder = src.renderOrder - 1;
  mesh.name = `${src.name}_outline`;
  src.parent!.add(mesh);
  return mesh;
}

// ---- loader.js ConstraintDriver / ExtraBoneDriver ----

const _q = new THREE.Quaternion(), _qp = new THREE.Quaternion(), _qd = new THREE.Quaternion(), _qs = new THREE.Quaternion();
const _qw = new THREE.Quaternion(), _qLook = new THREE.Quaternion(), _qUp = new THREE.Quaternion();
const _m = new THREE.Matrix4(), _mT = new THREE.Matrix4(), _mA = new THREE.Matrix4(), _mB = new THREE.Matrix4();
const _p = new THREE.Vector3(), _a = new THREE.Vector3(), _t = new THREE.Vector3(), _up = new THREE.Vector3();
const _x = new THREE.Vector3(), _y = new THREE.Vector3(), _z = new THREE.Vector3();

function basisFrom(fwd: THREE.Vector3, upHint: THREE.Vector3, out: THREE.Matrix4) {
  _z.copy(fwd).normalize();
  _x.crossVectors(upHint, _z);
  if (_x.lengthSq() < 1e-8) _x.crossVectors(_y.set(1, 0, 0), _z);
  _x.normalize();
  _y.crossVectors(_z, _x);
  return out.makeBasis(_x, _y, _z);
}

interface Constraint {
  type: string;
  node: THREE.Object3D;
  src: THREE.Object3D;
  sources: { node: THREE.Object3D; weight: number }[] | null;
  weight: number;
  restLocal: THREE.Quaternion;
  offset: THREE.Quaternion;
  restPosition: THREE.Vector3;
  positionOffset: THREE.Vector3;
  aimVector: THREE.Vector3;
  upVector: THREE.Vector3;
  worldUpVector: THREE.Vector3;
  worldUpObject: THREE.Object3D | null;
}

function constraintDriver(pathMap: Map<string, THREE.Object3D>, defs: ConstraintDef[] = []) {
  const items: Constraint[] = [];
  for (const c of defs) {
    if (!c.m_Enabled || !c.m_Active) continue;
    const node = pathMap.get(c.node);
    if (!node?.parent) continue;
    const sources = (c.m_Sources ?? [])
      .map((s) => ({ node: pathMap.get(s.sourceTransform)!, weight: s.weight ?? 1 }))
      .filter((s) => s.node && s.weight > 0);
    if (!sources.length) continue;
    const aim = unityVec(c.m_AimVector ?? { x: 1 });
    const up = unityVec(c.m_UpVector ?? { y: 1 });
    items.push({
      type: c.type, node, src: sources[0].node,
      sources: sources.length > 1 || c.type === "PositionConstraint" ? sources : null,
      weight: c.m_Weight ?? 1,
      restLocal: unityEulerToQuat(c.m_RotationAtRest),
      offset: unityEulerToQuat(c.type === "ParentConstraint" ? c.m_RotationOffsets?.[0] : c.m_RotationOffset),
      restPosition: unityVec(c.m_TranslationAtRest),
      positionOffset: unityVec(c.type === "ParentConstraint" ? c.m_TranslationOffsets?.[0] : c.m_TranslationOffset),
      aimVector: aim.lengthSq() < 1e-8 ? aim.set(1, 0, 0) : aim,
      upVector: up.lengthSq() < 1e-8 ? up.set(0, 1, 0) : up,
      worldUpVector: unityVec(c.m_WorldUpVector ?? { y: 1 }),
      worldUpObject: c.m_WorldUpObject ? pathMap.get(c.m_WorldUpObject) ?? null : null,
    });
  }
  return () => {
    for (const it of items) {
      it.src.updateWorldMatrix(true, false);
      it.node.parent!.updateWorldMatrix(true, false);
      if (it.type === "PositionConstraint") {
        let total = 0;
        _p.set(0, 0, 0);
        for (const s of it.sources!) {
          s.node.updateWorldMatrix(true, false);
          _p.addScaledVector(_a.setFromMatrixPosition(s.node.matrixWorld), s.weight);
          total += s.weight;
        }
        it.node.parent!.worldToLocal(_p.divideScalar(total)).add(it.positionOffset);
        it.node.position.lerpVectors(it.restPosition, _p, it.weight);
        continue;
      }
      _qp.setFromRotationMatrix(_m.extractRotation(it.node.parent!.matrixWorld)).invert();
      if (it.type === "RotationConstraint" || it.type === "ParentConstraint") {
        _q.setFromRotationMatrix(_m.extractRotation(it.src.matrixWorld));
        if (it.sources) {
          const w0 = it.sources[0].weight;
          _qs.copy(_q);
          _q.set(_q.x * w0, _q.y * w0, _q.z * w0, _q.w * w0);
          for (let i = 1; i < it.sources.length; i++) {
            const s = it.sources[i];
            s.node.updateWorldMatrix(true, false);
            _qw.setFromRotationMatrix(_m.extractRotation(s.node.matrixWorld));
            const w = _qw.dot(_qs) < 0 ? -s.weight : s.weight;
            _q.set(_q.x + _qw.x * w, _q.y + _qw.y * w, _q.z + _qw.z * w, _q.w + _qw.w * w);
          }
          _q.normalize();
        }
        _qd.copy(_qp).multiply(_q.multiply(it.offset));
        if (it.type === "ParentConstraint") {
          it.node.parent!.worldToLocal(_p.copy(it.positionOffset).applyMatrix4(it.src.matrixWorld));
          it.node.position.lerpVectors(it.restPosition, _p, it.weight);
        }
      } else if (it.type === "AimConstraint") {
        _mT.makeTranslation(it.node.position.x, it.node.position.y, it.node.position.z);
        _p.setFromMatrixPosition(_m.copy(it.node.parent!.matrixWorld).multiply(_mT));
        _a.setFromMatrixPosition(it.src.matrixWorld);
        if (it.sources) {
          let total = it.sources[0].weight;
          _a.multiplyScalar(total);
          for (let i = 1; i < it.sources.length; i++) {
            const s = it.sources[i];
            s.node.updateWorldMatrix(true, false);
            _a.addScaledVector(_t.setFromMatrixPosition(s.node.matrixWorld), s.weight);
            total += s.weight;
          }
          _a.divideScalar(total);
        }
        _a.sub(_p);
        if (_a.lengthSq() < 1e-10) continue;
        _a.normalize();
        _up.copy(it.worldUpVector);
        if (it.worldUpObject) {
          it.worldUpObject.updateWorldMatrix(true, false);
          _up.applyQuaternion(_qUp.setFromRotationMatrix(_m.extractRotation(it.worldUpObject.matrixWorld)));
        }
        basisFrom(it.aimVector, it.upVector, _mA);
        basisFrom(_a, _up, _mB);
        _qLook.setFromRotationMatrix(_mB.multiply(_mA.transpose()));
        _qd.copy(_qp).multiply(_qLook.multiply(it.offset));
      } else continue;
      it.node.quaternion.copy(it.restLocal).slerp(_qd, it.weight);
    }
  };
}

function extraBoneDriver(pathMap: Map<string, THREE.Object3D>, defs: Components["extraBones"] = []) {
  const items = defs.flatMap((e) => {
    const node = pathMap.get(e.node);
    const ref = pathMap.get(e.referenceBone);
    if (!e.m_Enabled || !node || !ref) return [];
    const axis = e.axisX ? new THREE.Vector3(1, 0, 0) : e.axisY ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
    return [{ node, ref, axis, coefficient: e.coefficient || 0, restLocal: node.quaternion.clone() }];
  });
  const twist = new THREE.Quaternion();
  return () => {
    for (const it of items) {
      // extra-bone-twist.js: the reference bone's twist about the axis
      const q = it.ref.quaternion;
      const proj = it.axis.x ? q.x : it.axis.y ? q.y : q.z;
      const angle = q.w < 0 ? 2 * Math.atan2(-proj, -q.w) : 2 * Math.atan2(proj, q.w);
      it.node.quaternion.copy(it.restLocal).multiply(twist.setFromAxisAngle(it.axis, angle * it.coefficient));
    }
  };
}

// ---- springs: the parts' SekaiSpringBone / SpringManager / colliders as the vendored UTJ port's node extras ----

/** spring-collider-groups.js: a SekaiSpringBone's colliderFlag bits pick the body's collider groups by name */
const COLLIDER_GROUPS = ["CL_Hip", "CL_Chest", "CL_Left_Arm", "CL_Right_Arm", "CL_Left_Elbow", "CL_Right_Elbow"];

function tagSprings(parts: { comp: Components; resolve: (p: string) => THREE.Object3D | undefined }[]) {
  const index = new Map<THREE.Object3D, number>();
  const id = (n: THREE.Object3D) => {
    if (!index.has(n)) {
      index.set(n, index.size);
      n.userData.utjNode = index.get(n);
    }
    return index.get(n)!;
  };
  // the body's colliders, for colliderFlag
  const flagged: { node: THREE.Object3D; capsule: boolean }[] = [];
  for (const { comp, resolve } of parts) {
    for (const c of comp.colliders ?? []) {
      const node = resolve(c.node);
      if (!c.m_Enabled || !node) continue;
      const capsule = c.class === "SpringCapsuleCollider";
      node.userData.utjSpringCollider = { type: capsule ? "capsule" : "sphere", radius: c.radius, height: c.height ?? 0 };
      id(node);
      flagged.push({ node, capsule });
    }
  }
  let bones = 0;
  for (const { comp, resolve } of parts) {
    const byNode = new Map((comp.springBones ?? []).map((b) => [b.node, b]));
    for (const m of comp.springManagers ?? []) {
      const node = resolve(m.node);
      if (!m.m_Enabled || !node) continue;
      const list: number[] = [];
      for (const path of m.springBones) {
        const b = byNode.get(path);
        const bn = resolve(path);
        if (!b?.m_Enabled || !bn) continue;
        const ids = (paths?: string[]) => (paths ?? []).map(resolve).filter((n): n is THREE.Object3D => !!n).map(id);
        const spheres = ids(b.sphereColliders);
        const capsules = ids(b.capsuleColliders);
        const mask = Number.isInteger(b.colliderFlag) ? b.colliderFlag! & 0x3f : 0;
        COLLIDER_GROUPS.forEach((prefix, bit) => {
          if (!(mask & (1 << bit))) return;
          for (const c of flagged) if (c.node.name.startsWith(prefix)) (c.capsule ? capsules : spheres).push(id(c.node));
        });
        bn.userData.utjSpringBone = {
          stiffnessForce: b.stiffnessForce, dragForce: b.dragForce, springConstant: b.SpringConstant,
          springForce: [-(b.springForce.x ?? 0), b.springForce.y ?? 0, b.springForce.z ?? 0],
          pivotNode: b.pivotNode && resolve(b.pivotNode) ? id(resolve(b.pivotNode)!) : null,
          angularStiffness: b.angularStiffness,
          yAngleLimits: { active: !!b.yAngleLimits.active, min: b.yAngleLimits.min, max: b.yAngleLimits.max },
          zAngleLimits: { active: !!b.zAngleLimits.active, min: b.zAngleLimits.min, max: b.zAngleLimits.max },
          lengthLimitTargets: ids(b.lengthLimitTargets), radius: b.radius,
          sphereColliders: spheres, capsuleColliders: capsules,
        };
        list.push(id(bn));
        bones++;
      }
      node.userData.utjSpringManager = {
        isPaused: !!m.isPaused, simulationFrameRate: m.simulationFrameRate, dynamicRatio: m.dynamicRatio,
        gravity: [-(m.gravity.x ?? 0), m.gravity.y ?? 0, m.gravity.z ?? 0], bounce: m.bounce, friction: m.friction,
        enableAngleLimits: !!m.enableAngleLimits, enableCollision: !!m.enableCollision,
        enableLengthLimits: !!m.enableLengthLimits, collideWithGround: !!m.collideWithGround, springBones: list,
      };
    }
  }
  return bones;
}

// ---- the performer ----

const FACE_CHAIN = ["Position", "Hip", "Waist", "Spine", "Chest", "Neck", "Head"];

/**
 * A part as loaded, shared by every performer wearing it (a dancer and her inserts, as the game builds each
 * CharacterModel from the same prefabs): the scene to clone, its bone paths, the material names of its meshes,
 * its geometry and textures (freed with the last user).
 */
interface LoadedPart {
  base: string;
  sidecar: Sidecar;
  scene: THREE.Object3D;
  routes: Map<string, number[]>;
  /** each mesh's glTF material name, by the mesh's route (the clones get new materials) */
  materialNames: Map<string, string>;
  geometries: Set<THREE.BufferGeometry>;
  /** the sidecar's textures by file name (raw colour, gamma space like the stage) */
  textures: Record<string, THREE.Texture>;
  users: number;
}
const parts = new Map<string, Promise<LoadedPart>>();

async function loadPart(base: string, kind: "body" | "face"): Promise<LoadedPart> {
  const [sidecar, gltf] = await Promise.all([json<Sidecar>(`${base}/model.json`), loader.loadAsync(`${base}/model.glb`)]);
  const part = kind === "body" ? sidecar.parts.body : sidecar.parts.face ?? sidecar.parts.hair;
  if (!part) throw new Error(`${base}: not a ${kind === "body" ? "body" : "face / hair"} part`);
  const routes = buildPathRoutes(gltf as never, part.rootNode);
  const materialNames = new Map<string, string>();
  const geometries = new Set<THREE.BufferGeometry>();
  const meshRoute = (o: THREE.Object3D) => {
    const r: number[] = [];
    for (let n = o; n !== gltf.scene && n.parent; n = n.parent) r.unshift(n.parent.children.indexOf(n));
    return r.join("/");
  };
  gltf.scene.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    const mat = m.material as THREE.Material;
    materialNames.set(meshRoute(m), mat.name);
    mat.dispose();
    geometries.add(m.geometry);
    // vertex colours exported 0–255 (loader.js assembleCharacter); only plain float data is rescaled
    const col = m.geometry.getAttribute("color") as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
    if (col && !(col as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute && !col.normalized && col.array instanceof Float32Array) {
      const arr = col.array;
      let max = 0;
      for (let i = 0; i < arr.length; i++) max = Math.max(max, arr[i]);
      if (max > 1.001) {
        for (let i = 0; i < arr.length; i++) arr[i] /= 255;
        col.needsUpdate = true;
      }
    }
  });
  const textures: Record<string, THREE.Texture> = {};
  await Promise.all(
    Object.values(sidecar.textures ?? {}).map(async (e) => {
      const tex = await texLoader.loadAsync(`${base}/textures/${e.file}`);
      tex.flipY = false;
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.colorSpace = THREE.NoColorSpace;
      textures[e.file] = tex;
    }),
  );
  return { base, sidecar, scene: gltf.scene, routes, materialNames, geometries, textures, users: 0 };
}

async function acquirePart(base: string, kind: "body" | "face"): Promise<LoadedPart> {
  let p = parts.get(base);
  if (!p) {
    p = loadPart(base, kind);
    p.catch(() => parts.delete(base));
    parts.set(base, p);
  }
  const part = await p;
  part.users++;
  return part;
}

function releasePart(part: LoadedPart) {
  if (--part.users > 0) return;
  parts.delete(part.base);
  for (const g of part.geometries) g.dispose();
  for (const t of Object.values(part.textures)) t.dispose();
}

export async function loadPjskPerformer(a: PjskAssembly): Promise<PjskPerformer> {
  const [body, face] = await Promise.all([acquirePart(a.bodyUrl, "body"), acquirePart(a.faceUrl, "face").catch((e) => e as Error)]);
  if (face instanceof Error) {
    releasePart(body);
    throw face;
  }
  const bodyPart = body.sidecar.parts.body!;
  const facePart = (face.sidecar.parts.face ?? face.sidecar.parts.hair)!;
  const skin = skinColors(a.faceUrl);
  const withSkin = (mats: Record<string, MaterialParams>) =>
    skin ? Object.fromEntries(Object.entries(mats).map(([k, m]) => [k, { ...m, colors: { ...m.colors, ...skin } }])) : mats;

  // the assembly: the root carries her height (so the springs see it, see pose), clones of the parts under it
  const model = new THREE.Group();
  model.name = "pjsk-performer";
  const bodyScene = cloneSkinned(body.scene);
  const faceScene = cloneSkinned(face.scene);
  model.add(bodyScene, faceScene);
  const bodyPaths = resolveRoutes(bodyScene, body.routes);
  const facePaths = resolveRoutes(faceScene, face.routes);

  const g = createGlobals();
  const eyeDefaults = facePart.components?.eyes?.[0];
  const morphMeshes: THREE.Mesh[] = [];
  for (const [scene, part, mats] of [[bodyScene, body, withSkin(bodyPart.materials)], [faceScene, face, withSkin(facePart.materials)]] as const) {
    const meshes: { mesh: THREE.Mesh; route: string }[] = [];
    const walk = (o: THREE.Object3D, route: string) => {
      if ((o as THREE.Mesh).isMesh) meshes.push({ mesh: o as THREE.Mesh, route });
      o.children.forEach((c, i) => walk(c, route ? `${route}/${i}` : `${i}`));
    };
    walk(scene, "");
    for (const { mesh: o, route } of meshes) {
      o.frustumCulled = false;
      if (o.morphTargetDictionary) morphMeshes.push(o);
      const name = part.materialNames.get(route) ?? "";
      const p = mats[name];
      if (!p) {
        o.material = new THREE.MeshBasicMaterial({ color: 0xff00ff });
        console.warn(`[mv] PJSK part mesh ${o.name}: no material ${name}`);
        continue;
      }
      // each part's materials take that part's textures (file names can repeat across parts)
      const textures = part.textures;
      if (p.role === "eyeBase" || p.role === "eyeHighlight") {
        const hl = p.role === "eyeHighlight";
        o.material = eyeMaterial(p, textures, g, hl, hl ? eyeDefaults?.highlightTiling : eyeDefaults?.baseTiling);
        o.renderOrder = hl ? 3 : 2;
      } else {
        o.material = toonMaterial(p, textures, g);
        o.renderOrder = p.role === "hair" ? 5 : p.role === "eyelash" || p.role === "eyebrow" ? 1 : 0;
        outlineMesh(o, p, textures, g);
      }
    }
  }

  // the face chain follows the body's (character-face-sync.js)
  const chain: [THREE.Object3D, THREE.Object3D][] = [];
  {
    let bp = "", fp = "";
    for (const name of FACE_CHAIN) {
      bp = bp === "" ? "Position" : bp === "Position" ? "Position/PositionOffset/Hip" : `${bp}/${name}`;
      fp = fp === "" ? "Position" : `${fp}/${name}`;
      const b = bodyPaths.get(bp), f = facePaths.get(fp);
      if (b && f) chain.push([b, f]);
    }
  }
  const syncMatrix = new THREE.Matrix4();
  const syncFace = () => {
    for (const [b, f] of chain) {
      b.updateWorldMatrix(true, false);
      f.parent!.updateWorldMatrix(true, false);
      syncMatrix.copy(f.parent!.matrixWorld).invert().multiply(b.matrixWorld).decompose(f.position, f.quaternion, f.scale);
    }
  };
  const bodyConstraints = constraintDriver(bodyPaths, bodyPart.components?.constraints);
  // face constraints may name body sources by their bone name (loader.js sourceByName)
  const faceLookup = new Map(facePaths);
  for (const [path, n] of bodyPaths) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (!faceLookup.has(name)) faceLookup.set(name, n);
  }
  const faceConstraints = constraintDriver(faceLookup, facePart.components?.constraints);
  const extraBones = extraBoneDriver(bodyPaths, bodyPart.components?.extraBones);

  // the rest pose, then the springs on it
  const position = bodyPaths.get("Position") ?? null;
  const offsetValue = bodyPaths.get("Position/OffsetValue") ?? null;
  const positionOffset = bodyPaths.get("Position/PositionOffset") ?? null;
  const head = facePaths.get("Position/Hip/Waist/Spine/Chest/Neck/Head") ?? null;
  model.updateMatrixWorld(true);
  syncFace();
  model.updateMatrixWorld(true);
  tagSprings([
    { comp: bodyPart.components ?? {}, resolve: (p) => bodyPaths.get(p) },
    { comp: facePart.components ?? {}, resolve: (p) => facePaths.get(p) ?? bodyPaths.get(p) },
  ]);
  const springs: UtjSpringBones | null = createUtjSpringBones(model);

  const morphTargets = morphMeshes.flatMap((mesh) => Object.entries(mesh.morphTargetDictionary!).map(([shape, i]) => ({ mesh, shape, i })));
  const shapes = new Map<string, number>();
  const headQ = new THREE.Quaternion();
  const headUp = new THREE.Vector3();
  const toLight = new THREE.Vector3();
  let lastT: number | undefined;
  let disposed = false;

  /** character-head-light-math.js unityEulerYaw: a quaternion's Unity yaw in degrees [0, 360) */
  const unityYaw = (x: number, y: number, z: number, w: number) => {
    const yz = y * z, xw = x * w;
    let num: number, den: number;
    if (Math.abs(yz - xw) < 0.499999) {
      num = 2 * (x * z + y * w);
      den = w * w + z * z - x * x - y * y;
    } else {
      const aa = xw - yz, bb = x * y - z * w, cc = yz + xw, dd = x * y + z * w;
      num = dd * cc + aa * bb;
      den = aa * cc - dd * bb;
    }
    const deg = (Math.atan2(num, den) * 180) / Math.PI;
    return deg < -0.0057 ? deg + 360 : deg > 359.994 ? deg - 360 : deg;
  };

  return {
    model,
    hips: bodyPaths.get("Position/PositionOffset/Hip") ?? null,
    pose(ref, clip, heightM) {
      // her height on the root and Position's formation spot divided by it, so the springs (which take the
      // root's scale) see the same scaled character the game does with Position scaled
      model.position.copy(ref.root.position);
      model.scale.setScalar(heightM);
      for (const [path, n] of bodyPaths) {
        const r = ref.byPath.get(path);
        if (!r) continue;
        n.position.copy(r.position);
        n.quaternion.copy(r.quaternion);
        n.scale.copy(r.scale);
      }
      if (position) {
        position.position.divideScalar(heightM);
        position.scale.setScalar(1);
      }
      // the heel lift, unless the clip moves PositionOffset itself (mv-player.js createDancerRig)
      if (a.heel && offsetValue && positionOffset && !clip.bones.get("Position/PositionOffset")?.pos) {
        positionOffset.position.copy(offsetValue.position);
      }
    },
    face(clip, t) {
      sampleFaceShapes(clip, t, shapes);
      for (const { mesh, shape, i } of morphTargets) mesh.morphTargetInfluences![i] = Math.min(1, Math.max(0, shapes.get(shape) ?? 0));
    },
    afterPose(t, springsOn = true) {
      extraBones();
      bodyConstraints();
      model.updateMatrixWorld(true);
      syncFace();
      faceConstraints();
      model.updateMatrixWorld(true);
      if (springs) {
        const dt = t === undefined || lastT === undefined ? 0 : t - lastT;
        if (t !== undefined && (dt < 0 || dt > 0.5)) springs.reset();
        if (springsOn) springs.update(Math.max(0, Math.min(dt, 0.1)));
        else springs.reset();
        if (t !== undefined) lastT = t;
      }
    },
    setLight(l) {
      // the members' toon light direction (toward the light), as the stage sets it
      const mp = toonGlobals._MainLightPosition.value as THREE.Vector4;
      toLight.set(mp.x, mp.y, mp.z);
      if (toLight.lengthSq() > 1e-10) g.lightDir.value.copy(toLight.normalize());
      // the face SDF's light values (loader.js updateHeadDot), from this frame's light and the posed head
      if (head) {
        head.getWorldQuaternion(headQ);
        headUp.set(0, 1, 0).applyQuaternion(headQ);
        const L = g.lightDir.value;
        const hn = Math.hypot(headUp.x, headUp.z), ln = Math.hypot(L.x, L.z);
        // the light's Unity yaw (stage.lightEulerY), from the same direction: Cleista's default lightDir
        // (-0.6124, 0.7071, 0.3536) goes with lightEulerY 60
        const lightYaw = ((((Math.atan2(-L.x, L.z) * 180) / Math.PI) % 360) + 360) % 360;
        g.headDot.value.set(
          hn > 1e-5 && ln > 1e-5 ? -(headUp.x * L.x + headUp.z * L.z) / (hn * ln) : 0,
          1 - Math.abs(Math.abs(lightYaw - unityYaw(headQ.x, -headQ.y, -headQ.z, headQ.w)) - 180) / 180,
          0,
          0,
        );
      }
      g.characterLighting.value = l ? 1 : 0;
      g.ambientColor.value.set(...(l?.ambient ?? ([0.5, 0.5, 0.5] as const)));
      g.ambientIntensity.value = l?.intensity ?? 1;
      const rim = l?.rim;
      if (rim) {
        g.rimColor.value.fromArray(rim.color);
        g.shadowRimColor.value.fromArray(rim.shadowColor);
        g.rimUseShadowColor.value = rim.useShadowColor ? 1 : 0;
        g.rimDir.value.copy(rim.dir);
        g.rimRange.value = rim.range;
        g.rimLightInfluence.value = rim.lightInfluence;
        g.rimEdgeSmoothness.value = rim.edgeSmoothness;
        g.rimShadowSharpness.value = rim.shadowSharpness;
      } else {
        // no rim light in the MV: none on her (the members get none either)
        g.rimColor.value.set(1, 1, 1, 0);
        g.shadowRimColor.value.set(0, 0, 0, 0);
      }
      g.outlineColor.value.fromArray(l?.outline?.color ?? [0, 0, 0, 1]);
      g.outlineBlending.value = l?.outline?.blending ?? 0.5;
    },
    setFov(fovDeg) {
      g.outlineFactor.value.z = fovDeg / fovCurve(fovDeg);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      model.removeFromParent();
      const skeletons = new Set<THREE.Skeleton>();
      model.traverse((o) => {
        const m = o as THREE.SkinnedMesh;
        if (!m.isMesh) return;
        (m.material as THREE.Material).dispose();
        if (m.isSkinnedMesh) skeletons.add(m.skeleton);
      });
      for (const s of skeletons) s.dispose();
      // the shared geometry and textures go with the parts' last user
      releasePart(body);
      releasePart(face);
    },
  };
}
