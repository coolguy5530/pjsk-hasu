/**
 * The MV's stage (`pjsk-3d-stage/1`: stage.json + stage.glb + textures, from the game's live_pv/model/stage,
 * stage_decoration and timeline bundles): the venue, its decorations and their animation (lasers, light
 * rigs, screens: 1–2 thousand tracks per song), and the character light the song's timeline drives.
 *
 * Materials: the stage shaders (Sekai/Live/Stage/LightMap, Brightness/ColorMap[-Add], Brightness/Monitor) as
 * three's basic material doing the game's gamma-space product: textures are read raw, the lightmap
 * multiplies in as is (three divides it by π: lightMapIntensity = π undoes that), and the output isn't
 * colour-converted. The Brightness shaders' `_Intensity` feeds only the bloom's brightness target (brightnessScale),
 * as their recovered GLSL has it (pjsk.cleista.cc's stage-shader-programs.js). Monitors show their texture (the game feeds them the sub
 * camera). The game's own stage programs replace these in phase 4 (CLAUDE.md).
 *
 * Tracks: transforms, GameObject active, renderer enabled, and material properties (`material._MainTex_ST.x`,
 * `_LightMapTex_ST`, `_Color.r`, `_Intensity` …, on a copy of the material per renderer, as Unity's animated
 * renderer properties are) (tracks.ts). The light tracks' DirectionalLight rotation sets the members' toon light
 * direction (PJSK's light transform points at the light).
 *
 * Camera decoration (the `CameraDecoration` root: things on the camera, e.g. a frame or leaves in front of the
 * lens): as Sekai.CameraDecoration does, on the MV camera 0.15 m ahead (Setup), scaled by 0.15 · tan(vfov / 2)
 * (LateUpdate); nodes with a CopyTransform of `mainCam` take the camera's pose.
 */
import * as THREE from "three";
import { GLTFLoader, type GLTFParser } from "three/examples/jsm/loaders/GLTFLoader.js";
import { toonGlobals } from "../../vendor/hasu/engine/gameToonMaterial";
import { createStageControllers, type ControllerDef } from "./controllers";
import { createHeightFog, type HeightFog, type HeightFogJson } from "./heightFog";
import { loadLensFlares, type LensFlares, type LensFlaresJson } from "./lensFlares";
import { animatedBool, blend, clipWeight, groupTracks, holdHandedOverTracks, sampleGroup, type Track, type Value } from "./tracks";

interface TextureSpec {
  uri?: string;
  scale?: number[];
  offset?: number[];
}

interface MaterialDef {
  name: string;
  shader: string;
  color?: number[];
  emissive?: number[];
  transparent?: boolean;
  additive?: boolean;
  alphaTest?: number;
  depthWrite?: boolean;
  depthTest?: boolean;
  side?: string;
  renderQueue?: number;
  blend?: { src?: number; dst?: number; srcAlpha?: number; dstAlpha?: number };
  textures?: Record<string, TextureSpec>;
  floats?: Record<string, number>;
  colors?: Record<string, number[]>;
}

interface StageJson {
  format: "pjsk-3d-stage/1";
  materials: Record<string, MaterialDef>;
  nodes: { id: string; active?: boolean | number; rendererEnabled?: boolean | number }[];
  tracks?: Track[];
  lightTracks?: Track[];
  monitors?: MonitorDef[];
  heightFog?: HeightFogJson;
  lensFlares?: LensFlaresJson;
  waterCaustics?: { enabled?: boolean; texture?: { uri: string }; defaults?: Record<string, number>; curves?: Track[] };
  /** StageObjDrawCameraSelect tracks: which cameras draw a node (and everything under it) when */
  cameraVisibility?: {
    target: { kind: string; node?: string };
    defaultMode?: number;
    selectionPolicy?: string;
    schedules?: { start: number; duration: number; muted?: boolean; nativeLayerKind: number; easeIn?: number; easeOut?: number; blendIn?: number; blendOut?: number }[];
  }[];
  controllers?: ControllerDef[];
  roots?: Record<string, Record<string, string>>;
  components?: { node: string; class: string; parameters?: { parentNodeName?: string } }[];
}

/** The animatable state of one renderer's material: its colours, floats and texture transforms. */
/** Sekai.CameraDecoration.Distance (m) */
const CAMERA_DECORATION_DISTANCE = 0.15;

interface MaterialState {
  colors: Record<string, number[]>;
  floats: Record<string, number>;
  st: Record<string, { scale: number[]; offset: number[] }>;
}

const baseState = (def: MaterialDef): MaterialState => ({
  colors: Object.fromEntries(Object.entries(def.colors ?? {}).map(([k, v]) => [k, [...v]])),
  floats: { ...(def.floats ?? {}) },
  st: Object.fromEntries(
    Object.entries(def.textures ?? {}).map(([k, v]) => [k, { scale: [...(v.scale ?? [1, 1])], offset: [...(v.offset ?? [0, 0])] }]),
  ),
});

/**
 * The colour a stage material draws with: _Color (or the base colour). (The Brightness shaders' _Intensity scales
 * only their second render target, the bloom source; the visible colour doesn't see it.)
 */
function drawnColor(def: MaterialDef, state: MaterialState): number[] {
  if (!USES_COLOR.has(def.shader)) return [1, 1, 1, 1];
  const c = state.colors._Color ?? def.color ?? [1, 1, 1, 1];
  return [c[0], c[1], c[2], c[3] ?? 1];
}

/** The stage shaders whose programs read _Color (the rest ignore it: all Stage/LightMap*, the ColorMaps, Add…). */
const USES_COLOR = new Set(
  [
    "Brightness/Billboard-Add", "Brightness/Billboard-Transparent", "Brightness/RimDark-Transparent", "Brightness/Transparent",
    "CameraProp/DefaultTransparentAdd", "CameraProp/Transparent", "CameraProp/TransparentPure", "Default/Soft-Transparent",
    "Default/Transparent", "Particle/ColorMap-Transparent", "Particle/Uber-Transparent", "Specular/Transparent",
  ].map((s) => `Sekai/Live/${s}`),
);
/** The stage shaders that ignore the mesh's vertex colour. */
const NO_VERTEX_COLOR = /\/(Brightness\/(Billboard-Add|ColorMap|ColorMap-Add|LightMap|Monitor|RimDark-Add|SphereMap)|CameraProp\/|Default\/(Add|ColorMap-Add|Texture)|Flare\/|Particle\/Mesh\/Texture|Particle\/Uber-Opaque|Stage\/(ColorMap|Texture|LightMap-Reflection))$/;

/**
 * The stage shaders' global light (Sekai/Live/Stage/*, Brightness/*, from shader/live's GLES programs): the
 * AmbientLight track's colour, intensity and glow intensity, and GlobalSettings' intensity. Shared by every stage
 * material.
 */
export const stageLight = {
  sekaiAmbient: { value: new THREE.Vector3(0.5, 0.5, 0.5) },
  sekaiLight: { value: 1 },
  sekaiGlow: { value: 1 },
  sekaiAll: { value: 1 },
  /**
   * 1 while drawing the brightness target (the bloom's source, the programs' third output): the Brightness
   * shaders write their colour × brightnessScale there, the others black
   */
  sekaiBright: { value: 0 },
};

/**
 * How a stage shader lights its texel product (tex × _Color × vertex colour × lightmap), as the game's programs do:
 * - "lit" (Stage/LightMap, -Cutout, -Reflection, -Transparent, -Emission): y = 2 × product, overlay-blended with the
 *   ambient colour (y < .5 ? 2yA : 1 − 2(1 − y)(1 − A); A = .5 leaves it as is), × light × all-light intensity
 * - "glow" (Brightness/*): × glow × all-light intensity
 * - "plain" (CameraProp/*, Stage/Texture, the rest): as is
 */
/**
 * What a glowing shader writes to the brightness target (the bloom's source; SV_Target2 in the recovered programs):
 * Brightness/* colour × _Intensity × .5 (Penlight and Psylium too), Monitor and FixedPenlight × _Intensity alone,
 * the brightness particles (Particle/Uber-Brightness, Particle/Mesh/Brightness/Add) × .5 alone. The native bloom's
 * gains carry the matching 2×.
 */
export function brightnessScale(shader: string): { intensity: boolean; half: boolean } {
  if (/\/Brightness\/(Monitor|FixedPenlight)$/.test(shader)) return { intensity: true, half: false };
  if (/\/Particle\//.test(shader)) return { intensity: false, half: true };
  return { intensity: true, half: true };
}

function lightKind(shader: string): "lit" | "glow" | "plain" {
  if (/\/Stage\/LightMap/.test(shader)) return "lit";
  if (/\/Brightness\//.test(shader)) return "glow";
  return "plain";
}

const LIGHT_GLSL = {
  lit: `outgoingLight *= 2.0;
    outgoingLight = mix(2.0 * outgoingLight * sekaiAmbient, 1.0 - 2.0 * (1.0 - outgoingLight) * (1.0 - sekaiAmbient), step(vec3(0.5), outgoingLight));
    outgoingLight *= sekaiLight * sekaiAll;`,
  glow: "outgoingLight *= sekaiGlow * sekaiAll;",
  plain: "",
};

/** A material property channel (`material._MainTex_ST.z`, `material._Color.a`, `material._Intensity`) into a state. */
function applyChannel(state: MaterialState, property: string, value: number) {
  const m = /^material\.([^.]+)(?:\.([xyzwrgba]))?$/.exec(property);
  if (!m) return;
  const [, key, channel] = m;
  if (!channel) {
    state.floats[key] = value;
    return;
  }
  const i = (key.endsWith("Color") ? "rgba" : "xyzw").indexOf(channel);
  if (i < 0) return;
  if (key.endsWith("_ST")) {
    const st = state.st[key.slice(0, -3)];
    if (st) (i < 2 ? st.scale : st.offset)[i % 2] = value;
  } else (state.colors[key] ??= [0, 0, 0, 0])[i] = value;
}

/** UnityEngine.Rendering.BlendMode -> three blend factor */
const BLEND: (THREE.BlendingDstFactor | THREE.BlendingSrcFactor | null)[] = [
  THREE.ZeroFactor, THREE.OneFactor, THREE.DstColorFactor, THREE.SrcColorFactor, THREE.OneMinusDstColorFactor,
  THREE.SrcAlphaFactor, THREE.OneMinusSrcColorFactor, THREE.DstAlphaFactor, THREE.OneMinusDstAlphaFactor,
  THREE.SrcAlphaSaturateFactor, THREE.OneMinusSrcAlphaFactor,
];

/**
 * The Brightness/Billboard shaders' vertex stage (shader/live's GLES programs): the quad rebuilt around the object's
 * origin in view space, so it faces the camera. f = how squarely the object's normal faces the camera (max(n·c, 0)).
 * - Billboard-Transparent: offset (x, _Axis ? y : z) × the object's x / y scale, × f with _Scale on; colour × f with
 *   _Alpha on; drawn _FloatMeshDist nearer in depth; collapsed while its additive colour (or alpha-blended alpha) is
 *   below .01
 * - Billboard-Add: offset (x, y) × f × _Scale, colour × f × _Scale; collapsed while its colour is below .01
 * Unity's object x is glTF's −x.
 */
/**
 * The billboard / RimDark programs' gate: collapsed (gl_Position 0) while additive with colour below .01, or
 * alpha-blended with alpha below .01 (`_BlendSrc` / `_BlendDst` 1|5 / 1, 5 / 10)
 */
const COLLAPSED = "!(BB_ADDITIVE ? max(diffuse.r, max(diffuse.g, diffuse.b)) >= 0.01 : BB_ALPHA_BLEND ? opacity >= 0.01 : true)";

const BILLBOARD_VERTEX = `
  vec3 bbCam = normalize((inverse(modelMatrix) * vec4(cameraPosition, 1.0)).xyz);
  float bbFacing = dot(normal, normal) > 0.0 ? max(dot(bbCam, normal), 0.0) : 1.0; // (no normals: facing)
  vec4 bbCenter = viewMatrix * vec4(modelMatrix[3].xyz, 1.0);
#ifdef BB_ADD
  vec2 bbOffset = vec2(-position.x, position.y) * bbFacing * bbScale;
  vBbFade = vec4(vec3(bbScale * bbFacing), 1.0);
  bool bbShown = max(diffuse.r, max(diffuse.g, diffuse.b)) >= 0.01;
#else
  // (the y scale for both axes, as the program reads ObjectToWorld's first two columns)
  vec2 bbOffset = vec2(-position.x, mix(position.z, position.y, bbAxis)) * vec2(length(modelMatrix[0].xyz), length(modelMatrix[1].xyz))
    * mix(1.0, bbFacing, bbScale);
  vBbFade = vec4(mix(1.0, bbFacing, bbAlpha));
  bool bbShown = !(${COLLAPSED});
#endif
  vec4 mvPosition = vec4(bbCenter.xyz + vec3(bbOffset, 0.0), 1.0);
  gl_Position = projectionMatrix * mvPosition;
#ifndef BB_ADD
  // _FloatMeshDist: nearer in clip depth by dist / (far − near)
  float bbNear = projectionMatrix[3][2] / (projectionMatrix[2][2] - 1.0), bbFar = projectionMatrix[3][2] / (projectionMatrix[2][2] + 1.0);
  gl_Position.z -= bbDist / (bbFar - bbNear);
#endif
  if (!bbShown) gl_Position = vec4(0.0);`;

/**
 * The Brightness/RimDark shaders (shader/live's GLES programs): colour × (n·v)³, v the direction to the camera in
 * object space (signed: back faces go negative); RimDark-Transparent also × `_ColorTex` (second UV set) and collapses
 * like the billboards at ~0 colour; RimDark-Add premultiplies its texture's alpha.
 */
const RIM_VERTEX = `
  vec3 rimView = normalize((inverse(modelMatrix) * vec4(cameraPosition, 1.0)).xyz - transformed);
  float rimDot = dot(normal, rimView);
  vRim = dot(normal, normal) > 0.0 ? rimDot * rimDot * rimDot : 1.0; // (no normals: no falloff)
#ifdef RIM_TRANSPARENT
  if (${COLLAPSED}) gl_Position = vec4(0.0);
#endif`;

function billboardUniforms(def: MaterialDef, f: Record<string, number>) {
  return {
    bbScale: { value: f._Scale ?? (/Billboard-Add$/.test(def.shader) ? 1 : 0) }, bbAxis: { value: f._Axis ?? 0 },
    bbAlpha: { value: f._Alpha ?? 0 }, bbDist: { value: f._FloatMeshDist ?? 0 },
  };
}

/**
 * The water caustics overlay (the stage programs' _USE_OVERLAY_FLIPBOOK variant, on Stage/LightMap, -Reflection,
 * Brightness/LightMap and Brightness/ColorMap; pjsk.cleista.cc's mv-water-caustics.js plays its WaterCausticsProjector
 * curves): a flipbook frame tiled over the world's XZ plane (Unity axes), scrolled, premultiplied, × a mask from the
 * world normal's y (upper / lower opacity, threshold, falloff), × colour × opacity, faded out past fadeRadius from
 * the centre, added to the lit colour. One set of uniforms for the stage.
 */
const CAUSTIC_SHADERS = /\/(Stage\/LightMap|Stage\/LightMap-Reflection|Brightness\/LightMap|Brightness\/ColorMap)$/;
export const causticsUniforms = {
  causticTex: { value: null as THREE.Texture | null }, causticTime: { value: 0 }, causticFrames: { value: new THREE.Vector2(1, 1) },
  causticFps: { value: 0 }, causticColor: { value: new THREE.Vector4() }, causticOpacity: { value: 0 }, causticFadeRadius: { value: 0 },
  causticFadeFallOff: { value: 1 }, causticScale: { value: 0 }, causticScroll: { value: new THREE.Vector2() },
  causticMaskThreshold: { value: 0 }, causticMaskFallOff: { value: 0 }, causticUpper: { value: 0 }, causticLower: { value: 0 },
};
const CAUSTIC_VERTEX = `
  vCausticPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
  vCausticPos.x = -vCausticPos.x;
  // (a stage node's scale is uniform: the model matrix turns its normal; none: facing up)
  float causticNy = dot(normal, normal) > 0.0 ? normalize(mat3(modelMatrix) * normal).y : 1.0;
  float causticMask = clamp(abs(causticNy) * clamp((causticNy >= 0.0 ? causticUpper : 0.0) + (causticNy <= 0.0 ? causticLower : 0.0), 0.0, 1.0) - causticMaskThreshold, 0.0, 1.0);
  causticMask = clamp(causticMask / clamp(causticMaskFallOff + 0.001, 0.0, 1.0), 0.0, 1.0);
  vCausticMask = causticMask * causticMask * (3.0 - 2.0 * causticMask);`;
const CAUSTIC_FRAGMENT = `if (sekaiBright < 0.5) {
  vec2 d = vCausticPos.xz;
  vec2 uv = fract(d * causticScale - causticTime * causticScroll);
  float count = causticFrames.x * causticFrames.y;
  float p = (causticTime * causticFps + 1e-5) / count;
  float frame = floor(count * (p >= -p ? fract(abs(p)) : -fract(abs(p))));
  float row = floor(frame / causticFrames.x);
  uv = (uv + vec2(frame - causticFrames.x * row, causticFrames.y - row - 1.0)) / causticFrames;
  vec4 c = texture2D(causticTex, uv);
  vec3 add = c.rgb * c.a * vCausticMask * causticColor.rgb * causticColor.a * causticOpacity;
  float fade = clamp((length(d) - causticFadeRadius - causticFadeFallOff) / -causticFadeFallOff, 0.0, 1.0);
  outgoingLight += add * fade * fade * (3.0 - 2.0 * fade);
}`;

function stageMaterial(def: MaterialDef, caustics = false): THREE.MeshBasicMaterial {
  const color = drawnColor(def, baseState(def));
  const src = def.blend?.src !== undefined ? BLEND[def.blend.src] : null;
  const dst = def.blend?.dst !== undefined ? BLEND[def.blend.dst] : null;
  const custom = src !== null && dst !== null && !(src === THREE.OneFactor && dst === THREE.ZeroFactor);
  const additive = def.additive === true;
  const opacity = Math.min(1, Math.max(0, color[3] ?? 1));
  const transparent = def.transparent === true || additive || opacity < 1 || custom;
  const m = new THREE.MeshBasicMaterial({
    color: new THREE.Color().setRGB(color[0], color[1], color[2], THREE.LinearSRGBColorSpace),
    opacity,
    transparent,
    alphaTest: def.alphaTest ?? 0,
    side: def.side === "double" ? THREE.DoubleSide : def.side === "back" ? THREE.BackSide : THREE.FrontSide,
    depthWrite: def.depthWrite ?? !transparent,
    depthTest: def.depthTest !== false,
    lightMapIntensity: Math.PI,
  });
  if (custom) {
    m.blending = THREE.CustomBlending;
    m.blendSrc = src as THREE.BlendingSrcFactor;
    m.blendDst = dst as THREE.BlendingDstFactor;
    const sa = def.blend?.srcAlpha !== undefined ? BLEND[def.blend.srcAlpha] : null;
    const da = def.blend?.dstAlpha !== undefined ? BLEND[def.blend.dstAlpha] : null;
    if (sa) m.blendSrcAlpha = sa as THREE.BlendingSrcFactor;
    if (da) m.blendDstAlpha = da as THREE.BlendingDstFactor;
  } else if (additive) m.blending = THREE.AdditiveBlending;
  m.toneMapped = false;
  m.name = def.name;
  m.userData.def = def;
  // gamma space, like the game: no linear -> sRGB conversion of the (raw) product; then the shader's own light
  const kind = lightKind(def.shader);
  m.userData.intensity = { value: def.floats?._Intensity ?? 1 };
  // the brightness target (brightnessScale), everything else black
  const bs = brightnessScale(def.shader);
  const brightFactor = `${bs.intensity ? "sekaiIntensity" : "1.0"} * ${bs.half ? "0.5" : "1.0"}`;
  const bright =
    kind === "glow"
      ? `outgoingLight *= ${brightFactor}; diffuseColor.a *= ${brightFactor};`
      : "outgoingLight = vec3(0.0);";
  const billboard = /\/Brightness\/Billboard-(Add|Transparent)$/.exec(def.shader)?.[1];
  const rim = /\/Brightness\/RimDark-(Add|Transparent)$/.exec(def.shader)?.[1];
  const f = def.floats ?? {};
  if (billboard) {
    // per material copy (userData is copied by clone), written from the animated floats (writeMaterial)
    m.userData.billboard = billboardUniforms(def, f);
    m.side = THREE.DoubleSide; // the rebuilt quad's winding isn't the authored mesh's
  }
  const blendSrc = def.blend?.src ?? f._BlendSrc, blendDst = def.blend?.dst ?? f._BlendDst;
  const bbDefines =
    billboard === "Add"
      ? "#define BB_ADD\n"
      : `#define BB_ADDITIVE ${(blendSrc === 1 || blendSrc === 5) && blendDst === 1}\n#define BB_ALPHA_BLEND ${blendSrc === 5 && blendDst === 10}\n`;
  const rimDefines = rim === "Transparent" ? `#define RIM_TRANSPARENT\n${bbDefines}uniform vec3 diffuse;\nuniform float opacity;\n` : "";
  if (rim === "Add" && !custom) {
    // the program premultiplies its texture's alpha for One / One
    m.blending = THREE.CustomBlending;
    m.blendSrc = THREE.OneFactor;
    m.blendDst = THREE.OneFactor;
  }
  const caustic = caustics && CAUSTIC_SHADERS.test(def.shader);
  m.onBeforeCompile = function (this: THREE.Material, shader) {
    Object.assign(shader.uniforms, stageLight, { sekaiIntensity: this.userData.intensity });
    if (caustic) {
      Object.assign(shader.uniforms, causticsUniforms);
      const decl = "uniform float causticMaskThreshold, causticMaskFallOff, causticUpper, causticLower;\nvarying vec3 vCausticPos;\nvarying float vCausticMask;\n";
      shader.vertexShader = shader.vertexShader
        .replace("void main() {", `${decl}void main() {`)
        .replace("#include <project_vertex>", `#include <project_vertex>\n${CAUSTIC_VERTEX}`);
      shader.fragmentShader = shader.fragmentShader
        .replace("void main() {", "uniform sampler2D causticTex;\nuniform float causticTime, causticFps, causticOpacity, causticFadeRadius, causticFadeFallOff, causticScale;\nuniform vec2 causticFrames, causticScroll;\nuniform vec4 causticColor;\nvarying vec3 vCausticPos;\nvarying float vCausticMask;\nvoid main() {");
    }
    shader.fragmentShader = shader.fragmentShader
      .replace("void main() {", "uniform vec3 sekaiAmbient;\nuniform float sekaiLight, sekaiGlow, sekaiAll, sekaiBright, sekaiIntensity;\nvoid main() {")
      .replace("#include <opaque_fragment>", `${LIGHT_GLSL[kind]}\nif (sekaiBright > 0.5) { ${bright} }\n#include <opaque_fragment>`)
      .replace("#include <colorspace_fragment>", "");
    // the caustics onto the lit colour (the program adds them after its light and fog; not into the bloom target)
    if (caustic) shader.fragmentShader = shader.fragmentShader.replace("if (sekaiBright > 0.5)", `${CAUSTIC_FRAGMENT}\nif (sekaiBright > 0.5)`);
    if (billboard) {
      Object.assign(shader.uniforms, this.userData.billboard);
      shader.vertexShader = shader.vertexShader
        .replace("void main() {", `${bbDefines}uniform vec3 diffuse;\nuniform float opacity, bbScale, bbAxis, bbAlpha, bbDist;\nvarying vec4 vBbFade;\nvoid main() {`)
        .replace("#include <project_vertex>", BILLBOARD_VERTEX);
      shader.fragmentShader = shader.fragmentShader
        .replace("void main() {", "varying vec4 vBbFade;\nvoid main() {")
        .replace("#include <map_fragment>", "#include <map_fragment>\ndiffuseColor *= vBbFade;");
    }
    if (rim) {
      shader.vertexShader = shader.vertexShader
        .replace("void main() {", `${rimDefines}varying float vRim;\nvoid main() {`)
        .replace("#include <project_vertex>", `#include <project_vertex>\n${RIM_VERTEX}`);
      shader.fragmentShader = shader.fragmentShader
        .replace("void main() {", "varying float vRim;\nvoid main() {")
        .replace(
          "#include <map_fragment>",
          `#include <map_fragment>\n${rim === "Add" ? "diffuseColor.rgb *= diffuseColor.a;\n" : "#ifdef USE_LIGHTMAP\ndiffuseColor.a *= texture2D(lightMap, vLightMapUv).a; // _ColorTex's alpha too\n#endif\n"}diffuseColor *= vRim;`,
        );
    }
  };
  m.customProgramCacheKey = () => `pjsk-stage-gamma-${kind}-bright${+bs.intensity}${+bs.half}${billboard ? `-bb-${billboard}-${bbDefines}` : ""}${rim ? `-rim-${rim}-${rimDefines}` : ""}${caustic ? "-caustics" : ""}`;
  return m;
}

/** Unity _ST (scale, offset) -> three's texture transform for a glTF (v-flipped) UV. */
function applyTransform(tex: THREE.Texture, spec: TextureSpec) {
  const s = spec.scale ?? [1, 1];
  const o = spec.offset ?? [0, 0];
  tex.repeat.set(s[0], s[1]);
  tex.offset.set(o[0], 1 - s[1] - o[1]);
}

interface NodeState {
  node: THREE.Object3D;
  /** its own meshes (renderer enabled applies to them, active to the node and everything under it) */
  meshes: THREE.Mesh[];
  rest: { p: THREE.Vector3; q: THREE.Quaternion; s: THREE.Vector3 };
  active: boolean;
  renderer: boolean;
  activeNow: boolean;
  rendererNow: boolean;
}

export interface MvEnvironment {
  root: THREE.Object3D;
  /**
   * Pose the stage for song time t (and the camera decoration for `camera`, shown with the MV camera only);
   * returns the members' light direction (to the light) if the MV sets one.
   */
  update(t: number, camera?: THREE.PerspectiveCamera, mvCamera?: boolean): THREE.Vector3 | null;
  /**
   * Character n's light at t (Character<n>AmbientLight: its ambient colour, and intensity × the all-light
   * intensity), after update(t); neutral (.5 grey, 1) where the MV has none. With its outline tracks, the outline
   * colour and blending; with Character<n>RimLight tracks, the rim light (direction in three world space).
   */
  characterLight(n: number, t: number, insert?: boolean): CharacterLight;
  /** whether a monitor ever shows the sub camera (Sekai monitor imageType 1) */
  hasSubMonitors: boolean;
  /**
   * Whether a monitor on screen shows the main camera now (imageType 0; ask after drawing the frame): the finished
   * frame is then copied for it (setMainFeed)
   */
  wantsMainFeed: boolean;
  /**
   * The camera decoration (on the MV camera), drawn after the post effects by default (post.json
   * `cameraDecorationBoundary`: the game's layer-29 pass after post unless EnablePostEffectToCameraDecoration says
   * before)
   */
  decoration: THREE.Object3D | null;
  /** Put the sub camera's frame (a render target's texture) on those monitors. */
  setSubFeed(texture: THREE.Texture | null): void;
  /**
   * Draw for the main camera (false), the sub camera (true), or restore (null): StageObjDrawCameraSelect's nodes
   * hidden from the cameras that don't draw them now (after update)
   */
  cameraPass(sub: boolean | null): void;
  /** the height fog volume (heightFog.ts), drawn by the post effects over the scene */
  heightFog: HeightFog | null;
  /** the lens flares (lensFlares.ts), drawn by the post effects over the scene */
  lensFlares: LensFlares | null;
  /** Put the main camera's last finished frame (a copy of the canvas) on the imageType 0 monitors. */
  setMainFeed(texture: THREE.Texture | null): void;
  dispose(): void;
}

export interface CharacterRim {
  color: number[];
  shadowColor: number[];
  useShadowColor: boolean;
  /** the rim light's forward (three world space) */
  dir: THREE.Vector3;
  range: number;
  lightInfluence: number;
  edgeSmoothness: number;
  shadowSharpness: number;
}
export interface CharacterLight {
  ambient: [number, number, number];
  intensity: number;
  outline: { color: number[]; blending: number } | null;
  rim: CharacterRim | null;
}

/** stage.json `monitors`: the stage's Sekai monitor components, the parts read here */
interface MonitorDef {
  node: string;
  enabled?: boolean;
  imageType: number;
  materialSlots?: { slot: number; material: string }[];
  controlTracks?: number[];
  controls?: MonitorControls;
}
type Rgba = { r: number; g: number; b: number; a: number };
interface MonitorControls {
  time?: number;
  imageType?: number;
  tileX?: number;
  tileY?: number;
  fps?: number;
  brightness?: number;
  fade?: number;
  fadeColor?: Rgba;
  baseColor?: Rgba;
  overrideIntensity?: number;
  intensity?: number;
}

/** The sub camera's frame on a monitor: center-cropped to 16:9 (Cleista's monitorCrop), 1280 × 768 -> v 0.9375. */
const SUB_FEED_ASPECT = 1280 / 768;

/**
 * A monitor's own additions to the stage shader (pjsk.cleista.cc's installDetailShader for Brightness/Monitor): the
 * `_SubTex` dot screen (second UV set, its _ST) multiplied in, fading towards none with the distance (×.05, at most
 * .75); (picture − base) × brightness + base; after the glow, a fade to the fade colour.
 */
function monitorShader(mat: THREE.MeshBasicMaterial, uniforms: Record<string, THREE.IUniform>, dots: boolean) {
  const stage = mat.onBeforeCompile;
  mat.onBeforeCompile = function (this: THREE.Material, shader, renderer) {
    stage.call(this, shader, renderer);
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace("void main() {", `${dots ? "attribute vec2 monitorUv;\nuniform mat3 monitorDotMatrix;\nvarying vec2 vMonitorDotUv;\n" : ""}varying float vMonitorDepth;\nvoid main() {`)
      .replace("#include <project_vertex>", `#include <project_vertex>\nvMonitorDepth = gl_Position.z;${dots ? "\nvMonitorDotUv = (monitorDotMatrix * vec3(monitorUv, 1.0)).xy;" : ""}`);
    shader.fragmentShader = shader.fragmentShader
      .replace("void main() {", `${dots ? "uniform sampler2D monitorDots;\nvarying vec2 vMonitorDotUv;\n" : ""}uniform vec3 monitorBase, monitorFadeColor;\nuniform float monitorBrightness, monitorFade;\nvarying float vMonitorDepth;\nvoid main() {`)
      .replace("#include <map_fragment>", `#include <map_fragment>
        ${dots ? "diffuseColor.rgb *= mix(texture2D(monitorDots, vMonitorDotUv).rgb, vec3(1.0), min(max((vMonitorDepth + .01) / 1000.01 * 1000.0, 0.0) * .05, .75));" : ""}
        diffuseColor.rgb = mix(monitorBase, diffuseColor.rgb, monitorBrightness);`)
      .replace("if (sekaiBright > 0.5)", "outgoingLight = mix(outgoingLight, monitorFadeColor, clamp(monitorFade, 0.0, 1.0));\nif (sekaiBright > 0.5)");
  };
  const key = mat.customProgramCacheKey();
  mat.customProgramCacheKey = () => `${key}-monitor${dots ? "-dots" : ""}`;
  mat.needsUpdate = true;
}

/** The numbers an imageType track can take (its values or channel values). */
function trackNumbers(tr: Track): number[] {
  const out: number[] = [];
  for (const v of tr.values ?? []) if (typeof v === "number") out.push(v);
  for (const c of tr.channels ?? []) out.push(...c.values);
  return out;
}

export async function loadMvEnvironment(base: string, signal?: AbortSignal): Promise<MvEnvironment | null> {
  const r = await fetch(`${base}/stage.json`, { signal });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`stage.json: HTTP ${r.status}`);
  const data = (await r.json()) as StageJson;
  if (data.format !== "pjsk-3d-stage/1") throw new Error(`stage.json: unknown format ${data.format}`);
  holdHandedOverTracks(data.tracks);
  // the character light components' authored defaults (Cleista's render-controls.json, beside stage/)
  const renderControls = (await fetch(`${base}/../render-controls.json`, { signal })
    .then((x) => (x.ok ? x.json() : null))
    .catch(() => null)) as { lightControllers?: { target: string; class: string; defaults?: Record<string, unknown> }[] } | null;
  const componentDefaults = new Map((renderControls?.lightControllers ?? []).map((c) => [c.target, c.defaults ?? {}]));

  const loader = new GLTFLoader().setResourcePath(`${base}/`);
  // the GLB's own images for materials stage.json replaces aren't needed
  loader.register((parser: GLTFParser) => {
    const json = parser.json as { materials?: { name?: string }[] };
    const skip = new Set<number>();
    const keep = new Set<number>();
    const collect = (v: unknown, out: Set<number>) => {
      if (!v || typeof v !== "object") return;
      for (const [k, c] of Object.entries(v as Record<string, unknown>)) {
        if (/texture$/i.test(k) && c && typeof c === "object" && Number.isInteger((c as { index?: number }).index)) out.add((c as { index: number }).index);
        collect(c, out);
      }
    };
    for (const m of json.materials ?? []) collect(m, data.materials[m.name ?? ""] ? skip : keep);
    for (const i of keep) skip.delete(i);
    const load = parser.loadTextureImage.bind(parser);
    parser.loadTextureImage = (ti: number, si: number, l: THREE.Loader) => (skip.has(ti) ? Promise.resolve(null as unknown as THREE.Texture) : load(ti, si, l));
    return { name: "pjsk_skip_replaced_textures" };
  });
  const gltf = await loader.loadAsync(`${base}/stage.glb`);
  const root = gltf.scene;
  root.name = "mv-stage";

  const textures = new Set<THREE.Texture>();
  const texLoader = new THREE.TextureLoader();
  // the water caustics (its flipbook: Unity rows, as TextureLoader's flipY gives)
  const wc = data.waterCaustics;
  const causticsLoad = wc?.enabled && wc.texture?.uri && wc.defaults
    ? texLoader.loadAsync(`${base}/${wc.texture.uri}`).then((tex) => {
        tex.colorSpace = THREE.NoColorSpace;
        tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
        tex.magFilter = tex.minFilter = THREE.LinearFilter;
        tex.generateMipmaps = false;
        textures.add(tex);
        return { tex, defaults: wc.defaults!, curves: groupTracks(wc.curves ?? []) };
      }).catch(() => null)
    : null;
  /** A stage texture as the game samples it: raw texels, repeat-wrapped, its _ST, glTF's v (no flip). */
  const loadStageTexture = async (spec: TextureSpec & { uri: string }, channel = 0) => {
    const tex = await texLoader.loadAsync(`${base}/${spec.uri}`);
    tex.flipY = false;
    tex.colorSpace = THREE.NoColorSpace; // raw: the game multiplies texels as stored
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.channel = channel;
    applyTransform(tex, spec);
    textures.add(tex);
    return tex;
  };
  const materials = new Map<string, THREE.MeshBasicMaterial>();
  await Promise.all(
    Object.entries(data.materials).map(async ([key, def]) => {
      const m = stageMaterial(def, !!causticsLoad);
      materials.set(key, m);
      const slots: [string, "map" | "lightMap", number][] = [["_MainTex", "map", 0], ["_LightMapTex", "lightMap", 1]];
      // the ColorMap shaders multiply in _ColorTex (second UV set, its own _ST): a colour strip whose scroll picks
      // the light's colour (black: off). Three's lightmap slot is that product
      // (RimDark-Transparent multiplies it in the same way)
      if (/ColorMap|RimDark-Transparent$/.test(def.shader) && !def.textures?._LightMapTex && def.textures?._ColorTex) slots.push(["_ColorTex", "lightMap", 1]);
      await Promise.all(
        slots.map(async ([prop, field, channel]) => {
          const spec = def.textures?.[prop];
          if (!spec?.uri) return;
          m[field] = await loadStageTexture({ ...spec, uri: spec.uri }, channel);
          m.needsUpdate = true;
        }),
      );
      if (def.renderQueue !== undefined) m.userData.renderQueue = def.renderQueue;
    }),
  );

  const caustics = await causticsLoad;
  const replaced = new Set<THREE.Material>();
  const colored = new Map<string, THREE.MeshBasicMaterial>();
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.frustumCulled = !(mesh as THREE.SkinnedMesh).isSkinnedMesh;
    const swap = (src: THREE.Material) => {
      let m = materials.get(src.name);
      if (!m) return src;
      replaced.add(src);
      if (mesh.geometry.getAttribute("color") && !NO_VERTEX_COLOR.test(m.userData.def?.shader ?? "")) {
        let c = colored.get(src.name);
        if (!c) {
          c = m.clone();
          c.vertexColors = true;
          c.onBeforeCompile = m.onBeforeCompile;
          c.customProgramCacheKey = m.customProgramCacheKey;
          colored.set(src.name, c);
        }
        m = c;
      }
      if (m.userData.renderQueue !== undefined) mesh.renderOrder = m.userData.renderQueue;
      if (m.userData.billboard) mesh.frustumCulled = false; // the drawn quad isn't the authored bounds
      return m;
    };
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map(swap) : swap(mesh.material);
  });
  for (const m of replaced) m.dispose();

  // each drawn node gets a transform group of its own, so the tracks move the node and its children
  // while renderer-enabled tracks hide only its mesh
  const drawn: THREE.Mesh[] = [];
  root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh && o.userData.stageId !== undefined) drawn.push(o as THREE.Mesh);
  });
  for (const mesh of drawn) {
    const group = new THREE.Group();
    group.name = mesh.name;
    group.userData = { ...mesh.userData };
    group.position.copy(mesh.position);
    group.quaternion.copy(mesh.quaternion);
    group.scale.copy(mesh.scale);
    mesh.parent!.add(group);
    for (const c of [...mesh.children]) group.add(c);
    group.add(mesh);
    mesh.position.set(0, 0, 0);
    mesh.quaternion.identity();
    mesh.scale.set(1, 1, 1);
    mesh.userData = { ...mesh.userData };
    delete mesh.userData.stageId;
  }

  const defs = new Map(data.nodes.map((n) => [String(n.id), n]));
  const states = new Map<string, NodeState>();
  root.traverse((o) => {
    if (o.userData.stageId === undefined) return;
    const id = String(o.userData.stageId);
    const def = defs.get(id);
    const active = def?.active !== false && def?.active !== 0;
    const renderer = def?.rendererEnabled !== false && def?.rendererEnabled !== 0;
    states.set(id, {
      node: o,
      meshes: (o as THREE.Mesh).isMesh ? [o as THREE.Mesh] : (o.children.filter((c) => (c as THREE.Mesh).isMesh && c.userData.stageId === undefined) as THREE.Mesh[]),
      rest: { p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone() },
      active, renderer, activeNow: active, rendererNow: renderer,
    });
  });

  // material tracks: each targeted renderer gets its own copy of its materials (and their textures' transforms)
  const matPlans = groupTracks(data.tracks).filter((g) => g[0].property.startsWith("material.") && states.has(String(g[0].target)));
  const animated = new Map<string, { mat: THREE.MeshBasicMaterial; def: MaterialDef; state: MaterialState }[]>();
  const ownMaterials = (id: string) => {
    if (animated.has(id)) return animated.get(id)!;
    const list: { mat: THREE.MeshBasicMaterial; def: MaterialDef; state: MaterialState }[] = [];
    for (const mesh of states.get(id)!.meshes) {
      const own = (src: THREE.Material) => {
        const def = src.userData.def as MaterialDef | undefined;
        if (!def) return src;
        const mat = (src as THREE.MeshBasicMaterial).clone();
        mat.onBeforeCompile = src.onBeforeCompile;
        mat.customProgramCacheKey = src.customProgramCacheKey;
        for (const f of ["map", "lightMap"] as const) {
          if (mat[f]) {
            mat[f] = mat[f]!.clone();
            textures.add(mat[f]!);
          }
        }
        materials.set(`${id}:${mesh.uuid}:${list.length}`, mat);
        list.push({ mat, def, state: baseState(def) });
        return mat;
      };
      mesh.material = Array.isArray(mesh.material) ? mesh.material.map(own) : own(mesh.material);
    }
    animated.set(id, list);
    return list;
  };
  for (const g of matPlans) ownMaterials(String(g[0].target));
  // the light controllers: a ShaderProperty's renderer takes its colour as `_Color` (its own material copy)
  const controllers = createStageControllers(data.controllers ?? [], data.tracks, (id) => states.get(id)?.node);
  for (const id of controllers.propertyIds) {
    const st = states.get(id);
    const readsColor = st?.meshes.some((m) =>
      (Array.isArray(m.material) ? m.material : [m.material]).some((x) => USES_COLOR.has((x.userData.def as MaterialDef | undefined)?.shader ?? "")));
    if (readsColor) ownMaterials(id);
  }
  const TEX_SLOT: Record<string, "map" | "lightMap"> = { _MainTex: "map", _LightMapTex: "lightMap", _ColorTex: "lightMap" };
  const writeMaterial = ({ mat, def, state }: { mat: THREE.MeshBasicMaterial; def: MaterialDef; state: MaterialState }) => {
    const c = drawnColor(def, state);
    mat.color.setRGB(c[0], c[1], c[2], THREE.LinearSRGBColorSpace);
    mat.opacity = Math.min(1, Math.max(0, c[3]));
    if (mat.userData.intensity) mat.userData.intensity.value = state.floats._Intensity ?? 1;
    if (mat.userData.billboard) {
      const b = billboardUniforms(def, state.floats);
      for (const k of Object.keys(b) as (keyof typeof b)[]) mat.userData.billboard[k].value = b[k].value;
    }
    for (const [key, slot] of Object.entries(TEX_SLOT)) {
      const tex = mat[slot];
      const st = state.st[key];
      if (tex && st) applyTransform(tex, st);
    }
  };

  // the camera decoration, on a plane in front of the camera; nodes copying the main camera's pose
  const decorationId = data.roots?.CameraDecoration?.[""];
  const decoration = decorationId !== undefined ? states.get(String(decorationId))?.node ?? null : null;
  const plane = decoration ? new THREE.Group() : null;
  const decorationOffset = new THREE.Vector3();
  if (plane && decoration) {
    plane.name = "mv-camera-decoration";
    root.add(plane);
    plane.add(decoration);
    // CameraDecoration.Setup: parented to the camera at localPosition forward × Distance (0.15 m), its prefab
    // position overwritten (a track on it still moves it)
    decoration.position.set(0, 0, CAMERA_DECORATION_DISTANCE);
    states.get(String(decorationId))!.rest.p.copy(decoration.position);
  }
  const cameraCopies = (data.components ?? [])
    .filter((c) => c.class === "CopyTransform" && c.parameters?.parentNodeName === "mainCam")
    .map((c) => states.get(String(c.node))?.node)
    .filter((n): n is THREE.Object3D => !!n);
  const Y180 = new THREE.Quaternion(0, 1, 0, 0);
  const camWorld = new THREE.Matrix4();
  const camQ = new THREE.Quaternion();
  const camP = new THREE.Vector3();
  const one = new THREE.Vector3(1, 1, 1);
  const m4 = new THREE.Matrix4();
  const offsetM = new THREE.Matrix4();
  const keepScale = new THREE.Vector3();

  const KIND: Record<string, "position" | "quaternion" | "scale" | "active" | "renderer"> = {
    position: "position", quaternion: "quaternion", scale: "scale", visible: "active", active: "active", rendererEnabled: "renderer",
  };
  const plans = groupTracks(data.tracks)
    .map((g) => ({ g, state: states.get(String(g[0].target)), kind: KIND[g[0].property] }))
    .filter((p): p is { g: Track[]; state: NodeState; kind: (typeof KIND)[string] } => !!p.state && !!p.kind);
  const lightPlans = groupTracks(data.lightTracks).filter((g) => g[0].target === "DirectionalLight" && g[0].property === "quaternion");
  // the stage shaders' global light (Sekai.SekaiAmbientLight on AmbientLight; GlobalSettings' all-light intensity)
  const AMBIENT: Record<string, (v: number) => void> = {
    "AmbientLight.ambientColor.r": (v) => (stageLight.sekaiAmbient.value.x = v),
    "AmbientLight.ambientColor.g": (v) => (stageLight.sekaiAmbient.value.y = v),
    "AmbientLight.ambientColor.b": (v) => (stageLight.sekaiAmbient.value.z = v),
    "AmbientLight.intensity": (v) => (stageLight.sekaiLight.value = v),
    "AmbientLight.glowIntensity": (v) => (stageLight.sekaiGlow.value = v),
    "GlobalSettings.intensity": (v) => (stageLight.sekaiAll.value = v),
  };
  const ambientPlans = groupTracks(data.lightTracks)
    .map((g) => ({ g, set: AMBIENT[`${g[0].target}.${g[0].property}`] }))
    .filter((p) => !!p.set);
  const ambientColorPlans = groupTracks(data.lightTracks).filter((g) => g[0].target === "AmbientLight" && g[0].property === "ambientColor");
  // each character's own ambient light (SekaiCharacterAmbientLight on Character<n>AmbientLight)
  // (an insert's own: Character<n>AmbientLight_insert)
  // (its outline colour and blending too: SekaiCharacterAmbientLight's outline, after pjsk.cleista.cc's
  // outlineLightColor; and Character<n>RimLight's SekaiCharacterRimLight)
  const characterPlans = new Map<string, { g: Track[]; channel: number }[]>();
  const outlinePlans = new Map<string, { g: Track[]; channel: number }[]>();
  const rimPlans = new Map<string, Map<string, Track[]>>();
  for (const g of groupTracks(data.lightTracks)) {
    const target = String(g[0].target), property = g[0].property;
    const r = /^Character(\d+)RimLight(_insert)?$/.exec(target);
    if (r) {
      const key = `${r[1]}${r[2] ?? ""}`;
      if (!rimPlans.has(key)) rimPlans.set(key, new Map());
      rimPlans.get(key)!.set(property, g);
      continue;
    }
    const m = /^Character(\d+)AmbientLight(_insert)?$/.exec(target);
    if (!m) continue;
    const key = `${m[1]}${m[2] ?? ""}`;
    const channel = { "ambientColor.r": 0, "ambientColor.g": 1, "ambientColor.b": 2, intensity: 3 }[property];
    const outline = { "outlineColor.r": 0, "outlineColor.g": 1, "outlineColor.b": 2, "outlineColor.a": 3, outlineBlending: 4 }[property];
    const [plans, c] = channel !== undefined ? [characterPlans, channel] : outline !== undefined ? [outlinePlans, outline] : [null, 0];
    if (!plans) continue;
    if (!plans.has(key)) plans.set(key, []);
    plans.get(key)!.push({ g, channel: c });
  }
  const sampleNumber = (g: Track[] | undefined, t: number, d: number) => {
    const r = g ? sampleGroup(g, t) : undefined;
    const v = r?.value as unknown;
    return typeof v === "number" ? v : typeof v === "boolean" ? (v ? 1 : 0) : d;
  };
  const rimQ = new THREE.Quaternion();
  const lightOut = new THREE.Vector3();
  /** The main light's direction at t (DirectionalLight's forward; the toon light points at the light along it). */
  const lightAt = (t: number, out: THREE.Vector3) => {
    for (const g of lightPlans) {
      const r = sampleGroup(g, t);
      if (!r || !Array.isArray(r.value)) continue;
      return out.set(0, 0, 1).applyQuaternion(rimQ.fromArray(r.value)).normalize();
    }
    return null;
  };
  /** a component's default (render-controls.json) or the fallback */
  const authored = (target: string, key: string) => componentDefaults.get(target)?.[key];
  const num = (v: unknown, d: number) => (typeof v === "number" ? v : typeof v === "boolean" ? (v ? 1 : 0) : d);
  const vec4 = (v: unknown, d: number[]) => (Array.isArray(v) ? d.map((x, i) => num(v[i], x)) : d);
  const rimDirs = new Map<string, THREE.Vector3>();
  // the monitors (Sekai monitor components, pjsk.cleista.cc's mv-monitor-feeds.js): each renderer's own material
  // copies, played by its control tracks over its controls. The picture by imageType: 0 the main camera's finished
  // frame, 1 the sub camera's, 2 its own texture as a sprite sheet (tileX × tileY frames at fps, from `time`)
  const monitors: {
    controls: MonitorControls;
    tracks: Track[][];
    modes: Set<number>;
    node: THREE.Object3D;
    meshes: THREE.Mesh[];
    mats: { a: { mat: THREE.MeshBasicMaterial; def: MaterialDef; state: MaterialState }; sheet: THREE.Texture | null; u: Record<string, THREE.IUniform> }[];
    imageType: number;
  }[] = [];
  // the dot screens, one texture per material (shared by its copies)
  const dotTextures = new Map<MaterialDef, Promise<THREE.Texture | null>>();
  const dotsOf = (def: MaterialDef) => {
    const spec = def.textures?._SubTex;
    if (!spec?.uri) return Promise.resolve(null);
    if (!dotTextures.has(def)) dotTextures.set(def, loadStageTexture({ ...spec, uri: spec.uri }).catch(() => null));
    return dotTextures.get(def)!;
  };
  const shaded = new Set<THREE.Material>();
  await Promise.all(
    (data.monitors ?? []).map(async (mon) => {
      const state = states.get(String(mon.node));
      if (mon.enabled === false || !state) return;
      const slotDefs = new Set((mon.materialSlots ?? []).map((x) => data.materials[x.material]).filter(Boolean));
      // (a renderer two monitor entries name is played by the first)
      const list = ownMaterials(String(mon.node)).filter((a) => slotDefs.has(a.def) && !shaded.has(a.mat));
      if (!list.length) return;
      for (const a of list) shaded.add(a.mat);
      const tracks = groupTracks((mon.controlTracks ?? []).map((i) => data.tracks?.[i]).filter((x): x is Track => !!x));
      const modes = new Set([mon.imageType, mon.controls?.imageType ?? mon.imageType]);
      for (const g of tracks) if (g[0].property === "imageType") for (const tr of g) for (const v of trackNumbers(tr)) modes.add(v);
      const mats = await Promise.all(
        list.map(async (a) => {
          const dots = await dotsOf(a.def);
          const u: Record<string, THREE.IUniform> = {
            monitorDots: { value: dots }, monitorDotMatrix: { value: new THREE.Matrix3() }, monitorBase: { value: new THREE.Vector3() },
            monitorBrightness: { value: 1 }, monitorFade: { value: 0 }, monitorFadeColor: { value: new THREE.Vector3(1, 1, 1) },
          };
          if (dots) {
            dots.updateMatrix();
            u.monitorDotMatrix.value.copy(dots.matrix);
            for (const mesh of state.meshes) {
              const g = mesh.geometry;
              if (!g.getAttribute("monitorUv")) g.setAttribute("monitorUv", g.getAttribute("uv1") ?? g.getAttribute("uv"));
            }
          }
          monitorShader(a.mat, u, !!dots);
          return { a, sheet: a.mat.map, u };
        }),
      );
      monitors.push({ controls: mon.controls ?? {}, tracks, modes, node: state.node, meshes: state.meshes, mats, imageType: mon.imageType });
    }),
  );
  // StageObjDrawCameraSelect (pjsk.cleista.cc's mv-camera-visibility.js): a node's draw camera by its strongest
  // clip, mode 0 the main camera only (layer 21), 1 the sub camera only (22), 2 both (24); the main camera draws all
  // but 22, the sub camera 22 and 24
  // (the nodes' own layers too: the sub camera draws only 22 and 24, the main camera all but 22; 0 counts as 24)
  const layered: { mesh: THREE.Object3D; layer: number }[] = [];
  for (const [id, st] of states) {
    const n = defs.get(id) as { cameraLayer?: number; nativeLayer?: number } | undefined;
    const layer = n?.cameraLayer ?? n?.nativeLayer ?? 24;
    if (layer !== 24 && layer !== 0) for (const mesh of st.meshes) layered.push({ mesh, layer });
  }
  const selections = (data.cameraVisibility ?? []).flatMap((cv) => {
    const root = cv.target.kind === "node" ? states.get(String(cv.target.node))?.node : undefined;
    if (!root) return [];
    const meshes: THREE.Object3D[] = [];
    root.traverse((o) => (o as THREE.Mesh).isMesh && meshes.push(o));
    return [{ cv, meshes, mode: cv.defaultMode ?? 2 }];
  });
  const hiddenForPass: THREE.Object3D[] = [];
  const heightFog = createHeightFog(data.heightFog);
  const lensFlares = await loadLensFlares(data.lensFlares, base, (id) => states.get(id)?.node, (id) => controllers.valuesOf(id), data.tracks).catch((e) => {
    console.warn("[mv] lens flares:", e);
    return null;
  });
  const shadowPlans = ["r", "g", "b"].map((c) => groupTracks(data.lightTracks).find((g) => g[0].target === "DirectionalLight" && g[0].property === `shadowColor.${c}`));
  const shadowColor = [1, 1, 1];
  const feeds: { main: THREE.Texture | null; sub: THREE.Texture | null } = { main: null, sub: null };
  // until the first frame is copied, a main-camera monitor shows black (Cleista's cleared feed)
  const blank = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  blank.needsUpdate = true;
  textures.add(blank);
  const sheetSpec = { scale: [1, 1], offset: [0, 0] };
  const NO_ST = { scale: [1, 1], offset: [0, 0] };
  const rgb = (c: Rgba | undefined, d: number) => [c?.r ?? d, c?.g ?? d, c?.b ?? d];
  const visibleNode = (n: THREE.Object3D) => {
    for (let p: THREE.Object3D | null = n; p; p = p.parent) if (!p.visible) return false;
    return true;
  };
  /** the monitors showing the main camera this frame, and the camera (for wantsMainFeed, asked after drawing) */
  const mainMonitors: (typeof monitors)[number][] = [];
  let viewer: THREE.Camera | null = null;
  const DISCRETE = new Set(["imageType", "tileX", "tileY", "fps", "overrideIntensity"]);
  const strongest = (g: Track[], t: number): number | undefined => {
    const live = g.filter((tr) => t >= (tr.start ?? 0) && t <= (tr.start ?? 0) + (tr.duration ?? 0));
    if (live.length <= 1) {
      const r = sampleGroup(g, t);
      return r && typeof r.value === "number" ? r.value : undefined;
    }
    let best: { value: number; weight: number } | undefined;
    for (const tr of live) {
      const r = sampleGroup([tr], t);
      if (r && typeof r.value === "number" && (!best || r.weight > best.weight)) best = { value: r.value, weight: r.weight };
    }
    return best?.value;
  };
  const frustum = new THREE.Frustum();
  const viewProjection = new THREE.Matrix4();
  /** A monitor's controls at t: its tracks over its defaults. */
  const monitorAt = (m: (typeof monitors)[number], t: number) => {
    const c = m.controls;
    const v = {
      imageType: c.imageType ?? m.imageType, tileX: c.tileX ?? 0, tileY: c.tileY ?? 0, fps: c.fps ?? 0, brightness: c.brightness ?? 1,
      fade: c.fade ?? 0, fadeColor: rgb(c.fadeColor, 1), baseColor: rgb(c.baseColor, 0), overrideIntensity: c.overrideIntensity ?? 0,
      intensity: c.intensity ?? 1, time: t + (c.time ?? 0),
    };
    for (const g of m.tracks) {
      const [field, channel] = g[0].property.split(".");
      if (DISCRETE.has(field)) {
        // a switch: the strongest live clip's value, never an average
        const r = strongest(g, t);
        if (r !== undefined) (v as unknown as Record<string, number>)[field] = r;
        continue;
      }
      const r = sampleGroup(g, t);
      if (!r || typeof r.value !== "number") continue;
      if (channel) {
        const i = "rgb".indexOf(channel);
        if (i >= 0 && (field === "fadeColor" || field === "baseColor")) v[field][i] = blend(v[field][i], r.value, r.weight) as number;
      } else if (field === "time") v.time = r.value;
      else if (field in v) {
        const o = v as unknown as Record<string, number>;
        o[field] = blend(o[field], r.value, r.weight) as number; // eased in from the default, as Cleista blends
      }
    }
    return v;
  };
  const lightDir = new THREE.Vector3();
  const q = new THREE.Quaternion();
  const tmp: number[] = [];

  return {
    root,
    hasSubMonitors: monitors.some((m) => m.modes.has(1)),
    get wantsMainFeed() {
      // copied only for a monitor on screen: a drawn mesh in the camera's view (matrices current after drawing)
      if (!mainMonitors.length || !viewer) return false;
      viewProjection.multiplyMatrices(viewer.projectionMatrix, viewer.matrixWorldInverse);
      frustum.setFromProjectionMatrix(viewProjection);
      return mainMonitors.some((m) => m.meshes.some((mesh) => visibleNode(mesh) && frustum.intersectsObject(mesh)));
    },
    decoration: plane,
    heightFog,
    lensFlares,
    cameraPass(sub) {
      for (const o of hiddenForPass) o.visible = true;
      hiddenForPass.length = 0;
      if (sub === null) return;
      for (const { mesh, layer } of layered) {
        const drawn = sub ? layer === 22 : layer !== 22;
        if (!drawn && mesh.visible) (mesh.visible = false), hiddenForPass.push(mesh);
      }
      for (const x of selections) {
        const drawn = sub ? x.mode !== 0 : x.mode !== 1;
        if (drawn) continue;
        for (const o of x.meshes) if (o.visible) (o.visible = false), hiddenForPass.push(o);
      }
    },
    setSubFeed(texture) {
      feeds.sub = texture;
    },
    setMainFeed(texture) {
      feeds.main = texture;
    },
    update(t, camera, mvCamera = true) {
      for (const s of states.values()) {
        s.node.position.copy(s.rest.p);
        s.node.quaternion.copy(s.rest.q);
        s.node.scale.copy(s.rest.s);
        s.activeNow = s.active;
        s.rendererNow = s.renderer;
      }
      for (const { g, state, kind } of plans) {
        const r = sampleGroup(g, t);
        if (!r) continue;
        if (kind === "active") state.activeNow = animatedBool(blend(+state.activeNow, r.value, r.weight) as number);
        else if (kind === "renderer") state.rendererNow = animatedBool(blend(+state.rendererNow, r.value, r.weight) as number);
        else {
          const target = state.node[kind];
          const base = target.toArray(tmp) as Value;
          target.fromArray(blend(base, r.value, r.weight, kind === "quaternion") as number[]);
        }
      }
      controllers.update(t);
      for (const [id, s] of states) {
        s.node.visible = s.activeNow;
        const shown = s.rendererNow && !controllers.hidden(id);
        for (const m of s.meshes) m.visible = shown && (m !== s.node || s.activeNow);
      }
      // material properties, from each renderer's own values
      for (const list of animated.values()) for (const a of list) a.state = baseState(a.def);
      for (const g of matPlans) {
        const r = sampleGroup(g, t);
        if (!r || Array.isArray(r.value)) continue;
        for (const a of animated.get(String(g[0].target)) ?? []) {
          const before = { ...a.state.floats };
          applyChannel(a.state, g[0].property, r.value);
          if (r.weight < 1 && g[0].property.split(".").length === 2) {
            const key = g[0].property.slice("material.".length);
            a.state.floats[key] = (before[key] ?? 0) + (a.state.floats[key] - (before[key] ?? 0)) * r.weight;
          }
        }
      }
      for (const id of controllers.propertyIds) {
        const c = controllers.colorOf(id);
        if (c) for (const a of animated.get(id) ?? []) a.state.colors._Color = [...c];
      }
      for (const list of animated.values()) for (const a of list) writeMaterial(a);
      // which cameras draw the StageObjDrawCameraSelect nodes now
      for (const x of selections) {
        let mode = x.cv.defaultMode ?? 2, weight = 0;
        for (const e of x.cv.schedules ?? []) {
          if (e.muted || t < e.start || t >= e.start + e.duration) continue;
          if (x.cv.selectionPolicy === "last-evaluated") {
            mode = e.nativeLayerKind;
            continue;
          }
          const w = clipWeight(e, t);
          if (w > 0 && (x.cv.selectionPolicy === "last-positive" || w > weight)) [weight, mode] = [w, e.nativeLayerKind];
        }
        x.mode = mode;
      }
      // the monitors (after the material tracks, whose texture transforms they replace)
      mainMonitors.length = 0;
      viewer = camera ?? null;
      for (const m of monitors) {
        const v = monitorAt(m, t);
        const type = Math.round(v.imageType);
        if (type === 0) mainMonitors.push(m);
        for (const { a, sheet, u } of m.mats) {
          // a feed's rows run bottom-up, as Unity samples it: v = crop.y × v_unity + crop.offset (the sub camera's
          // frame center-cropped to 16:9)
          const feed = type === 0 ? feeds.main ?? blank : type === 1 ? feeds.sub : null;
          const map = feed ?? sheet;
          if (a.mat.map !== map) {
            a.mat.map = map;
            a.mat.needsUpdate = true;
          }
          if (feed && feed !== blank) {
            const sy = type === 1 ? Math.min(SUB_FEED_ASPECT / (16 / 9), 1) : 1;
            feed.repeat.set(1, -sy);
            feed.offset.set(0, sy + (1 - sy) / 2);
          } else if (sheet && type === 2) {
            // the sheet's frame: Cleista's monitorTextureTransform on the (animated) _MainTex_ST
            const nx = Math.max(1, Math.floor(v.tileX || 1)), ny = Math.max(1, Math.floor(v.tileY || 1));
            const frame = ((Math.floor(Math.max(0, v.time) * Math.max(1, v.fps || 0)) % (nx * ny)) + nx * ny) % (nx * ny);
            const st = a.state.st._MainTex ?? NO_ST;
            sheetSpec.scale = [st.scale[0] / nx, st.scale[1] / ny];
            sheetSpec.offset = [st.offset[0] + ((frame % nx) * st.scale[0]) / nx, st.offset[1] - (Math.floor(frame / nx) * st.scale[1]) / ny];
            applyTransform(sheet, sheetSpec);
          }
          u.monitorBrightness.value = v.brightness;
          u.monitorFade.value = v.fade;
          u.monitorBase.value.fromArray(v.baseColor);
          u.monitorFadeColor.value.fromArray(v.fadeColor);
          if (v.overrideIntensity && a.mat.userData.intensity) a.mat.userData.intensity.value = v.intensity;
        }
      }
      if (camera && (plane || cameraCopies.length || controllers.hasLook)) root.updateMatrixWorld(true);
      if (camera && (plane || cameraCopies.length)) {
        camera.getWorldQuaternion(camQ).multiply(Y180);
        camera.getWorldPosition(camP);
        camWorld.compose(camP, camQ, one);
        for (const n of cameraCopies) {
          keepScale.copy(n.scale);
          m4.copy(n.parent!.matrixWorld).invert().multiply(camWorld).decompose(n.position, n.quaternion, n.scale);
          n.scale.copy(keepScale);
        }
        if (plane && decoration) {
          // its tracks move it relative to the camera: that offset goes onto the plane
          decorationOffset.copy(decoration.position);
          decoration.position.set(0, 0, 0);
          plane.visible = mvCamera;
          const k = CAMERA_DECORATION_DISTANCE * Math.tan((camera.fov * Math.PI) / 360);
          offsetM.makeTranslation(decorationOffset.x, decorationOffset.y, decorationOffset.z);
          m4.copy(root.matrixWorld).invert().multiply(camWorld).multiply(offsetM).decompose(plane.position, plane.quaternion, plane.scale);
          plane.scale.multiplyScalar(k);
        }
      }
      // beams facing the camera, after the camera-attached nodes are posed (their children aim from there)
      if (camera && controllers.hasLook) {
        if (plane || cameraCopies.length) root.updateMatrixWorld(true);
        controllers.aim(camera);
      }
      stageLight.sekaiAmbient.value.set(0.5, 0.5, 0.5);
      stageLight.sekaiLight.value = stageLight.sekaiGlow.value = stageLight.sekaiAll.value = 1;
      for (const { g, set } of ambientPlans) {
        const r = sampleGroup(g, t);
        if (r && typeof r.value === "number") set(r.value);
      }
      for (const g of ambientColorPlans) {
        const r = sampleGroup(g, t);
        if (r && Array.isArray(r.value)) stageLight.sekaiAmbient.value.fromArray(r.value);
      }
      lensFlares?.update(t);
      if (caustics) {
        // the WaterCausticsProjector curves over the defaults (eased by their clip weight)
        const v = { ...caustics.defaults };
        for (const g of caustics.curves) {
          const r = sampleGroup(g, t);
          if (r && typeof r.value === "number") v[g[0].property] = blend(caustics.defaults[g[0].property] ?? 0, r.value, r.weight) as number;
        }
        const u = causticsUniforms;
        u.causticTex.value = caustics.tex;
        u.causticTime.value = Math.max(0, t);
        u.causticFrames.value.set(v.frameCountX ?? 1, v.frameCountY ?? 1);
        u.causticFps.value = v.fps ?? 0;
        u.causticColor.value.set(v["flipBookColor_Stage.r"] ?? 1, v["flipBookColor_Stage.g"] ?? 1, v["flipBookColor_Stage.b"] ?? 1, v["flipBookColor_Stage.a"] ?? 1);
        u.causticOpacity.value = v.opacity ?? 0;
        u.causticFadeRadius.value = v.fadeRadius ?? 0;
        const falloff = v.fadeFallOff ?? 1;
        u.causticFadeFallOff.value = Math.abs(falloff) < 1e-4 ? 1e-4 : falloff;
        u.causticScale.value = v.uvScale_Stage ?? 0;
        u.causticScroll.value.set((v["uvScroll.x"] ?? 0) * (v.scrollSpeed_Stage ?? 0), (v["uvScroll.y"] ?? 0) * (v.scrollSpeed_Stage ?? 0));
        u.causticMaskThreshold.value = v.dotMaskThreshold_Stage ?? 0;
        u.causticMaskFallOff.value = v.dotMaskFallOff_Stage ?? 0;
        u.causticUpper.value = v.flipBookUpperDotMaskOpacity_Stage ?? 0;
        u.causticLower.value = v.flipBookLowerDotMaskOpacity_Stage ?? 0;
      }
      const toLight = lightAt(t, lightOut);
      if (heightFog) {
        // the characters' shadow colour (DirectionalLight's shadowColor; Cleista's default white)
        for (let c = 0; c < 3; c++) shadowColor[c] = sampleNumber(shadowPlans[c], t, 1);
        heightFog.setLight(toLight, shadowColor);
        heightFog.update(t);
      }
      return toLight && toLight.clone();
    },
    characterLight(n, t, insert = false) {
      const own = <T,>(m: Map<string, T>) => (insert && m.get(`${n}_insert`)) || m.get(`${n}`);
      const v = [0.5, 0.5, 0.5, 1];
      for (const { g, channel } of own(characterPlans) ?? []) v[channel] = sampleNumber(g, t, v[channel]);
      // the components' targets (an insert's own where it has one)
      const named = (base: string, plans: Map<string, unknown>) =>
        insert && (componentDefaults.has(`${base}_insert`) || plans.has(`${n}_insert`)) ? `${base}_insert` : base;
      const ambientTarget = named(`Character${n}AmbientLight`, outlinePlans), rimTarget = named(`Character${n}RimLight`, rimPlans);
      // the outline, where the component (or a track of it) is: its tracks over its authored outline colour and blending
      const op = own(outlinePlans);
      let outline: CharacterLight["outline"] = null;
      if (op || componentDefaults.has(ambientTarget)) {
        const o = [...vec4(authored(ambientTarget, "outlineColor"), [0, 0, 0, 1]), num(authored(ambientTarget, "outlineBlending"), 0.5)];
        for (const { g, channel } of op ?? []) o[channel] = sampleNumber(g, t, o[channel]);
        outline = { color: o.slice(0, 4), blending: o[4] };
      }
      // the rim light, where the component (or a track of it) is: its tracks over its authored values over Cleista's
      // toon-material defaults
      const rp = own(rimPlans) ?? new Map<string, Track[]>();
      let rim: CharacterRim | null = null;
      if (rp.size || componentDefaults.has(rimTarget)) {
        const value = (key: string, d: number) => sampleNumber(rp.get(key), t, num(authored(rimTarget, key), d));
        const rgba = (name: string, d: number[], alias?: string) => {
          const base = vec4(authored(rimTarget, name), d);
          return ["r", "g", "b", "a"].map((c, i) => sampleNumber(rp.get(`${name}.${c}`) ?? (alias ? rp.get(`${alias}.${c}`) : undefined), t, base[i]));
        };
        const key = `${n}${insert ? "_insert" : ""}`;
        const dir = rimDirs.get(key) ?? rimDirs.set(key, new THREE.Vector3()).get(key)!;
        const qr = rp.get("quaternion") ? sampleGroup(rp.get("quaternion")!, t) : undefined;
        if (value("directionMode", 0) === 1 && viewer) {
          // a direction on screen: the camera's axes (Cleista's syncCamera, x negated as Unity's)
          const v = vec4(authored(rimTarget, "rimDirectionVector"), [0, 0, 1]);
          const sv = [0, 1, 2].map((i) => sampleNumber(rp.get(`rimDirectionVector.${"xyz"[i]}`), t, v[i]));
          const e = viewer.matrixWorld.elements;
          dir.set(-e[0] * sv[0] - e[4] * sv[1] + e[8] * sv[2], -e[1] * sv[0] - e[5] * sv[1] + e[9] * sv[2], -e[2] * sv[0] - e[6] * sv[1] + e[10] * sv[2]);
          if (dir.lengthSq() > 1e-10) dir.normalize();
        } else if (qr && Array.isArray(qr.value)) dir.set(0, 0, 1).applyQuaternion(rimQ.fromArray(qr.value)).normalize();
        else dir.copy(lightAt(t, dir) ?? dir.set(0, 0, 1)).negate(); // none: opposite the main light (Cleista's player)
        rim = {
          color: rgba("rimColor", [1, 1, 1, 1], "color"), shadowColor: rgba("shadowRimColor", [0, 0, 0, 1]),
          useShadowColor: value("isUseShadowColor", 1) >= 0.5, dir, range: value("range", 9),
          lightInfluence: value("lightInfluence", 1), edgeSmoothness: value("edgeSmoothness", 0.001),
          shadowSharpness: value("shadowSharpness", 0.5),
        };
      }
      return { ambient: [v[0], v[1], v[2]], intensity: v[3] * stageLight.sekaiAll.value, outline, rim };
    },
    dispose() {
      root.removeFromParent();
      root.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
      for (const m of [...materials.values(), ...colored.values()]) m.dispose();
      heightFog?.dispose();
      lensFlares?.dispose();
      for (const tex of textures) tex.dispose();
    },
  };
}

/** Point the members' toon light at `toLight` (three world space), keeping its colour. */
export function setToonLightDirection(toLight: THREE.Vector3) {
  (toonGlobals._MainLightPosition.value as THREE.Vector4).set(toLight.x, toLight.y, toLight.z, 0);
}
