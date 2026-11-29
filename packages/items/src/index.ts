import type { Scene } from '@babylonjs/core/scene';
import type { ShadowGenerator } from '@babylonjs/core/Lights/Shadows/shadowGenerator';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial';
import { Texture } from '@babylonjs/core/Materials/Textures/texture';
import { CreateBox } from '@babylonjs/core/Meshes/Builders/boxBuilder';
import { CreateSphere } from '@babylonjs/core/Meshes/Builders/sphereBuilder';
import { CreateCylinder } from '@babylonjs/core/Meshes/Builders/cylinderBuilder';
import type { PhysicsWorld } from '@world/physics';

export interface ItemContext {
  scene: Scene;
  /** Base URL of the texture folder (`<name>_Color.jpg`, `_NormalGL.jpg`, `_Roughness.jpg`). */
  textures: string;
  physics: PhysicsWorld;
  shadows: ShadowGenerator;
}

/** One placed thing in the world. `at` is the item's base centre on the ground. */
export interface ItemPlacement {
  type: string;
  at: [number, number, number];
  /** Yaw in degrees. */
  yaw?: number;
  /** Item-specific options. */
  [option: string]: unknown;
}

/** Adding a new kind of world item = one ItemDefinition passed to `registerItem`. */
export interface ItemDefinition {
  type: string;
  create(ctx: ItemContext, p: ItemPlacement): void;
}

const registry = new Map<string, ItemDefinition>();

export function registerItem(def: ItemDefinition): void {
  registry.set(def.type, def);
}

export function spawnItems(ctx: ItemContext, placements: ItemPlacement[]): void {
  for (const p of placements) {
    const def = registry.get(p.type);
    if (!def) throw new Error(`Unknown world item type "${p.type}"`);
    def.create(ctx, p);
  }
}

const materials = new Map<string, PBRMaterial>();

/** Plain PBR colour, or a scanned surface (`concrete`, `wood`) tinted by `hex` and tiled `tiles` times. */
export function material(
  ctx: Pick<ItemContext, 'scene' | 'textures'>,
  hex: string,
  opts: { roughness?: number; metallic?: number; surface?: 'concrete' | 'wood'; tiles?: number } = {},
): PBRMaterial {
  const { roughness = 0.8, metallic = 0, surface, tiles = 1 } = opts;
  const key = `${hex}/${roughness}/${metallic}/${surface}/${tiles}`;
  let m = materials.get(key);
  if (!m || m.getScene() !== ctx.scene) {
    m = new PBRMaterial(key, ctx.scene);
    m.albedoColor = Color3.FromHexString(hex).toLinearSpace();
    m.roughness = roughness;
    m.metallic = metallic;
    m.enableSpecularAntiAliasing = true;
    if (surface) {
      const tex = (n: string) => {
        const t = new Texture(`${ctx.textures}${surface}_${n}.jpg`, ctx.scene);
        t.uScale = t.vScale = tiles;
        return t;
      };
      m.albedoTexture = tex('Color');
      m.bumpTexture = tex('NormalGL');
      m.metallicTexture = tex('Roughness');
      m.useRoughnessFromMetallicTextureGreen = true;
      m.useRoughnessFromMetallicTextureAlpha = false;
      m.useMetallnessFromMetallicTextureBlue = false;
      m.roughness = 1;
    }
    materials.set(key, m);
  }
  return m;
}

function place(mesh: Mesh, ctx: ItemContext, p: ItemPlacement, height: number): Mesh {
  mesh.position = new Vector3(p.at[0], p.at[1] + height / 2, p.at[2]);
  mesh.rotation.y = ((p.yaw ?? 0) * Math.PI) / 180;
  mesh.receiveShadows = true;
  ctx.shadows.addShadowCaster(mesh);
  return mesh;
}

const num = (v: unknown, d: number) => (typeof v === 'number' ? v : d);
const str = (v: unknown, d: string) => (typeof v === 'string' ? v : d);

registerItem({
  type: 'crate',
  create(ctx, p) {
    const s = num(p['size'], 0.6);
    const m = place(CreateBox('crate', { size: s }, ctx.scene), ctx, p, s);
    m.material = material(ctx, str(p['color'], '#ffffff'), { surface: 'wood' });
    ctx.physics.addBody(m, { kind: 'box', size: [s, s, s] }, { motion: 'dynamic', mass: 12 * s ** 3 * 4 });
  },
});

registerItem({
  type: 'ball',
  create(ctx, p) {
    const r = num(p['radius'], 0.25);
    const m = place(CreateSphere('ball', { diameter: r * 2, segments: 24 }, ctx.scene), ctx, p, r * 2);
    m.material = material(ctx, str(p['color'], '#d9412b'), { roughness: 0.45 });
    ctx.physics.addBody(m, { kind: 'sphere', radius: r }, { motion: 'dynamic', mass: 0.5, restitution: 0.6 });
  },
});

registerItem({
  type: 'block',
  create(ctx, p) {
    const [w, h, d] = (p['size'] as [number, number, number] | undefined) ?? [2, 1, 2];
    const m = place(CreateBox('block', { width: w, height: h, depth: d }, ctx.scene), ctx, p, h);
    m.material = material(ctx, str(p['color'], '#ffffff'), { surface: 'concrete', tiles: Math.max(1, Math.round(Math.max(w, d) / 2)) });
    ctx.physics.addBody(m, { kind: 'box', size: [w, h, d] }, { motion: 'static' });
  },
});

registerItem({
  type: 'ramp',
  create(ctx, p) {
    const [w, h, d] = (p['size'] as [number, number, number] | undefined) ?? [2, 1, 4];
    const len = Math.hypot(h, d);
    const t = 0.2;
    const m = CreateBox('ramp', { width: w, height: t, depth: len }, ctx.scene);
    place(m, ctx, p, 0);
    m.position.y = p.at[1] + h / 2;
    m.rotation.x = -Math.atan2(h, d);
    m.material = material(ctx, str(p['color'], '#d8d4cc'), { surface: 'concrete', tiles: 2 });
    ctx.physics.addBody(m, { kind: 'box', size: [w, t, len] }, { motion: 'static' });
  },
});

registerItem({
  type: 'stairs',
  create(ctx, p) {
    const steps = num(p['steps'], 6);
    const rise = num(p['rise'], 0.18);
    const run = num(p['run'], 0.32);
    const w = num(p['width'], 2);
    const yaw = ((p.yaw ?? 0) * Math.PI) / 180;
    for (let i = 0; i < steps; i++) {
      const h = rise * (i + 1);
      const off = new Vector3(0, 0, i * run + run / 2);
      const rot = new Vector3(off.z * Math.sin(yaw), 0, off.z * Math.cos(yaw));
      const m = place(
        CreateBox('step', { width: w, height: h, depth: run }, ctx.scene),
        ctx,
        { ...p, at: [p.at[0] + rot.x, p.at[1], p.at[2] + rot.z] },
        h,
      );
      m.material = material(ctx, str(p['color'], '#ffffff'), { surface: 'concrete' });
      ctx.physics.addBody(m, { kind: 'box', size: [w, h, run] }, { motion: 'static' });
    }
  },
});

registerItem({
  type: 'pillar',
  create(ctx, p) {
    const r = num(p['radius'], 0.3);
    const h = num(p['height'], 3);
    const m = place(CreateCylinder('pillar', { diameter: r * 2, height: h, tessellation: 32 }, ctx.scene), ctx, p, h);
    m.material = material(ctx, str(p['color'], '#ffffff'), { surface: 'concrete', tiles: 2 });
    ctx.physics.addBody(m, { kind: 'cylinder', radius: r, height: h }, { motion: 'static' });
  },
});
