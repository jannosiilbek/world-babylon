import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { createPhysics } from './index';

describe('PhysicsWorld', () => {
  it('drops a crate onto the ground and walks a character forward', async () => {
    const scene = new Scene(new NullEngine());
    const physics = await createPhysics();
    const ground = new TransformNode('ground', scene);
    ground.position.y = -0.5;
    physics.addBody(ground, { kind: 'box', size: [50, 1, 50] }, { motion: 'static' });

    const crate = new TransformNode('crate', scene);
    crate.position.set(5, 3, 0);
    physics.addBody(crate, { kind: 'box', size: [1, 1, 1] }, { motion: 'dynamic', mass: 10 });

    const c = physics.createCharacter({ radius: 0.25, height: 1.8, position: new Vector3(0, 0, 0) });
    for (let i = 0; i < 120; i++) physics.step(1 / 60);
    expect(crate.position.y).toBeCloseTo(0.5, 1);
    expect(c.onGround).toBe(true);

    c.desiredVelocity.set(0, 0, 1.5);
    for (let i = 0; i < 120; i++) physics.step(1 / 60);
    expect(c.position.z).toBeGreaterThan(2.5);
    expect(c.position.y).toBeCloseTo(0, 1);
  });
});
