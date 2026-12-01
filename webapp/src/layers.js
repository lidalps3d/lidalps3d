import * as THREE from "three";

import { getSunDirection, registerLitMaterial, unregisterLitMaterial } from "./sunLighting.js";

const TILE_DRAW = {
  side: THREE.FrontSide,
  polygonOffset: true,
  polygonOffsetFactor: 1,
  polygonOffsetUnits: 1,
};

let currentBrightness = 1.0;
let currentLit = 1.0;
let currentLightingMode = 0;
const verticalDiffuseMaterials = new Set();
const textureUsers = new WeakMap();
const retiredTextures = new WeakSet();
const disposedTextures = new WeakSet();

function releaseMaterialTexture(texture) {
  if (!texture) return;
  const users = textureUsers.get(texture) ?? 0;
  if (users > 1) {
    textureUsers.set(texture, users - 1);
    return;
  }
  textureUsers.delete(texture);
  if (retiredTextures.has(texture) && !disposedTextures.has(texture)) {
    disposedTextures.add(texture);
    texture.dispose();
  }
}

export function retireTexture(texture) {
  if (!texture || disposedTextures.has(texture)) return;
  retiredTextures.add(texture);
  if (!textureUsers.has(texture)) {
    disposedTextures.add(texture);
    texture.dispose();
  }
}

export function setTerrainLightingEnabled(on) {
  currentLit = on ? 1.0 : 0.0;
  for (const mat of verticalDiffuseMaterials) mat.uniforms.uLit.value = currentLit;
}

export function setTerrainLightingMode(mode) {
  if (mode !== "relief" && mode !== "sun") {
    throw new TypeError(`Unknown terrain lighting mode: ${mode}`);
  }
  currentLightingMode = mode === "relief" ? 0 : 1;
  for (const mat of verticalDiffuseMaterials) {
    mat.uniforms.uLightingMode.value = currentLightingMode;
  }
}

export function setShadowLift(value) {
  currentBrightness = value;
  for (const mat of verticalDiffuseMaterials) mat.uniforms.uShadowLift.value = value;
}

export function getShadowLift() {
  return currentBrightness;
}

// Below this slope from vertical, the "no texture" mode (buildVerticalDiffuseMaterial(null)) paints snow.
const SNOW_MAX_SLOPE_DEG = 55;

export function buildVerticalDiffuseMaterial(
  texture,
  slopeTexture = null,
  slopeOpacity = 0.5,
  slopeUvTransform = new THREE.Vector4(1, 1, 0, 0),
  sentinelNoData = false,
) {
  for (const mapTexture of [texture, slopeTexture]) {
    if (!mapTexture) continue;
    disposedTextures.delete(mapTexture);
    textureUsers.set(mapTexture, (textureUsers.get(mapTexture) ?? 0) + 1);
  }
  const mat = new THREE.ShaderMaterial({
    defines: {
      ...(texture ? {} : { NO_TEXTURE: 1 }),
      ...(slopeTexture ? { SLOPE_OVERLAY: 1 } : {}),
      ...(sentinelNoData ? { SENTINEL_NODATA: 1 } : {}),
    },
    uniforms: {
      ...THREE.UniformsLib.fog,
      ...THREE.UniformsLib.lights,
      ...(texture ? { map: { value: texture } } : {}),
      ...(slopeTexture ? {
        uSlopeMap: { value: slopeTexture },
        uSlopeOpacity: { value: slopeOpacity },
        uSlopeUvTransform: { value: slopeUvTransform },
      } : {}),
      uShadowLift: { value: currentBrightness },
      uLit: { value: currentLit },
      uLightingMode: { value: currentLightingMode },
      uSunDir: { value: getSunDirection().clone() },
    },
    vertexShader: `
      #include <common>
      #include <shadowmap_pars_vertex>
      #include <fog_pars_vertex>
      #include <logdepthbuf_pars_vertex>
      varying vec2 vUv;
      varying vec3 vWorldNormal;
      void main() {
        vUv = uv;
        vWorldNormal = normalize(mat3(modelMatrix) * normal);
        vec3 transformed = position;
        vec3 transformedNormal = normalize(normalMatrix * normal);
        vec4 mvPosition = modelViewMatrix * vec4(transformed, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <logdepthbuf_vertex>
        #include <worldpos_vertex>
        #include <shadowmap_vertex>
        #include <fog_vertex>
      }
    `,
    fragmentShader: `
      #include <common>
      #include <packing>
      #include <shadowmap_pars_fragment>
      #include <fog_pars_fragment>
      #include <logdepthbuf_pars_fragment>
      #ifndef NO_TEXTURE
      uniform sampler2D map;
      #endif
      #ifdef SLOPE_OVERLAY
      uniform sampler2D uSlopeMap;
      uniform float uSlopeOpacity;
      uniform vec4 uSlopeUvTransform;
      #endif
      uniform float uShadowLift;
      uniform float uLit;
      uniform float uLightingMode;
      uniform vec3 uSunDir;
      const float AMBIENT = 0.1;
      const float SKY_FILL = 0.25;
      const float GROUND_FILL = 0.05;
      const float SUN_INTENSITY = 0.65;
      const vec3 SKY_COLOR = vec3(0.72, 0.83, 1.0);
      const vec3 GROUND_COLOR = vec3(0.56, 0.48, 0.38);
      const float SNOW_MAX_SLOPE = radians(${SNOW_MAX_SLOPE_DEG.toFixed(1)});
      varying vec2 vUv;
      varying vec3 vWorldNormal;
      void main() {
        #include <logdepthbuf_fragment>
        vec3 normal = normalize(vWorldNormal);
        float terrainSlope = acos(clamp(dot(normal, vec3(0.0, 0.0, 1.0)), -1.0, 1.0));
        vec4 bareTerrain = terrainSlope < SNOW_MAX_SLOPE
          ? vec4(0.95, 0.95, 0.97, 1.0)
          : vec4(0.5, 0.46, 0.41, 1.0);
        #ifdef NO_TEXTURE
        vec4 c = bareTerrain;
        #else
        vec4 c = texture2D(map, vUv);
        #ifdef SENTINEL_NODATA
        if (c.a < 0.001) c = bareTerrain;
        #endif
        #endif
        #ifdef SLOPE_OVERLAY
        vec4 slope = texture2D(uSlopeMap, vUv * uSlopeUvTransform.xy + uSlopeUvTransform.zw);
        c.rgb = mix(c.rgb, slope.rgb, slope.a * uSlopeOpacity);
        #endif
        vec3 lighting;
        if (uLightingMode < 0.5) {
          vec3 fillA = normalize(vec3(0.7, -0.25, 0.65));
          vec3 fillB = normalize(vec3(-0.7, 0.25, 0.65));
          float sideFill = max(0.0, dot(normal, fillA)) + max(0.0, dot(normal, fillB));
          float topFill = max(0.0, normal.z);
          lighting = vec3(0.58 + 0.2 * sideFill + 0.1 * topFill);
        } else {
          float hemisphere = clamp(0.5 + 0.5 * normal.z, 0.0, 1.0);
          vec3 skyGroundFill = mix(
            GROUND_COLOR * GROUND_FILL,
            SKY_COLOR * SKY_FILL,
            hemisphere
          );
          float sunVisible = smoothstep(-0.1, 0.1, uSunDir.z);
          float direct = sunVisible * SUN_INTENSITY * max(0.0, dot(normal, uSunDir));
          #if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
            direct *= getShadow(directionalShadowMap[0], directionalLightShadows[0].shadowMapSize,
              directionalLightShadows[0].shadowIntensity, directionalLightShadows[0].shadowBias,
              directionalLightShadows[0].shadowRadius, vDirectionalShadowCoord[0]);
          #endif
          lighting = vec3(AMBIENT + direct) + skyGroundFill;
        }
        vec3 d = mix(vec3(1.0), lighting, uLit);
        // Shadow lift: brightens dark pixels more than bright
        // ones (reduces contrast) instead of a flat multiply, which would blow out highlights.
        float liftAmount = uShadowLift - 1.0;
        vec3 lifted = clamp(c.rgb + liftAmount * (1.0 - c.rgb), 0.0, 1.0);
        gl_FragColor = vec4(lifted * d, c.a);
        #include <fog_fragment>
      }
    `,
    fog: true,
    lights: true,
    ...TILE_DRAW,
  });
  verticalDiffuseMaterials.add(mat);
  registerLitMaterial(mat);
  return mat;
}

export function bakeWorldUVs(geometry, meshPos, xMin, xMax, zMin, zMax) {
  const pos = geometry.attributes.position.array;
  const count = pos.length / 3;
  const uvs = new Float32Array(count * 2);
  const xRange = xMax - xMin, zRange = zMax - zMin;
  for (let i = 0; i < count; i++) {
    uvs[i * 2] = (pos[i * 3] + meshPos.x - xMin) / xRange;
    uvs[i * 2 + 1] = (pos[i * 3 + 2] + meshPos.z - zMin) / zRange;
  }
  geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
}

function disposeMeshMaterial(mat) {
  if (!mat) return;
  releaseMaterialTexture(mat.uniforms?.map?.value);
  releaseMaterialTexture(mat.uniforms?.uSlopeMap?.value);
  verticalDiffuseMaterials.delete(mat);
  unregisterLitMaterial(mat);
  mat.dispose();
}

export function replaceMeshMaterial(mesh, newMaterial) {
  const oldMaterial = mesh.material;
  mesh.material = newMaterial;
  disposeMeshMaterial(oldMaterial);
}

export function disposeLayerMaterials(mesh) {
  disposeMeshMaterial(mesh.material);
  mesh.material = null;
}
