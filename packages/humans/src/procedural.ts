import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import type { PhysicsWorld } from '@world/physics';

/**
 * Post-animation touches that make a mocap clip fit the world it's played in:
 * feet on uneven ground, a head that looks at things, and body lean from acceleration.
 * Everything runs after the mixer has posed the skeleton and before the frame renders.
 */

/** Recompute world matrices from the top of the hierarchy down to `node`. */
export function refresh(node: TransformNode): void {
  const chain: TransformNode[] = [];
  for (let n: TransformNode | null = node; n; n = n.parent as TransformNode | null) chain.push(n);
  for (let i = chain.length - 1; i >= 0; i--) chain[i]!.computeWorldMatrix(true);
}

/** Rotate `node` by world-space rotation `r` about its own pivot. */
export function rotateWorld(node: TransformNode, r: Quaternion): void {
  const parent = node.parent as TransformNode | null;
  const local = node.rotationQuaternion ?? Quaternion.FromEulerVector(node.rotation);
  if (!parent) {
    node.rotationQuaternion = r.multiply(local);
    return;
  }
  const p = parent.absoluteRotationQuaternion;
  node.rotationQuaternion = Quaternion.Inverse(p).multiply(r).multiply(p).multiply(local);
}

/** Shortest rotation taking direction `a` onto direction `b` (both normalised inside). */
export function fromTo(a: Vector3, b: Vector3, amount = 1): Quaternion {
  const u = a.normalizeToNew();
  const v = b.normalizeToNew();
  const d = Math.min(1, Math.max(-1, Vector3.Dot(u, v)));
  const axis = Vector3.Cross(u, v);
  if (axis.lengthSquared() < 1e-10) return Quaternion.Identity();
  return Quaternion.RotationAxis(axis.normalize(), Math.acos(d) * amount);
}

/**
 * Analytic two-bone IK: bend `mid` so the chain reaches `target`, then swing `upper` onto it.
 * The bend plane is the one the animation already uses, so knees keep pointing the same way.
 */
export function solveTwoBone(upper: TransformNode, mid: TransformNode, end: TransformNode, target: Vector3, weight: number): void {
  if (weight <= 0) return;
  refresh(end);
  const a = upper.getAbsolutePosition().clone();
  const b = mid.getAbsolutePosition().clone();
  const c = end.getAbsolutePosition().clone();
  const lab = Vector3.Distance(a, b);
  const lbc = Vector3.Distance(b, c);
  const want = c.add(target.subtract(c).scale(weight));
  const lat = Math.min(Vector3.Distance(a, want), lab + lbc - 1e-3);

  // 1) knee angle
  const ba = a.subtract(b), bc = c.subtract(b);
  const cur = Math.acos(clamp(Vector3.Dot(ba.normalizeToNew(), bc.normalizeToNew()), -1, 1));
  const des = Math.acos(clamp((lab * lab + lbc * lbc - lat * lat) / (2 * lab * lbc), -1, 1));
  let axis = Vector3.Cross(bc, ba);
  if (axis.lengthSquared() < 1e-10) axis = Vector3.Right();
  rotateWorld(mid, Quaternion.RotationAxis(axis.normalize(), cur - des));

  // 2) swing the whole chain onto the target
  refresh(end);
  const c2 = end.getAbsolutePosition();
  rotateWorld(upper, fromTo(c2.subtract(a), want.subtract(a)));
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

const FOOT_RAY_UP = 0.55; // start the probe this far above the root (stair rise + margin)
const FOOT_RAY_LEN = 1.2;

interface Leg {
  thigh: TransformNode;
  calf: TransformNode;
  foot: TransformNode;
  weight: number;
}

/**
 * Feet follow the real ground: each ankle is lifted or dropped by the difference between the
 * ground under it and the flat floor the clip assumed, the hips drop to reach the lower foot,
 * and planted soles tilt to the surface. Weights ease in and out to avoid pops.
 */
export class FootIK {
  private readonly legs: Leg[];
  private readonly hips: TransformNode;
  private pelvisOffset = 0;
  enabled = true;

  constructor(
    bones: Map<string, TransformNode>,
    private readonly physics: PhysicsWorld,
    private readonly rootOf: () => TransformNode,
    private readonly grounded: () => boolean,
  ) {
    const b = (n: string) => {
      const x = bones.get(n);
      if (!x) throw new Error(`missing bone ${n}`);
      return x;
    };
    this.hips = b('Bip01');
    this.legs = (['L', 'R'] as const).map((s) => ({
      thigh: b(`Bip01 ${s} Thigh`),
      calf: b(`Bip01 ${s} Calf`),
      foot: b(`Bip01 ${s} Foot`),
      weight: 0,
    }));
  }

  update(dt: number): void {
    const root = this.rootOf();
    const on = this.enabled && this.grounded();
    const floorY = root.position.y;
    refresh(this.legs[0]!.foot);
    refresh(this.legs[1]!.foot);

    const probes = this.legs.map((leg) => {
      const p = leg.foot.getAbsolutePosition();
      const hit = this.physics.raycast(new Vector3(p.x, floorY + FOOT_RAY_UP, p.z), new Vector3(0, -1, 0), FOOT_RAY_LEN, {
        staticOnly: true,
      });
      // positive = ground under this foot is higher than the floor the clip assumed
      const delta = hit ? hit.point.y - floorY : 0;
      return { leg, delta, normal: hit?.normal ?? Vector3.Up(), ankle: p.clone(), lift: p.y - floorY };
    });

    const k = Math.min(1, dt * 12);
    for (const pr of probes) pr.leg.weight += ((on ? 1 : 0) - pr.leg.weight) * k;

    // hips drop to the lower foot, so the higher leg bends instead of the lower one floating
    const lowest = Math.min(0, ...probes.map((p) => p.delta * p.leg.weight));
    this.pelvisOffset += (lowest - this.pelvisOffset) * k;
    this.hips.position.y += this.pelvisOffset;
    refresh(this.legs[0]!.foot);
    refresh(this.legs[1]!.foot);

    for (const pr of probes) {
      const w = pr.leg.weight;
      if (w < 0.01) continue;
      const target = new Vector3(pr.ankle.x, pr.ankle.y + pr.delta, pr.ankle.z);
      solveTwoBone(pr.leg.thigh, pr.leg.calf, pr.leg.foot, target, w);
      // planted feet (close to the floor in the clip) lie flat on the surface
      const planted = clamp(1 - (pr.lift - 0.08) / 0.12, 0, 1) * w;
      if (planted > 0.01 && pr.normal.y > 0.5) {
        refresh(pr.leg.foot);
        rotateWorld(pr.leg.foot, fromTo(Vector3.Up(), pr.normal, planted));
      }
    }
  }
}

/**
 * Head and eyes turn towards a point of interest within human limits, spread over
 * neck and head, with smoothing so attention shifts like a person's, not a turret's.
 */
export class LookAt {
  private readonly neck: TransformNode;
  private readonly head: TransformNode;
  private readonly spine: TransformNode;
  private yaw = 0;
  private pitch = 0;
  target: Vector3 | null = null;

  constructor(bones: Map<string, TransformNode>, private readonly heading: () => number) {
    this.spine = bones.get('Bip01 Spine2')!;
    this.neck = bones.get('Bip01 Neck')!;
    this.head = bones.get('Bip01 Head')!;
  }

  update(dt: number): void {
    let wantYaw = 0, wantPitch = 0;
    if (this.target) {
      refresh(this.head);
      const eye = this.head.getAbsolutePosition();
      const d = this.target.subtract(eye);
      const yaw = Math.atan2(Math.sin(Math.atan2(d.x, d.z) - this.heading()), Math.cos(Math.atan2(d.x, d.z) - this.heading()));
      // beyond ~110° people stop tracking with the head
      if (Math.abs(yaw) < 1.9) {
        wantYaw = clamp(yaw, -1.2, 1.2);
        wantPitch = clamp(Math.atan2(d.y, Math.hypot(d.x, d.z)), -0.5, 0.4);
      }
    }
    const k = Math.min(1, dt * 4);
    this.yaw += (wantYaw - this.yaw) * k;
    this.pitch += (wantPitch - this.pitch) * k;
    if (Math.abs(this.yaw) < 1e-3 && Math.abs(this.pitch) < 1e-3) return;
    const h = this.heading();
    const right = new Vector3(Math.cos(h), 0, -Math.sin(h));
    // spread: chest 20%, neck 35%, head 45%
    for (const [node, share] of [[this.spine, 0.2], [this.neck, 0.35], [this.head, 0.45]] as const) {
      refresh(node);
      const q = Quaternion.RotationAxis(Vector3.Up(), this.yaw * share).multiply(Quaternion.RotationAxis(right, -this.pitch * share));
      rotateWorld(node, q);
    }
  }
}

/** Leans the upper body into acceleration and turns, like a person shifting their weight. */
export class Lean {
  private lean = Vector3.Zero();
  private lastVel = Vector3.Zero();
  private readonly spine: TransformNode;

  constructor(bones: Map<string, TransformNode>, private readonly velocity: () => Vector3) {
    this.spine = bones.get('Bip01 Spine')!;
  }

  update(dt: number): void {
    if (dt <= 0) return;
    const v = this.velocity();
    const acc = v.subtract(this.lastVel).scale(1 / dt);
    acc.y = 0;
    this.lastVel.copyFrom(v);
    // ~2.5° per m/s², capped at 9°
    const want = acc.scale(0.045);
    if (want.length() > 0.16) want.normalize().scaleInPlace(0.16);
    this.lean = Vector3.Lerp(this.lean, want, Math.min(1, dt * 5));
    if (this.lean.lengthSquared() < 1e-6) return;
    const axis = Vector3.Cross(Vector3.Up(), this.lean);
    if (axis.lengthSquared() < 1e-10) return;
    refresh(this.spine);
    rotateWorld(this.spine, Quaternion.RotationAxis(axis.normalize(), this.lean.length()));
  }
}
