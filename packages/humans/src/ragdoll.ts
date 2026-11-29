import { Quaternion, Vector3, Matrix } from '@babylonjs/core/Maths/math.vector';
import type { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import type { PhysicsWorld, Ragdoll, RagdollPartDesc } from '@world/physics';
import { refresh } from './procedural';

/** Rocketbox biped bones that get a rigid body, parents first. */
const PARTS = [
  { name: 'pelvis', bone: 'Bip01 Pelvis', to: 'Bip01 Spine1', parent: -1, radius: 0.13, mass: 11 },
  { name: 'chest', bone: 'Bip01 Spine1', to: 'Bip01 Neck', parent: 0, radius: 0.14, mass: 22, swing: 0.5, twist: 0.4 },
  { name: 'head', bone: 'Bip01 Head', to: null, parent: 1, radius: 0.1, mass: 5, swing: 0.6, twist: 0.7 },
  { name: 'upperarm_l', bone: 'Bip01 L UpperArm', to: 'Bip01 L Forearm', parent: 1, radius: 0.05, mass: 2.5, swing: 1.3, twist: 0.8 },
  { name: 'forearm_l', bone: 'Bip01 L Forearm', to: 'Bip01 L Hand', parent: 3, radius: 0.045, mass: 1.8, hinge: 'elbow' },
  { name: 'upperarm_r', bone: 'Bip01 R UpperArm', to: 'Bip01 R Forearm', parent: 1, radius: 0.05, mass: 2.5, swing: 1.3, twist: 0.8 },
  { name: 'forearm_r', bone: 'Bip01 R Forearm', to: 'Bip01 R Hand', parent: 5, radius: 0.045, mass: 1.8, hinge: 'elbow' },
  { name: 'thigh_l', bone: 'Bip01 L Thigh', to: 'Bip01 L Calf', parent: 0, radius: 0.075, mass: 9, swing: 1.0, twist: 0.4 },
  { name: 'calf_l', bone: 'Bip01 L Calf', to: 'Bip01 L Foot', parent: 7, radius: 0.055, mass: 4.5, hinge: 'knee' },
  { name: 'thigh_r', bone: 'Bip01 R Thigh', to: 'Bip01 R Calf', parent: 0, radius: 0.075, mass: 9, swing: 1.0, twist: 0.4 },
  { name: 'calf_r', bone: 'Bip01 R Calf', to: 'Bip01 R Foot', parent: 9, radius: 0.055, mass: 4.5, hinge: 'knee' },
] as const;

const MAX_BEND = 2.4; // rad, knees and elbows

interface Driven {
  node: TransformNode;
  /** bone world rotation relative to its body */
  rotOffset: Quaternion;
  /** bone origin relative to its body, in body space */
  posOffset: Vector3;
}

/**
 * A physically simulated body (Jolt ragdoll) built from the skeleton's current pose, so a fall
 * starts exactly where the animation left off and carries its momentum. While active it drives
 * the bones; afterwards `snapshot()` gives the pose to blend out of when standing up.
 */
export class BodyRagdoll {
  private ragdoll: Ragdoll | null = null;
  private driven: Driven[] = [];
  private restTime = 0;
  private readonly p = new Vector3();
  private readonly q = new Quaternion();

  constructor(
    private readonly bones: Map<string, TransformNode>,
    private readonly physics: PhysicsWorld,
  ) {}

  get active(): boolean {
    return this.ragdoll !== null;
  }

  /** Swap the animated body for a ragdoll moving at `velocity`, optionally shoved by `push` at the chest. */
  start(velocity: Vector3, forward: Vector3, push?: Vector3): void {
    if (this.ragdoll) return;
    const b = (n: string) => this.bones.get(n)!;
    for (const part of PARTS) refresh(b(part.bone));
    const world = (n: string) => b(n).getAbsolutePosition().clone();
    const up = Vector3.Up();
    const descs: RagdollPartDesc[] = PARTS.map((part) => {
      const from = world(part.bone);
      let to: Vector3;
      if (part.to === null) {
        const neck = world('Bip01 Neck');
        to = from.add(from.subtract(neck).normalize().scale(0.2));
      } else to = world(part.to);
      if (part.name.startsWith('forearm')) to = to.add(to.subtract(from).normalize().scale(0.08)); // include the hand
      const desc: RagdollPartDesc = { name: part.name, parent: part.parent, from, to, radius: part.radius, mass: part.mass };
      if ('hinge' in part) {
        const parent = PARTS[part.parent]!;
        const upper = to.subtract(from).normalize();
        const pFrom = world(parent.bone);
        const above = from.subtract(pFrom).normalize();
        const bend = Math.acos(Math.min(1, Math.max(-1, Vector3.Dot(above, upper))));
        // bend axis: the plane the limb already bends in, else the anatomical default
        let axis = Vector3.Cross(above, upper);
        if (bend < 0.15 || axis.lengthSquared() < 1e-6) {
          axis = part.hinge === 'knee' ? Vector3.Cross(up, forward) : Vector3.Cross(forward, up);
        }
        desc.joint = { kind: 'hinge', axis: axis.normalize(), min: -bend + 0.02, max: MAX_BEND - bend };
      } else if ('swing' in part) {
        desc.joint = { kind: 'cone', swing: part.swing, twist: part.twist };
      }
      return desc;
    });
    this.ragdoll = this.physics.createRagdoll(descs);
    this.ragdoll.setVelocity(velocity);
    if (push) this.ragdoll.impulse(1, push);
    this.driven = PARTS.map((part, i) => {
      const node = b(part.bone);
      this.ragdoll!.transform(i, this.p, this.q);
      const inv = Quaternion.Inverse(this.q);
      return {
        node,
        rotOffset: inv.multiply(node.absoluteRotationQuaternion),
        posOffset: node.getAbsolutePosition().subtract(this.p).applyRotationQuaternion(inv),
      };
    });
    this.restTime = 0;
  }

  /**
   * Muscle tone: motors pull the body towards the pose the animation currently shows
   * (read before `drive()` overwrites the bones). 0 = limp, 1 = full strength.
   */
  powered(strength: number): void {
    const r = this.ragdoll;
    if (!r || strength <= 0) {
      r?.drive([], 0);
      return;
    }
    const targets = this.driven.map((d) => {
      refresh(d.node);
      const rot = d.node.absoluteRotationQuaternion.multiply(Quaternion.Inverse(d.rotOffset));
      const pos = d.node.getAbsolutePosition().subtract(d.posOffset.applyRotationQuaternion(rot));
      return { pos, rot };
    });
    r.drive(targets, strength);
  }

  /** Pose the bones from the simulation. Call after the animation has posed the skeleton. */
  drive(): void {
    const r = this.ragdoll;
    if (!r) return;
    this.driven.forEach((d, i) => {
      r.transform(i, this.p, this.q);
      const worldRot = this.q.multiply(d.rotOffset);
      const parent = d.node.parent as TransformNode;
      refresh(parent);
      d.node.rotationQuaternion = Quaternion.Inverse(parent.absoluteRotationQuaternion).multiply(worldRot);
      if (i === 0) {
        const worldPos = this.p.add(d.posOffset.applyRotationQuaternion(this.q));
        const inv = Matrix.Invert(parent.getWorldMatrix());
        d.node.position = Vector3.TransformCoordinates(worldPos, inv);
      }
      d.node.computeWorldMatrix(true);
    });
  }

  /** True once the body has lain still for a moment (or `maxTime` has passed). */
  settled(dt: number, elapsed: number, maxTime = 6): boolean {
    if (!this.ragdoll) return true;
    this.restTime = this.ragdoll.maxSpeed() < 0.25 ? this.restTime + dt : 0;
    // people lie still for a moment before getting up
    return (this.restTime > 0.8 && elapsed > 1.8) || elapsed > maxTime;
  }

  /** Where the pelvis is and which way the head points (horizontal), for getting up. */
  layout(): { pelvis: Vector3; headward: Vector3 } {
    refresh(this.bones.get('Bip01 Head')!);
    const pelvis = this.bones.get('Bip01 Pelvis')!.getAbsolutePosition().clone();
    const head = this.bones.get('Bip01 Head')!.getAbsolutePosition();
    const headward = head.subtract(pelvis);
    headward.y = 0;
    return { pelvis, headward: headward.lengthSquared() > 1e-4 ? headward.normalize() : new Vector3(0, 0, 1) };
  }

  stop(): void {
    this.ragdoll?.dispose();
    this.ragdoll = null;
    this.driven = [];
  }
}

/** Local transforms of every bone, to blend from (e.g. lying on the ground) into an animation. */
export class PoseSnapshot {
  private readonly rot = new Map<TransformNode, Quaternion>();
  private readonly pos = new Map<TransformNode, Vector3>();

  constructor(nodes: Iterable<TransformNode>) {
    for (const n of nodes) {
      if (n.rotationQuaternion) this.rot.set(n, n.rotationQuaternion.clone());
      this.pos.set(n, n.position.clone());
    }
  }

  /** Re-express `node`'s captured local transform so its world transform is `world` under its (moved) parent. */
  rebase(node: TransformNode, world: Matrix): void {
    const parent = node.parent as TransformNode;
    refresh(parent);
    const local = world.multiply(Matrix.Invert(parent.getWorldMatrix()));
    const s = new Vector3(), r = new Quaternion(), t = new Vector3();
    local.decompose(s, r, t);
    this.rot.set(node, r);
    this.pos.set(node, t);
  }

  /** Blend the live (animated) pose towards this snapshot by `w` (1 = all snapshot). */
  apply(w: number, translated: Set<TransformNode>): void {
    if (w <= 0) return;
    for (const [n, q] of this.rot) {
      if (!n.rotationQuaternion) continue;
      Quaternion.SlerpToRef(n.rotationQuaternion, q, w, n.rotationQuaternion);
    }
    for (const n of translated) {
      const p = this.pos.get(n);
      if (p) Vector3.LerpToRef(n.position, p, w, n.position);
    }
  }
}
