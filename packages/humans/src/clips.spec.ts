import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Animation } from '@babylonjs/core/Animations/animation';
import { AnimationGroup } from '@babylonjs/core/Animations/animationGroup';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { extractRootMotion, sampleRoot } from './clips';

/** A one-second clip whose Bip01 root walks 1.2 m forward (+Z) with a 2 cm side sway, optionally turning. */
function clip(turn = 0): { group: AnimationGroup; pos: Animation; rot: Animation } {
  const scene = new Scene(new NullEngine());
  const bip = new TransformNode('Bip01', scene);
  const pos = new Animation('p', 'position', 60, Animation.ANIMATIONTYPE_VECTOR3);
  const rot = new Animation('r', 'rotationQuaternion', 60, Animation.ANIMATIONTYPE_QUATERNION);
  const pk = [], rk = [];
  for (let f = 0; f <= 60; f++) {
    const t = f / 60;
    pk.push({ frame: f, value: new Vector3(0.02 * Math.sin(t * Math.PI * 2), 0.9, 1.2 * t) });
    // Bip01's local +X is the body's forward; at rest it points down +Z
    rk.push({ frame: f, value: Quaternion.RotationAxis(Vector3.Up(), turn * t).multiply(Quaternion.RotationAxis(Vector3.Up(), -Math.PI / 2)) });
  }
  pos.setKeys(pk);
  rot.setKeys(rk);
  const group = new AnimationGroup('g', scene);
  group.addTargetedAnimation(pos, bip);
  group.addTargetedAnimation(rot, bip);
  return { group, pos, rot };
}

describe('extractRootMotion', () => {
  it('loops: removes forward drift but keeps sway, and reports the captured speed', () => {
    const { group, pos } = clip();
    const r = extractRootMotion(group, true);
    expect(r.speed).toBeCloseTo(1.2, 3);
    const keys = pos.getKeys();
    const last = keys[keys.length - 1]!.value as Vector3;
    expect(last.z).toBeCloseTo(0, 5); // in place: no snap-back at the loop seam
    expect((keys[15]!.value as Vector3).x).toBeCloseTo(0.02, 3); // sway kept
    expect(sampleRoot(r, 0.5).z).toBeCloseTo(0.6, 3);
  });

  it('one-shots: hand all travel and turning to physics', () => {
    const { group, pos, rot } = clip(Math.PI / 2);
    const r = extractRootMotion(group, false);
    expect(r.turn).toBeCloseTo(Math.PI / 2, 2);
    for (const k of pos.getKeys()) expect((k.value as Vector3).z).toBeCloseTo(0, 5);
    const q0 = rot.getKeys()[0]!.value as Quaternion;
    const qN = rot.getKeys()[60]!.value as Quaternion;
    expect(Math.abs(Quaternion.Dot(q0, qN))).toBeCloseTo(1, 4); // yaw removed from the bone
  });
});
