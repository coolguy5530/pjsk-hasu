/**
 * The stage's lens flares (stage.json `lensFlares`: the game's Meteor lens flare settings on stage nodes, sprites
 * from a shared atlas), as pjsk.cleista.cc draws them (mv-lens-flares.js, lens-flare-math.js, lens-flare-shaders.js,
 * mv-stage-lens-flare-tracks.js): per visible source, its elements laid out along the line from the source through
 * the screen centre in camera space, sized and faded by the source's distance, angle and how far off screen it is,
 * boosted near the centre and edges, tinted by the setting (its globalScale / globalBrightness / globalTintColor
 * tracks) and its control (the node's ShaderProperty colour and intensity), hidden where the scene's depth in front
 * of the source occludes it, drawn additively over the scene before the post effects.
 */
import * as THREE from "three";
import { curveAt } from "./MvEffects";
import { groupTracks, sampleGroup, type Track } from "./tracks";

type Rgba = { r: number; g: number; b: number; a: number };
type V3 = { x: number; y: number; z: number };
type Curve = { m_Curve?: { time: number; value: number; inSlope: number; outSlope: number }[] };
interface LensDefaults {
  globalScale: number;
  globalBrightness: number;
  globalTintColor: Rgba;
  isMultiplyScaleByTransformScale?: number;
  useMaxDistance?: number;
  maxDistance: number;
  useDistanceScale?: number;
  useDistanceFade?: number;
  useAngleLimit?: number;
  maxAngle: number;
  useAngleScale?: number;
  useAngleBrightness?: number;
  useAngleCurve?: number;
  angleCurve?: Curve;
  offScreenFadeDistance: number;
  useDynamicEdgeBoost?: number;
  dynamicEdgeScale: number;
  dynamicEdgeBrightness: number;
  dynamicEdgeRange: number;
  dynamicEdgeBias: number;
  dynamicEdgeCurve?: Curve;
  useDynamicCenterBoost?: number;
  dynamicCenterScale: number;
  dynamicCenterBrightness: number;
  dynamicCenterRange: number;
}
interface LensElement {
  Visible?: number;
  type?: number;
  elementTextureID: number;
  Scale: number;
  size: { x: number; y: number };
  position: number;
  useRangeOffset?: number;
  Anamorphic: V3;
  OffsetPostion: V3;
  angle: number;
  rotateToFlare?: number;
  rotationSpeed: number;
  ElementTint: Rgba;
  subElements?: { color: Rgba; scale: number; position: number; angle: number }[];
  OverrideDynamicEdgeBoost?: number;
  DynamicEdgeBoostOverride?: number;
  OverrideDynamicEdgeBrightness?: number;
  DynamicEdgeBrightnessOverride?: number;
  OverrideDynamicCenterBoost?: number;
  DynamicCenterBoostOverride?: number;
  OverrideDynamicCenterBrightness?: number;
  DynamicCenterBrightnessOverride?: number;
}
export interface LensFlaresJson {
  enabled?: boolean;
  manager?: { maxFlareSize?: number; maxFlareElementSize?: number };
  atlases?: { id: string; texture: { uri: string; sampler?: { m_FilterMode?: number; m_WrapU?: number; m_WrapV?: number } }; elementsList: { UV: { x: number; y: number; width: number; height: number } }[] }[];
  settings?: { node: string; atlas: string; enabled?: boolean; defaults: LensDefaults; elements?: LensElement[]; controlBinding?: { node: string } }[];
}

export interface LensFlares {
  /** whether any source is on (worth resolving the scene's depth for) */
  readonly active: boolean;
  /** the sprite batches, for warming their programs up */
  readonly scenes: THREE.Scene[];
  /** the settings' tracks at t */
  update(t: number): void;
  /** Draw into the bound target over the scene, whose depth is `depth`. */
  draw(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera, depth: THREE.Texture): void;
  dispose(): void;
}

const VERTEX = `precision highp float;
precision highp int;
uniform mat4 projectionMatrix;
uniform sampler2D sceneDepth;
uniform vec2 cameraNearFar;
in vec3 position;
in vec4 instancePositionAngle;
in vec2 instanceScale;
in vec4 instanceColor;
in vec4 instanceUv;
in vec3 instanceSource;
out vec2 flareUv;
out vec4 flareColor;
void main() {
  ivec2 size = textureSize(sceneDepth, 0);
  ivec2 pixel = ivec2(clamp(instanceSource.xy * vec2(size), vec2(0.0), vec2(size - 1)));
  float rawDepth = texelFetch(sceneDepth, pixel, 0).x;
  float n = cameraNearFar.x, f = cameraNearFar.y;
  // (the game's linearisation: one minus far in its coefficient)
  float sceneZ = 1.0 / (rawDepth * (1.0 - f) / (n * f) + 1.0 / n);
  float z = instanceSource.z;
  float visibility = sceneZ < z - max(-0.0120000001 * z * z + 0.550000012 * z - 2.0, 0.0) ? 0.0 : 1.0;
  vec2 corner = position.xy * instanceScale * visibility;
  float a = instancePositionAngle.w * 0.0174532942;
  vec2 rotated = vec2(cos(a) * corner.x - sin(a) * corner.y, sin(a) * corner.x + cos(a) * corner.y);
  // camera-local as Unity's (x mirrored, looking down +z)
  vec3 local = instancePositionAngle.xyz + vec3(rotated, 0.0);
  gl_Position = projectionMatrix * vec4(-local.x, local.y, -local.z, 1.0);
  flareUv = mix(instanceUv.xy, instanceUv.zw, position.xy * 0.5 + 0.5);
  vec4 packed = instanceColor / 255.0;
  packed.a *= visibility;
  flareColor = packed * (3.0 * packed.a);
}`;
const FRAGMENT = `precision highp float;
uniform sampler2D atlas;
in vec2 flareUv;
in vec4 flareColor;
layout(location = 0) out vec4 outColor;
void main() { outColor = texture(atlas, flareUv) * flareColor; }`;

const MIN_FADE = 0.0010000000474974513;
const f32 = Math.fround;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const STRIDES = { instancePositionAngle: 4, instanceScale: 2, instanceColor: 4, instanceUv: 4, instanceSource: 3 } as const;

/** a colour channel as the game's byte (round half to even) */
function colorByte(value: number) {
  const scaled = f32(clamp01(f32(value)) * 255), lo = Math.floor(scaled);
  return scaled - lo === 0.5 ? lo + (lo & 1) : Math.round(scaled);
}
const inScreen = (x: number, y: number, depth: number, border: number) => depth > 0 && x + border > 0 && y + border > 0 && x - border < 1 && y - border < 1;
function offscreenFade(x: number, y: number, border: number) {
  if (x > 0 && x < 1 && y > 0 && y < 1) return 1;
  const dx = x > 0 && x < 1 ? 0 : x > 0.5 ? x - 1 : Math.abs(x);
  const dy = y > 0 && y < 1 ? 0 : y > 0.5 ? y - 1 : Math.abs(y);
  return clamp01(1 - Math.max(dx, dy) / border);
}
function centerBoost(x: number, y: number, range: number) {
  if (!(range > 0 && x > 0.5 - range && x < 0.5 + range && y > 0.5 - range && y < 0.5 + range)) return 0;
  return 1 - Math.max(Math.abs(x - 0.5), Math.abs(y - 0.5)) / range;
}
function edgeBoost(x: number, y: number, range: number, bias: number, curve?: Curve) {
  const innerMin = bias + range, innerMax = 1 - bias - range;
  const innerX = x > innerMin && x < innerMax, innerY = y > innerMin && y < innerMax;
  const outerX = x + range > bias && x - range < 1 - bias, outerY = y + range > bias && y - range < 1 - bias;
  let value = 0;
  if (!(innerX && innerY) && outerX && outerY) {
    const bx = innerX ? 0 : ((x > 0.5 ? x - 1 + bias + range : Math.abs(x - bias - range)) / range) * 0.5;
    const by = innerY ? 0 : ((y > 0.5 ? y - 1 + bias + range : Math.abs(y - bias - range)) / range) * 0.5;
    value = Math.max(bx, by);
  }
  return curve ? curveAt(curve, value, value) : value;
}
function angleFade(d: LensDefaults, cosine: number) {
  if (!d.useAngleLimit) return 1;
  const angle = Math.min(d.maxAngle, Math.abs(Math.acos(Math.max(-1, Math.min(1, cosine))) * 57.295780181884766));
  const value = 1 - (2 * angle) / d.maxAngle;
  return d.useAngleCurve && d.angleCurve ? curveAt(d.angleCurve, value, value) : value;
}
const distanceFade = (d: LensDefaults, depth: number) => (d.useMaxDistance ? 1 - depth / d.maxDistance : 1);

export async function loadLensFlares(
  json: LensFlaresJson | undefined, base: string, nodeOf: (id: string) => THREE.Object3D | undefined,
  control: (id: string) => { color: number[]; intensity: number } | null, tracks: Track[] | undefined,
): Promise<LensFlares | null> {
  if (!json?.enabled || !json.settings?.length) return null;
  const capacity = (json.manager?.maxFlareSize ?? 48) * (json.manager?.maxFlareElementSize ?? 32);
  const loader = new THREE.TextureLoader();
  const WRAP = [THREE.RepeatWrapping, THREE.ClampToEdgeWrapping, THREE.MirroredRepeatWrapping];
  const batches = new Map<string, { geometry: THREE.InstancedBufferGeometry; material: THREE.RawShaderMaterial; scene: THREE.Scene; attrs: Record<keyof typeof STRIDES, THREE.InstancedBufferAttribute>; count: number; texture: THREE.Texture; uvs: { x: number; y: number; width: number; height: number }[] }>();
  await Promise.all(
    (json.atlases ?? []).map(async (atlas) => {
      const texture = await loader.loadAsync(`${base}/${atlas.texture.uri}`).catch(() => null);
      if (!texture) return;
      // (Unity UVs: the image bottom-up, as TextureLoader's flipY gives)
      texture.colorSpace = THREE.NoColorSpace;
      const sampler = atlas.texture.sampler ?? {};
      texture.magFilter = texture.minFilter = sampler.m_FilterMode === 0 ? THREE.NearestFilter : THREE.LinearFilter;
      texture.generateMipmaps = false;
      texture.wrapS = WRAP[sampler.m_WrapU ?? 0] ?? THREE.RepeatWrapping;
      texture.wrapT = WRAP[sampler.m_WrapV ?? 0] ?? THREE.RepeatWrapping;
      const geometry = new THREE.InstancedBufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute([1, 1, 0, 1, -1, 0, -1, 1, 0, -1, -1, 0], 3));
      geometry.setIndex([0, 1, 2, 2, 1, 3]);
      const attrs = {} as Record<keyof typeof STRIDES, THREE.InstancedBufferAttribute>;
      for (const [name, size] of Object.entries(STRIDES) as [keyof typeof STRIDES, number][]) {
        const a = new THREE.InstancedBufferAttribute(new Float32Array(capacity * size), size);
        a.setUsage(THREE.DynamicDrawUsage);
        geometry.setAttribute(name, a);
        attrs[name] = a;
      }
      geometry.instanceCount = 0;
      const material = new THREE.RawShaderMaterial({
        glslVersion: THREE.GLSL3, vertexShader: VERTEX, fragmentShader: FRAGMENT,
        uniforms: { atlas: { value: texture }, sceneDepth: { value: null }, cameraNearFar: { value: new THREE.Vector2() } },
        transparent: true, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
        blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, toneMapped: false,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.frustumCulled = false;
      const scene = new THREE.Scene();
      scene.add(mesh);
      batches.set(atlas.id, { geometry, material, scene, attrs, count: 0, texture, uvs: atlas.elementsList.map((e) => e.UV) });
    }),
  );

  // the settings' own tracks (globalScale, globalBrightness, globalTintColor.rgba on their node)
  const FIELD = /^(globalScale|globalBrightness|globalTintColor\.[rgba])$/;
  const trackGroups = groupTracks((tracks ?? []).filter((t) => FIELD.test(t.property ?? "")));
  const sources = json.settings.flatMap((s) => {
    const node = nodeOf(String(s.node)), batch = batches.get(s.atlas);
    if (!node || !batch || s.enabled === false) return [];
    const initial = { globalScale: s.defaults.globalScale, globalBrightness: s.defaults.globalBrightness, tint: { ...(s.defaults.globalTintColor ?? { r: 1, g: 1, b: 1, a: 1 }) } };
    type Sub = NonNullable<LensElement["subElements"]>[number];
    const elements = (s.elements ?? []).flatMap((element): { element: LensElement; sub: Sub | null; uv: { x: number; y: number; width: number; height: number } }[] => {
      if (!element.Visible || (element.type ?? 0) > 1 || (element.type ?? 0) < 0) return [];
      const uv = batch.uvs[element.elementTextureID];
      if (!uv) return [];
      return element.type === 1 ? (element.subElements ?? []).map((sub) => ({ element, sub, uv })) : [{ element, sub: null, uv }];
    });
    const chain: THREE.Object3D[] = [];
    for (let n: THREE.Object3D | null = node; n; n = n.parent) chain.unshift(n);
    return [{
      setting: { ...s.defaults, globalTintColor: { ...initial.tint } }, initial, node, chain, batch, elements, controlId: s.controlBinding ? String(s.controlBinding.node) : null,
      groups: trackGroups.filter((g) => String(g[0].target) === String(s.node)).map((g) => {
        const [field, channel] = g[0].property.split(".");
        return { g, field, channel: channel as keyof Rgba | undefined };
      }),
    }];
  });
  if (!sources.length) {
    for (const b of batches.values()) (b.geometry.dispose(), b.material.dispose(), b.texture.dispose());
    return null;
  }

  const position = new THREE.Vector3(), view = new THREE.Vector3(), projected = new THREE.Vector3();
  const camPos = new THREE.Vector3(), forward = new THREE.Vector3(), delta = new THREE.Vector3(), rotation = new THREE.Quaternion();
  const tf = new Float32Array(6), col = new Uint8Array(4);
  const visible = (chain: THREE.Object3D[]) => chain.every((n) => n.visible);

  return {
    get active() {
      return sources.some((s) => s.elements.length && visible(s.chain));
    },
    scenes: [...batches.values()].map((b) => b.scene),
    update(t) {
      for (const s of sources) {
        s.setting.globalScale = s.initial.globalScale;
        s.setting.globalBrightness = s.initial.globalBrightness;
        Object.assign(s.setting.globalTintColor, s.initial.tint);
        for (const { g, field, channel } of s.groups) {
          const r = sampleGroup(g, t);
          if (!r || typeof r.value !== "number") continue;
          if (channel) s.setting.globalTintColor[channel] = r.value;
          else (s.setting as unknown as Record<string, number>)[field] = r.value;
        }
      }
    },
    draw(renderer, camera, depth) {
      camPos.setFromMatrixPosition(camera.matrixWorld);
      for (const b of batches.values()) b.count = 0;
      let total = 0;
      for (const s of sources) {
        const d = s.setting;
        if (!s.elements.length || !visible(s.chain)) continue;
        position.setFromMatrixPosition(s.node.matrixWorld);
        view.copy(position).applyMatrix4(camera.matrixWorldInverse);
        projected.copy(view).applyMatrix4(camera.projectionMatrix);
        const u = projected.x * 0.5 + 0.5, v = projected.y * 0.5 + 0.5, z = -view.z;
        if (!inScreen(u, v, z, d.offScreenFadeDistance)) continue;
        // its forward from its local rotations (as Cleista composes them)
        rotation.identity();
        for (const n of s.chain) rotation.multiply(n.quaternion);
        forward.set(0, 0, 1).applyQuaternion(rotation);
        delta.copy(camPos).sub(position);
        const len = delta.length(), cosine = len > 1e-15 ? forward.dot(delta) / len : 1;
        const angle = angleFade(d, cosine), distance = distanceFade(d, z);
        const brightness = offscreenFade(u, v, d.offScreenFadeDistance) * (d.useAngleBrightness ? angle : 1) * (d.useDistanceFade ? distance : 1);
        const scale = (d.useAngleScale ? angle : 1) * (d.useDistanceScale ? distance : 1);
        if (brightness < MIN_FADE || scale < MIN_FADE) continue;
        if (total + s.elements.length >= capacity) continue;
        const center = centerBoost(u, v, d.dynamicCenterRange);
        const edge = edgeBoost(u, v, d.dynamicEdgeRange, d.dynamicEdgeBias, d.dynamicEdgeCurve);
        const localScale = d.isMultiplyScaleByTransformScale ? s.node.scale.x : 1;
        const c = s.controlId ? control(s.controlId) : null;
        const cc = c?.color ?? [1, 1, 1, 1], intensity = c?.intensity ?? 1;
        const a = s.batch.attrs;
        for (const { element: e, sub, uv } of s.elements) {
          let boostScale = 1, boostBright = 0;
          if (d.useDynamicEdgeBoost) {
            boostScale += edge * (e.OverrideDynamicEdgeBoost ? e.DynamicEdgeBoostOverride ?? 0 : d.dynamicEdgeScale);
            boostBright += edge * (e.OverrideDynamicEdgeBrightness ? e.DynamicEdgeBrightnessOverride ?? 0 : d.dynamicEdgeBrightness);
          }
          if (d.useDynamicCenterBoost) {
            boostScale += center * (e.OverrideDynamicCenterBoost ? e.DynamicCenterBoostOverride ?? 0 : d.dynamicCenterScale);
            boostBright += center * (e.OverrideDynamicCenterBrightness ? e.DynamicCenterBrightnessOverride ?? 0 : d.dynamicCenterBrightness);
          }
          // the element's camera-local spot, angle and size (lensElementTransform)
          const x = -view.x, y = view.y;
          const sc = d.globalScale * (sub ? sub.scale : 1) * scale * boostScale * localScale * 0.009999999776482582;
          let sx = e.size.x * e.Scale * sc, sy = e.size.y * e.Scale * sc;
          if (!(sx > 0 && sy > 0)) sx = sy = 0;
          if (!sub || e.useRangeOffset) {
            const p = -(sub ? sub.position : e.position);
            tf[0] = x * p + (x - x * p) * clamp01(e.Anamorphic.x) + e.OffsetPostion.x;
            tf[1] = y * p + (y - y * p) * clamp01(e.Anamorphic.y) + e.OffsetPostion.y;
            tf[2] = z + e.OffsetPostion.z;
          } else {
            tf[0] = -x * e.position;
            tf[1] = -y * e.position;
            tf[2] = -z * e.position;
          }
          const orient = e.rotateToFlare ? Math.atan2(y - tf[1], x - tf[0]) * 57.295780181884766 : 0;
          tf[3] = (sub ? sub.angle : 0) + e.angle + orient + (x + y) * e.rotationSpeed;
          tf[4] = sx;
          tf[5] = sy;
          // its colour (lensElementColor)
          const tint = d.globalTintColor, ec = sub ? sub.color : e.ElementTint;
          col[0] = colorByte(f32(f32(ec.r * tint.r) * cc[0]));
          col[1] = colorByte(f32(f32(ec.g * tint.g) * cc[1]));
          col[2] = colorByte(f32(f32(ec.b * tint.b) * cc[2]));
          col[3] = colorByte(f32(f32(f32(f32(ec.a * tint.a) * intensity) + boostBright) * brightness));
          const i = s.batch.count++;
          for (let k = 0; k < 4; k++) {
            a.instancePositionAngle.array[i * 4 + k] = tf[k];
            a.instanceColor.array[i * 4 + k] = col[k];
          }
          a.instanceScale.array[i * 2] = tf[4];
          a.instanceScale.array[i * 2 + 1] = tf[5];
          const src = a.instanceSource.array, uvs = a.instanceUv.array;
          src[i * 3] = f32(u);
          src[i * 3 + 1] = f32(v);
          src[i * 3 + 2] = f32(z);
          uvs[i * 4] = uv.x;
          uvs[i * 4 + 1] = uv.y;
          uvs[i * 4 + 2] = uv.x + uv.width;
          uvs[i * 4 + 3] = uv.y + uv.height;
        }
        total += s.elements.length;
      }
      const autoClear = renderer.autoClear;
      renderer.autoClear = false;
      for (const b of batches.values()) {
        b.geometry.instanceCount = b.count;
        if (!b.count) continue;
        // only the filled instances go up
        for (const x of Object.values(b.attrs)) {
          x.clearUpdateRanges();
          x.addUpdateRange(0, b.count * x.itemSize);
          x.needsUpdate = true;
        }
        b.material.uniforms.sceneDepth.value = depth;
        b.material.uniforms.cameraNearFar.value.set(camera.near, camera.far);
        renderer.render(b.scene, camera);
      }
      renderer.autoClear = autoClear;
    },
    dispose() {
      for (const b of batches.values()) {
        b.geometry.dispose();
        b.material.dispose();
        b.texture.dispose();
      }
    },
  };
}
