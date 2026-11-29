# World (Babylon.js + Jolt)

A 3D world built from scratch with **Babylon.js 9**, **Jolt Physics** (WebAssembly) and **Nx**.
Live: https://jannosiilbek.github.io/world-babylon/

## Run

```sh
pnpm install
pnpm nx serve @world/app       # http://localhost:4200
pnpm nx run-many -t typecheck test build
```

Controls: click a person to take control · WASD move · Shift run · Space jump · E wave · click the ground to walk there · Esc release.

## Layout

| Project | What it holds |
|---|---|
| `packages/physics` | Jolt init, fixed-step world, bodies synced to Babylon nodes, `CharacterVirtual` characters, raycasts |
| `packages/humans` | `Human` (implements `HumanControl`), mocap clip retargeting and blending, `KeyboardController`, `WanderBrain` AI |
| `packages/items` | World item registry: `registerItem({ type, create })` and `spawnItems(ctx, placements)` |
| `apps/world` | Scene, lighting, camera, picking, HUD; layout in `src/config/scene.ts` |
| `tools/rocketbox` | Blender script that turns Rocketbox FBX into the GLBs in `apps/world/public/models` |

### Driving a human

Every human exposes the same `HumanControl` API, whether the player or an AI drives it:

```ts
const sam = world.humans.Sam;          // also on window.world in the browser
await sam.goTo(new Vector3(6, 0, 5));  // walks there (stairs and ramps included)
sam.move(new Vector3(1, 0, 0), true);  // run east until told otherwise
sam.jump(); sam.gesture('wave'); sam.stop();
```

### Adding a world item

One `registerItem({ type: 'bench', create(ctx, p) { ... } })` in `packages/items`, then one `{ type: 'bench', at: [x, y, z] }` entry in `apps/world/src/config/scene.ts`.

## Assets and credits

- Human model and motion-capture animations: [Microsoft Rocketbox](https://github.com/microsoft/Microsoft-Rocketbox) (MIT).
  Rebuild with `blender -b -P tools/rocketbox/export.py -- Male_Adult_01` after downloading the sources into `tools/rocketbox/src` (see the script).
- Grass texture: [ambientCG Grass004](https://ambientcg.com/view?id=Grass004) (CC0).
- Environment lighting: Babylon.js `environmentSpecular.env` (Apache-2.0).
- Babylon.js agent skill in `.claude/skills/babylonjs`: [Curiosity-Ai-BV/Babylonjs-Skill](https://github.com/Curiosity-Ai-BV/Babylonjs-Skill) (community). Nx agent skills come from Nx.
