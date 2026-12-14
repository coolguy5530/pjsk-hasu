/**
 * The height fog (stage.json `heightFog`: the game's HeightFog volume and its HeightFogTrack clips), as
 * pjsk.cleista.cc plays it (mv-height-fog.js, height-fog-math.js, height-fog-shaders.js): a box drawn after the
 * scene, back faces, that fogs each pixel by the world position rebuilt from the scene's depth: density from its
 * height between heightStart and heightEnd (bent towards farDistanceHeight past distanceEnd) and its distance
 * between distanceStart and distanceEnd, optionally broken up by value noise; colour from distanceColorStart to
 * distanceColorEnd, towards the shadow colour facing along the light. A clip's parameters run from their begin to
 * end value along its blend curve; outside every clip the fog is off. World maths in Unity axes (x negated).
 */
import * as THREE from "three";
import { curveAt } from "./MvEffects";
import { clipWeight } from "./tracks";

type Curve = { m_Curve?: { time: number; value: number; inSlope: number; outSlope: number; weightedMode?: number; inWeight?: number; outWeight?: number }[] };
type Param = number | { blendType?: number; blendCurve?: Curve; beginValue?: unknown; endValue?: unknown; param?: unknown; beginTime?: number; endTime?: number };
interface Clip {
  start: number;
  duration: number;
  easeIn?: number;
  easeOut?: number;
  blendIn?: number;
  blendOut?: number;
  parameters?: Record<string, Param>;
}
export interface HeightFogJson {
  enabled?: boolean;
  tracks?: { muted?: boolean; clips?: Clip[] }[];
  controllerDefaults?: Record<string, unknown>;
  mesh?: { positions?: number[]; indices?: number[] };
  transform?: { position?: number[]; rotation?: number[]; scale?: number[] };
  renderQueue?: number;
}

export interface HeightFog {
  /** whether it draws now (after update) */
  readonly active: boolean;
  update(t: number): void;
  /** the fog box, for warming its program up */
  readonly object: THREE.Object3D;
  /** the main light's forward (three world space; none: +z) and the characters' shadow colour */
  setLight(forward: THREE.Vector3 | null, shadow: readonly number[] | null): void;
  /** Draw it into the bound target over the scene, whose depth is `depth` (width × height). */
  draw(renderer: THREE.WebGLRenderer, camera: THREE.Camera, depth: THREE.Texture, width: number, height: number): void;
  dispose(): void;
}

const VERTEX = `void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const FRAGMENT = `uniform sampler2D uDepth;
uniform mat4 uInverseProjection, uCameraWorld;
uniform vec2 uViewport;
uniform vec3 uCameraPosition, uAxis, uStartColor, uEndColor, uShadowColor, uDirectionalDir, uNoiseSpeed;
uniform vec4 uHeight, uDistance, uNoise;
uniform vec2 uDensity;
uniform float uDirectionalIntensity, uNoiseDistanceEnd, uTime;
vec4 permute(vec4 p) { return mod(p * (34.0 * p + 1.0), 289.0); }
float valueNoise(vec3 p) {
  vec3 a = floor(p), d = fract(p);
  d = d * d * (3.0 - 2.0 * d);
  vec4 yz = permute(vec4(a.y, a.y + 1.0, a.y, a.y + 1.0));
  yz = permute(yz + vec4(a.z, a.z, a.z + 1.0, a.z + 1.0));
  vec4 x0 = fract(permute(yz + a.x) / 41.0), x1 = fract(permute(yz + a.x + 1.0) / 41.0);
  vec4 v = mix(x0, x1, d.x);
  vec2 y = mix(v.xz, v.yw, d.y);
  return mix(y.x, y.y, d.z);
}
void main() {
  vec2 uv = gl_FragCoord.xy / uViewport;
  float depth = texture2D(uDepth, uv).r;
  vec4 view = uInverseProjection * vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  vec3 world = (uCameraWorld * vec4(view.xyz / view.w, 1.0)).xyz;
  world.x = -world.x;
  vec3 delta = world - uCameraPosition;
  float distanceToCamera = length(delta);
  float bend = clamp((distanceToCamera - uDistance.y) / uHeight.w, 0.0, 1.0);
  bend = bend * bend * uHeight.z + uHeight.y;
  float height = clamp((dot(world, uAxis) - bend) / (uHeight.x - bend), 0.0, 1.0);
  float distanceWeight = clamp((distanceToCamera - uDistance.x) / (uDistance.y - uDistance.x), 0.0, 1.0);
  float density = height * distanceWeight + uDensity.y * (min(height + distanceWeight, 1.0) - height * distanceWeight);
  if (uNoise.x > 0.0 && uNoise.w != 0.0) {
    float noise = clamp((valueNoise(world.zxy * uNoise.w - 2.0 * uTime * uNoiseSpeed.zxy) - uNoise.y) / (uNoise.z - uNoise.y), 0.0, 1.0);
    float strength = clamp((distanceToCamera - uNoiseDistanceEnd) / (0.01 - uNoiseDistanceEnd), 0.0, 1.0) * uNoise.x;
    density *= 1.0 + strength * (noise - 1.0);
  }
  vec3 color = mix(uStartColor, uEndColor, distanceWeight * distanceWeight * distanceWeight * uDistance.z);
  float directional = clamp(dot(normalize(delta), uDirectionalDir) * 0.5 + 0.5, 0.0, 1.0) * uDirectionalIntensity;
  gl_FragColor = vec4(mix(color, uShadowColor, directional), density * uDensity.x);
}`;

/** the sampled fields (height-fog-math.js's order) and their slots: the colours take four */
const FIELDS = [
  "fogIntensity", "fogLayersMode", "distanceStart", "distanceEnd", "distanceColorDuo", "directionalIntensity",
  "heightStart", "heightEnd", "farDistanceHeight", "farDistanceOffset", "distanceColorStart", "distanceColorEnd",
] as const;
const SLOTS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 14];
/** a field's clip parameter name, where it differs */
const PARAM: Partial<Record<(typeof FIELDS)[number], string>> = { directionalIntensity: "lightIntensity", fogLayersMode: "fogMode" };

function component(v: unknown, i: number): number {
  if (typeof v === "number") return v;
  if (Array.isArray(v)) return Number(v[i] ?? 0);
  if (v && typeof v === "object") return Number((v as Record<string, number>)["rgba"[i]] ?? (v as Record<string, number>)["xyzw"[i]] ?? 0);
  return 0;
}

export function createHeightFog(json: HeightFogJson | undefined): HeightFog | null {
  const mesh = json?.mesh;
  if (!json?.enabled || !mesh?.positions?.length || !mesh.indices?.length) return null;
  const d = json.controllerDefaults ?? {};
  const defaults = new Float64Array(19);
  FIELDS.forEach((f, i) => {
    for (let c = 0; c < (i >= 10 ? 4 : 1); c++) defaults[SLOTS[i] + c] = component(d[f], c);
  });
  const values = defaults.slice();
  // each clip's fields: from its begin to its end value along its blend curve
  const tracks = (json.tracks ?? []).filter((t) => !t.muted).map((track) => ({
    clips: track.clips ?? [],
    fields: (track.clips ?? []).map((clip) =>
      FIELDS.flatMap((f, i) => {
        const p = clip.parameters?.[PARAM[f] ?? f];
        if (p === undefined) return [];
        const o = typeof p === "object" ? p : { param: p };
        const begin = o.param ?? o.beginValue, end = o.param ?? o.endValue ?? begin;
        const from = o.beginTime ?? clip.start, to = o.endTime ?? clip.start + clip.duration;
        return Array.from({ length: i >= 10 ? 4 : 1 }, (_, c) => ({
          slot: SLOTS[i] + c, begin: component(begin, c), end: component(end, c), blendType: o.blendType ?? 0, curve: o.blendCurve, from, to,
        }));
      }),
    ),
  }));

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(mesh.positions, 3));
  geometry.setIndex(mesh.indices);
  const xyz = (v: unknown) => [0, 1, 2].map((i) => component(v, i));
  const u = {
    uDepth: { value: null as THREE.Texture | null }, uInverseProjection: { value: new THREE.Matrix4() }, uCameraWorld: { value: new THREE.Matrix4() },
    uViewport: { value: new THREE.Vector2(1, 1) }, uCameraPosition: { value: new THREE.Vector3() }, uAxis: { value: new THREE.Vector3() },
    uHeight: { value: new THREE.Vector4() }, uDistance: { value: new THREE.Vector4() }, uStartColor: { value: new THREE.Vector3() },
    uEndColor: { value: new THREE.Vector3() }, uShadowColor: { value: new THREE.Vector3() }, uDirectionalDir: { value: new THREE.Vector3() },
    uDensity: { value: new THREE.Vector2() }, uDirectionalIntensity: { value: 0 },
    uNoise: { value: new THREE.Vector4(d.useNoise ? Number(d.noiseIntensity ?? 0) : 0, Number(d.noiseMin ?? 0), Number(d.noiseMax ?? 1), d.noiseScale ? 1 / Number(d.noiseScale) : 0) },
    uNoiseSpeed: { value: new THREE.Vector3().fromArray(xyz(d.noiseSpeed)) }, uNoiseDistanceEnd: { value: Number(d.noiseDistanceEnd ?? 0) },
    uTime: { value: 0 },
  };
  u.uAxis.value.setComponent(Number(d.fogAxisMode ?? 1), 1);
  const material = new THREE.ShaderMaterial({
    vertexShader: VERTEX, fragmentShader: FRAGMENT, uniforms: u, side: THREE.BackSide, transparent: true, depthTest: false, depthWrite: false,
    blending: THREE.CustomBlending, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneMinusSrcAlphaFactor, toneMapped: false,
  });
  const box = new THREE.Mesh(geometry, material);
  box.frustumCulled = false;
  box.renderOrder = json.renderQueue ?? Number(d.renderPriority ?? 3001);
  const tf = json.transform;
  if (tf) {
    box.position.fromArray(tf.position ?? [0, 0, 0]);
    box.quaternion.fromArray(tf.rotation ?? [0, 0, 0, 1]);
    box.scale.fromArray(tf.scale ?? [1, 1, 1]);
  }
  const scene = new THREE.Scene();
  scene.add(box);
  const camPos = new THREE.Vector3();

  return {
    get active() {
      return values[0] > 0;
    },
    update(t) {
      // each frame from the defaults (seekable); with useDirectParams the defaults throughout (Cleista's sampler)
      values.set(defaults);
      values[18] = t;
      if (!d.useDirectParams)
      for (const track of tracks) {
        // the strongest live clip; none: off
        let selected = -1, weight = 0;
        track.clips.forEach((c, i) => {
          if (t < c.start || t >= c.start + c.duration) return;
          const w = clipWeight(c, t);
          if (w > weight) [weight, selected] = [w, i];
        });
        if (selected < 0) {
          values[0] = 0;
          continue;
        }
        for (const f of track.fields[selected]) {
          const span = f.to - f.from;
          const progress = Math.min(1, Math.max(0, (t - f.from) / span));
          const w = !f.blendType || !(span > 1e-45) ? 0 : Math.min(1, Math.max(0, f.curve ? curveAt(f.curve, progress, 0) : progress));
          values[f.slot] = f.begin + (f.end - f.begin) * w;
        }
      }
      u.uDensity.value.set(values[0], values[1]);
      u.uDistance.value.set(values[2], values[3], values[4], 0);
      u.uDirectionalIntensity.value = values[5];
      u.uHeight.value.set(values[6], values[7], values[8], values[9]);
      u.uStartColor.value.set(values[10], values[11], values[12]);
      u.uEndColor.value.set(values[14], values[15], values[16]);
      u.uTime.value = values[18];
    },
    object: box,
    setLight(forward, shadow) {
      if (forward) u.uDirectionalDir.value.set(-forward.x, forward.y, forward.z);
      else u.uDirectionalDir.value.set(0, 0, 1);
      if (shadow) u.uShadowColor.value.set(shadow[0], shadow[1], shadow[2]);
    },
    draw(renderer, camera, depth, width, height) {
      if (!(values[0] > 0)) return;
      camera.getWorldPosition(camPos);
      u.uDepth.value = depth;
      u.uViewport.value.set(width, height);
      u.uInverseProjection.value.copy((camera as THREE.PerspectiveCamera).projectionMatrixInverse);
      u.uCameraWorld.value.copy(camera.matrixWorld);
      u.uCameraPosition.value.set(-camPos.x, camPos.y, camPos.z);
      if (!d.lockPositionAndScale) {
        box.position.copy(camPos);
        box.scale.set(1, 1, 1);
      }
      box.updateMatrixWorld(true);
      const autoClear = renderer.autoClear;
      renderer.autoClear = false;
      renderer.render(scene, camera);
      renderer.autoClear = autoClear;
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}
