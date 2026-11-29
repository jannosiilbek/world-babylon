import type { Scene } from '@babylonjs/core/scene';
import type { Camera } from '@babylonjs/core/Cameras/camera';
import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import { CascadedShadowGenerator } from '@babylonjs/core/Lights/Shadows/cascadedShadowGenerator';
import '@babylonjs/core/Lights/Shadows/shadowGeneratorSceneComponent';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { HDRCubeTexture } from '@babylonjs/core/Materials/Textures/hdrCubeTexture';
import { EquiRectangularCubeTexture } from '@babylonjs/core/Materials/Textures/equiRectangularCubeTexture';
import { Texture } from '@babylonjs/core/Materials/Textures/texture';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial';
import { CreateBox } from '@babylonjs/core/Meshes/Builders/boxBuilder';
import { CreateGround } from '@babylonjs/core/Meshes/Builders/groundBuilder';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { CreateCylinder } from '@babylonjs/core/Meshes/Builders/cylinderBuilder';
import { VertexBuffer } from '@babylonjs/core/Buffers/buffer';
import { DefaultRenderingPipeline } from '@babylonjs/core/PostProcesses/RenderPipeline/Pipelines/defaultRenderingPipeline';
import { SSAO2RenderingPipeline } from '@babylonjs/core/PostProcesses/RenderPipeline/Pipelines/ssao2RenderingPipeline';
import '@babylonjs/core/PostProcesses/RenderPipeline/postProcessRenderPipelineManagerSceneComponent';
import '@babylonjs/core/Rendering/prePassRendererSceneComponent';
import '@babylonjs/core/Rendering/subSurfaceSceneComponent';
import '@babylonjs/core/Rendering/geometryBufferRendererSceneComponent';
import { ImageProcessingConfiguration } from '@babylonjs/core/Materials/imageProcessingConfiguration';
import { Scene as SceneClass } from '@babylonjs/core/scene';

/**
 * Photographic outdoor lighting: a real captured sky (Poly Haven, CC0) lights the scene through
 * image-based lighting and is also the visible background; the sun light is placed where the
 * sun is in that photo so shadows agree with the sky. Ambient occlusion grounds objects,
 * soft filtered shadows, filmic tone mapping and light atmospheric haze.
 */
export function createEnvironment(scene: Scene, camera: Camera, base: string) {
  // image-based light from the HDR, prefiltered once on load
  const env = new HDRCubeTexture(`${base}env/sky.hdr`, scene, 256, false, true, false, true);
  scene.environmentTexture = env;
  scene.environmentIntensity = 1;

  // visible sky: the same capture, tonemapped, at higher resolution
  const sky = CreateBox('sky', { size: 900, sideOrientation: 1 }, scene);
  const skyMat = new StandardMaterial('sky', scene);
  const skyTex = new EquiRectangularCubeTexture(`${base}env/sky.jpg`, scene, 1024);
  skyTex.coordinatesMode = Texture.SKYBOX_MODE;
  skyMat.reflectionTexture = skyTex;
  skyMat.backFaceCulling = false;
  skyMat.disableLighting = true;
  skyMat.disableDepthWrite = true; // drawn first, behind everything, so far ground isn't cut off at the box
  skyMat.diffuseColor = Color3.Black();
  skyMat.specularColor = Color3.Black();
  sky.material = skyMat;
  sky.infiniteDistance = true;
  sky.isPickable = false;
  sky.applyFog = false;

  // haze ring: blends the distant ground into the sky and hides the photo's own horizon band
  const haze = CreateCylinder('haze', { diameter: 1600, height: 300, tessellation: 64, subdivisions: 40, cap: Mesh.NO_CAP, sideOrientation: Mesh.BACKSIDE }, scene);
  const pos = haze.getVerticesData(VertexBuffer.PositionKind)!;
  const colors: number[] = [];
  for (let i = 0; i < pos.length; i += 3) {
    const elev = Math.atan2(pos[i + 1]!, 800); // radians above the eye
    const a = Math.min(1, Math.max(0, 1 - (elev - 0.01) / 0.12));
    colors.push(0.74, 0.8, 0.88, a * a);
  }
  haze.setVerticesData(VertexBuffer.ColorKind, colors);
  haze.hasVertexAlpha = true;
  const hazeMat = new StandardMaterial('haze', scene);
  hazeMat.disableLighting = true;
  hazeMat.emissiveColor = Color3.White();
  hazeMat.diffuseColor = Color3.Black();
  hazeMat.specularColor = Color3.Black();
  hazeMat.alpha = 0.999; // vertex alpha needs the transparent pass
  hazeMat.backFaceCulling = false;
  haze.material = hazeMat;
  haze.infiniteDistance = true;
  haze.isPickable = false;
  haze.applyFog = false;
  sky.alphaIndex = 0;
  haze.alphaIndex = 1;

  // sun where the photo's sun is (found by rendering the sky towards it)
  const az = (-50 * Math.PI) / 180, el = (46 * Math.PI) / 180;
  const toSun = new Vector3(Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el));
  const sun = new DirectionalLight('sun', toSun.scale(-1), scene);
  sun.intensity = 4.2;
  sun.diffuse = new Color3(1, 0.96, 0.9);
  sun.position = toSun.scale(60);

  const shadows = new CascadedShadowGenerator(2048, sun);
  // PCF: contact-hardening (PCSS) looked similar here but cost ~40% of the frame on a MacBook Air
  shadows.usePercentageCloserFiltering = true;
  shadows.filteringQuality = CascadedShadowGenerator.QUALITY_HIGH;
  shadows.numCascades = 3;
  shadows.stabilizeCascades = true;
  shadows.lambda = 0.85;
  shadows.shadowMaxZ = 70;
  shadows.autoCalcDepthBounds = true;
  shadows.bias = 0.004;
  shadows.normalBias = 0.02;

  // atmospheric perspective
  scene.fogMode = SceneClass.FOGMODE_EXP2;
  scene.fogDensity = 0.006;
  scene.fogColor = new Color3(0.74, 0.8, 0.88);

  // skin needs screen-space subsurface scattering
  scene.enableSubSurfaceForPrePass();

  const ssao = new SSAO2RenderingPipeline('ssao', scene, { ssaoRatio: 0.5, blurRatio: 0.5 }, [camera]);
  ssao.radius = 1.2;
  ssao.totalStrength = 1.1;
  ssao.base = 0.1;
  ssao.samples = 8;
  ssao.maxZ = 60;
  ssao.expensiveBlur = false;

  const post = new DefaultRenderingPipeline('post', true, scene, [camera]);
  post.samples = 1;
  post.fxaaEnabled = true;
  post.bloomEnabled = true;
  post.bloomThreshold = 0.85;
  post.bloomWeight = 0.15;
  post.bloomKernel = 64;
  const ip = post.imageProcessing;
  ip.toneMappingEnabled = true;
  ip.toneMappingType = ImageProcessingConfiguration.TONEMAPPING_KHR_PBR_NEUTRAL;
  ip.exposure = 1.0;
  ip.contrast = 1.08;
  ip.vignetteEnabled = true;
  ip.vignetteWeight = 1.2;
  post.grainEnabled = true;
  post.grain.intensity = 4;
  post.grain.animated = true;

  return { sun, shadows };
}

/** A large grass field (ambientCG, CC0) with normal and roughness maps. */
export function createGround(scene: Scene, base: string): Mesh {
  const ground = CreateGround('ground', { width: 3000, height: 3000, subdivisions: 8 }, scene);
  ground.receiveShadows = true;
  const m = new PBRMaterial('ground', scene);
  const tex = (n: string) => {
    const t = new Texture(`${base}textures/grass_${n}.jpg`, scene);
    t.uScale = t.vScale = 1200;
    t.anisotropicFilteringLevel = 8;
    return t;
  };
  m.albedoTexture = tex('Color');
  m.bumpTexture = tex('NormalGL');
  m.invertNormalMapY = true;
  m.metallicTexture = tex('Roughness');
  m.useRoughnessFromMetallicTextureGreen = true;
  m.useRoughnessFromMetallicTextureAlpha = false;
  m.useMetallnessFromMetallicTextureBlue = false;
  m.metallic = 0;
  m.roughness = 1;
  m.environmentIntensity = 0.7;
  m.enableSpecularAntiAliasing = true;
  ground.material = m;
  return ground;
}
