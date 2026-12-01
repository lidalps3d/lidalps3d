import * as THREE from "three";
import geoConstants from "../../geo_constants.json";
import { buildVerticalDiffuseMaterial, disposeLayerMaterials, replaceMeshMaterial } from "./layers.js";
import { localToWork } from "./terrainPack.js";
import { applySkirtAndNormals } from "./tileSkirtAndNormals.js";
import { WMTS_SOURCE_MAX_ZOOM, mercBounds } from "./wmts.js";
import {
  currentMapSource,
  currentMapSourceGeneration,
  peekWmtsTexture,
  sentinelTexture,
  wmtsTexture,
} from "./wmtsTextures.js";
import { WORK_TO_MERC } from "./workFrame.js";

const CELL_LEVEL = geoConstants.cell_level.value;

const TILE_KEY_RE = /(\d+)\.(\d+)\/(\d+)\/(\d+)\.(\d+)\.glb(?:$|\?)/;

function tileKeyFromUrl(url) {
  const m = TILE_KEY_RE.exec(url);
  if (!m) return null;
  const [cx, cy, level, x, y] = m.slice(1).map(Number);
  return { z: CELL_LEVEL + level, x: (cx << level) + x, y: (cy << level) + y };
}

const meshes = new Map();
let slopeLayerEnabled = false;
let slopeLayerGeneration = 0;
let sentinelFailureGeneration = -1;

const _vertex = new THREE.Vector3();

function bakeUVs(mesh, key) {
  const { x0, y0, s } = mercBounds(key.z, key.x, key.y);
  const transform = mesh.userData.tileTransform;
  const pos = mesh.geometry.attributes.position;
  const uv = new Float32Array(pos.count * 2);

  for (let i = 0; i < pos.count; i++) {
    _vertex.fromBufferAttribute(pos, i).applyMatrix4(transform).applyMatrix4(localToWork);
    uv[i * 2] = (_vertex.x * WORK_TO_MERC - x0) / s;
    uv[i * 2 + 1] = (_vertex.y * WORK_TO_MERC - y0) / s;
  }

  mesh.geometry.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
}

function slopeUvTransform(tileKey, slopeKey) {
  const tileBounds = mercBounds(tileKey.z, tileKey.x, tileKey.y);
  const slopeBounds = mercBounds(slopeKey.z, slopeKey.x, slopeKey.y);
  const scale = tileBounds.s / slopeBounds.s;
  return new THREE.Vector4(
    scale,
    scale,
    (tileBounds.x0 - slopeBounds.x0) / slopeBounds.s,
    (tileBounds.y0 - slopeBounds.y0) / slopeBounds.s,
  );
}

function applyTexture(mesh, key, texture, slopeTexture = null, slopeKey = null, sentinelNoData = false) {
  const tag = key && `${key.z}/${key.x}/${key.y}`;
  if (tag && mesh.userData.uvKey !== tag) {
    bakeUVs(mesh, key);
    mesh.userData.uvKey = tag;
  }
  const slopeUv = slopeTexture ? slopeUvTransform(key, slopeKey) : undefined;
  replaceMeshMaterial(
    mesh,
    buildVerticalDiffuseMaterial(texture, slopeTexture, 0.5, slopeUv, sentinelNoData && Boolean(texture)),
  );
}

export function setSlopeLayerEnabled(enabled) {
  if (slopeLayerEnabled === enabled) return;
  slopeLayerEnabled = enabled;
  slopeLayerGeneration++;
}

async function prepareMesh(mesh, tileKey, transform) {
  mesh.userData.tileTransform = transform;
  await applySkirtAndNormals(mesh.geometry, tileKey.z <= WMTS_SOURCE_MAX_ZOOM);

  const placeholder = peekWmtsTexture(tileKey.x, tileKey.y, tileKey.z);
  if (placeholder) applyTexture(mesh, placeholder.key, placeholder.texture);
}

const meshPrepPlugin = {
  name: "wmts-mesh-prep",
  init(tiles) {
    this.tiles = tiles;
  },
  async processTileModel(scene, tile) {
    const tileKey = tileKeyFromUrl(tile.content?.uri ?? "");
    if (!tileKey) return;

    const transform = new THREE.Matrix4().multiplyMatrices(tile.engineData.transform, this.tiles._upRotationMatrix);
    const meshesToPrep = [];
    scene.traverse((o) => {
      if (o.isMesh) meshesToPrep.push(o);
    });
    await Promise.all(meshesToPrep.map((mesh) => prepareMesh(mesh, tileKey, transform)));
  },
};

async function drapeMesh(mesh, tileKey) {
  const sourceKey = currentMapSource();
  const generation = currentMapSourceGeneration();
  const slopesEnabled = slopeLayerEnabled;
  const slopesGeneration = slopeLayerGeneration;
  const source = sourceKey === "sentinel"
    ? sentinelTexture(tileKey.x, tileKey.y, tileKey.z)
    : wmtsTexture(tileKey.x, tileKey.y, tileKey.z, sourceKey);
  const slopeSource = slopesEnabled ? wmtsTexture(tileKey.x, tileKey.y, tileKey.z, "slopes") : null;
  const texturePromise = source.texture.catch((err) => {
    if (sourceKey === "sentinel") {
      if (sentinelFailureGeneration !== generation) {
        console.warn("Sentinel imagery unavailable; showing terrain without imagery.", err);
        sentinelFailureGeneration = generation;
      }
    } else {
      console.warn(`${sourceKey} imagery unavailable; showing terrain without imagery.`, err);
    }
    return null;
  });
  const slopeTexturePromise = slopeSource?.texture.catch((err) => {
    console.warn("Slope WMTS draping failed", err);
    return null;
  }) ?? Promise.resolve(null);
  const [texture, slopeTexture] = await Promise.all([texturePromise, slopeTexturePromise]);
  if (
    mesh.parent &&
    currentMapSource() === sourceKey &&
    currentMapSourceGeneration() === generation &&
    slopeLayerEnabled === slopesEnabled &&
    slopeLayerGeneration === slopesGeneration
  ) {
    applyTexture(mesh, source.key, texture, slopeTexture, slopeSource?.key, sourceKey === "sentinel");
  }
}

/**
 * Drapes map imagery over every mesh an OGC3DTilesLayer loads. Returns
 * refreshTextures() to re-drape the loaded tiles after setMapSource() switches
 * which layer is served.
 */
export function installWmtsDraping(view, tilesLayer) {
  const redraw = () => view.notifyChange(view.camera3D);

  tilesLayer.tilesRenderer.registerPlugin(meshPrepPlugin);

  tilesLayer.addEventListener("load-model", (e) => {
    const tileKey = tileKeyFromUrl(e.tile.content?.uri ?? "");
    if (!tileKey) {
      console.warn("wmts draping: no tile key for", e.tile.content?.uri);
      return;
    }

    const loaded = [];
    e.scene.traverse((o) => {
      if (o.isMesh) {
        o.frustumCulled = false;
        o.castShadow = true;
        o.receiveShadow = true;
        meshes.set(o, tileKey);
        loaded.push(o);
      }
    });
    Promise.all(loaded.map((mesh) => drapeMesh(mesh, tileKey))).then(redraw).catch((err) => {
      console.warn("wmts draping failed", err);
    });
  });

  tilesLayer.addEventListener("dispose-model", (e) => {
    e.scene.traverse((o) => {
      if (!o.isMesh || !meshes.delete(o)) return;
      disposeLayerMaterials(o);
    });
  });

  return {
    async refreshTextures() {
      await Promise.all([...meshes].map(([mesh, tileKey]) => drapeMesh(mesh, tileKey)));
      redraw();
    },
  };
}
