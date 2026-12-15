/**
 * A Hasu member's live costume, set up the way hasu-web-reader's choreo viewer draws it (LiveStage.loadModel
 * / buildModel, vendored modules under src/vendor/hasu/): the costume GLB from the bucket's live/costume/
 * (the game's ASTC textures where the GPU takes them), the game's UberToon materials (memberToon.ts), the
 * face rig's expression controller (FaceRig), FaceBonesCopier, and the helper bones from the game's
 * SubBoneController (the live viewer reads those from the recordings; an MV has none, so they're solved
 * like the story reader does).
 *
 * An MV's inserts (copies of a dancer in some shots) are clones (clonePerformer). The game builds a
 * CharacterModel per MusicVideoData character entry, inserts included (CharacterNode.SetupAndBindCharacter →
 * ModelUtility.CreateCharacterModel, 7.1.1), each from the same face/body prefabs, so the instances share their
 * meshes and textures; a dancer and her insert can be on screen at once. Likewise a clone has its own skeleton,
 * materials and face rig and shares the geometry and textures (hasu-web-reader's LiveStage.cloneRig).
 */
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { assetUrl } from "../vendor/hasu/remoteAssets";
import { astcSupported, costumeKtx2Loader } from "../vendor/hasu/engine/astcSupport";
import { hasUnityMaterials, prepareLiveCostume } from "../vendor/hasu/live/memberToon";
import { FaceRig, type FaceJson } from "../vendor/hasu/live/face";
import type { AvatarJson } from "../vendor/hasu/live/humanoid";
import { createFaceBonesCopier, type FaceBonePairs } from "../vendor/hasu/engine/faceBonesCopier";
import { createSubBoneController } from "../vendor/hasu/engine/subBoneController";
import {
  createCostumeCloth, fetchCostumeClothJson, tagGltfOrigNames,
  type CostumeCloth, type CostumeClothJson, type ExternalCapsuleCollider,
} from "../vendor/hasu/engine/cloth";
import { bindObjectSpace, objectSpaceOf, toonGlobals } from "../vendor/hasu/engine/gameToonMaterial";
import { clone as cloneSkinned } from "three/examples/jsm/utils/SkeletonUtils.js";
import { EYE_VERT, UBER_EYE_VERT } from "../vendor/hasu/engine/shaders/uberToonGame";
import type { CharacterLight } from "./stage/MvEnvironment";

const loader = new GLTFLoader().setKTX2Loader(costumeKtx2Loader());

const json = async <T>(url: string): Promise<T> => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return (await r.json()) as T;
};

/** FaceBonesCopier's pairs for a live costume (LiveStage.liveFaceBonePairs). */
function liveFaceBonePairs(av: AvatarJson): FaceBonePairs {
  const name = THREE.PropertyBinding.sanitizeNodeName;
  const chr = av.nodes[av.hips].name.slice(0, 3); // "Kah" of KahDeA_Hips
  const out: FaceBonePairs = {};
  const fields = [["spine03", "UpperChest", "Spine_03"], ["neck", "Neck", "Neck"], ["head", "Head", "Head"],
    ["leftEye", "LeftEye", "LEye"], ["rightEye", "RightEye", "REye"]] as const;
  for (const [field, human, face] of fields) {
    const body = av.bones[human] ?? (human === "UpperChest" ? av.bones.Chest : undefined);
    if (body !== undefined) out[field] = [name(`${chr}_${face}`), name(av.nodes[body].name)];
  }
  return out;
}

export interface HasuPerformer {
  costume: string;
  model: THREE.Object3D;
  avatar: AvatarJson;
  /** bone name prefix, e.g. "KahDeA_" */
  prefix: string;
  face: FaceRig | null;
  faceJson: FaceJson | null;
  /** the game's SubBoneController and FaceBonesCopier (afterPose runs both, plus secondary cloth physics) */
  subBones: (() => void) | null;
  copyFaceBones: (() => void) | null;
  cloth: CostumeCloth | null;
  clothJson: CostumeClothJson | null;
  /** drawn meshes with the exported glTF material they cut out by (the costume preview's silhouette) */
  cutouts: { mesh: THREE.Mesh; src: THREE.Material[]; array: boolean }[];
  /**
   * body eyes (FaceBonesCopier copies them onto the face rig): rest local rotation, and the parent's rest
   * rotation in the model's space, to turn the eyes about the head's own up and right axes
   */
  eyes: { bone: THREE.Object3D; rest: THREE.Quaternion; frame: THREE.Quaternion }[];
  /** run after the body is posed: helper bones, face rig, and secondary hair/skirt cloth physics */
  afterPose(t?: number, clothOn?: boolean, extraColliders?: readonly ExternalCapsuleCollider[]): void;
  /**
   * The MV's character light on her (PJSK's Character<n>AmbientLight): the toon shader's output overlay-blended
   * with `ambient` (.5 leaves it) and scaled by `intensity`, as PJSK's character shader does to its own colour
   * (Cleista's character-lighting.js). With it, the rim light added to her shaded colour before the ambient (the
   * toon program's SekaiCharacterRimLight term, as pjsk.cleista.cc's toon-material.js recovers it: no vertex-colour
   * mask on a Hasu costume, `_RimThreshold` .2, front faces only, the mesh's normals) and the outline passes' colour
   * = outline × a × (1 − blending) + lit outline × blending (outlineLightColor). Our mapping onto a Hasu costume: the
   * games have nothing to say about it. null: neutral.
   */
  setLight(light: CharacterLight | null): void;
  /** free what only this instance uses; the shared geometry and textures go with the last of them */
  dispose(): void;
  /** for clonePerformer: every node's rest transform (traversal order), and the shared assets */
  rest: { p: THREE.Vector3; q: THREE.Quaternion; s: THREE.Vector3 }[];
  assets: SharedAssets;
}

/** Geometry and textures shared by a costume and its clones, freed when the last user is disposed. */
interface SharedAssets {
  users: number;
  geometries: Set<THREE.BufferGeometry>;
  textures: Set<THREE.Texture>;
}


const materialsOf = (m: THREE.Mesh) => (Array.isArray(m.material) ? m.material : [m.material]);

/** PJSK's character light, run on the toon program's finished colour (gamma, as both games shade). */
const CHARACTER_LIGHT = `
uniform vec3 sekaiCharAmbient;
uniform float sekaiCharIntensity;
uniform float sekaiRimOn, sekaiRimRange, sekaiRimInfluence, sekaiRimUseShadow, sekaiRimEdge, sekaiRimSharpness, sekaiOutlineOn, sekaiOutlineBlending;
uniform vec4 sekaiRimColor, sekaiShadowRimColor, sekaiOutlineColor;
uniform vec3 sekaiRimDir;
#ifdef SEKAI_RIM
varying vec3 vSekaiPos, vSekaiNormal;
float sekaiSmooth01(float x) { x = clamp(x, 0.0, 1.0); return x * x * (3.0 - 2.0 * x); }
float sekaiGammaToLinear(float v) { return v <= 0.04045 ? v / 12.92 : v < 1.0 ? pow((v + 0.055) / 1.055, 2.4) : pow(v, 2.2); }
vec3 sekaiRim() {
  float len = length(vSekaiNormal);
  if (len < 1e-5 || !gl_FrontFacing) return vec3(0.0); // (PJSK draws front faces only)
  vec3 n = vSekaiNormal / len;
  vec3 viewDir = normalize(cameraPosition - vSekaiPos);
  vec3 rimC = sekaiRimColor.rgb * sekaiRimColor.a;
  vec3 dir = normalize(sekaiRimDir);
  float dRim = dot(n, dir);
  float lo = sekaiRimSharpness - 1.0, hi = 1.0 - sekaiRimSharpness;
  float tShadow = sekaiSmooth01((dRim - lo) / max(hi - lo, 1e-5));
  rimC = mix(rimC, sekaiShadowRimColor.rgb * sekaiShadowRimColor.a, tShadow * step(0.5, sekaiRimUseShadow));
  float power = (10.0 - sekaiRimRange) * log2(1.0 - max(dot(n, viewDir), 0.0));
  float fres = power <= 127.0 ? exp2(power) : 0.0;
  float influence = sekaiGammaToLinear(sekaiRimInfluence);
  fres = mix(fres, fres * max(dot(viewDir, sekaiRimDir), 0.0), influence);
  fres = mix(fres, fres * (dRim < 0.05 ? 1.0 : -1.0), influence);
  return rimC * sekaiSmooth01((fres - 0.2) / max(sekaiRimEdge, 1e-5)); // _RimThreshold .2
}
#endif
void main() {
  hasuMain();
  vec3 c = gl_FragColor.rgb;
#ifdef SEKAI_RIM
  if (sekaiRimOn > 0.5) c += sekaiRim();
#endif
  c = mix(2.0 * c * sekaiCharAmbient, 1.0 - 2.0 * (1.0 - c) * (1.0 - sekaiCharAmbient), step(vec3(0.5), c));
  c *= sekaiCharIntensity;
#ifdef SEKAI_OUTLINE
  if (sekaiOutlineOn > 0.5) c = sekaiOutlineColor.rgb * sekaiOutlineColor.a * (1.0 - sekaiOutlineBlending) + c * sekaiOutlineBlending;
#endif
  gl_FragColor.rgb = c;
}
`;

/**
 * Wrap a toon program's main in the character light, once: the forward passes with the rim (their world normal and
 * position passed on from the vertex stage), the outline passes with the outline colour.
 */
function lightToonProgram(mat: THREE.ShaderMaterial, outline: boolean) {
  if (mat.fragmentShader.includes("hasuMain")) return;
  // (not the eyes or their highlight cards: the game's eye pass has no rim)
  const eye = mat.vertexShader === EYE_VERT || mat.vertexShader === UBER_EYE_VERT || "uClip" in mat.uniforms;
  const rim = !outline && !eye && mat.vertexShader.includes("#include <skinning_vertex>") && /\bobjectNormal\b/.test(mat.vertexShader);
  if (rim) {
    mat.vertexShader = "varying vec3 vSekaiPos, vSekaiNormal;\n" + mat.vertexShader.replace(
      "#include <skinning_vertex>",
      "#include <skinning_vertex>\n  vSekaiPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\n  vSekaiNormal = normalize(mat3(modelMatrix) * objectNormal);",
    );
  }
  const defines = rim ? "#define SEKAI_RIM\n" : outline ? "#define SEKAI_OUTLINE\n" : "";
  mat.fragmentShader = defines + mat.fragmentShader.replace(/void main\(\)\s*\{/, "void hasuMain() {") + CHARACTER_LIGHT;
}

function texturesOf(mat: THREE.Material, out: Set<THREE.Texture>) {
  for (const v of Object.values(mat)) if (v instanceof THREE.Texture) out.add(v);
  const u = (mat as THREE.ShaderMaterial).uniforms;
  if (u) for (const x of Object.values(u)) if (x?.value instanceof THREE.Texture) out.add(x.value);
}

/** The rest of a performer's setup, from a model at rest (a loaded costume, or a clone put back to rest). */
function finishPerformer(
  costume: string, model: THREE.Object3D, avatar: AvatarJson, faceJson: FaceJson | null,
  clothJson: CostumeClothJson | null,
  cutouts: HasuPerformer["cutouts"], assets: SharedAssets,
): HasuPerformer {
  const name = THREE.PropertyBinding.sanitizeNodeName;
  const prefix = avatar.nodes[avatar.hips].name.replace(/Hips$/, "");
  const rest: HasuPerformer["rest"] = [];
  model.traverse((o) => rest.push({ p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone() }));
  // set up from the rest pose, before anything moves the bones
  const subBones = createSubBoneController(model);
  const cloth = clothJson ? createCostumeCloth(model, clothJson) : null;
  const pairs = liveFaceBonePairs(avatar);
  const spine = pairs.spine03;
  const copyFace = spine && model.getObjectByName(spine[0]) && model.getObjectByName(spine[1])
    ? createFaceBonesCopier(model, pairs) : null;
  model.updateMatrixWorld(true);
  const modelInvQ = model.getWorldQuaternion(new THREE.Quaternion()).invert();
  const eyes = (["LeftEye", "RightEye"] as const).flatMap((h) => {
    const i = avatar.bones[h];
    const bone = i !== undefined ? model.getObjectByName(name(avatar.nodes[i].name)) : null;
    if (!bone?.parent) return [];
    const frame = bone.parent.getWorldQuaternion(new THREE.Quaternion()).premultiply(modelInvQ);
    return [{ bone, rest: bone.quaternion.clone(), frame }];
  });
  // her own character light uniforms on every toon material (a clone's copies are replaced by hers)
  const light = {
    sekaiCharAmbient: { value: new THREE.Vector3(0.5, 0.5, 0.5) }, sekaiCharIntensity: { value: 1 },
    sekaiRimOn: { value: 0 }, sekaiRimColor: { value: new THREE.Vector4() }, sekaiShadowRimColor: { value: new THREE.Vector4() },
    sekaiRimUseShadow: { value: 1 }, sekaiRimDir: { value: new THREE.Vector3(0, 0, 1) }, sekaiRimRange: { value: 9 },
    sekaiRimInfluence: { value: 1 }, sekaiRimEdge: { value: 0.001 }, sekaiRimSharpness: { value: 0.5 }, sekaiOutlineOn: { value: 0 }, sekaiOutlineColor: { value: new THREE.Vector4(0, 0, 0, 1) },
    sekaiOutlineBlending: { value: 1 },
  };
  model.traverse((o) => {
    if (!(o as THREE.Mesh).isMesh) return;
    for (const mat of materialsOf(o as THREE.Mesh)) {
      const sm = mat as THREE.ShaderMaterial;
      if (!sm.isShaderMaterial || !/void main\(\)|hasuMain/.test(sm.fragmentShader)) continue;
      lightToonProgram(sm, !!o.userData.toonOutlineOf);
      Object.assign(sm.uniforms, light);
    }
  });
  let disposed = false;
  let lastClothT = NaN;
  return {
    costume,
    model,
    avatar,
    prefix,
    face: faceJson ? new FaceRig(faceJson, model) : null,
    faceJson,
    subBones,
    copyFaceBones: copyFace,
    cloth,
    clothJson,
    cutouts,
    eyes,
    rest,
    assets,
    afterPose(t?: number, clothOn = true, extraColliders?: readonly ExternalCapsuleCollider[]) {
      subBones?.();
      copyFace?.();
      if (!cloth) return;
      if (!clothOn || t === undefined) {
        if (Number.isFinite(lastClothT)) {
          cloth.reset();
          cloth.update(0);
          lastClothT = NaN;
        }
        // the costume's own RotationConstraints (skirt groups turning with the thighs) still follow the pose
        if (!clothOn) cloth.pose();
        return;
      }
      const dt = Number.isFinite(lastClothT) ? t - lastClothT : 0;
      if (dt < -0.05 || dt > 0.25) {
        cloth.reset();
        cloth.update(0, extraColliders);
        lastClothT = t;
      } else if (dt > 0) {
        cloth.update(dt, extraColliders);
        lastClothT = t;
      } else {
        cloth.update(0, extraColliders);
        if (!Number.isFinite(lastClothT)) lastClothT = t;
      }
    },
    setLight(l) {
      light.sekaiCharAmbient.value.set(...(l?.ambient ?? ([0.5, 0.5, 0.5] as const)));
      light.sekaiCharIntensity.value = l?.intensity ?? 1;
      const rim = l?.rim, outline = l?.outline;
      light.sekaiRimOn.value = rim ? 1 : 0;
      if (rim) {
        light.sekaiRimColor.value.fromArray(rim.color);
        light.sekaiShadowRimColor.value.fromArray(rim.shadowColor);
        light.sekaiRimUseShadow.value = rim.useShadowColor ? 1 : 0;
        light.sekaiRimDir.value.copy(rim.dir);
        light.sekaiRimRange.value = rim.range;
        light.sekaiRimInfluence.value = rim.lightInfluence;
        light.sekaiRimEdge.value = rim.edgeSmoothness;
        light.sekaiRimSharpness.value = rim.shadowSharpness;
      }
      light.sekaiOutlineOn.value = outline ? 1 : 0;
      if (outline) {
        light.sekaiOutlineColor.value.fromArray(outline.color);
        light.sekaiOutlineBlending.value = outline.blending;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cloth?.dispose();
      model.removeFromParent();
      const skeletons = new Set<THREE.Skeleton>();
      model.traverse((o) => {
        const m = o as THREE.SkinnedMesh;
        if (!m.isMesh) return;
        for (const mat of materialsOf(m)) mat.dispose();
        if (m.isSkinnedMesh) skeletons.add(m.skeleton);
      });
      for (const sk of skeletons) sk.dispose();
      if (--assets.users > 0) return;
      for (const g of assets.geometries) g.dispose();
      for (const t of assets.textures) t.dispose();
    },
  };
}

/**
 * Another instance of a loaded costume (an insert of the dancer wearing it): its own skeleton, materials (their
 * object space bound to its own bones), blendshape weights and face rig; the geometry and textures shared.
 */
export function clonePerformer(src: HasuPerformer): HasuPerformer {
  const model = cloneSkinned(src.model);
  const pairs: [THREE.Object3D, THREE.Object3D][] = [];
  const a: THREE.Object3D[] = [];
  const b: THREE.Object3D[] = [];
  src.model.traverse((o) => a.push(o));
  model.traverse((o) => b.push(o));
  const twin = new Map<THREE.Object3D, THREE.Object3D>();
  a.forEach((o, i) => {
    twin.set(o, b[i]);
    pairs.push([o, b[i]]);
  });
  // back to rest: the transfer, helper bones and gaze are measured from it
  b.forEach((o, i) => {
    const r = src.rest[i];
    if (!r) return;
    o.position.copy(r.p);
    o.quaternion.copy(r.q);
    o.scale.copy(r.s);
  });
  model.position.set(0, 0, 0);
  model.quaternion.identity();
  model.scale.set(1, 1, 1);
  model.visible = true;
  // own materials, sharing the textures and the toon shaders' global uniforms
  const own = (m: THREE.Material) => {
    const c = m.clone();
    c.onBeforeCompile = m.onBeforeCompile;
    c.customProgramCacheKey = m.customProgramCacheKey;
    const uniforms = (m as THREE.ShaderMaterial).uniforms;
    const copied = (c as THREE.ShaderMaterial).uniforms;
    if (uniforms && copied) {
      for (const k in uniforms) {
        if (toonGlobals[k] && uniforms[k] === toonGlobals[k]) copied[k] = toonGlobals[k];
        else if ((uniforms[k].value as THREE.Texture | null)?.isTexture) copied[k].value = uniforms[k].value;
      }
    }
    return c;
  };
  for (const [orig, copy] of pairs) {
    const om = orig as THREE.Mesh;
    const cm = copy as THREE.Mesh;
    if (!om.isMesh) continue;
    cm.material = Array.isArray(om.material) ? om.material.map(own) : own(om.material);
    cm.renderOrder = om.renderOrder;
    cm.frustumCulled = false;
    const space = objectSpaceOf(om);
    if (space) bindObjectSpace(cm, twin.get(space) ?? null);
  }
  // the outline passes follow their mesh's blendshapes (one weights array, as prepareLiveCostume links them)
  for (const [orig, copy] of pairs) {
    const of = orig.userData.toonOutlineOf as string | undefined;
    if (!of || !(copy as THREE.Mesh).isMesh) continue;
    const main = pairs.find(([o]) => o.name === of && o.parent === orig.parent && !o.userData.toonOutlineOf)?.[1] as THREE.Mesh | undefined;
    if (main) (copy as THREE.Mesh).morphTargetInfluences = main.morphTargetInfluences;
  }
  const cutouts = src.cutouts.map((c) => ({ ...c, mesh: twin.get(c.mesh) as THREE.Mesh }));
  src.assets.users++;
  return finishPerformer(src.costume, model, src.avatar, src.faceJson, src.clothJson, cutouts, src.assets);
}

export async function loadHasuPerformer(costume: string): Promise<HasuPerformer> {
  const dir = `/assets/live/costume/${costume}`;
  // the cloth: null when the costume has none (404); any other failure is tried once more, then she dances without
  const clothUrl = assetUrl(`/assets/live/cloth/${costume}_cloth.json`);
  const [avatar, faceJson, clothJson] = await Promise.all([
    json<AvatarJson>(assetUrl(`${dir}/${costume}_avatar.json`)),
    json<FaceJson>(assetUrl(`/assets/live/face/${costume}_face.json`)).catch(() => null),
    fetchCostumeClothJson(clothUrl)
      .catch(() => fetchCostumeClothJson(clothUrl))
      .catch((e): CostumeClothJson | null => {
        console.warn(`[mv] ${costume}: cloth not loaded:`, e);
        return null;
      }),
  ]);
  const urls = [...(astcSupported() ? [`${dir}/${costume}_astc.glb`] : []), `${dir}/${costume}.glb`];
  let gltf = null;
  for (const url of urls) {
    try {
      gltf = await loader.loadAsync(assetUrl(url));
      break;
    } catch (e) {
      if (url === urls[urls.length - 1]) throw e;
    }
  }
  tagGltfOrigNames(gltf!);
  const model = gltf!.scene;
  const astc = model.userData.textureRows === "unity";
  const cutouts: HasuPerformer["cutouts"] = [];
  if (hasUnityMaterials(model)) {
    const costumeLook = await prepareLiveCostume(
      model, (i) => gltf!.parser.getDependency("texture", i) as Promise<THREE.Texture>, astc,
    );
    // the costume look (LiveStage.applyLook): game material, object-space binding, outline, render order
    for (const g of costumeLook.meshes) {
      g.mesh.renderOrder = g.order;
      cutouts.push({ mesh: g.mesh, src: [g.src], array: false });
      if (g.outline) {
        g.outline.visible = true;
        g.outline.renderOrder = g.order + 0.5;
        cutouts.push({ mesh: g.outline, src: [], array: false });
      }
    }
  }
  const assets: SharedAssets = { users: 1, geometries: new Set(), textures: new Set() };
  model.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    m.frustumCulled = false;
    if (m.geometry) assets.geometries.add(m.geometry);
    for (const mat of materialsOf(m)) texturesOf(mat, assets.textures);
  });
  for (const c of cutouts) for (const mat of c.src) texturesOf(mat, assets.textures);
  return finishPerformer(costume, model, avatar, faceJson, clothJson, cutouts, assets);
}
