# World (Babylon.js + Jolt)

A 3D world built from scratch with **Babylon.js 9**, **Jolt Physics** (WebAssembly) and **Nx**.
Live: https://jannosiilbek.github.io/world-babylon/

## Run

```sh
pnpm install
pnpm nx serve @world/app       # http://localhost:4200
pnpm nx run-many -t typecheck test build
```

Controls: click a person to take control · WASD move · Shift run · Space jump · E wave · F trip · run into people to knock them over · click the ground to walk there · Esc release.

## Layout

| Project | What it holds |
|---|---|
| `packages/physics` | Jolt init, fixed-step world, bodies synced to Babylon nodes, `CharacterVirtual` characters, raycasts |
| `packages/humans` | `Human` (implements `HumanControl`): motion matching over a mocap database (after [orangeduck/Motion-Matching](https://github.com/orangeduck/Motion-Matching), MIT) driving a Jolt capsule through critically damped springs; foot IK, look-at, lean, faces; powered Jolt ragdoll falls (motors reach for a bracing pose) and getting up; `KeyboardController`, `WanderBrain` AI |
| `packages/items` | World item registry: `registerItem({ type, create })` and `spawnItems(ctx, placements)` |
| `apps/world` | Scene, camera, picking, HUD, social gaze, knock-overs; lighting in `src/render/environment.ts`; layout and people in `src/config/scene.ts` |
| `tools/rocketbox` | Blender script that turns Rocketbox FBX into the GLBs in `apps/world/public/models` |

### Driving a human

Every human exposes the same `HumanControl` API, whether the player or an AI drives it:

```ts
const sam = world.humans.Sam;          // also on window.world in the browser
await sam.goTo(new Vector3(6, 0, 5));  // walks there (stairs and ramps included)
sam.move(new Vector3(1, 0, 0), true);  // run east until told otherwise
sam.jump(); sam.gesture('wave'); sam.lookAt(point); sam.fall(push); sam.stop();
```

### Adding a world item

One `registerItem({ type: 'bench', create(ctx, p) { ... } })` in `packages/items`, then one `{ type: 'bench', at: [x, y, z] }` entry in `apps/world/src/config/scene.ts`.

## Assets and credits

- People, facial blendshapes and motion-capture animations: [Microsoft Rocketbox](https://github.com/microsoft/Microsoft-Rocketbox) (MIT).
  Rebuild with `blender -b -P tools/rocketbox/export.py -- avatars <Name...>` and `-- clips male female` after downloading the sources into `tools/rocketbox/src` (see the script header).
- Sky and image-based lighting: [Poly Haven, Kloofendal 48d Partly Cloudy (Pure Sky)](https://polyhaven.com/a/kloofendal_48d_partly_cloudy_puresky) (CC0).
- Surfaces: ambientCG [Grass004](https://ambientcg.com/view?id=Grass004), [Concrete034](https://ambientcg.com/view?id=Concrete034), [Planks037A](https://ambientcg.com/view?id=Planks037A) (CC0).
- Agent skills: Babylon.js in `.claude/skills/babylonjs` ([Curiosity-Ai-BV/Babylonjs-Skill](https://github.com/Curiosity-Ai-BV/Babylonjs-Skill)), Jolt in `.claude/skills/jolt-physics` ([pinion05/jolt-physics-skill](https://github.com/pinion05/jolt-physics-skill), MIT); both community-made. Nx agent skills come from Nx.
