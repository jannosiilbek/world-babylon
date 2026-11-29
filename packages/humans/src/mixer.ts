import type { AnimationGroup } from '@babylonjs/core/Animations/animationGroup';
import type { Clip, ClipName } from './clips';

interface Track {
  clip: Clip;
  group: AnimationGroup;
  weight: number;
  target: number;
  /** weight change per second while fading */
  rate: number;
  /** driven by goToFrame instead of the clock (gait loops) */
  manual: boolean;
}

/**
 * Weighted clip mixer over one human's retargeted animation groups.
 * Weights fade linearly towards their targets and are renormalised to sum to 1,
 * so the pose never falls back to the bind pose mid-blend.
 */
export class Mixer {
  private readonly tracks = new Map<ClipName, Track>();
  private readonly fps: number;

  constructor(groups: Map<ClipName, { clip: Clip; group: AnimationGroup }>) {
    for (const [name, { clip, group }] of groups) {
      this.tracks.set(name, { clip, group, weight: 0, target: 0, rate: 1, manual: false });
      group.weight = 0;
    }
    const any = [...groups.values()][0]!;
    this.fps = any.group.targetedAnimations[0]?.animation.framePerSecond ?? 60;
  }

  clip(name: ClipName): Clip {
    return this.tracks.get(name)!.clip;
  }

  /** Start (or restart) a clip from `time` seconds on its own clock. */
  play(name: ClipName, opts: { loop?: boolean; time?: number; speed?: number } = {}): void {
    const tr = this.tracks.get(name)!;
    tr.manual = false;
    tr.group.stop();
    tr.group.start(opts.loop ?? tr.clip.loop, opts.speed ?? 1, 0, tr.clip.root.duration * this.fps || tr.group.to);
    if (opts.time) tr.group.goToFrame(opts.time * this.fps);
  }

  /** Hold a clip paused so its pose is set by `setPhase` (used for speed-matched gait). */
  manual(name: ClipName): void {
    const tr = this.tracks.get(name)!;
    if (tr.manual) return;
    tr.manual = true;
    tr.group.stop();
    tr.group.start(true, 1);
    tr.group.pause();
  }

  /** Pose a manual clip at normalised phase 0..1. */
  setPhase(name: ClipName, phase: number): void {
    const tr = this.tracks.get(name)!;
    const p = phase - Math.floor(phase);
    tr.group.goToFrame(p * tr.clip.root.duration * this.fps, true);
  }

  /** Current clip time in seconds (0 if not playing). */
  time(name: ClipName): number {
    const a = this.tracks.get(name)!.group.animatables[0];
    return a ? a.masterFrame / this.fps : 0;
  }

  isPlaying(name: ClipName): boolean {
    return this.tracks.get(name)!.group.isPlaying;
  }

  /** Fade the given clips to the given weights (others to 0) over `fade` seconds. */
  blendTo(targets: Partial<Record<ClipName, number>>, fade: number): void {
    for (const [name, tr] of this.tracks) {
      const target = targets[name] ?? 0;
      if (target !== tr.target || fade <= 0) {
        tr.target = target;
        tr.rate = fade > 0 ? Math.max(Math.abs(target - tr.weight), 0.001) / fade : Infinity;
      }
    }
  }

  /** Set target weights immediately for clips that are already fully faded in (gait blend). */
  setTargets(targets: Partial<Record<ClipName, number>>): void {
    for (const [name, w] of Object.entries(targets) as [ClipName, number][]) {
      const tr = this.tracks.get(name)!;
      tr.target = w;
      tr.rate = Math.max(tr.rate, 4);
    }
  }

  weight(name: ClipName): number {
    return this.tracks.get(name)!.weight;
  }

  update(dt: number): void {
    let sum = 0;
    for (const tr of this.tracks.values()) {
      const d = tr.target - tr.weight;
      tr.weight = tr.rate === Infinity ? tr.target : tr.weight + Math.sign(d) * Math.min(Math.abs(d), tr.rate * dt);
      sum += tr.weight;
    }
    for (const tr of this.tracks.values()) {
      const w = sum > 0 ? tr.weight / sum : 0;
      tr.group.weight = w;
      // stop groups that faded out so they cost nothing
      if (tr.weight <= 0 && tr.target <= 0 && tr.group.isStarted && !tr.manual) tr.group.stop();
    }
  }

  dispose(): void {
    for (const tr of this.tracks.values()) tr.group.dispose();
  }
}
