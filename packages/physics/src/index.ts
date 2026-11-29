import initJolt from 'jolt-physics/wasm-compat';
import type { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';

type JoltModule = Awaited<ReturnType<typeof initJolt>>;
type JoltBodyID = InstanceType<JoltModule['BodyID']>;

/** Collision shapes, in metres. Capsule/cylinder are Y-up. */
export type ShapeDesc =
  | { kind: 'box'; size: [number, number, number] }
  | { kind: 'sphere'; radius: number }
  | { kind: 'capsule'; radius: number; height: number }
  | { kind: 'cylinder'; radius: number; height: number };

export interface BodyOptions {
  /** 'static' never moves; 'dynamic' is simulated; 'kinematic' is moved by code. */
  motion: 'static' | 'dynamic' | 'kinematic';
  mass?: number;
  friction?: number;
  restitution?: number;
}

export interface PhysicsBody {
  readonly node: TransformNode;
  applyImpulse(impulse: Vector3): void;
  dispose(): void;
}

export interface CharacterOptions {
  radius: number;
  /** Full standing height, including the capsule caps. */
  height: number;
  position: Vector3;
  maxSlopeDeg?: number;
}

export interface Character {
  /** Feet position (bottom of the capsule). */
  readonly position: Vector3;
  readonly onGround: boolean;
  readonly velocity: Vector3;
  /** Horizontal velocity the character wants this step; vertical is driven by gravity. */
  desiredVelocity: Vector3;
  jump(speed: number): void;
  /** Take the capsule out of the world (e.g. while a ragdoll stands in for the body). */
  suspend(): void;
  /** Put the capsule back with its feet at `feet`. */
  resume(feet: Vector3): void;
  dispose(): void;
}

/** One rigid part of a ragdoll: a capsule from `from` to `to` (world space, metres). */
export interface RagdollPartDesc {
  name: string;
  /** Index of the parent part, -1 for the root. */
  parent: number;
  from: Vector3;
  to: Vector3;
  radius: number;
  mass: number;
  /** Joint to the parent at `from`: a ball joint with cone limits, or a hinge about `axis`. */
  joint?:
    | { kind: 'cone'; swing: number; twist: number }
    | { kind: 'hinge'; axis: Vector3; min: number; max: number };
}

export interface Ragdoll {
  readonly count: number;
  /** World transform of part `i` (the capsule centre, its local +Y along from->to). */
  transform(i: number, outPos: Vector3, outRot: Quaternion): void;
  /** Same velocity for every part (carry the body's momentum into the fall). */
  setVelocity(v: Vector3): void;
  /** Impulse on one part (N*s). */
  impulse(i: number, impulse: Vector3): void;
  /** Largest linear speed of any part, to tell when the body has come to rest. */
  maxSpeed(): number;
  /**
   * Powered ragdoll: joint motors pull every part towards `targets` (world transforms of each
   * part, e.g. from the animation). `strength` 0 = limp, 1 = full muscle tone.
   */
  drive(targets: { pos: Vector3; rot: Quaternion }[], strength: number): void;
  dispose(): void;
}

const LAYER_STATIC = 0;
const LAYER_MOVING = 1;
/** Ragdoll parts: hit the world and loose objects, but not their own (suspended) capsule. */
const LAYER_RAGDOLL = 2;
/** Characters' inner bodies: let crates and ragdolls of others bump them. */
const LAYER_CHARACTER = 3;
const NUM_LAYERS = 4;
const FIXED_DT = 1 / 60;
export const GRAVITY = -9.81;

export async function createPhysics(): Promise<PhysicsWorld> {
  return new PhysicsWorld(await initJolt());
}

export class PhysicsWorld {
  private readonly jolt: JoltInterfaceT;
  private readonly bodies = new Map<number, BodyState>();
  private readonly characters = new Set<CharacterImpl>();
  private accumulator = 0;
  private readonly tmpV: InstanceType<JoltModule['Vec3']>;
  private readonly tmpR: InstanceType<JoltModule['RVec3']>;
  private readonly tmpQ: InstanceType<JoltModule['Quat']>;
  readonly bodyInterface: InstanceType<JoltModule['BodyInterface']>;
  /** Lets characters push against each other instead of overlapping. */
  readonly characterVsCharacter: InstanceType<JoltModule['CharacterVsCharacterCollisionSimple']>;

  constructor(readonly J: JoltModule) {
    const pairs = new J.ObjectLayerPairFilterTable(NUM_LAYERS);
    pairs.EnableCollision(LAYER_STATIC, LAYER_MOVING);
    pairs.EnableCollision(LAYER_MOVING, LAYER_MOVING);
    pairs.EnableCollision(LAYER_RAGDOLL, LAYER_STATIC);
    pairs.EnableCollision(LAYER_RAGDOLL, LAYER_MOVING);
    pairs.EnableCollision(LAYER_RAGDOLL, LAYER_RAGDOLL);
    pairs.EnableCollision(LAYER_CHARACTER, LAYER_MOVING);
    const bpStatic = new J.BroadPhaseLayer(0);
    const bpMoving = new J.BroadPhaseLayer(1);
    const bp = new J.BroadPhaseLayerInterfaceTable(NUM_LAYERS, 2);
    bp.MapObjectToBroadPhaseLayer(LAYER_STATIC, bpStatic);
    bp.MapObjectToBroadPhaseLayer(LAYER_MOVING, bpMoving);
    bp.MapObjectToBroadPhaseLayer(LAYER_RAGDOLL, bpMoving);
    bp.MapObjectToBroadPhaseLayer(LAYER_CHARACTER, bpMoving);
    const settings = new J.JoltSettings();
    settings.mObjectLayerPairFilter = pairs;
    settings.mBroadPhaseLayerInterface = bp;
    settings.mObjectVsBroadPhaseLayerFilter = new J.ObjectVsBroadPhaseLayerFilterTable(bp, 2, pairs, NUM_LAYERS);
    this.jolt = new J.JoltInterface(settings);
    J.destroy(settings);
    this.system.SetGravity(new J.Vec3(0, GRAVITY, 0));
    this.bodyInterface = this.system.GetBodyInterface();
    this.tmpV = new J.Vec3();
    this.tmpR = new J.RVec3();
    this.tmpQ = new J.Quat();
    this.characterVsCharacter = new J.CharacterVsCharacterCollisionSimple();
  }

  get system() {
    return this.jolt.GetPhysicsSystem();
  }

  /** Adds a body whose transform starts at, and then drives, `node`. */
  addBody(node: TransformNode, shape: ShapeDesc, opts: BodyOptions): PhysicsBody {
    const J = this.J;
    const q = node.rotationQuaternion ?? Quaternion.FromEulerVector(node.rotation);
    node.rotationQuaternion = q;
    const motion =
      opts.motion === 'static'
        ? J.EMotionType_Static
        : opts.motion === 'kinematic'
          ? J.EMotionType_Kinematic
          : J.EMotionType_Dynamic;
    const settings = new J.BodyCreationSettings(
      this.createShape(shape),
      new J.RVec3(node.position.x, node.position.y, node.position.z),
      new J.Quat(q.x, q.y, q.z, q.w),
      motion,
      opts.motion === 'static' ? LAYER_STATIC : LAYER_MOVING,
    );
    settings.mFriction = opts.friction ?? 0.6;
    settings.mRestitution = opts.restitution ?? 0.1;
    if (opts.mass && opts.motion === 'dynamic') {
      settings.mOverrideMassProperties = J.EOverrideMassProperties_CalculateInertia;
      settings.mMassPropertiesOverride.mMass = opts.mass;
    }
    const id = this.bodyInterface.CreateAndAddBody(settings, J.EActivation_Activate);
    J.destroy(settings);
    const key = id.GetIndexAndSequenceNumber();
    if (opts.motion !== 'static') {
      const p = node.position.clone();
      this.bodies.set(key, { id, node, prevP: p, curP: p.clone(), prevQ: q.clone(), curQ: q.clone() });
    }
    return {
      node,
      applyImpulse: (i) => this.bodyInterface.AddImpulse(id, new J.Vec3(i.x, i.y, i.z)),
      dispose: () => {
        this.bodies.delete(key);
        this.bodyInterface.RemoveBody(id);
        this.bodyInterface.DestroyBody(id);
      },
    };
  }

  createCharacter(opts: CharacterOptions): Character {
    const c = new CharacterImpl(this, opts);
    this.characters.add(c);
    c.onDispose = () => this.characters.delete(c);
    return c;
  }

  createShape(shape: ShapeDesc) {
    const J = this.J;
    let s: InstanceType<JoltModule['ShapeSettings']>;
    switch (shape.kind) {
      case 'box':
        s = new J.BoxShapeSettings(new J.Vec3(shape.size[0] / 2, shape.size[1] / 2, shape.size[2] / 2), 0.02);
        break;
      case 'sphere':
        s = new J.SphereShapeSettings(shape.radius);
        break;
      case 'capsule':
        s = new J.CapsuleShapeSettings(Math.max(0.01, shape.height / 2 - shape.radius), shape.radius);
        break;
      case 'cylinder':
        s = new J.CylinderShapeSettings(shape.height / 2, shape.radius, 0.02);
        break;
    }
    return s.Create().Get();
  }

  /**
   * Advance with a fixed 60 Hz step, then show bodies and characters interpolated between the
   * last two steps, so motion stays smooth on displays faster or slower than the physics rate.
   */
  step(dt: number): void {
    this.accumulator = Math.min(this.accumulator + dt, 0.25);
    while (this.accumulator >= FIXED_DT) {
      for (const c of this.characters) if (!c.suspended) c.update(FIXED_DT);
      this.jolt.Step(FIXED_DT, 1);
      this.accumulator -= FIXED_DT;
      for (const b of this.bodies.values()) {
        b.prevP.copyFrom(b.curP);
        b.prevQ.copyFrom(b.curQ);
        this.bodyInterface.GetPositionAndRotation(b.id, this.tmpR, this.tmpQ);
        b.curP.set(this.tmpR.GetX(), this.tmpR.GetY(), this.tmpR.GetZ());
        b.curQ.set(this.tmpQ.GetX(), this.tmpQ.GetY(), this.tmpQ.GetZ(), this.tmpQ.GetW());
      }
      for (const c of this.characters) c.capture();
    }
    const alpha = this.accumulator / FIXED_DT;
    for (const b of this.bodies.values()) {
      Vector3.LerpToRef(b.prevP, b.curP, alpha, b.node.position);
      Quaternion.SlerpToRef(b.prevQ, b.curQ, alpha, b.node.rotationQuaternion!);
    }
    for (const c of this.characters) c.interpolate(alpha);
  }

  private ragdollGroup = 1;

  /**
   * Build and add a Jolt ragdoll from capsule parts posed in world space. Adjacent parts don't
   * collide with each other; the whole body collides with the world, loose objects and other ragdolls.
   */
  createRagdoll(parts: RagdollPartDesc[]): Ragdoll {
    const J = this.J;
    const skeleton = new J.Skeleton();
    for (const p of parts) skeleton.AddJoint(new J.JPHString(p.name, p.name.length), p.parent);
    const settings = new J.RagdollSettings();
    settings.mSkeleton = skeleton;
    settings.mParts.resize(parts.length);
    const up = new Vector3(0, 1, 0);
    parts.forEach((p, i) => {
      const part = settings.mParts.at(i);
      const axis = p.to.subtract(p.from);
      const len = axis.length();
      const centre = p.from.add(axis.scale(0.5));
      const q = rotationFromTo(up, axis.normalizeToNew());
      part.SetShape(this.createShape({ kind: 'capsule', radius: p.radius, height: len + 2 * p.radius }));
      part.mPosition = new J.RVec3(centre.x, centre.y, centre.z);
      part.mRotation = new J.Quat(q.x, q.y, q.z, q.w);
      part.mMotionType = J.EMotionType_Dynamic;
      part.mObjectLayer = LAYER_RAGDOLL;
      part.mFriction = 0.8;
      part.mRestitution = 0;
      part.mLinearDamping = 0.1;
      part.mAngularDamping = 0.4;
      part.mOverrideMassProperties = J.EOverrideMassProperties_CalculateInertia;
      part.mMassPropertiesOverride.mMass = p.mass;
      if (p.parent < 0 || !p.joint) return;
      const at = new J.RVec3(p.from.x, p.from.y, p.from.z);
      const dir = axis.normalizeToNew();
      if (p.joint.kind === 'hinge') {
        const h = new J.HingeConstraintSettings();
        h.mSpace = J.EConstraintSpace_WorldSpace;
        h.mPoint1 = at;
        h.mPoint2 = at;
        const a = new J.Vec3(p.joint.axis.x, p.joint.axis.y, p.joint.axis.z);
        const n = Vector3.Cross(p.joint.axis, dir).normalize();
        h.mHingeAxis1 = a;
        h.mHingeAxis2 = a;
        h.mNormalAxis1 = new J.Vec3(n.x, n.y, n.z);
        h.mNormalAxis2 = new J.Vec3(n.x, n.y, n.z);
        h.mLimitsMin = p.joint.min;
        h.mLimitsMax = p.joint.max;
        h.mMaxFrictionTorque = 2;
        h.mMotorSettings.mSpringSettings.mFrequency = 8;
        h.mMotorSettings.mSpringSettings.mDamping = 1;
        part.mToParent = h;
      } else {
        const c = new J.SwingTwistConstraintSettings();
        c.mSpace = J.EConstraintSpace_WorldSpace;
        c.mPosition1 = at;
        c.mPosition2 = at;
        const t = new J.Vec3(dir.x, dir.y, dir.z);
        const pl = Vector3.Cross(dir, Math.abs(dir.y) < 0.9 ? up : new Vector3(1, 0, 0)).normalize();
        c.mTwistAxis1 = t;
        c.mTwistAxis2 = t;
        c.mPlaneAxis1 = new J.Vec3(pl.x, pl.y, pl.z);
        c.mPlaneAxis2 = new J.Vec3(pl.x, pl.y, pl.z);
        c.mNormalHalfConeAngle = p.joint.swing;
        c.mPlaneHalfConeAngle = p.joint.swing;
        c.mTwistMinAngle = -p.joint.twist;
        c.mTwistMaxAngle = p.joint.twist;
        c.mMaxFrictionTorque = 3;
        for (const m of [c.mSwingMotorSettings, c.mTwistMotorSettings]) {
          m.mSpringSettings.mFrequency = 8;
          m.mSpringSettings.mDamping = 1;
        }
        part.mToParent = c;
      }
    });
    settings.Stabilize();
    settings.DisableParentChildCollisions();
    settings.CalculateBodyIndexToConstraintIndex();
    settings.CalculateConstraintIndexToBodyIdxPair();
    const ragdoll = settings.CreateRagdoll(this.ragdollGroup++, 0, this.system);
    ragdoll.AddToPhysicsSystem(J.EActivation_Activate);
    const ids = Array.from({ length: parts.length }, (_, i) => ragdoll.GetBodyID(i));
    const bi = this.bodyInterface;
    const r = this.tmpR, q = this.tmpQ;
    // constraint c joins part c+1 to its parent (parts are ordered parents first, root has none)
    const motors = parts.slice(1).map((p, c) => {
      const con = ragdoll.GetConstraint(c);
      const torque = p.mass * 25; // N*m at full strength
      if (p.joint?.kind === 'hinge') {
        const h = J.castObject(con, J.HingeConstraint);
        return { torque, settings: [h.GetMotorSettings()] };
      }
      const st = J.castObject(con, J.SwingTwistConstraint);
      return { torque, settings: [st.GetSwingMotorSettings(), st.GetTwistMotorSettings()] };
    });
    const pose = new J.SkeletonPose();
    pose.SetSkeleton(skeleton);
    pose.SetRootOffset(new J.RVec3(0, 0, 0));
    const tq = new Quaternion();
    return {
      count: parts.length,
      transform: (i, outPos, outRot) => {
        bi.GetPositionAndRotation(ids[i]!, r, q);
        outPos.set(r.GetX(), r.GetY(), r.GetZ());
        outRot.set(q.GetX(), q.GetY(), q.GetZ(), q.GetW());
      },
      setVelocity: (v) => ragdoll.SetLinearVelocity(new J.Vec3(v.x, v.y, v.z)),
      impulse: (i, imp) => bi.AddImpulse(ids[i]!, new J.Vec3(imp.x, imp.y, imp.z)),
      maxSpeed: () => Math.max(...ids.map((id) => bi.GetLinearVelocity(id).Length())),
      drive: (targets, strength) => {
        if (!targets.length) {
          motors.forEach((m) => m.settings.forEach((ms) => ((ms.mMaxTorqueLimit = 0), (ms.mMinTorqueLimit = 0))));
          return;
        }
        motors.forEach((m) => {
          const t = m.torque * Math.max(0, strength);
          for (const ms of m.settings) {
            ms.mMaxTorqueLimit = t;
            ms.mMinTorqueLimit = -t;
          }
        });
        // joint states are local to the parent part
        parts.forEach((p, i) => {
          const tg = targets[i]!;
          const js = pose.GetJoint(i);
          let lp = tg.pos, lq = tg.rot;
          if (p.parent >= 0) {
            const par = targets[p.parent]!;
            Quaternion.InverseToRef(par.rot, tq);
            lp = tg.pos.subtract(par.pos).applyRotationQuaternion(tq);
            lq = tq.multiply(tg.rot);
          }
          js.mTranslation.Set(lp.x, lp.y, lp.z);
          js.mRotation.Set(lq.x, lq.y, lq.z, lq.w);
        });
        pose.CalculateJointMatrices();
        ragdoll.DriveToPoseUsingMotors(pose);
      },
      dispose: () => {
        ragdoll.RemoveFromPhysicsSystem();
        J.destroy(ragdoll);
      },
    };
  }

  private rayKit?: ReturnType<PhysicsWorld['makeRayKit']>;

  private makeRayKit() {
    const J = this.J;
    return {
      ray: new J.RRayCast(),
      settings: new J.RayCastSettings(),
      collector: new J.CastRayClosestHitCollisionCollector(),
      bp: new J.DefaultBroadPhaseLayerFilter(this.jolt.GetObjectVsBroadPhaseLayerFilter(), LAYER_MOVING),
      all: new J.DefaultObjectLayerFilter(this.jolt.GetObjectLayerPairFilter(), LAYER_MOVING),
      statics: new J.SpecifiedObjectLayerFilter(LAYER_STATIC),
      bf: new J.BodyFilter(),
      sf: new J.ShapeFilter(),
      at: new J.RVec3(),
    };
  }

  /**
   * Closest hit along a ray, or null. `staticOnly` ignores everything that moves
   * (characters, crates) so feet can probe the ground without hitting their own capsule.
   */
  raycast(
    from: Vector3,
    dir: Vector3,
    maxDist = 100,
    opts: { staticOnly?: boolean } = {},
  ): { point: Vector3; normal: Vector3; distance: number } | null {
    const k = (this.rayKit ??= this.makeRayKit());
    k.ray.mOrigin.Set(from.x, from.y, from.z);
    k.ray.mDirection.Set(dir.x * maxDist, dir.y * maxDist, dir.z * maxDist);
    k.collector.Reset();
    this.system.GetNarrowPhaseQuery().CastRay(k.ray, k.settings, k.collector, k.bp, opts.staticOnly ? k.statics : k.all, k.bf, k.sf);
    if (!k.collector.HadHit()) return null;
    const hit = k.collector.mHit;
    const distance = hit.mFraction * maxDist;
    const point = from.add(dir.scale(distance));
    const body = this.system.GetBodyLockInterfaceNoLock().TryGetBody(hit.mBodyID);
    k.at.Set(point.x, point.y, point.z);
    const n = body.GetWorldSpaceSurfaceNormal(hit.mSubShapeID2, k.at);
    return { distance, point, normal: new Vector3(n.GetX(), n.GetY(), n.GetZ()) };
  }

  /** @internal shared scratch for characters */
  get scratch() {
    return { v: this.tmpV, r: this.tmpR, q: this.tmpQ, jolt: this.jolt };
  }
}

type JoltInterfaceT = InstanceType<JoltModule['JoltInterface']>;

/** A moving body's last two fixed-step transforms, for interpolated rendering. */
interface BodyState {
  id: JoltBodyID;
  node: TransformNode;
  prevP: Vector3;
  prevQ: Quaternion;
  curP: Vector3;
  curQ: Quaternion;
}

class CharacterImpl implements Character {
  readonly position = new Vector3();
  readonly velocity = new Vector3();
  desiredVelocity = new Vector3();
  onGround = false;
  onDispose: () => void = () => undefined;
  private pendingJump = 0;
  private readonly cv: InstanceType<JoltModule['CharacterVirtual']>;
  private readonly halfHeight: number;
  private readonly filters;
  private readonly update_;
  private readonly gravity;

  constructor(
    private readonly world: PhysicsWorld,
    opts: CharacterOptions,
  ) {
    const J = world.J;
    this.halfHeight = opts.height / 2;
    const settings = new J.CharacterVirtualSettings();
    settings.mShape = world.createShape({ kind: 'capsule', radius: opts.radius, height: opts.height });
    settings.mMaxSlopeAngle = ((opts.maxSlopeDeg ?? 50) * Math.PI) / 180;
    settings.mMass = 75;
    settings.mMaxStrength = 300;
    settings.mBackFaceMode = J.EBackFaceMode_CollideWithBackFaces;
    settings.mCharacterPadding = 0.02;
    settings.mPenetrationRecoverySpeed = 1;
    settings.mPredictiveContactDistance = 0.1;
    settings.mSupportingVolume = new J.Plane(J.Vec3.prototype.sAxisY(), -opts.radius);
    // inner body lets dynamic bodies (crates, balls) collide with the character
    settings.mInnerBodyShape = settings.mShape;
    settings.mInnerBodyLayer = LAYER_CHARACTER;
    const p = opts.position;
    this.cv = new J.CharacterVirtual(settings, new J.RVec3(p.x, p.y + this.halfHeight, p.z), J.Quat.prototype.sIdentity(), world.system);
    J.destroy(settings);
    world.characterVsCharacter.Add(this.cv);
    this.cv.SetCharacterVsCharacterCollision(world.characterVsCharacter);
    const { jolt } = world.scratch;
    this.filters = {
      bp: new J.DefaultBroadPhaseLayerFilter(jolt.GetObjectVsBroadPhaseLayerFilter(), LAYER_MOVING),
      ol: new J.DefaultObjectLayerFilter(jolt.GetObjectLayerPairFilter(), LAYER_MOVING),
      body: new J.BodyFilter(),
      shape: new J.ShapeFilter(),
    };
    this.update_ = new J.ExtendedUpdateSettings();
    this.update_.mWalkStairsStepUp = new J.Vec3(0, 0.35, 0);
    this.update_.mStickToFloorStepDown = new J.Vec3(0, -0.4, 0);
    this.gravity = new J.Vec3(0, GRAVITY, 0);
    this.position.copyFrom(p);
    this.prevP.copyFrom(p);
    this.curP.copyFrom(p);
  }

  jump(speed: number): void {
    if (this.onGround) this.pendingJump = speed;
  }

  suspended = false;

  suspend(): void {
    if (this.suspended) return;
    this.suspended = true;
    this.world.characterVsCharacter.Remove(this.cv);
    const J = this.world.J;
    this.cv.SetLinearVelocity(new J.Vec3(0, 0, 0));
    // park the capsule (and its inner body) out of everyone's way
    this.cv.SetPosition(new J.RVec3(this.curP.x, -500, this.curP.z));
  }

  resume(feet: Vector3): void {
    if (!this.suspended) return;
    this.suspended = false;
    const J = this.world.J;
    this.cv.SetPosition(new J.RVec3(feet.x, feet.y + this.halfHeight + 0.02, feet.z));
    this.cv.SetLinearVelocity(new J.Vec3(0, 0, 0));
    this.world.characterVsCharacter.Add(this.cv);
    this.prevP.copyFrom(feet);
    this.curP.copyFrom(feet);
    this.position.copyFrom(feet);
  }

  update(dt: number): void {
    const J = this.world.J;
    const cv = this.cv;
    cv.UpdateGroundVelocity();
    const ground = cv.GetGroundState();
    const supported = ground === J.EGroundState_OnGround;
    const cur = cv.GetLinearVelocity();
    let vy = cur.GetY();
    if (supported) {
      vy = Math.min(Math.max(vy, cv.GetGroundVelocity().GetY()), 0);
      if (this.pendingJump) vy = this.pendingJump;
    }
    vy += GRAVITY * dt;
    this.pendingJump = 0;
    const d = this.desiredVelocity;
    // full control on ground, limited steering in the air
    const k = supported ? 1 : 0.05;
    const vx = cur.GetX() + (d.x - cur.GetX()) * k;
    const vz = cur.GetZ() + (d.z - cur.GetZ()) * k;
    const v = this.world.scratch.v;
    v.Set(vx, vy, vz);
    cv.SetLinearVelocity(v);
    const f = this.filters;
    cv.ExtendedUpdate(dt, this.gravity, this.update_, f.bp, f.ol, f.body, f.shape, this.world.scratch.jolt.GetTempAllocator());
  }

  private readonly prevP = new Vector3();
  private readonly curP = new Vector3();

  /** Record the state after a fixed step. */
  capture(): void {
    if (this.suspended) return;
    this.prevP.copyFrom(this.curP);
    const p = this.cv.GetPosition();
    this.curP.set(p.GetX(), p.GetY() - this.halfHeight, p.GetZ());
    const v = this.cv.GetLinearVelocity();
    this.velocity.set(v.GetX(), v.GetY(), v.GetZ());
    this.onGround = this.cv.GetGroundState() === this.world.J.EGroundState_OnGround;
  }

  interpolate(alpha: number): void {
    Vector3.LerpToRef(this.prevP, this.curP, alpha, this.position);
  }

  dispose(): void {
    this.onDispose();
    this.world.characterVsCharacter.Remove(this.cv);
    this.world.J.destroy(this.cv);
  }
}

/** Shortest rotation taking unit vector `a` onto unit vector `b`. */
function rotationFromTo(a: Vector3, b: Vector3): Quaternion {
  const d = Vector3.Dot(a, b);
  if (d > 0.999999) return Quaternion.Identity();
  if (d < -0.999999) return Quaternion.RotationAxis(new Vector3(1, 0, 0), Math.PI);
  const axis = Vector3.Cross(a, b).normalize();
  return Quaternion.RotationAxis(axis, Math.acos(d));
}
