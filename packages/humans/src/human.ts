import '@babylonjs/loaders/glTF/2.0';
import type { Scene } from '@babylonjs/core/scene';
import { AnimationGroup } from '@babylonjs/core/Animations/animationGroup';
import type { Node } from '@babylonjs/core/node';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { LoadAssetContainerAsync } from '@babylonjs/core/Loading/sceneLoader';
import type { AssetContainer } from '@babylonjs/core/assetContainer';
import type { Character, PhysicsWorld } from '@world/physics';

/**
 * Everything that can drive a human: the keyboard, an AI brain, a script or a remote agent.
 * Directions are world-space XZ; y is ignored.
 */
export interface HumanControl {
  readonly id: string;
  readonly name: string;
  readonly position: Vector3;
  /** Facing angle around Y, radians; 0 looks down +Z. */
  readonly heading: number;
  readonly state: HumanState;
  /** Walk (or run) along a direction until told otherwise. null stops. */
  move(direction: Vector3 | null, run?: boolean): void;
  /** Walk to a point and stop there. Resolves true on arrival, false if interrupted. */
  goTo(target: Vector3, run?: boolean): Promise<boolean>;
  stop(): void;
  jump(): void;
  /** Play a one-shot gesture. */
  gesture(name: 'wave'): void;
  lookAt(target: Vector3): void;
}

export type HumanState = 'idle' | 'walk' | 'run' | 'air' | 'gesture';

export interface HumanTemplate {
  avatar: AssetContainer;
  /** Mocap clips by name, each on its own source skeleton, made in-place. */
  clips: Record<string, AnimationGroup>;
  /** Ground speed each clip was captured at (m/s), from its extracted root motion. */
  speeds: Record<string, number>;
}

/** Clip names the human knows how to use; the template should provide all of them. */
export const CLIP_NAMES = ['idle', 'walk', 'run', 'wave'] as const;

/** Bones whose translation comes from the clip; others keep the avatar's own proportions. */
const TRANSLATED_BONES = new Set(['Bip01', 'Bip01 Pelvis']);

const TURN_RATE = 8; // rad/s
const BLEND_RATE = 6; // weight/s

/** Loads a skinned avatar and the mocap clips (`<clipsUrl>/<name>.glb`). */
export async function loadHumanTemplate(scene: Scene, avatarUrl: string, clipsUrl: string): Promise<HumanTemplate> {
  const [avatar, ...clipContainers] = await Promise.all([
    LoadAssetContainerAsync(avatarUrl, scene),
    ...CLIP_NAMES.map((n) => LoadAssetContainerAsync(`${clipsUrl}/${n}.glb`, scene)),
  ]);
  const clips = Object.fromEntries(CLIP_NAMES.map((n, i) => [n, clipContainers[i]!.animationGroups[0]!]));
  const speeds = Object.fromEntries(Object.entries(clips).map(([n, g]) => [n, extractRootMotion(g)]));
  return { avatar, clips, speeds };
}

/**
 * Rocketbox locomotion clips carry their forward travel on the `Bip01` root bone, so a looping
 * clip would push the body ahead and snap it back every cycle. Remove the linear horizontal drift
 * (keeping sway and bob) and return the travel speed, which physics then supplies instead.
 */
export function extractRootMotion(clip: AnimationGroup): number {
  const ta = clip.targetedAnimations.find((t) => (t.target as Node).name === 'Bip01' && t.animation.targetProperty === 'position');
  if (!ta) return 0;
  const keys = ta.animation.getKeys();
  const first = keys[0]!.value as Vector3;
  const last = keys[keys.length - 1]!.value as Vector3;
  const span = keys[keys.length - 1]!.frame - keys[0]!.frame;
  if (span <= 0) return 0;
  const dx = last.x - first.x;
  const dz = last.z - first.z;
  for (const k of keys) {
    const t = (k.frame - keys[0]!.frame) / span;
    const v = (k.value as Vector3).clone();
    v.x -= dx * t;
    v.z -= dz * t;
    k.value = v;
  }
  ta.animation.setKeys(keys);
  return Math.hypot(dx, dz) / (span / ta.animation.framePerSecond);
}

/** Rebinds a clip onto one human's bones by name. */
function retarget(id: string, name: string, clip: AnimationGroup, bones: Map<string, Node>, scene: Scene): AnimationGroup {
  const g = new AnimationGroup(`${id}:${name}`, scene);
  for (const { animation, target } of clip.targetedAnimations) {
    const bone = bones.get((target as Node).name);
    if (!bone) continue;
    if (animation.targetProperty === 'position' && !TRANSLATED_BONES.has(bone.name.slice(id.length + 1))) continue;
    if (animation.targetProperty === 'scaling') continue;
    g.addTargetedAnimation(animation, bone);
  }
  return g;
}

let nextId = 1;

export class Human implements HumanControl {
  readonly id: string;
  readonly root: TransformNode;
  readonly meshes: AbstractMesh[];
  private readonly character: Character;
  private readonly anims: Record<string, AnimationGroup>;
  private readonly weights: Record<string, number> = {};
  private dir: Vector3 | null = null;
  private running = false;
  private target: { point: Vector3; resolve: (ok: boolean) => void } | null = null;
  private gestureLeft = 0;
  private faceTarget: number | null = null;
  heading = 0;
  state: HumanState = 'idle';
  private readonly walkSpeed: number;
  private readonly runSpeed: number;

  constructor(
    template: HumanTemplate,
    physics: PhysicsWorld,
    readonly name: string,
    spawn: Vector3,
    heading = 0,
  ) {
    this.id = `human-${nextId++}`;
    const scene = template.avatar.scene;
    const inst = template.avatar.instantiateModelsToScene((n) => `${this.id}:${n}`, false, { doNotInstantiate: true });
    this.root = new TransformNode(this.id, scene);
    for (const n of inst.rootNodes) n.parent = this.root;
    const bones = new Map<string, Node>(
      this.root.getDescendants(false).map((n) => [n.name.slice(this.id.length + 1), n] as [string, Node]),
    );
    this.meshes = this.root.getChildMeshes(false);
    for (const m of this.meshes) {
      m.metadata = { humanId: this.id };
      m.isPickable = true;
      m.alwaysSelectAsActiveMesh = true; // skinned bounds don't follow the animation
    }
    this.walkSpeed = template.speeds['walk'] || 1.2;
    this.runSpeed = template.speeds['run'] || 3;
    this.anims = Object.fromEntries(
      Object.entries(template.clips).map(([n, clip]) => [n, retarget(this.id, n, clip, bones, scene)]),
    );
    for (const [k, g] of Object.entries(this.anims)) {
      g.stop();
      g.start(k !== 'wave', 1);
      g.weight = k === 'idle' ? 1 : 0;
      this.weights[k] = k === 'idle' ? 1 : 0;
    }
    this.character = physics.createCharacter({ radius: 0.25, height: 1.8, position: spawn });
    this.heading = heading;
    this.root.position.copyFrom(spawn);
    this.root.rotation.y = heading;
  }

  get position(): Vector3 {
    return this.character.position;
  }

  move(direction: Vector3 | null, run = false): void {
    this.cancelTarget();
    this.setDir(direction, run);
  }

  goTo(point: Vector3, run = false): Promise<boolean> {
    this.cancelTarget();
    return new Promise((resolve) => {
      this.target = { point: point.clone(), resolve };
      this.running = run;
    });
  }

  stop(): void {
    this.move(null);
  }

  jump(): void {
    this.character.jump(4.2);
  }

  gesture(name: 'wave'): void {
    const g = this.anims[name];
    if (!g || this.state === 'air') return;
    this.stop();
    g.stop();
    g.start(false, 1);
    this.gestureLeft = g.to / 60 - 0.1;
  }

  lookAt(target: Vector3): void {
    this.faceTarget = Math.atan2(target.x - this.position.x, target.z - this.position.z);
  }

  /** Called once per frame after physics stepped. */
  update(dt: number): void {
    if (this.target) {
      const to = this.target.point.subtract(this.position);
      to.y = 0;
      if (to.length() < 0.3) {
        const done = this.target;
        this.target = null;
        this.setDir(null, false);
        done.resolve(true);
      } else this.setDir(to, this.running);
    }

    const speed = this.dir ? (this.running ? this.runSpeed : this.walkSpeed) : 0;
    this.character.desiredVelocity.set(this.dir ? this.dir.x * speed : 0, 0, this.dir ? this.dir.z * speed : 0);

    const want = this.dir ? Math.atan2(this.dir.x, this.dir.z) : this.faceTarget;
    if (want !== null) {
      const diff = Math.atan2(Math.sin(want - this.heading), Math.cos(want - this.heading));
      this.heading += Math.sign(diff) * Math.min(Math.abs(diff), TURN_RATE * dt);
    }
    this.root.position.copyFrom(this.character.position);
    this.root.rotation.y = this.heading;

    const v = this.character.velocity;
    const hSpeed = Math.hypot(v.x, v.z);
    this.gestureLeft = Math.max(0, this.gestureLeft - dt);
    this.state = !this.character.onGround && Math.abs(v.y) > 1.5
      ? 'air'
      : this.gestureLeft > 0
        ? 'gesture'
        : hSpeed > (this.walkSpeed + this.runSpeed) / 2
          ? 'run'
          : hSpeed > 0.2
            ? 'walk'
            : 'idle';
    this.blend(dt, hSpeed);
  }

  private blend(dt: number, hSpeed: number): void {
    const goal: Record<string, number> = { idle: 0, walk: 0, run: 0, wave: 0 };
    switch (this.state) {
      case 'gesture':
        goal['wave'] = 1;
        break;
      case 'run':
        goal['run'] = 1;
        break;
      case 'walk':
        goal['walk'] = 1;
        break;
      default:
        goal['idle'] = 1; // ponytail: no jump clip in the set, airborne reuses idle
    }
    for (const [k, g] of Object.entries(this.anims)) {
      const w = this.weights[k] ?? 0;
      const target = goal[k] ?? 0;
      const next = w + Math.sign(target - w) * Math.min(Math.abs(target - w), BLEND_RATE * dt);
      this.weights[k] = next;
      g.weight = next;
    }
    // match stride to ground speed so feet don't skate
    if (this.anims['walk']) this.anims['walk'].speedRatio = clamp(hSpeed / this.walkSpeed, 0.6, 1.6);
    if (this.anims['run']) this.anims['run'].speedRatio = clamp(hSpeed / this.runSpeed, 0.7, 1.4);
  }

  private setDir(direction: Vector3 | null, run: boolean): void {
    this.running = run;
    if (!direction || direction.lengthSquared() < 1e-6) {
      this.dir = null;
      return;
    }
    this.faceTarget = null;
    this.dir = new Vector3(direction.x, 0, direction.z).normalize();
  }

  private cancelTarget(): void {
    const t = this.target;
    this.target = null;
    t?.resolve(false);
  }

  dispose(): void {
    this.cancelTarget();
    this.character.dispose();
    Object.values(this.anims).forEach((g) => g.dispose());
    this.root.dispose();
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
