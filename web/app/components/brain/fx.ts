// Post chain per tier, star field and the dark scene's sky. Probe mode keeps the flat background for colour readback.
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  HalfFloatType,
  Mesh,
  PlaneGeometry,
  Points,
  ShaderMaterial,
  Vector3,
  type PerspectiveCamera,
  type Scene,
  type WebGLRenderer,
} from 'three';
import { BloomEffect, EffectComposer, EffectPass, RenderPass, ShockWaveEffect, VignetteEffect, type Effect } from 'postprocessing';
import type { Uniforms } from './nodes';
import type { TierSpec } from './style';

// Interpolate the nebula from a fixed vertex grid. Its noise cost stays independent of screen resolution.
const SKY_VERT = /* glsl */ `
uniform float uTime, uReduced;
uniform vec3 uBg;
varying vec3 vSky;
float grain(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
float noise2d(vec2 p) {
  vec2 a = floor(p), f = fract(p);
  f = f*f*(3.0-2.0*f);
  return mix(mix(grain(a), grain(a + vec2(1,0)), f.x),
             mix(grain(a + vec2(0,1)), grain(a + vec2(1,1)), f.x), f.y);
}
void main() {
  vec2 uv = position.xy;
  vec2 p = uv * vec2(3.5, 2.5);
  float t = uTime * 0.02 * (1.0 - uReduced);
  float cloud = 0.0, gain = 0.54;
  for (int i=0; i<5; ++i) {
    cloud += gain * noise2d(p + vec2(t, -t * 0.5));
    p = mat2(1.69, 1.15, -1.15, 1.69) * p + 7.0;
    gain *= 0.52;
  }
  float lane = uv.y - uv.x * 0.68 + 0.4 * (cloud - 0.5);
  float haze = (0.14 + 1.3 * cloud * cloud) * exp(-lane*lane*4.6 - uv.x*uv.x*1.6);
  vec3 colour = mix(vec3(0.001, 0.053, 0.095), vec3(0.057, 0.013, 0.148), smoothstep(-0.45,0.48,uv.x));
  vSky = uBg + haze * colour + vec3(0.002,0.006,0.023) * exp(-dot(uv,uv)*2.2);
  gl_Position = vec4(uv, 1.0, 1.0);
}`;
const SKY_FRAG = /* glsl */ `
varying vec3 vSky;
void main() {
  gl_FragColor = vec4(vSky, 1.0);
  #include <colorspace_fragment>
}`;

function skyLayer(scene: Scene, u: Uniforms, simple: boolean) {
  const grid = simple ? 36 : 112;
  const sky = new Mesh(new PlaneGeometry(2, 2, grid * 2, grid), new ShaderMaterial({
    uniforms: { uBg: u.uBg, uTime: u.uTime, uReduced: u.uReduced },
    vertexShader: SKY_VERT, fragmentShader: SKY_FRAG, depthWrite: false, depthTest: false, toneMapped: false,
  }));
  sky.frustumCulled = false;
  sky.renderOrder = -10; // behind the link strips, including when the camera moves inside a cluster
  scene.add(sky);
  return () => { scene.remove(sky); sky.geometry.dispose(); sky.material.dispose(); };
}

// The stars and two thin orbit guides share a Points draw call. Negative seeds reserve the
// guides, so their motion is distinct from activity along the real links.
const ORBIT_SAMPLES = 2048;
const ORBIT_TICKS = 160;
const DUST_VERT = /* glsl */ `
attribute float aSeed;
uniform float uTime, uReduced, uR, uPx, uMorph, uSpot;
uniform vec3 uCenter;
varying vec3 vGlow;
void main() {
  float t = uReduced > 0.5 ? 0.0 : uTime;
  if (aSeed < 0.0) {
    float phase = position.x - t * 0.022;
    float a = phase * 6.2831853;
    vec3 d = vec3(cos(a), 0.18 * cos(a) - 0.11 * sin(a), sin(a));
    vec3 p = uCenter + uR * (0.97 + position.y * 0.032) * d;
    gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
    float dist = distance(cameraPosition, uCenter) / max(1.0, uR);
    float fade = smoothstep(1.65, 2.35, dist) * (1.0 - uMorph) * (1.0 - uSpot);
    float head = pow(fract(3.0 * position.x), 8.0);
    vec3 col = mix(vec3(0.15,0.32,0.88), vec3(0.18,0.95,1.0), head);
    vGlow = fade * (0.095 + 0.56 * head) * col;
    gl_PointSize = (2.2 + head + position.y * 1.6) * uPx;
    return;
  }
  vec3 dir = vec3(sin(aSeed * 1.3), cos(aSeed * 2.1), sin(aSeed * 3.7));
  vec4 mv = modelViewMatrix * vec4(position + dir * 0.02 * uR * sin(0.05 * t + aSeed), 1.0);
  gl_Position = projectionMatrix * mv;
  float size = pow(fract(aSeed), 7.0);
  vGlow = vec3(0.52, 0.72, 1.0) * (0.08 + size * 0.6) * (0.72 + 0.28 * sin(t * (0.5 + size) + aSeed));
  gl_PointSize = (1.8 + 4.5 * size) * uPx;
}`;
const DUST_FRAG = /* glsl */ `
varying vec3 vGlow;
void main() {
  vec2 p = 2.0 * gl_PointCoord - 1.0;
  float r2 = dot(p, p);
  float light = exp(-18.0*r2) + 0.16 * exp(-3.0*r2);
  gl_FragColor = vec4(vGlow * light, 1.0);
  #include <colorspace_fragment>
}`;

const SHOCK_S = 1.4;
const PULSE_S = 0.9;

export interface Fx {
  render(dt: number): void;
  setSize(w: number, h: number): void;
  /** dust shell between 1.1R and 2.5R around the centroid; built once the first graph is framed */
  setDust(center: Vector3, R: number, dpr: number): void;
  setReduced(b: boolean): void;
  explode(at: Vector3, now: number): void;
  /** the intro's LIVE moment (dark only): bloom ×1.35 easing back to ×1 */
  pulse(now: number): void;
  busyUntil: number;
  dispose(): void;
}

/** Throws if the composer can't be built (caller falls back to LOW). */
export function createFx(renderer: WebGLRenderer, scene: Scene, camera: PerspectiveCamera, spec: TierSpec, shared: Uniforms, probe: boolean, light: boolean): Fx {
  let composer: EffectComposer | null = null;
  let shock: ShockWaveEffect | null = null;
  let bloom: BloomEffect | null = null;
  let pulseAt = -Infinity;
  let reduced = false;
  const p = spec.post;
  if (p && (!light || (p.shock && !probe))) {
    composer = new EffectComposer(renderer, { frameBufferType: HalfFloatType, multisampling: 4 });
    composer.addPass(new RenderPass(scene, camera));
    const effects: Effect[] = [];
    // no resolutionScale: deprecated in 6.39.5 (mipmapBlur); tiers scale bloom through levels + DPR
    if (!light) effects.push((bloom = new BloomEffect({ mipmapBlur: true, luminanceThreshold: probe ? 1 : 0.42, luminanceSmoothing: 0.14, intensity: p.bloom[0], radius: p.bloom[1], levels: p.bloom[2] })));
    if (p.shock && !probe) effects.push((shock = new ShockWaveEffect(camera, new Vector3(), { speed: 1.2, maxRadius: 0.45, waveSize: 0.12, amplitude: light ? 0.02 : 0.035 })));
    if (p.vignette && !probe && !light) effects.push(new VignetteEffect({ offset: 0.3, darkness: 0.35 }));
    composer.addPass(new EffectPass(camera, ...effects));
  }

  const removeSky = light || probe ? null : skyLayer(scene, shared, !p);
  let dust: Points<BufferGeometry, ShaderMaterial> | null = null;
  const fx: Fx = {
    busyUntil: 0,
    render(dt) {
      if (bloom) bloom.intensity = p!.bloom[0] * (1 + 0.35 * (1 - Math.min(1, ((shared.uTime.value as number) - pulseAt) / PULSE_S)) ** 3);
      if (composer) composer.render(dt);
      else renderer.render(scene, camera);
    },
    setSize(w, h) {
      if (composer) composer.setSize(w, h);
      else renderer.setSize(w, h);
      if (dust) dust.material.uniforms.uPx.value = renderer.getPixelRatio();
    },
    setDust(center, R, dpr) {
      if (probe || light) return;
      if (dust) {
        dust.material.uniforms.uCenter.value.copy(center);
        dust.material.uniforms.uR.value = R;
        return;
      }
      let seed = 99; // deterministic: screenshots and readbacks repeat
      const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
      const seeds = new Float32Array(spec.dust + ORBIT_SAMPLES + ORBIT_TICKS);
      const pos = new Float32Array(seeds.length * 3);
      for (let i = spec.dust; i < seeds.length; i++) {
        const j = i - spec.dust;
        const tick = j >= ORBIT_SAMPLES;
        pos.set([tick ? (j - ORBIT_SAMPLES) / ORBIT_TICKS : j / ORBIT_SAMPLES, +tick, 0], i * 3);
        seeds[i] = -1;
      }
      for (let i = 0; i < spec.dust; i++) {
        const z = 2 * rnd() - 1;
        const a = rnd() * 2 * Math.PI;
        const s = Math.sqrt(1 - z * z);
        const r = R * (1.1 + 1.4 * Math.cbrt(rnd()));
        pos.set([center.x + r * s * Math.cos(a), center.y + r * z, center.z + r * s * Math.sin(a)], i * 3);
        seeds[i] = rnd() * 100;
      }
      const g = new BufferGeometry();
      g.setAttribute('position', new BufferAttribute(pos, 3));
      g.setAttribute('aSeed', new BufferAttribute(seeds, 1));
      const m = new ShaderMaterial({
        uniforms: { ...shared, uCenter: { value: center.clone() }, uR: { value: R }, uPx: { value: dpr } },
        vertexShader: DUST_VERT,
        fragmentShader: DUST_FRAG,
        toneMapped: false,
        transparent: true,
        depthWrite: false,
        blending: AdditiveBlending,
      });
      dust = new Points(g, m);
      dust.frustumCulled = false;
      dust.renderOrder = 2;
      scene.add(dust);
    },
    setReduced(b) {
      reduced = b;
    },
    explode(at, now) {
      if (!shock || reduced) return;
      shock.position.copy(at);
      // ShockWave sizes its ring by camera distance; normalise so maxRadius reads as a fraction of the screen
      shock.uniforms.get('size')!.value = 0.1 * camera.position.distanceTo(at);
      shock.explode();
      fx.busyUntil = Math.max(fx.busyUntil, now + SHOCK_S);
    },
    pulse(now) {
      if (!bloom || reduced) return;
      pulseAt = now;
      fx.busyUntil = Math.max(fx.busyUntil, now + PULSE_S);
    },
    dispose() {
      removeSky?.();
      composer?.dispose();
      if (dust) {
        scene.remove(dust);
        dust.geometry.dispose();
        dust.material.dispose();
      }
    },
  };
  return fx;
}
