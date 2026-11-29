import '@babylonjs/loaders/glTF/2.0';
import type { Scene } from '@babylonjs/core/scene';
import { AnimationGroup } from '@babylonjs/core/Animations/animationGroup';
import type { Node } from '@babylonjs/core/node';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { LoadAssetContainerAsync } from '@babylonjs/core/Loading/sceneLoader';
import type { AssetContainer } from '@babylonjs/core/assetContainer';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial';
import { Color3 } from '@babylonjs/core/Maths/math.color';

/** Every mocap clip the human uses (files `<clipsUrl>/<name>.glb`, built by tools/rocketbox/export.py). */
export const CLIP_NAMES = [
  'idle', 'idle_b', 'idle_c', 'look_around',
  'walk', 'run',
  'walk_start', 'walk_stop', 'run_start', 'run_stop',
  'turn_left_90', 'turn_right_90', 'turn_left_180', 'turn_right_180',
  'wave', 'crouch',
] as const;
export type ClipName = (typeof CLIP_NAMES)[number];

/** Loops keep their in-place sway; one-shots have their whole root travel and turn moved to physics. */
const LOOPS = new Set<ClipName>(['idle', 'idle_b', 'idle_c', 'look_around', 'walk', 'run', 'wave', 'crouch']);

/** Root travel the clip was captured with, in the clip's own frame (forward = +Z at t=0). */
export interface RootMotion {
  duration: number;
  /** Sample times (s) and the cumulative root offset / yaw at each. */
  t: Float32Array;
  x: Float32Array;
  z: Float32Array;
  yaw: Float32Array;
  /** Average ground speed over the clip (m/s). */
  speed: number;
  /** Total turn over the clip (radians, + = towards +X, i.e. left in this world). */
  turn: number;
  /** Normalised time at which the left foot is furthest ahead (from export meta). */
  leftForwardPhase: number;
}

export interface Clip {
  name: ClipName;
  group: AnimationGroup;
  loop: boolean;
  root: RootMotion;
}

export interface HumanTemplate {
  avatar: AssetContainer;
  clips: Record<ClipName, Clip>;
}

/**
 * The FBX->glTF export leaves metallic at the glTF default of 1, which renders skin like metal.
 * Make skin and cloth dielectric and give skin screen-space subsurface scattering.
 */
function tuneAvatarMaterials(avatar: AssetContainer): void {
  for (const m of avatar.materials) {
    if (!(m instanceof PBRMaterial)) continue;
    m.metallic = 0;
    m.enableSpecularAntiAliasing = true;
    if (m.name.includes('opacity')) {
      m.roughness = 0.55; // hair and lashes keep the exported alpha blend
      continue;
    }
    m.roughness = m.name.includes('head') ? 0.55 : 0.7;
    m.subSurface.isScatteringEnabled = true;
    m.subSurface.scatteringDiffusionProfile = new Color3(0.75, 0.25, 0.2);
  }
}

/** Bones whose translation comes from the clip; others keep the avatar's own proportions. */
const TRANSLATED_BONES = new Set(['Bip01', 'Bip01 Pelvis']);

/** One gendered set of mocap clips, shared by every avatar that uses it. */
export type ClipSet = Record<ClipName, Clip>;

const clipSets = new Map<string, Promise<ClipSet>>();

/** Loads (once per URL) the clips in `<clipsUrl>/<name>.glb` with their `meta.json`. */
export function loadClipSet(scene: Scene, clipsUrl: string): Promise<ClipSet> {
  let p = clipSets.get(clipsUrl);
  if (!p) {
    p = (async () => {
      const [meta, ...containers] = await Promise.all([
        fetch(`${clipsUrl}/meta.json`).then((r) => r.json() as Promise<Record<string, { leftForwardPhase: number }>>),
        ...CLIP_NAMES.map((n) => LoadAssetContainerAsync(`${clipsUrl}/${n}.glb`, scene)),
      ]);
      const clips = {} as ClipSet;
      CLIP_NAMES.forEach((name, i) => {
        const group = containers[i]!.animationGroups[0]!;
        const loop = LOOPS.has(name);
        const root = extractRootMotion(group, loop);
        root.leftForwardPhase = meta[name]?.leftForwardPhase ?? 0;
        clips[name] = { name, group, loop, root };
      });
      return clips;
    })();
    clipSets.set(clipsUrl, p);
  }
  return p;
}

/** A skinned avatar plus the clip set it moves with. */
export async function loadHumanTemplate(scene: Scene, avatarUrl: string, clipsUrl: string): Promise<HumanTemplate> {
  const [avatar, clips] = await Promise.all([LoadAssetContainerAsync(avatarUrl, scene), loadClipSet(scene, clipsUrl)]);
  tuneAvatarMaterials(avatar);
  return { avatar, clips };
}

/**
 * Rocketbox clips carry travel and turning on the `Bip01` root bone. Physics owns the body's
 * position and heading, so that motion is taken out of the clip and returned as curves:
 * loops lose only their linear drift (keeping sway), one-shots lose all horizontal travel and yaw.
 */
export function extractRootMotion(group: AnimationGroup, loop: boolean): RootMotion {
  const find = (prop: string) =>
    group.targetedAnimations.find((t) => (t.target as Node).name === 'Bip01' && t.animation.targetProperty === prop)?.animation;
  const posAnim = find('position');
  const rotAnim = find('rotationQuaternion');
  const empty = new Float32Array(1);
  if (!posAnim || !rotAnim) return { duration: 0, t: empty, x: empty, z: empty, yaw: empty, speed: 0, turn: 0, leftForwardPhase: 0 };

  const fps = posAnim.framePerSecond;
  const pk = posAnim.getKeys();
  const rk = rotAnim.getKeys();
  const n = pk.length;
  const t0 = pk[0]!.frame;
  const t = new Float32Array(n), x = new Float32Array(n), z = new Float32Array(n), yaw = new Float32Array(n);
  const p0 = pk[0]!.value as Vector3;
  const yaw0 = yawOf(rk[0]!.value as Quaternion);
  let prevYaw = 0;
  for (let i = 0; i < n; i++) {
    const p = pk[i]!.value as Vector3;
    t[i] = (pk[i]!.frame - t0) / fps;
    x[i] = p.x - p0.x;
    z[i] = p.z - p0.z;
    const q = (rk[Math.min(i, rk.length - 1)]!.value as Quaternion) ?? Quaternion.Identity();
    // unwrap so a 180° turn reads as a continuous angle
    let a = yawOf(q) - yaw0;
    while (a - prevYaw > Math.PI) a -= 2 * Math.PI;
    while (a - prevYaw < -Math.PI) a += 2 * Math.PI;
    yaw[i] = prevYaw = a;
  }
  const duration = t[n - 1]!;
  const dx = x[n - 1]!, dz = z[n - 1]!;

  // rewrite the bone keys
  for (let i = 0; i < n; i++) {
    const v = (pk[i]!.value as Vector3).clone();
    const s = duration > 0 ? t[i]! / duration : 0;
    v.x -= loop ? dx * s : x[i]!;
    v.z -= loop ? dz * s : z[i]!;
    pk[i]!.value = v;
  }
  posAnim.setKeys(pk);
  if (!loop) {
    for (let i = 0; i < rk.length; i++) {
      const a = yaw[Math.min(i, n - 1)]!;
      rk[i]!.value = Quaternion.RotationAxis(Vector3.Up(), -a).multiply(rk[i]!.value as Quaternion);
    }
    rotAnim.setKeys(rk);
  }
  return {
    duration,
    t, x, z, yaw,
    speed: duration > 0 ? Math.hypot(dx, dz) / duration : 0,
    turn: yaw[n - 1]!,
    leftForwardPhase: 0,
  };
}

/** Root offset (clip frame) and yaw at clip time `time`, linearly interpolated. */
export function sampleRoot(r: RootMotion, time: number): { x: number; z: number; yaw: number } {
  const { t } = r;
  if (time <= 0) return { x: 0, z: 0, yaw: 0 };
  let i = 1;
  while (i < t.length - 1 && t[i]! < time) i++;
  const a = t[i - 1]!, b = t[i]!;
  const k = b > a ? Math.min(1, (time - a) / (b - a)) : 1;
  const lerp = (arr: Float32Array) => arr[i - 1]! + (arr[i]! - arr[i - 1]!) * k;
  return { x: lerp(r.x), z: lerp(r.z), yaw: lerp(r.yaw) };
}

/** Yaw of the Bip01 bone: its local +X axis is the body's forward direction. */
function yawOf(q: Quaternion): number {
  const fx = 1 - 2 * (q.y * q.y + q.z * q.z);
  const fz = 2 * (q.x * q.z - q.w * q.y);
  return Math.atan2(fx, fz);
}

/** Rebinds a clip onto one human's bones by name. */
export function retarget(prefix: string, clip: Clip, bones: Map<string, Node>, scene: Scene): AnimationGroup {
  const g = new AnimationGroup(`${prefix}:${clip.name}`, scene);
  for (const { animation, target } of clip.group.targetedAnimations) {
    const name = (target as Node).name;
    const bone = bones.get(name);
    if (!bone) continue;
    if (animation.targetProperty === 'position' && !TRANSLATED_BONES.has(name)) continue;
    if (animation.targetProperty === 'scaling') continue;
    g.addTargetedAnimation(animation, bone);
  }
  return g;
}
