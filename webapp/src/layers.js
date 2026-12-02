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
export const DEFAULT_TERRAIN_DIRECTIONAL_INTENSITY = 0.75;
export const DEFAULT_TERRAIN_AMBIENT_INTENSITY = 0.25;
export const DEFAULT_TERRAIN_FILL_LIGHT_RATIO = 0.25;
let currentDirectionalIntensity = DEFAULT_TERRAIN_DIRECTIONAL_INTENSITY;
let currentAmbientIntensity = DEFAULT_TERRAIN_AMBIENT_INTENSITY;
let currentFillLightRatio = DEFAULT_TERRAIN_FILL_LIGHT_RATIO;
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

export function setTerrainDirectionalIntensity(coefficient) {
  if (!Number.isFinite(coefficient) || coefficient < 0 || coefficient > 1) {
    throw new RangeError(`Directional light coefficient must be between 0 and 1: ${coefficient}`);
  }

  currentDirectionalIntensity = coefficient;
  for (const mat of verticalDiffuseMaterials) {
    mat.uniforms.uDirectionalIntensity.value = currentDirectionalIntensity;
  }
}

export function setTerrainLightingParameters(ambientCoefficient, fillLightCoefficient) {
  for (const [name, value] of [
    ["Ambient coefficient", ambientCoefficient],
    ["Opposing fill coefficient", fillLightCoefficient],
  ]) {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new RangeError(`${name} must be between 0 and 1: ${value}`);
    }
  }

  currentAmbientIntensity = ambientCoefficient;
  currentFillLightRatio = fillLightCoefficient;
  for (const mat of verticalDiffuseMaterials) {
    mat.uniforms.uAmbientIntensity.value = currentAmbientIntensity;
    mat.uniforms.uFillLightRatio.value = currentFillLightRatio;
  }
}

export function setShadowLift(value) {
  currentBrightness = value;
  for (const mat of verticalDiffuseMaterials) mat.uniforms.uShadowLift.value = value;
}

export function getShadowLift() {
  return currentBrightness;
}

export function buildVerticalDiffuseMaterial(
  texture,
  slopeTexture = null,
  slopeOpacity = 0.5,
  slopeUvTransform = new THREE.Vector4(1, 1, 0, 0),
  sentinelStyle = false,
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
      ...(sentinelStyle ? {
        SENTINEL_NODATA: 1,
        SENTINEL_HIGHLIGHT_OPTIMIZED: 1,
      } : {}),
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
      uDirectionalIntensity: { value: currentDirectionalIntensity },
      uAmbientIntensity: { value: currentAmbientIntensity },
      uFillLightRatio: { value: currentFillLightRatio },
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
      uniform float uDirectionalIntensity;
      uniform float uAmbientIntensity;
      uniform float uFillLightRatio;
      uniform vec3 uSunDir;
      const vec3 SKY_COLOR = vec3(0.72, 0.83, 1.0);
      varying vec2 vUv;
      varying vec3 vWorldNormal;
      void main() {
        #include <logdepthbuf_fragment>
        vec3 normal = normalize(vWorldNormal);
        vec4 bareTerrain = vec4(0.5, 0.46, 0.41, 1.0);
        #ifdef NO_TEXTURE
        vec4 c = bareTerrain;
        #else
        vec4 c = texture2D(map, vUv);
        #ifdef SENTINEL_NODATA
        if (c.a < 0.001) c = bareTerrain;
        #endif
        #ifdef SENTINEL_HIGHLIGHT_OPTIMIZED
        if (c.a >= 0.001) {
          c.rgb = pow(max(c.rgb * 0.6, vec3(0.0)), vec3(1.0 / 3.0));
        }
        #endif
        #endif
        #ifdef SLOPE_OVERLAY
        vec4 slope = texture2D(uSlopeMap, vUv * uSlopeUvTransform.xy + uSlopeUvTransform.zw);
        c.rgb = mix(c.rgb, slope.rgb, slope.a * uSlopeOpacity);
        #endif
        vec3 fillDirection = normalize(vec3(-uSunDir.x, -uSunDir.y, uSunDir.z));
        float hemisphere = clamp(0.5 + 0.5 * normal.z, 0.0, 1.0);
        vec3 ambient = SKY_COLOR * uAmbientIntensity * hemisphere;
        float sunVisible = smoothstep(-0.1, 0.1, uSunDir.z);
        float sunlight = sunVisible * max(0.0, uSunDir.z);
        float direct = sunlight * uDirectionalIntensity
          * max(0.0, dot(normal, uSunDir));
        float fill = sunlight * uDirectionalIntensity * uFillLightRatio
          * max(0.0, dot(normal, fillDirection));
        #if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
          direct *= getShadow(directionalShadowMap[0], directionalLightShadows[0].shadowMapSize,
            directionalLightShadows[0].shadowIntensity, directionalLightShadows[0].shadowBias,
            directionalLightShadows[0].shadowRadius, vDirectionalShadowCoord[0]);
        #endif
        vec3 lighting = ambient + vec3(direct + fill);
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
