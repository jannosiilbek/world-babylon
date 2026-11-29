import type { Node } from '@babylonjs/core/node';
import type { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { Clip, ClipName, ClipSet } from './clips';
import { refresh } from './procedural';

/**
 * Motion matching, after Daniel Holden's reference implementation
 * (github.com/orangeduck/Motion-Matching, MIT) and Clavet's GDC 2016 talk:
 * every few frames, find the frame in the whole mocap database whose feet, hips and
 * future root trajectory best match where the character is and where the player wants it to go,
 * and continue playing from there. No hand-written start/stop/turn logic.
 */

/** Clips that make up the locomotion database. */
export const DB_CLIPS: ClipName[] = [
  'idle', 'walk', 'run',
  'walk_start', 'walk_stop', 'run_start', 'run_stop',
  'turn_left_90', 'turn_right_90', 'turn_left_180', 'turn_right_180',
];

const FPS = 30; // database sampling rate
const TRAJ = [10, 20, 30]; // trajectory samples ahead, in frames (0.33, 0.67, 1.0 s)
export const TRAJ_TIMES = TRAJ.map((f) => f / FPS);
const IGNORE_END = 10; // don't jump into the last 0.33 s of a one-shot

/** Feature layout: [lfoot pos 3][rfoot pos 3][lfoot vel 3][rfoot vel 3][hip vel 3][traj pos 6][traj dir 6] */
const GROUPS: { size: number; weight: number }[] = [
  { size: 3, weight: 0.75 },
  { size: 3, weight: 0.75 },
  { size: 3, weight: 1 },
  { size: 3, weight: 1 },
  { size: 3, weight: 1 },
  { size: 6, weight: 1 },
  { size: 6, weight: 1.5 },
];
const NF = GROUPS.reduce((n, g) => n + g.size, 0);
export const TRAJ_OFFSET = 15;

export interface DbFrame {
  clip: ClipName;
  time: number;
}

export class MotionDatabase {
  readonly frames: DbFrame[] = [];
  /** normalized features, NF per frame */
  features: Float32Array = new Float32Array(0);
  readonly offset = new Float32Array(NF);
  readonly scale = new Float32Array(NF);
  /** last searchable frame index (exclusive) per clip range */
  private readonly ranges: { start: number; stop: number; clip: ClipName }[] = [];

  static build(clips: ClipSet): MotionDatabase {
    const db = new MotionDatabase();
    const raw: number[] = [];
    for (const name of DB_CLIPS) {
      const clip = clips[name];
      const n = Math.max(1, Math.floor(clip.root.duration * FPS));
      const start = db.frames.length;
      const samples = sampleClip(clip, n + 1);
      for (let i = 0; i < n; i++) {
        db.frames.push({ clip: name, time: i / FPS });
        raw.push(...frameFeatures(clip, samples, i));
      }
      db.ranges.push({ start, stop: clip.loop ? start + n : Math.max(start + 1, start + n - IGNORE_END), clip: name });
    }
    db.features = new Float32Array(raw);
    db.normalize();
    return db;
  }

  get count(): number {
    return this.frames.length;
  }

  /** Normalized feature row of frame `i`. */
  row(i: number): Float32Array {
    return this.features.subarray(i * NF, (i + 1) * NF);
  }

  /** Denormalize a row into raw feature units (for building a query from the current frame). */
  denormalize(row: Float32Array, out: Float32Array): void {
    for (let j = 0; j < NF; j++) out[j] = row[j]! * this.scale[j]! + this.offset[j]!;
  }

  normalizeQuery(q: Float32Array, out: Float32Array): void {
    for (let j = 0; j < NF; j++) out[j] = (q[j]! - this.offset[j]!) / this.scale[j]!;
  }

  /**
   * Brute-force nearest neighbour (the database is a few thousand frames). Frames within
   * `ignoreAround` of the current one in the same clip are skipped so playback can't stall.
   */
  search(queryNorm: Float32Array, current: number, ignoreAround = 10): { index: number; cost: number } {
    let best = -1, bestCost = Infinity;
    if (current >= 0) {
      bestCost = this.cost(queryNorm, current, Infinity);
      best = current;
    }
    const curClip = current >= 0 ? this.frames[current]!.clip : null;
    for (const r of this.ranges) {
      for (let i = r.start; i < r.stop; i++) {
        if (r.clip === curClip && Math.abs(i - current) < ignoreAround) continue;
        const c = this.cost(queryNorm, i, bestCost);
        if (c < bestCost) [best, bestCost] = [i, c];
      }
    }
    return { index: best, cost: bestCost };
  }

  private cost(q: Float32Array, i: number, limit: number): number {
    const base = i * NF;
    let c = 0;
    for (let j = 0; j < NF; j++) {
      const d = q[j]! - this.features[base + j]!;
      c += d * d;
      if (c >= limit) break;
    }
    return c;
  }

  private normalize(): void {
    const n = this.count;
    let o = 0;
    for (const g of GROUPS) {
      let stdSum = 0;
      for (let j = o; j < o + g.size; j++) {
        let mean = 0;
        for (let i = 0; i < n; i++) mean += this.features[i * NF + j]!;
        mean /= n;
        let v = 0;
        for (let i = 0; i < n; i++) v += (this.features[i * NF + j]! - mean) ** 2;
        this.offset[j] = mean;
        stdSum += Math.sqrt(v / n);
      }
      // one scale per feature group, as in the reference, so its axes keep their relative size
      const s = Math.max(stdSum / g.size, 1e-4) / g.weight;
      for (let j = o; j < o + g.size; j++) this.scale[j] = s;
      o += g.size;
    }
    for (let i = 0; i < n; i++) for (let j = 0; j < NF; j++) this.features[i * NF + j] = (this.features[i * NF + j]! - this.offset[j]!) / this.scale[j]!;
  }
}

interface PoseSample {
  lfoot: Vector3;
  rfoot: Vector3;
  hips: Vector3;
}

/** Poses of the clip's own (in-place) skeleton at `count` frames, positions in the clip's root frame. */
function sampleClip(clip: Clip, count: number): PoseSample[] {
  const g = clip.group;
  const find = (name: string) => g.targetedAnimations.map((t) => t.target as Node).find((n) => n.name === name) as TransformNode;
  const lf = find('Bip01 L Foot'), rf = find('Bip01 R Foot'), hp = find('Bip01 Pelvis');
  const out: PoseSample[] = [];
  g.start(clip.loop, 1);
  g.pause();
  const fps = g.targetedAnimations[0]?.animation.framePerSecond ?? 60;
  for (let i = 0; i < count; i++) {
    const t = Math.min(i / FPS, clip.root.duration);
    g.goToFrame(t * fps);
    for (const n of [lf, rf, hp]) refresh(n);
    out.push({ lfoot: lf.getAbsolutePosition().clone(), rfoot: rf.getAbsolutePosition().clone(), hips: hp.getAbsolutePosition().clone() });
  }
  g.stop();
  return out;
}

/** Root position (clip space) and yaw at time t: loops travel linearly forever, one-shots clamp. */
export function rootAt(clip: Clip, t: number): { x: number; z: number; yaw: number } {
  const r = clip.root;
  if (clip.loop) {
    const k = r.duration > 0 ? t / r.duration : 0;
    const n = r.t.length - 1;
    return { x: r.x[n]! * k, z: r.z[n]! * k, yaw: 0 };
  }
  const tt = Math.min(Math.max(t, 0), r.duration);
  let i = 1;
  while (i < r.t.length - 1 && r.t[i]! < tt) i++;
  const a = r.t[i - 1]!, b = r.t[i]!;
  const k = b > a ? (tt - a) / (b - a) : 0;
  const lerp = (arr: Float32Array) => arr[i - 1]! + (arr[i]! - arr[i - 1]!) * k;
  return { x: lerp(r.x), z: lerp(r.z), yaw: lerp(r.yaw) };
}

/** Rotate a clip-space vector into the root frame of yaw `a` (forward = +Z). */
function toRoot(x: number, z: number, a: number): [number, number] {
  const c = Math.cos(a), s = Math.sin(a);
  return [x * c - z * s, x * s + z * c];
}

function frameFeatures(clip: Clip, s: PoseSample[], i: number): number[] {
  const h = 1 / FPS;
  const t = i / FPS;
  const r0 = rootAt(clip, t), r1 = rootAt(clip, t + h);
  const [vx, vz] = toRoot((r1.x - r0.x) / h, (r1.z - r0.z) / h, r0.yaw);
  const w = (r1.yaw - r0.yaw) / h;
  const vel = (a: Vector3, b: Vector3) => {
    // in-place motion + root travel + root turning (omega around Y)
    return [(b.x - a.x) / h + vx + w * a.z, (b.y - a.y) / h, (b.z - a.z) / h + vz - w * a.x];
  };
  const p = s[i]!, q = s[i + 1]!;
  const f: number[] = [
    p.lfoot.x, p.lfoot.y, p.lfoot.z,
    p.rfoot.x, p.rfoot.y, p.rfoot.z,
    ...vel(p.lfoot, q.lfoot),
    ...vel(p.rfoot, q.rfoot),
    ...vel(p.hips, q.hips),
  ];
  for (const k of TRAJ) {
    const rk = rootAt(clip, t + k / FPS);
    f.push(...toRoot(rk.x - r0.x, rk.z - r0.z, r0.yaw));
  }
  for (const k of TRAJ) {
    const a = rootAt(clip, t + k / FPS).yaw - r0.yaw;
    f.push(Math.sin(a), Math.cos(a));
  }
  return f;
}

export const FEATURE_COUNT = NF;

// ---- springs (closed form, from the same reference) ----------------------------------------

const LN2 = 0.69314718056;
const damping = (halflife: number) => (4 * LN2) / (halflife + 1e-5);

/** Critically damped spring on velocity: position, velocity and acceleration chase `vGoal`. */
export function springVelocity(x: number, v: number, a: number, vGoal: number, halflife: number, dt: number): [number, number, number] {
  const y = damping(halflife) / 2;
  const j0 = v - vGoal;
  const j1 = a + j0 * y;
  const e = Math.exp(-y * dt);
  return [
    e * (-j1 / (y * y) + (-j0 - j1 * dt) / y) + j1 / (y * y) + j0 / y + vGoal * dt + x,
    e * (j0 + j1 * dt) + vGoal,
    e * (a - j1 * y * dt),
  ];
}

/** Critically damped spring on an angle towards `goal` (radians, shortest way round). */
export function springAngle(x: number, v: number, goal: number, halflife: number, dt: number): [number, number] {
  const y = damping(halflife) / 2;
  const j0 = Math.atan2(Math.sin(x - goal), Math.cos(x - goal));
  const j1 = v + j0 * y;
  const e = Math.exp(-y * dt);
  return [e * (j0 + j1 * dt) + goal, e * (v - j1 * y * dt)];
}

/** Build (once per clip set) the database. */
const cache = new WeakMap<ClipSet, MotionDatabase>();
export function databaseFor(clips: ClipSet): MotionDatabase {
  let db = cache.get(clips);
  if (!db) {
    db = MotionDatabase.build(clips);
    cache.set(clips, db);
  }
  return db;
}
