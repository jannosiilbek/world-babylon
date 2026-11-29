import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh';
import type { MorphTarget } from '@babylonjs/core/Morph/morphTarget';
import '@babylonjs/core/Morph/morphTargetManager';
import { refresh, rotateWorld } from './procedural';

/** Facial blendshapes kept by tools/rocketbox/export.py. */
type FaceKey = 'blinkL' | 'blinkR' | 'squintL' | 'squintR' | 'browUp' | 'jawOpen' | 'smileL' | 'smileR';

export interface FaceMood {
  /** 0..1 smile (talking to someone, waving). */
  smile: number;
  /** 0..1 effort: squint and an open, breathing mouth (running). */
  effort: number;
}

/**
 * The small things a face does on its own: blinking every few seconds (sometimes twice),
 * quick eye saccades, a smile when greeting, and effort while running.
 */
export class Face {
  private readonly targets = new Map<FaceKey, MorphTarget[]>();
  private readonly eyes: TransformNode[];
  private blinkIn = 1 + Math.random() * 3;
  private blinkT = -1;
  private doubleBlink = false;
  private saccadeIn = 0.5;
  private saccade = { yaw: 0, pitch: 0 };
  private eyeYaw = 0;
  private eyePitch = 0;
  private smile = 0;
  private effort = 0;
  mood: FaceMood = { smile: 0, effort: 0 };

  constructor(
    meshes: AbstractMesh[],
    bones: Map<string, TransformNode>,
    private readonly heading: () => number,
  ) {
    for (const m of meshes) {
      const mgr = m.morphTargetManager;
      if (!mgr) continue;
      for (let i = 0; i < mgr.numTargets; i++) {
        const t = mgr.getTarget(i);
        const list = this.targets.get(t.name as FaceKey) ?? [];
        list.push(t);
        this.targets.set(t.name as FaceKey, list);
      }
    }
    this.eyes = ['Bip01 LEye', 'Bip01 REye'].map((n) => bones.get(n)).filter((b): b is TransformNode => !!b);
  }

  get hasFace(): boolean {
    return this.targets.size > 0;
  }

  update(dt: number): void {
    if (!this.hasFace) return;
    // blink: ~100 ms close, ~150 ms open, every 2-6 s, sometimes a double blink
    let blink = 0;
    if (this.blinkT < 0) {
      this.blinkIn -= dt;
      if (this.blinkIn <= 0) this.blinkT = 0;
    }
    if (this.blinkT >= 0) {
      this.blinkT += dt;
      const t = this.blinkT;
      blink = t < 0.1 ? t / 0.1 : t < 0.25 ? 1 - (t - 0.1) / 0.15 : 0;
      if (t >= 0.25) {
        this.blinkT = -1;
        this.doubleBlink = !this.doubleBlink && Math.random() < 0.15;
        this.blinkIn = this.doubleBlink ? 0.12 : 2 + Math.random() * 4;
      }
    }
    const k = Math.min(1, dt * 3);
    this.smile += (this.mood.smile - this.smile) * k;
    this.effort += (this.mood.effort - this.effort) * k;
    this.set('blinkL', Math.max(blink, this.effort * 0.15));
    this.set('blinkR', Math.max(blink, this.effort * 0.15));
    this.set('squintL', this.effort * 0.4 + this.smile * 0.3);
    this.set('squintR', this.effort * 0.4 + this.smile * 0.3);
    this.set('smileL', this.smile * 0.7);
    this.set('smileR', this.smile * 0.7);
    this.set('jawOpen', this.effort * 0.25);
    this.set('browUp', this.smile * 0.2);
    this.updateEyes(dt);
  }

  /** Tiny, quick eye jumps every 0.4-2.5 s, the way eyes never hold perfectly still. */
  private updateEyes(dt: number): void {
    if (!this.eyes.length) return;
    this.saccadeIn -= dt;
    if (this.saccadeIn <= 0) {
      this.saccadeIn = 0.4 + Math.random() * 2.1;
      this.saccade = { yaw: (Math.random() - 0.5) * 0.25, pitch: (Math.random() - 0.5) * 0.12 };
    }
    const k = Math.min(1, dt * 25); // saccades are fast
    this.eyeYaw += (this.saccade.yaw - this.eyeYaw) * k;
    this.eyePitch += (this.saccade.pitch - this.eyePitch) * k;
    const h = this.heading();
    const left = new Vector3(-Math.cos(h), 0, Math.sin(h));
    const q = Quaternion.RotationAxis(Vector3.Up(), this.eyeYaw).multiply(Quaternion.RotationAxis(left, this.eyePitch));
    for (const e of this.eyes) {
      refresh(e);
      rotateWorld(e, q);
    }
  }

  private set(key: FaceKey, v: number): void {
    for (const t of this.targets.get(key) ?? []) t.influence = Math.min(1, Math.max(0, v));
  }
}
