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
  dispose(): void;
}

const LAYER_STATIC = 0;
const LAYER_MOVING = 1;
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
    const pairs = new J.ObjectLayerPairFilterTable(2);
    pairs.EnableCollision(LAYER_STATIC, LAYER_MOVING);
    pairs.EnableCollision(LAYER_MOVING, LAYER_MOVING);
    const bpStatic = new J.BroadPhaseLayer(0);
    const bpMoving = new J.BroadPhaseLayer(1);
    const bp = new J.BroadPhaseLayerInterfaceTable(2, 2);
    bp.MapObjectToBroadPhaseLayer(LAYER_STATIC, bpStatic);
    bp.MapObjectToBroadPhaseLayer(LAYER_MOVING, bpMoving);
    const settings = new J.JoltSettings();
    settings.mObjectLayerPairFilter = pairs;
    settings.mBroadPhaseLayerInterface = bp;
    settings.mObjectVsBroadPhaseLayerFilter = new J.ObjectVsBroadPhaseLayerFilterTable(bp, 2, pairs, 2);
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
      for (const c of this.characters) c.update(FIXED_DT);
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
    settings.mInnerBodyLayer = LAYER_MOVING;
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
