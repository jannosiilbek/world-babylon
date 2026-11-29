import type { Node } from '@babylonjs/core/node';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh';
import type { AnimationGroup } from '@babylonjs/core/Animations/animationGroup';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { Character, PhysicsWorld } from '@world/physics';
import { retarget, sampleRoot, type Clip, type ClipName, type HumanTemplate } from './clips';
import { Mixer } from './mixer';
import { FootIK, Lean, LookAt } from './procedural';
import { Face } from './face';
import { BodyRagdoll, PoseSnapshot } from './ragdoll';
import { refresh } from './procedural';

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
  /** Current ground speed (m/s). */
  readonly speed: number;
  /** Walk (or run) along a direction until told otherwise. null stops. */
  move(direction: Vector3 | null, run?: boolean): void;
  /** Walk to a point and stop there. Resolves true on arrival, false if interrupted. */
  goTo(target: Vector3, run?: boolean): Promise<boolean>;
  stop(): void;
  jump(): void;
  /** Play a one-shot gesture. */
  gesture(name: 'wave'): void;
  /** Turn on the spot to face a point. */
  face(target: Vector3): void;
  /** Keep the head (and eyes) on a point, or null to look around freely. */
  lookAt(target: Vector3 | null): void;
  /** Lose balance and fall as a physical body, optionally shoved (impulse in N*s); gets back up on its own. */
  fall(push?: Vector3): void;
}

export type HumanState = 'idle' | 'turning' | 'starting' | 'moving' | 'stopping' | 'gesture' | 'air' | 'fallen' | 'gettingUp';

/** Root-motion driven one-shot currently playing. */
interface RootClip {
  clip: Clip;
  /** heading and clip time when it started */
  h0: number;
  last: { x: number; z: number; yaw: number };
  fadeOut: number;
}

const FADE = 0.25; // s, default crossfade
const STEER_WALK = 2.6; // rad/s while moving
const STEER_RUN = 1.8;
const SPEED_RESPONSE = 3.5; // 1/s, critically damped spring stiffness on ground speed
const TURN_THRESHOLD = (55 * Math.PI) / 180;

let nextId = 1;

export class Human implements HumanControl {
  readonly id: string;
  readonly root: TransformNode;
  readonly meshes: AbstractMesh[];
  /** Bone transform nodes by Rocketbox name (e.g. "Bip01 L Foot"). */
  readonly bones: Map<string, TransformNode>;
  heading = 0;
  state: HumanState = 'idle';
  speed = 0;

  private readonly character: Character;
  private readonly physicsWorld: PhysicsWorld;
  private readonly mixer: Mixer;
  private wish: { dir: Vector3; run: boolean } | null = null;
  private target: { point: Vector3; run: boolean; braking: boolean; resolve: (ok: boolean) => void } | null = null;
  private faceHeading: number | null = null;
  private lookTarget: Vector3 | null = null;
  private rootClip: RootClip | null = null;
  private speedVel = 0;
  private gaitPhase = 0;
  private running = false;
  private idleTimer = 8 + Math.random() * 10;
  private idleClip: ClipName = 'idle';
  private airTime = 0;
  private stopPending: ClipName | null = null;
  private stopWait = 0;
  /** Called after the pose is final each frame (IK, look-at). */
  readonly postPose: ((dt: number) => void)[] = [];
  readonly footIK: FootIK;
  readonly expression: Face;
  private readonly look: LookAt;
  private readonly ragdoll: BodyRagdoll;
  private fallT = 0;
  private getUpPose: PoseSnapshot | null = null;
  private readonly translatedBones: Set<TransformNode>;

  constructor(
    template: HumanTemplate,
    physics: PhysicsWorld,
    readonly name: string,
    spawn: Vector3,
    heading = 0,
  ) {
    this.id = `human-${nextId++}`;
    const scene = template.avatar.scene;
    const prefix = this.id;
    const inst = template.avatar.instantiateModelsToScene((n) => `${prefix}:${n}`, false, { doNotInstantiate: true });
    this.root = new TransformNode(this.id, scene);
    for (const n of inst.rootNodes) n.parent = this.root;
    this.bones = new Map(
      this.root
        .getDescendants(false)
        .filter((n): n is TransformNode => n instanceof TransformNode)
        .map((n) => [n.name.slice(prefix.length + 1), n]),
    );
    this.meshes = this.root.getChildMeshes(false);
    for (const m of this.meshes) {
      m.metadata = { humanId: this.id };
      m.isPickable = true;
      m.alwaysSelectAsActiveMesh = true; // skinned bounds don't follow the animation
    }
    const groups = new Map<ClipName, { clip: Clip; group: AnimationGroup }>();
    for (const clip of Object.values(template.clips)) {
      groups.set(clip.name, { clip, group: retarget(prefix, clip, this.bones as Map<string, Node>, scene) });
    }
    this.mixer = new Mixer(groups);
    this.mixer.play('idle', { time: Math.random() * this.mixer.clip('idle').root.duration });
    this.mixer.blendTo({ idle: 1 }, 0);
    this.mixer.manual('walk');
    this.mixer.manual('run');

    this.character = physics.createCharacter({ radius: 0.25, height: 1.8, position: spawn });
    this.heading = heading;
    this.root.position.copyFrom(spawn);
    this.root.rotation.y = heading;

    this.expression = new Face(this.meshes, this.bones, () => this.heading);
    this.ragdoll = new BodyRagdoll(this.bones, physics);
    this.translatedBones = new Set([this.bones.get('Bip01')!, this.bones.get('Bip01 Pelvis')!]);
    this.physicsWorld = physics;
    const lean = new Lean(this.bones, () => this.character.velocity);
    this.look = new LookAt(this.bones, () => this.heading);
    this.footIK = new FootIK(this.bones, physics, () => this.root, () => this.character.onGround && this.state !== 'air');
    const upright = () => this.state !== 'fallen' && this.state !== 'gettingUp';
    this.postPose.push(
      () => {
        if (this.state === 'fallen') this.ragdoll.drive();
        if (this.state === 'gettingUp' && this.getUpPose) {
          const t = Math.min(1, this.fallT / 1.1);
          this.getUpPose.apply(1 - t * t * (3 - 2 * t), this.translatedBones);
        }
      },
      (dt) => upright() && lean.update(dt),
      (dt) => {
        this.look.target = upright() ? this.lookTarget : null;
        this.look.update(dt);
      },
      (dt) => {
        this.footIK.enabled = upright();
        this.footIK.update(dt);
      },
      (dt) => {
        const effort = clamp((this.speed - this.walkSpeed) / (this.runSpeed - this.walkSpeed), 0, 1);
        this.expression.mood = { smile: this.state === 'gesture' ? 1 : this.lookTarget ? 0.25 : 0, effort };
        this.expression.update(dt);
      },
    );
  }

  /** Feet position; while lying on the ground, the point under the pelvis. */
  get position(): Vector3 {
    if (this.state === 'fallen') {
      const p = this.ragdoll.layout().pelvis;
      return new Vector3(p.x, this.root.position.y, p.z);
    }
    return this.character.position;
  }

  private get walkSpeed(): number {
    return this.mixer.clip('walk').root.speed;
  }

  private get runSpeed(): number {
    return this.mixer.clip('run').root.speed;
  }

  // ---- control API -------------------------------------------------------

  move(direction: Vector3 | null, run = false): void {
    this.cancelTarget();
    this.setWish(direction, run);
  }

  goTo(point: Vector3, run = false): Promise<boolean> {
    this.cancelTarget();
    return new Promise((resolve) => {
      this.target = { point: point.clone(), run, braking: false, resolve };
    });
  }

  stop(): void {
    this.move(null);
  }

  jump(): void {
    if (this.state === 'idle' || this.state === 'moving') this.character.jump(4.2);
  }

  gesture(name: 'wave'): void {
    if (this.state !== 'idle') return;
    this.playRootClip(name, 'gesture');
  }

  face(target: Vector3): void {
    this.faceHeading = Math.atan2(target.x - this.position.x, target.z - this.position.z);
  }

  lookAt(target: Vector3 | null): void {
    this.lookTarget = target?.clone() ?? null;
  }

  fall(push?: Vector3): void {
    if (this.state === 'fallen' || this.state === 'gettingUp') return;
    this.cancelTarget();
    this.wish = null;
    this.rootClip = null;
    const v = this.character.velocity.clone();
    this.character.suspend();
    const forward = new Vector3(Math.sin(this.heading), 0, Math.cos(this.heading));
    this.ragdoll.start(v, forward, push);
    this.enter('fallen');
    this.fallT = 0;
    this.speed = 0;
  }

  private getUp(): void {
    const { pelvis, headward } = this.ragdoll.layout();
    const hit = this.physicsWorld.raycast(pelvis.add(new Vector3(0, 1, 0)), new Vector3(0, -1, 0), 3, { staticOnly: true });
    const feet = new Vector3(pelvis.x, hit ? hit.point.y : 0, pelvis.z);
    // lying on the back: stand up facing the feet; face down: facing where the head was
    const b = (n: string) => this.bones.get(n)!;
    [b('Bip01 L UpperArm'), b('Bip01 R UpperArm'), b('Bip01 Neck')].forEach(refresh);
    const right = b('Bip01 R UpperArm').getAbsolutePosition().subtract(b('Bip01 L UpperArm').getAbsolutePosition());
    const spineUp = b('Bip01 Neck').getAbsolutePosition().subtract(pelvis);
    const chestForward = Vector3.Cross(spineUp, right);
    const dir = chestForward.y > 0 ? headward.scale(-1) : headward;

    const bip = b('Bip01');
    refresh(bip);
    const bipWorld = bip.getWorldMatrix().clone();
    this.getUpPose = new PoseSnapshot(this.bones.values());
    this.ragdoll.stop();
    this.heading = Math.atan2(dir.x, dir.z);
    this.character.resume(feet);
    this.root.position.copyFrom(feet);
    this.root.rotation.y = this.heading;
    this.getUpPose.rebase(bip, bipWorld);
    this.mixer.play('crouch');
    this.mixer.blendTo({ crouch: 1 }, 0);
    this.enter('gettingUp');
    this.fallT = 0;
  }

  get gazeTarget(): Vector3 | null {
    return this.lookTarget;
  }

  // ---- per frame -----------------------------------------------------------

  /** Called once per frame before physics steps: decides velocity and animation. */
  update(dt: number): void {
    this.followTarget();
    const c = this.character;
    this.airTime = c.onGround ? 0 : this.airTime + dt;
    const wishHeading = this.wish ? Math.atan2(this.wish.dir.x, this.wish.dir.z) : this.faceHeading;
    const delta = wishHeading === null ? 0 : angleDiff(wishHeading, this.heading);

    switch (this.state) {
      case 'idle': {
        if (this.airTime > 0.25) break;
        if (this.wish || (this.faceHeading !== null && Math.abs(delta) > TURN_THRESHOLD)) {
          if (Math.abs(delta) > TURN_THRESHOLD) this.startTurn(delta);
          else this.startMoving();
        } else {
          this.faceHeading = null;
          this.idleVariety(dt);
        }
        this.setVelocity(0, dt);
        break;
      }
      case 'turning':
      case 'starting':
      case 'stopping':
      case 'gesture': {
        const done = this.driveRootClip(dt);
        if (this.state === 'starting' && this.rootClip) this.rootClip.h0 += clampAbs(delta, STEER_WALK * 0.5 * dt);
        if (this.state === 'stopping' && this.wish && this.mixer.time(this.rootClip!.clip.name) < 0.5) {
          this.enterMoving(this.speed); // changed their mind right away
        } else if (done) this.afterRootClip();
        break;
      }
      case 'moving': {
        const run = this.wish?.run ?? this.running;
        this.running = run;
        const top = run ? this.runSpeed : this.walkSpeed;
        if (this.wish) {
          // big reversals slow down to arc round instead of pivoting on the spot
          const want = Math.abs(delta) > 2 ? top * 0.35 : top;
          this.heading += clampAbs(delta, (run ? STEER_RUN : STEER_WALK) * dt);
          this.springSpeed(want, dt);
        } else this.beginStop(dt);
        if (this.state === 'moving') {
          // walking into a wall: slow the gait to what the body actually achieves
          const v = this.character.velocity;
          const actual = Math.hypot(v.x, v.z);
          if (c.onGround && actual < this.speed - 0.3) this.speed = Math.max(actual + 0.3, 0);
          this.setVelocity(this.speed, dt);
          this.updateGait(dt);
        }
        break;
      }
      case 'air':
        break;
      case 'fallen':
        this.fallT += dt;
        if (this.ragdoll.settled(dt, this.fallT)) this.getUp();
        break;
      case 'gettingUp':
        this.fallT += dt;
        this.setVelocity(0, dt);
        if (this.fallT > 1.3 && this.mixer.weight('idle') === 0) {
          this.mixer.play('idle');
          this.mixer.blendTo({ idle: 1 }, 1.0);
        }
        if (this.fallT > 2.4) {
          this.getUpPose = null;
          this.enter('idle');
        }
        break;
    }
    const physical = this.state === 'fallen' || this.state === 'gettingUp';
    if (!physical && this.state !== 'air' && this.airTime > 0.25 && Math.abs(c.velocity.y) > 1) this.state = 'air';
    if (this.state === 'air' && c.onGround) this.enterMoving(Math.hypot(c.velocity.x, c.velocity.z));
    // hard landings from a height knock people over
    if (this.state === 'air' && c.velocity.y < -7) this.fall();
    this.mixer.update(dt);
  }

  /** Called after physics: place the body and run post-pose effects. */
  sync(dt: number): void {
    this.root.position.copyFrom(this.character.position);
    this.root.rotation.y = this.heading;
    for (const f of this.postPose) f(dt);
  }

  // ---- states ------------------------------------------------------------------

  private enter(state: HumanState): void {
    this.state = state;
    if (state !== 'idle') this.idleTimer = 8 + Math.random() * 10;
  }

  private startTurn(delta: number): void {
    const big = Math.abs(delta) > (135 * Math.PI) / 180;
    const name: ClipName = delta > 0 ? (big ? 'turn_left_180' : 'turn_left_90') : big ? 'turn_right_180' : 'turn_right_90';
    this.playRootClip(name, 'turning');
  }

  private startMoving(): void {
    this.running = this.wish?.run ?? false;
    this.playRootClip(this.running ? 'run_start' : 'walk_start', 'starting');
  }

  private playRootClip(name: ClipName, state: HumanState): void {
    this.enter(state);
    this.mixer.play(name, { loop: false, speed: state === 'turning' ? 1.25 : 1 });
    this.mixer.blendTo({ [name]: 1 }, FADE);
    this.rootClip = { clip: this.mixer.clip(name), h0: this.heading, last: { x: 0, z: 0, yaw: 0 }, fadeOut: FADE };
  }

  /** Moves the capsule by the clip's own root motion. Returns true when it's time to leave. */
  private driveRootClip(dt: number): boolean {
    const rc = this.rootClip;
    if (!rc) return true;
    const t = this.mixer.time(rc.clip.name);
    const s = sampleRoot(rc.clip.root, t);
    const dx = s.x - rc.last.x, dz = s.z - rc.last.z;
    rc.last = s;
    const sin = Math.sin(rc.h0), cos = Math.cos(rc.h0);
    const wx = dx * cos + dz * sin;
    const wz = -dx * sin + dz * cos;
    const v = dt > 0 ? 1 / dt : 0;
    this.character.desiredVelocity.set(wx * v, 0, wz * v);
    // smoothed: per-frame root deltas are noisy
    this.speed += (Math.hypot(wx, wz) * v - this.speed) * Math.min(1, dt * 10);
    this.heading = rc.h0 + s.yaw;
    return t >= rc.clip.root.duration - rc.fadeOut || !this.mixer.isPlaying(rc.clip.name);
  }

  private afterRootClip(): void {
    const was = this.state;
    this.rootClip = null;
    if (was === 'starting') this.enterMoving(Math.min(this.speed, this.running ? this.runSpeed : this.walkSpeed), true);
    else if (this.wish && was === 'turning') this.startMoving();
    else this.enterIdle();
  }

  private enterIdle(): void {
    this.enter('idle');
    this.speed = 0;
    this.speedVel = 0;
    this.mixer.play('idle', { time: Math.random() * 3 });
    this.idleClip = 'idle';
    this.mixer.blendTo({ idle: 1 }, FADE);
    if (this.target && !this.wish) this.arrive();
  }

  private enterMoving(speed: number, fromStart = false): void {
    this.enter('moving');
    this.rootClip = null;
    this.stopPending = null;
    this.speed = speed;
    // start clips end with the left foot forward: continue the gait from that pose
    if (fromStart) this.gaitPhase = this.mixer.clip(this.running ? 'run' : 'walk').root.leftForwardPhase;
    this.updateGait(0);
    const t = this.gaitWeights();
    this.mixer.blendTo({ walk: t.walk, run: t.run }, FADE);
  }

  /** Stops on the matching foot: wait (briefly) for the gait to reach the stop clip's first pose. */
  private beginStop(dt: number): void {
    const run = this.speed > (this.walkSpeed + this.runSpeed) / 2;
    const name: ClipName = run ? 'run_stop' : 'walk_stop';
    const gait = this.mixer.clip(run ? 'run' : 'walk').root;
    const stop = this.mixer.clip(name).root;
    const entry = gait.leftForwardPhase - (stop.leftForwardPhase * stop.duration) / gait.duration;
    if (this.stopPending !== name) {
      this.stopPending = name;
      this.stopWait = 0;
    }
    this.stopWait += dt;
    const off = Math.abs(angleDiff(this.gaitPhase * 2 * Math.PI, entry * 2 * Math.PI)) / (2 * Math.PI);
    if (off < 0.06 || this.stopWait > 0.45) {
      const late = this.stopWait > 0.45 && off >= 0.06;
      this.playRootClip(name, 'stopping');
      if (late) {
        // mismatched foot: skip into the clip's settle phase so it doesn't stride on
        this.mixer.play(name, { loop: false, time: stop.duration * 0.45 });
        this.rootClip!.last = sampleRoot(stop, stop.duration * 0.45);
      }
      this.stopPending = null;
    } else {
      this.springSpeed(this.speed * 0.9, dt);
    }
  }

  private idleVariety(dt: number): void {
    this.idleTimer -= dt;
    if (this.idleTimer > 0) {
      if (this.idleClip !== 'idle' && !this.mixer.isPlaying(this.idleClip)) {
        this.idleClip = 'idle';
        this.mixer.play('idle');
        this.mixer.blendTo({ idle: 1 }, 0.6);
      }
      return;
    }
    const options: ClipName[] = ['idle_b', 'idle_c', 'look_around'];
    this.idleClip = options[Math.floor(Math.random() * options.length)]!;
    this.mixer.play(this.idleClip, { loop: false });
    this.mixer.blendTo({ [this.idleClip]: 1 }, 0.6);
    this.idleTimer = this.mixer.clip(this.idleClip).root.duration + 8 + Math.random() * 12;
  }

  // ---- motion helpers ----------------------------------------------------------------

  private springSpeed(target: number, dt: number): void {
    // critically damped spring: no overshoot, eases in and out like a person speeding up
    const k = SPEED_RESPONSE;
    const a = k * k * (target - this.speed) - 2 * k * this.speedVel;
    this.speedVel += a * dt;
    this.speed = Math.max(0, this.speed + this.speedVel * dt);
  }

  private setVelocity(speed: number, _dt: number): void {
    this.character.desiredVelocity.set(Math.sin(this.heading) * speed, 0, Math.cos(this.heading) * speed);
  }

  private gaitWeights(): { walk: number; run: number } {
    const t = clamp((this.speed - this.walkSpeed) / (this.runSpeed - this.walkSpeed), 0, 1);
    return { walk: 1 - t, run: t };
  }

  /**
   * Walk and run share one gait phase, advanced by distance over the blended stride length,
   * so the planted foot stays planted at any speed and the two clips stay in step.
   */
  private updateGait(dt: number): void {
    const walk = this.mixer.clip('walk').root;
    const run = this.mixer.clip('run').root;
    const { run: t } = this.gaitWeights();
    const stride = walk.speed * walk.duration * (1 - t) + run.speed * run.duration * t;
    this.gaitPhase = (this.gaitPhase + (this.speed * dt) / stride) % 1;
    this.mixer.setPhase('walk', this.gaitPhase);
    this.mixer.setPhase('run', this.gaitPhase - walk.leftForwardPhase + run.leftForwardPhase);
    if (this.state === 'moving') this.mixer.setTargets({ walk: 1 - t, run: t });
  }

  private followTarget(): void {
    const tg = this.target;
    if (!tg) return;
    const to = tg.point.subtract(this.position);
    to.y = 0;
    const dist = to.length();
    const stopClip = this.mixer.clip(this.speed > (this.walkSpeed + this.runSpeed) / 2 ? 'run_stop' : 'walk_stop').root;
    const stopDist = stopClip.speed * stopClip.duration;
    if (tg.braking && this.state === 'idle') {
      // the stop clip decides where they come to rest; only re-approach if that's well off
      if (dist < 1.0) return this.arrive();
      tg.braking = false;
    }
    if (dist < 0.3 || (this.state === 'moving' && dist < stopDist * 0.9)) {
      this.wish = null;
      tg.braking = true;
      if (this.state === 'idle') this.arrive();
    } else if (!tg.braking) this.setWish(to, tg.run);
  }

  private arrive(): void {
    const t = this.target;
    this.target = null;
    t?.resolve(true);
  }

  private setWish(direction: Vector3 | null, run: boolean): void {
    if (!direction || direction.lengthSquared() < 1e-6) {
      this.wish = null;
      return;
    }
    this.faceHeading = null;
    this.wish = { dir: new Vector3(direction.x, 0, direction.z).normalize(), run };
  }

  private cancelTarget(): void {
    const t = this.target;
    this.target = null;
    t?.resolve(false);
  }

  dispose(): void {
    this.ragdoll.stop();
    this.cancelTarget();
    this.character.dispose();
    this.mixer.dispose();
    this.root.dispose();
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function clampAbs(v: number, max: number): number {
  return Math.max(-max, Math.min(max, v));
}

/** Shortest signed angle from b to a. */
export function angleDiff(a: number, b: number): number {
  return Math.atan2(Math.sin(a - b), Math.cos(a - b));
}
