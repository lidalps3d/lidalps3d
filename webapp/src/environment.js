import * as itowns from "itowns";
import * as THREE from "three";
import {
  setTerrainDirectionalIntensity,
  setTerrainLightingEnabled,
  setTerrainLightingParameters,
} from "./layers.js";
import { sunDirectionAt } from "./sun.js";
import { setSunDirection } from "./sunLighting.js";

export const DEFAULT_FOG_DENSITY_PER_KM = 0.05;
export const MAX_FOG_DENSITY_PER_KM = 0.5;

const SKY_NIGHT = { zenith: [3, 8, 25], horizon: [10, 20, 55] };
const SKY_SUNSET = { zenith: [40, 55, 140], horizon: [255, 120, 30] };
const SKY_DAY = { zenith: [8, 50, 160], horizon: [120, 195, 250] };

function lerpC(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

function skyStops(sunUp) {
  if (sunUp >= 0.25) return SKY_DAY;
  if (sunUp >= 0) {
    const t = sunUp / 0.25;
    return {
      zenith: lerpC(SKY_SUNSET.zenith, SKY_DAY.zenith, t),
      horizon: lerpC(SKY_SUNSET.horizon, SKY_DAY.horizon, t),
    };
  }
  if (sunUp >= -0.15) {
    const t = (sunUp + 0.15) / 0.15;
    return {
      zenith: lerpC(SKY_NIGHT.zenith, SKY_SUNSET.zenith, t),
      horizon: lerpC(SKY_NIGHT.horizon, SKY_SUNSET.horizon, t),
    };
  }
  return SKY_NIGHT;
}

const _sunDir = new THREE.Vector3(0.5, -0.8, 1.0).normalize();
const _fwd = new THREE.Vector3();
const _shadowRight = new THREE.Vector3(1, 0, 0);
const _shadowUp = new THREE.Vector3(0, 0, 1);
const _shadowTarget = new THREE.Vector3();
const SHADOW_DIST = 16000;
export const SHADOW_GROUND_Z = 1500;
const SHADOW_LOOK_MAX = 14000;
const SHADOW_EXTENT = 15000;
const SHADOW_MAP_SIZE = 2048;
export const SHADOW_TEXEL_SIZE = (2 * SHADOW_EXTENT) / SHADOW_MAP_SIZE;
let _enabled = true;

export function snapShadowTargetToTexelGrid(target, right, up, texelSize) {
  const rightCoordinate = target.dot(right);
  const upCoordinate = target.dot(up);
  target.addScaledVector(
    right,
    Math.round(rightCoordinate / texelSize) * texelSize - rightCoordinate,
  );
  target.addScaledVector(
    up,
    Math.round(upCoordinate / texelSize) * texelSize - upCoordinate,
  );
  return target;
}

export function getSunDir() {
  return _sunDir;
}

export function initEnvironment(view) {
  const renderer = view.mainLoop.gfxEngine.renderer;
  renderer.shadowMap.enabled = false;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = view.scene;
  let lightingMode = "relief";
  let sunDate = new Date();
  let shadowsEnabled = true;
  let sunDirectionMode = "solar";
  let manualAzimuth = 315;
  let manualElevation = 35;

  const ambient = new THREE.AmbientLight(0xffffff, 0.4);
  scene.add(ambient);

  const sun = new THREE.DirectionalLight(0xfff4e0, 1.2);
  sun.castShadow = false;
  sun.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
  sun.shadow.camera.left = -SHADOW_EXTENT;
  sun.shadow.camera.right = SHADOW_EXTENT;
  sun.shadow.camera.top = SHADOW_EXTENT;
  sun.shadow.camera.bottom = -SHADOW_EXTENT;
  sun.shadow.camera.near = SHADOW_DIST - 8000;
  sun.shadow.camera.far = SHADOW_DIST + 8000;
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.bias = -0.001;
  sun.shadow.radius = 2;
  scene.add(sun);
  scene.add(sun.target);

  const skyCanvas = document.createElement("canvas");
  skyCanvas.width = 4;
  skyCanvas.height = 512;
  const skyTexture = new THREE.CanvasTexture(skyCanvas);

  function drawSky(sunUp) {
    const { zenith, horizon } = skyStops(sunUp);
    const ctx = skyCanvas.getContext("2d");
    const h = skyCanvas.height;
    for (let y = 0; y < h; y++) {
      const t = y / h;
      const c = t <= 0.5
        ? lerpC(zenith, horizon, t / 0.5)
        : lerpC(horizon, [30, 25, 20], (t - 0.5) / 0.5);
      ctx.fillStyle = `rgb(${c[0]},${c[1]},${c[2]})`;
      ctx.fillRect(0, y, skyCanvas.width, 1);
    }
    skyTexture.needsUpdate = true;
    return new THREE.Color(horizon[0] / 255, horizon[1] / 255, horizon[2] / 255);
  }

  const skyGeo = new THREE.SphereGeometry(150000, 32, 16);
  skyGeo.rotateX(Math.PI / 2);
  const skySphere = new THREE.Mesh(
    skyGeo,
    new THREE.MeshBasicMaterial({ map: skyTexture, side: THREE.BackSide, fog: false }),
  );
  scene.add(skySphere);

  const sunMesh = new THREE.Mesh(
    new THREE.SphereGeometry(5000, 16, 16),
    new THREE.MeshBasicMaterial({ color: 0xfffde0, fog: false }),
  );
  scene.add(sunMesh);
  const sunGlow = new THREE.Mesh(
    new THREE.SphereGeometry(15000, 16, 16),
    new THREE.MeshBasicMaterial({ color: 0xffe566, transparent: true, opacity: 0.25, fog: false }),
  );
  scene.add(sunGlow);

  const horizon = drawSky(_sunDir.z);
  scene.fog = new THREE.FogExp2(horizon, DEFAULT_FOG_DENSITY_PER_KM / 1000);
  scene.background = horizon.clone();

  view.addFrameRequester(itowns.MAIN_LOOP_EVENTS.BEFORE_RENDER, () => {
    const cam = view.camera3D.position;
    skySphere.position.copy(cam);
    const aboveHorizon = _enabled && lightingMode === "sun" && _sunDir.z > -0.02;
    sunMesh.visible = aboveHorizon;
    sunGlow.visible = aboveHorizon;
    if (aboveHorizon) {
      sunMesh.position.copy(cam).addScaledVector(_sunDir, 140000);
      sunGlow.position.copy(sunMesh.position);
    }

    view.camera3D.getWorldDirection(_fwd);
    let dist = _fwd.z < -0.05 ? (cam.z - SHADOW_GROUND_Z) / -_fwd.z : SHADOW_LOOK_MAX;
    dist = Math.min(Math.max(dist, 0), SHADOW_LOOK_MAX);
    const fx = cam.x + _fwd.x * dist;
    const fy = cam.y + _fwd.y * dist;
    if (_sunDir.x * _sunDir.x + _sunDir.y * _sunDir.y > 1e-10) {
      _shadowRight.set(-_sunDir.y, _sunDir.x, 0).normalize();
    }
    _shadowUp.crossVectors(_sunDir, _shadowRight).normalize();
    sun.shadow.camera.up.copy(_shadowUp);
    _shadowTarget.set(fx, fy, SHADOW_GROUND_Z);
    snapShadowTargetToTexelGrid(
      _shadowTarget,
      _shadowRight,
      _shadowUp,
      SHADOW_TEXEL_SIZE,
    );
    sun.target.position.copy(_shadowTarget);
    sun.position.copy(_shadowTarget).addScaledVector(_sunDir, SHADOW_DIST);
    sun.target.updateMatrixWorld();
    sun.updateMatrixWorld();
    skySphere.updateMatrixWorld();
    sunMesh.updateMatrixWorld();
    sunGlow.updateMatrixWorld();
  });

  function applySunDirection(direction) {
    _sunDir.copy(direction).normalize();
    setSunDirection(_sunDir);

    sun.intensity = Math.max(0, _sunDir.z) * 1.2;
    const t = Math.max(0, Math.min(1, (_sunDir.z + 0.2) / 0.5));
    ambient.intensity = 0.05 + 0.35 * (t * t * (3 - 2 * t));

    const c = drawSky(_sunDir.z);
    scene.fog.color.copy(c);
    scene.background.copy(c);
    view.notifyChange(view.camera3D);
  }

  function applySunDate(date) {
    const sunDirection = sunDirectionAt(date);
    applySunDirection(new THREE.Vector3(sunDirection.x, -sunDirection.z, sunDirection.y));
  }

  function applyManualSunDirection() {
    const azimuth = THREE.MathUtils.degToRad(manualAzimuth);
    const elevation = THREE.MathUtils.degToRad(manualElevation);
    const horizontal = Math.cos(elevation);
    applySunDirection(new THREE.Vector3(
      Math.sin(azimuth) * horizontal,
      Math.cos(azimuth) * horizontal,
      Math.sin(elevation),
    ));
  }

  function setSunDate(date) {
    sunDate = date;
    if (lightingMode === "sun" && sunDirectionMode === "solar") applySunDate(date);
  }

  function setLightingMode(mode) {
    if (mode !== "relief" && mode !== "sun") {
      throw new TypeError(`Unknown lighting mode: ${mode}`);
    }
    lightingMode = mode;

    if (mode === "relief") {
      sun.intensity = 0.35;
      ambient.intensity = 1.0;
      const c = drawSky(0.5);
      scene.fog.color.copy(c);
      scene.background.copy(c);
    } else if (sunDirectionMode === "manual") {
      applyManualSunDirection();
    } else {
      applySunDate(sunDate);
    }
    applyShadowState();
    view.notifyChange(view.camera3D);
  }

  function setSimpleSunDirection(direction) {
    if (direction !== "east" && direction !== "west") {
      throw new TypeError(`Unknown simple sun direction: ${direction}`);
    }
    const eastWest = direction === "east" ? 1 : -1;
    _sunDir.set(eastWest, 0, 1).normalize();
    setSunDirection(_sunDir);
    if (lightingMode === "relief") view.notifyChange(view.camera3D);
  }

  function setSunDirectionMode(mode) {
    if (mode !== "solar" && mode !== "manual") {
      throw new TypeError(`Unknown sun direction mode: ${mode}`);
    }
    sunDirectionMode = mode;
    if (lightingMode !== "sun") return;
    if (mode === "manual") {
      applyManualSunDirection();
    } else {
      setTerrainDirectionalIntensity(1);
      applySunDate(sunDate);
    }
  }

  function setAdvancedSunDirection(azimuth, elevation) {
    if (!Number.isFinite(azimuth) || azimuth < 0 || azimuth > 360) {
      throw new RangeError(`Sun azimuth must be between 0 and 360 degrees: ${azimuth}`);
    }
    if (!Number.isFinite(elevation) || elevation < 0 || elevation > 90) {
      throw new RangeError(`Sun elevation must be between 0 and 90 degrees: ${elevation}`);
    }
    manualAzimuth = azimuth;
    manualElevation = elevation;
    if (lightingMode === "sun" && sunDirectionMode === "manual") applyManualSunDirection();
  }

  function setDirectionalIntensity(coefficient) {
    setTerrainDirectionalIntensity(coefficient);
    view.notifyChange(view.camera3D);
  }

  let savedFogDensity = scene.fog.density;

  function setFogDensityCoefficient(coefficient) {
    if (!Number.isFinite(coefficient) || coefficient < 0 || coefficient > 1) {
      throw new RangeError(`Fog density coefficient must be between 0 and 1: ${coefficient}`);
    }
    const density = coefficient * MAX_FOG_DENSITY_PER_KM / 1000;
    if (_enabled) {
      scene.fog.density = density;
    } else {
      savedFogDensity = density;
    }
    view.notifyChange(view.camera3D);
  }

  function setAdvancedLightingParameters(ambientCoefficient, fillLightCoefficient) {
    setTerrainLightingParameters(ambientCoefficient, fillLightCoefficient);
    view.notifyChange(view.camera3D);
  }

  function setEnabled(on) {
    _enabled = on;
    ambient.visible = on;
    sun.visible = on;
    skySphere.visible = on;
    if (on) {
      scene.fog.density = savedFogDensity;
    } else {
      savedFogDensity = scene.fog.density;
      scene.fog.density = 0;
    }
    setTerrainLightingEnabled(on);
    applyShadowState();
    view.notifyChange(view.camera3D);
  }

  function setShadowsEnabled(on) {
    shadowsEnabled = on;
    applyShadowState();
    view.notifyChange(view.camera3D);
  }

  // Changing shadow-map flags changes Three's compiled shader variant.
  // Clear its caches so materials are recompiled against the new light state.
  function applyShadowState() {
    const active = shadowsEnabled && _enabled && lightingMode === "sun";
    if (renderer.shadowMap.enabled === active && sun.castShadow === active) return;
    renderer.shadowMap.enabled = active;
    sun.castShadow = active;
    renderer.shadowMap.needsUpdate = true;
    renderer.renderLists.dispose();
    renderer.properties.dispose();
  }

  setLightingMode("relief");
  return {
    setSunDate,
    setLightingMode,
    setSimpleSunDirection,
    setSunDirectionMode,
    setAdvancedSunDirection,
    setDirectionalIntensity,
    setAdvancedLightingParameters,
    setFogDensityCoefficient,
    setEnabled,
    setShadowsEnabled,
  };
}

export class TileLightingLayer extends itowns.Layer {
  constructor(id) {
    super(id, { source: false });
  }

  update(context, layer, node) {
    if (!node.material?.setUniform) return;
    node.material.setUniform("lightingEnabled", _enabled);
    node.material.setUniform("lightPosition", _sunDir);
  }
}
