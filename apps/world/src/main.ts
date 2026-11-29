import { Engine } from '@babylonjs/core/Engines/engine';
import { Scene } from '@babylonjs/core/scene';
import { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import { CascadedShadowGenerator } from '@babylonjs/core/Lights/Shadows/cascadedShadowGenerator';
import '@babylonjs/core/Lights/Shadows/shadowGeneratorSceneComponent';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Color4 } from '@babylonjs/core/Maths/math.color';
import { CubeTexture } from '@babylonjs/core/Materials/Textures/cubeTexture';
import { Texture } from '@babylonjs/core/Materials/Textures/texture';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { CreateGround } from '@babylonjs/core/Meshes/Builders/groundBuilder';
import { PointerEventTypes } from '@babylonjs/core/Events/pointerEvents';
import { DefaultRenderingPipeline } from '@babylonjs/core/PostProcesses/RenderPipeline/Pipelines/defaultRenderingPipeline';
import { ImageProcessingConfiguration } from '@babylonjs/core/Materials/imageProcessingConfiguration';
import '@babylonjs/core/Helpers/sceneHelpers';
import '@babylonjs/core/Culling/ray'; // enables scene.pick
import '@babylonjs/core/Materials/Textures/Loaders/envTextureLoader';
import { createPhysics } from '@world/physics';
import { Human, KeyboardController, WanderBrain, loadHumanTemplate, type Controller, type HumanControl } from '@world/humans';
import { spawnItems } from '@world/items';
import { HUMANS, ITEMS } from './config/scene';
import './styles.css';

const BASE = import.meta.env.BASE_URL;

async function main(): Promise<void> {
  const canvas = document.getElementById('world') as HTMLCanvasElement;
  const engine = new Engine(canvas, true, { stencil: true }, true);
  const scene = new Scene(engine);
  scene.useRightHandedSystem = true; // matches glTF and Jolt
  scene.clearColor = new Color4(0.75, 0.82, 0.9, 1);

  const env = CubeTexture.CreateFromPrefilteredData(`${BASE}env/environment.env`, scene);
  scene.environmentTexture = env;
  scene.environmentIntensity = 0.9;
  scene.createDefaultSkybox(env, true, 400, 0.35);

  const sun = new DirectionalLight('sun', new Vector3(-0.5, -1, -0.35).normalize(), scene);
  sun.intensity = 3;
  const shadows = new CascadedShadowGenerator(2048, sun);
  shadows.usePercentageCloserFiltering = true;
  shadows.stabilizeCascades = true;
  shadows.lambda = 0.9;
  shadows.shadowMaxZ = 60;
  shadows.autoCalcDepthBounds = true;

  const camera = new ArcRotateCamera('cam', -Math.PI / 2, 1.2, 7, new Vector3(0, 1.2, 0), scene);
  camera.lowerRadiusLimit = 2;
  camera.upperRadiusLimit = 30;
  camera.upperBetaLimit = 1.52;
  camera.wheelDeltaPercentage = 0.02;
  camera.minZ = 0.05;
  camera.attachControl(canvas, true);

  const pipeline = new DefaultRenderingPipeline('post', true, scene, [camera]);
  pipeline.samples = 4;
  pipeline.fxaaEnabled = true;
  pipeline.imageProcessing.toneMappingEnabled = true;
  pipeline.imageProcessing.toneMappingType = ImageProcessingConfiguration.TONEMAPPING_ACES;
  pipeline.imageProcessing.exposure = 1.1;

  const physics = await createPhysics();

  const ground = CreateGround('ground', { width: 200, height: 200 }, scene);
  ground.receiveShadows = true;
  ground.isPickable = true;
  const gm = new PBRMaterial('ground', scene);
  const tex = (n: string) => {
    const t = new Texture(`${BASE}textures/grass_${n}.jpg`, scene);
    t.uScale = t.vScale = 80;
    return t;
  };
  gm.albedoTexture = tex('Color');
  gm.bumpTexture = tex('NormalGL');
  gm.metallicTexture = tex('Roughness');
  gm.useRoughnessFromMetallicTextureGreen = true;
  gm.useRoughnessFromMetallicTextureAlpha = false;
  gm.metallic = 0;
  gm.roughness = 1;
  ground.material = gm;
  // ground collider: a slab whose top face is y = 0
  const slab = new TransformNode('ground-body', scene);
  slab.position.y = -0.5;
  physics.addBody(slab, { kind: 'box', size: [200, 1, 200] }, { motion: 'static' });

  spawnItems({ scene, physics, shadows }, ITEMS);

  const template = await loadHumanTemplate(scene, `${BASE}models/Male_Adult_01.glb`, `${BASE}models/anims`);
  const humans = HUMANS.map((h) => {
    const human = new Human(template, physics, h.name, new Vector3(h.at[0], 0, h.at[1]), ((h.heading ?? 0) * Math.PI) / 180);
    human.meshes.forEach((m) => shadows.addShadowCaster(m));
    return human;
  });

  // Each human has exactly one controller: the player's keyboard or an AI brain.
  const controllers = new Map<Human, Controller>();
  const brain = (h: Human) => new WanderBrain(h, new Vector3(0, 0, 0), 8);
  humans.forEach((h) => controllers.set(h, brain(h)));

  let selected: Human | null = null;
  const hud = document.getElementById('hud')!;
  const select = (h: Human | null) => {
    if (selected) {
      controllers.get(selected)?.dispose();
      controllers.set(selected, brain(selected));
    }
    selected = h;
    if (h) {
      controllers.get(h)?.dispose();
      // camera yaw: ArcRotate alpha=-PI/2 looks down +Z in a right-handed scene
      controllers.set(h, new KeyboardController(h, () => Math.atan2(-Math.cos(camera.alpha), -Math.sin(camera.alpha))));
    }
    hud.querySelector('.who')!.textContent = h ? `Controlling ${h.name}` : 'Click a person to take control';
  };

  scene.onPointerObservable.add((info) => {
    if (info.type !== PointerEventTypes.POINTERTAP || info.event.button !== 0) return;
    const pick = scene.pick(scene.pointerX, scene.pointerY);
    const id = pick.pickedMesh?.metadata?.humanId as string | undefined;
    const h = id ? humans.find((x) => x.id === id) : undefined;
    if (h) select(h === selected ? null : h);
    else if (selected && pick.pickedMesh === ground && pick.pickedPoint) void selected.goTo(pick.pickedPoint, (info.event as PointerEvent).shiftKey);
  });
  window.addEventListener('keydown', (e) => {
    if (e.code === 'Escape') select(null);
  });

  // social gaze: people glance at whoever is nearby and in front of them
  let gazeTimer = 0;
  const updateGaze = () => {
    for (const h of humans) {
      let best: Human | null = null;
      let bestD = 6;
      for (const o of humans) {
        if (o === h) continue;
        const d = Vector3.Distance(h.position, o.position);
        const yaw = Math.atan2(o.position.x - h.position.x, o.position.z - h.position.z) - h.heading;
        if (d < bestD && Math.cos(yaw) > -0.2) [best, bestD] = [o, d];
      }
      h.lookAt(best ? best.position.add(new Vector3(0, 1.62, 0)) : null);
    }
  };

  scene.onBeforeRenderObservable.add(() => {
    const dt = Math.min(engine.getDeltaTime() / 1000, 0.1);
    if ((gazeTimer -= dt) <= 0) {
      gazeTimer = 0.4;
      updateGaze();
    }
    for (const c of controllers.values()) c.update(dt);
    for (const h of humans) h.update(dt);
    physics.step(dt);
    for (const h of humans) h.sync(dt);
    if (selected) {
      const t = selected.position;
      camera.target.x += (t.x - camera.target.x) * Math.min(1, dt * 6);
      camera.target.z += (t.z - camera.target.z) * Math.min(1, dt * 6);
      camera.target.y += (t.y + 1.2 - camera.target.y) * Math.min(1, dt * 6);
    }
  });

  // Public control API: drive any human from devtools, tests or an AI agent.
  const api: Record<string, HumanControl> = Object.fromEntries(humans.map((h) => [h.name, h]));
  Object.assign(window, { world: { humans: api, select: (name: string | null) => select(name ? (humans.find((h) => h.name === name) ?? null) : null), scene, physics } });

  select(null);
  hud.classList.add('ready');
  engine.runRenderLoop(() => scene.render());
  window.addEventListener('resize', () => engine.resize());
}

main().catch((e) => {
  console.error(e);
  document.getElementById('hud')!.textContent = `Failed to start: ${String(e)}`;
});
