import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { HumanControl } from './human';

/** Something that drives a HumanControl. Player input and AI brains are both controllers. */
export interface Controller {
  update(dt: number): void;
  dispose(): void;
}

/** WASD/arrows relative to the camera, Shift runs, Space jumps, E waves. */
export class KeyboardController implements Controller {
  private readonly keys = new Set<string>();
  private moving = false;
  private readonly down = (e: KeyboardEvent) => {
    if (e.code === 'Space') this.human.jump();
    else if (e.code === 'KeyE') this.human.gesture('wave');
    else if (e.code === 'KeyF') {
      // trip forward
      const h = this.human.heading;
      this.human.fall(new Vector3(Math.sin(h) * 60, 0, Math.cos(h) * 60));
    }
    this.keys.add(e.code);
  };
  private readonly up = (e: KeyboardEvent) => this.keys.delete(e.code);
  private readonly blur = () => this.keys.clear();

  constructor(
    private readonly human: HumanControl,
    /** Camera yaw around Y; forward is (sin yaw, 0, cos yaw). */
    private readonly cameraYaw: () => number,
  ) {
    window.addEventListener('keydown', this.down);
    window.addEventListener('keyup', this.up);
    window.addEventListener('blur', this.blur);
  }

  update(): void {
    const k = this.keys;
    const f = (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0) - (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0);
    const r = (k.has('KeyD') || k.has('ArrowRight') ? 1 : 0) - (k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0);
    if (!f && !r) {
      if (this.moving) this.human.stop();
      this.moving = false;
      return;
    }
    const yaw = this.cameraYaw();
    const fwd = new Vector3(Math.sin(yaw), 0, Math.cos(yaw));
    const right = new Vector3(fwd.z, 0, -fwd.x);
    this.human.move(fwd.scale(f).add(right.scale(r)), k.has('ShiftLeft') || k.has('ShiftRight'));
    this.moving = true;
  }

  dispose(): void {
    window.removeEventListener('keydown', this.down);
    window.removeEventListener('keyup', this.up);
    window.removeEventListener('blur', this.blur);
    this.human.stop();
  }
}

/** Simple AI: stroll to random points inside a radius, pause, sometimes wave. */
export class WanderBrain implements Controller {
  private pause = Math.random() * 3;
  private busy = false;
  private disposed = false;

  constructor(
    private readonly human: HumanControl,
    private readonly center: Vector3,
    private readonly radius: number,
    private readonly random: () => number = Math.random,
  ) {}

  update(dt: number): void {
    if (this.busy || this.disposed) return;
    this.pause -= dt;
    if (this.pause > 0) return;
    const a = this.random() * Math.PI * 2;
    const d = Math.sqrt(this.random()) * this.radius;
    const target = this.center.add(new Vector3(Math.sin(a) * d, 0, Math.cos(a) * d));
    this.busy = true;
    void this.human.goTo(target, this.random() < 0.15).then((arrived) => {
      this.busy = false;
      this.pause = 1.5 + this.random() * 4;
      if (arrived && !this.disposed && this.random() < 0.25) this.human.gesture('wave');
    });
  }

  dispose(): void {
    this.disposed = true;
    this.human.stop();
  }
}
