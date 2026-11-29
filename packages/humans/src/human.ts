import type { Node } from '@babylonjs/core/node';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh';
import type { AnimationGroup } from '@babylonjs/core/Animations/animationGroup';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { Character, PhysicsWorld } from '@world/physics';
import { retarget, type Clip, type ClipName, type HumanTemplate } from './clips';
import { databaseFor, FEATURE_COUNT, rootAt, springAngle, springVelocity, TRAJ_OFFSET, TRAJ_TIMES, type MotionDatabase } from './motion-matching';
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

export type HumanState = 'idle' | 'moving' | 'gesture' | 'air' | 'fallen' | 'gettingUp';

const FADE = 0.2; // s, crossfade on a motion-matching jump
const SEARCH_EVERY = 0.1; // s
const VEL_HALFLIFE = 0.27; // s, how quickly the simulated body reaches the desired velocity
const ROT_HALFLIFE = 0.27;
const ADJUST_HALFLIFE = 0.15; // s, pull of the animated facing towards the simulated one
const TRANSITION_COST = 0.15; // bias towards continuing the current clip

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
  private target: { point: Vector3; run: boolean; resolve: (ok: boolean) => void } | null = null;
  private faceHeading: number | null = null;
  private lookTarget: Vector3 | null = null;
  private idleTimer = 8 + Math.random() * 10;
  private airTime = 0;
  private gestureLeft = 0;
  // motion matching
  private readonly db: MotionDatabase;
  private frame = -1;
  private clipTime = 0;
  private searchTimer = 0;
  private readonly query = new Float32Array(FEATURE_COUNT);
  private readonly queryNorm = new Float32Array(FEATURE_COUNT);
  // simulated body the animation follows (position comes from the physics capsule)
  private readonly simVel = new Vector3();
  private readonly simAcc = new Vector3();
  private simHeading = 0;
  private simAngVel = 0;
  private prevDesired = new Vector3();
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
    this.db = databaseFor(template.clips);
    this.playFrame(this.db.frames.findIndex((f) => f.clip === 'idle') + Math.floor(Math.random() * 200), 0);

    this.character = physics.createCharacter({ radius: 0.25, height: 1.8, position: spawn });
    this.heading = heading;
    this.simHeading = heading;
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
        if (this.state === 'fallen') {
          // brace with muscle tone, then go slack on the ground
          this.ragdoll.powered(Math.max(0.04, 0.55 * Math.exp(-this.fallT * 1.8)));
          this.ragdoll.drive();
        }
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
        const effort = Math.min(1, Math.max(0, (this.speed - this.walkSpeed) / (this.runSpeed - this.walkSpeed)));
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
      this.target = { point: point.clone(), run, resolve };
    });
  }

  stop(): void {
    this.move(null);
  }

  jump(): void {
    if (this.state === 'idle' || this.state === 'moving') this.character.jump(4.2);
  }

  gesture(name: 'wave'): void {
    if ((this.state !== 'idle' && this.state !== 'moving') || this.speed > 0.4) return;
    this.playOneShot(name);
  }

  /** A clip outside the locomotion database (wave, idle variations); matching resumes after it. */
  private playOneShot(name: ClipName): void {
    this.enter('gesture');
    this.mixer.play(name, { loop: false });
    this.mixer.blendTo({ [name]: 1 }, 0.4);
    this.gestureLeft = this.mixer.clip(name).root.duration - 0.4;
    this.frame = -1;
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
    const v = this.character.velocity.clone();
    this.character.suspend();
    const forward = new Vector3(Math.sin(this.heading), 0, Math.cos(this.heading));
    this.ragdoll.start(v, forward, push);
    // the protective pose the muscles reach for while falling
    this.mixer.play('crouch');
    this.mixer.blendTo({ crouch: 1 }, 0.25);
    this.frame = -1;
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
    this.simHeading = this.heading;
    this.simVel.setAll(0);
    this.simAcc.setAll(0);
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

    switch (this.state) {
      case 'idle':
      case 'moving':
        this.locomotion(dt);
        break;
      case 'gesture':
        this.gestureLeft -= dt;
        this.character.desiredVelocity.setAll(0);
        if (this.wish || this.gestureLeft <= 0) {
          this.enter('idle');
          this.frame = -1;
          this.searchTimer = 0;
        }
        break;
      case 'air':
        break;
      case 'fallen':
        this.fallT += dt;
        if (this.ragdoll.settled(dt, this.fallT)) this.getUp();
        break;
      case 'gettingUp':
        this.fallT += dt;
        this.character.desiredVelocity.setAll(0);
        if (this.fallT > 1.3 && this.frame < 0) this.playFrame(this.db.frames.findIndex((f) => f.clip === 'idle'), 1.0);
        if (this.fallT > 2.4) {
          this.getUpPose = null;
          this.enter('idle');
        }
        break;
    }
    const physical = this.state === 'fallen' || this.state === 'gettingUp';
    if (!physical && this.state !== 'air' && this.airTime > 0.25 && Math.abs(c.velocity.y) > 1) this.state = 'air';
    if (this.state === 'air' && c.onGround) this.enter('moving');
    // hard landings from a height knock people over
    if (this.state === 'air' && c.velocity.y < -7) this.fall();
    this.mixer.update(dt);
  }

  /**
   * Motion matching locomotion. A critically damped "simulation" turns the wish into a smooth
   * velocity and facing; its predicted path, plus the current pose's feet and hips, form the query.
   * Every 0.1 s (or when input changes sharply) the best database frame is found and played.
   */
  private locomotion(dt: number): void {
    const desired = new Vector3();
    let desiredHeading = this.faceHeading ?? this.simHeading;
    if (this.wish) {
      const speed = this.wish.run ? this.runSpeed : this.walkSpeed;
      desired.copyFrom(this.wish.dir).scaleInPlace(speed);
      desiredHeading = Math.atan2(this.wish.dir.x, this.wish.dir.z);
    }
    // sharp input changes trigger an immediate search
    const sharp = desired.subtract(this.prevDesired).length() > 0.5;
    this.prevDesired.copyFrom(desired);

    // advance the simulated body
    for (const k of ['x', 'z'] as const) {
      const [, v, a] = springVelocity(0, this.simVel[k], this.simAcc[k], desired[k], VEL_HALFLIFE, dt);
      this.simVel[k] = v;
      this.simAcc[k] = a;
    }
    [this.simHeading, this.simAngVel] = springAngle(this.simHeading, this.simAngVel, desiredHeading, ROT_HALFLIFE, dt);
    // walking into a wall: the simulation can't outrun the body
    const actual = this.character.velocity;
    if (this.character.onGround && Math.hypot(actual.x, actual.z) < this.simVel.length() - 0.5) {
      this.simVel.x = actual.x;
      this.simVel.z = actual.z;
    }
    this.character.desiredVelocity.set(this.simVel.x, 0, this.simVel.z);
    this.speed = Math.hypot(this.simVel.x, this.simVel.z);

    // play the current frame forward; one-shots turn the body by their own root yaw
    const prevTime = this.clipTime;
    this.clipTime = this.frame >= 0 ? this.mixer.time(this.db.frames[this.frame]!.clip) : 0;
    if (this.frame >= 0) {
      const clip = this.mixer.clip(this.db.frames[this.frame]!.clip);
      if (!clip.loop && this.clipTime >= prevTime) this.heading += rootAt(clip, this.clipTime).yaw - rootAt(clip, prevTime).yaw;
    }
    // ...and gently steer the animated facing onto the simulated one
    this.heading += angleDiff(this.simHeading, this.heading) * (1 - Math.exp((-LN2 * dt) / ADJUST_HALFLIFE));

    this.searchTimer -= dt;
    const current = this.currentFrameIndex();
    const atEnd = current >= 0 && !this.mixer.isPlaying(this.db.frames[current]!.clip);
    if (this.searchTimer <= 0 || sharp || atEnd || current < 0) {
      this.searchTimer = SEARCH_EVERY;
      this.buildQuery(current);
      this.db.normalizeQuery(this.query, this.queryNorm);
      const cur = atEnd ? -1 : current;
      const { index, cost } = this.db.search(this.queryNorm, cur);
      if (index >= 0 && index !== cur && (cur < 0 || cost + TRANSITION_COST < this.costOf(cur))) this.playFrame(index, FADE);
    }
    this.state = this.speed > 0.15 || this.wish ? 'moving' : 'idle';
    if (this.state === 'idle' && this.wish === null) this.idleVariety(dt);
  }

  private costOf(i: number): number {
    const row = this.db.row(i);
    let c = 0;
    for (let j = 0; j < row.length; j++) c += (this.queryNorm[j]! - row[j]!) ** 2;
    return c;
  }

  /** Database frame that corresponds to what is playing now. */
  private currentFrameIndex(): number {
    if (this.frame < 0) return -1;
    const f = this.db.frames[this.frame]!;
    const clip = this.mixer.clip(f.clip);
    const t = clip.loop ? this.clipTime % clip.root.duration : this.clipTime;
    const i = this.frame + Math.round((t - f.time) * 30);
    const g = this.db.frames[i];
    return g && g.clip === f.clip ? i : this.frame;
  }

  private buildQuery(current: number): void {
    // pose part: the features of the frame being played
    if (current >= 0) this.db.denormalize(this.db.row(current), this.query);
    else this.query.fill(0);
    // trajectory part: where the simulation will be at +0.33, +0.67, +1.0 s, in the character's frame
    let x = 0, z = 0;
    let vx = this.simVel.x, vz = this.simVel.z, ax = this.simAcc.x, az = this.simAcc.z;
    let h = this.simHeading, w = this.simAngVel;
    const desired = this.prevDesired;
    const desiredHeading = this.wish ? Math.atan2(this.wish.dir.x, this.wish.dir.z) : (this.faceHeading ?? this.simHeading);
    let prevT = 0;
    const cos = Math.cos(this.heading), sin = Math.sin(this.heading);
    TRAJ_TIMES.forEach((t, k) => {
      const step = t - prevT;
      prevT = t;
      [x, vx, ax] = springVelocity(x, vx, ax, desired.x, VEL_HALFLIFE, step);
      [z, vz, az] = springVelocity(z, vz, az, desired.z, VEL_HALFLIFE, step);
      [h, w] = springAngle(h, w, desiredHeading, ROT_HALFLIFE, step);
      this.query[TRAJ_OFFSET + k * 2] = x * cos - z * sin;
      this.query[TRAJ_OFFSET + k * 2 + 1] = x * sin + z * cos;
      const a = h - this.heading;
      this.query[TRAJ_OFFSET + 6 + k * 2] = Math.sin(a);
      this.query[TRAJ_OFFSET + 6 + k * 2 + 1] = Math.cos(a);
    });
  }

  private playFrame(index: number, fade: number): void {
    const f = this.db.frames[index];
    if (!f) return;
    this.frame = index;
    this.clipTime = f.time;
    const clip = this.mixer.clip(f.clip);
    this.mixer.play(f.clip, { loop: clip.loop, time: f.time });
    this.mixer.blendTo({ [f.clip]: 1 }, fade);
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

  /** Standing around for a while: an occasional fidget or look around. */
  private idleVariety(dt: number): void {
    this.idleTimer -= dt;
    if (this.idleTimer > 0) return;
    const options: ClipName[] = ['idle_b', 'idle_c', 'look_around'];
    const name = options[Math.floor(Math.random() * options.length)]!;
    this.playOneShot(name);
    this.gestureLeft = Math.min(this.gestureLeft, 8);
    this.idleTimer = 12 + Math.random() * 14;
  }

  // ---- motion helpers ----------------------------------------------------------------

  private followTarget(): void {
    const tg = this.target;
    if (!tg) return;
    const to = tg.point.subtract(this.position);
    to.y = 0;
    const dist = to.length();
    if (dist < 0.35) {
      this.wish = null;
      if (this.speed < 0.3) this.arrive();
      return;
    }
    this.setWish(to, tg.run && dist > 2);
    // arrive at a walk: aim the wish's speed down as the target gets close
    if (this.wish && dist < 1.2) this.wish.run = false;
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

const LN2 = Math.LN2;

/** Shortest signed angle from b to a. */
export function angleDiff(a: number, b: number): number {
  return Math.atan2(Math.sin(a - b), Math.cos(a - b));
}
