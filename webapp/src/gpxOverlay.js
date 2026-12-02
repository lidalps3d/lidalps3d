import * as THREE from "three";
import { mercToLocal } from "./workFrame.js";

const MAX_SAMPLES_PER_FRAME = 128;
const SAMPLE_BUDGET_MS = 5;
const ROUTE_CHUNK_SIZE = MAX_SAMPLES_PER_FRAME;
const TERRAIN_BUCKET_SIZE = 1_000;
const MAX_BUCKETS_PER_MESH = 4_096;
const RAY_START_Z = 10_000;
const RAY_FAR = 20_000;
export const RIBBON_HALF_WIDTH = 2;
export const RIBBON_HALF_HEIGHT = 20;
export const RIBBON_OPACITY = 0.5;
const TERRAIN_REFRESH_DELAY_MS = 150;

let activeTraces = [];
let activeFollowTerrain = true;
let redrawActiveTraces = () => Promise.resolve();

function tracePoints(trace) {
  const points = [];
  const elevations = [];
  for (const [mx, my, elevation] of trace) {
    if (!Number.isFinite(mx) || !Number.isFinite(my)) continue;
    const [x, y] = mercToLocal([mx, my]);
    points.push(new THREE.Vector3(x, y, 0));
    elevations.push(Number.isFinite(elevation) ? elevation : null);
  }
  return points.length >= 2 ? { points, elevations } : null;
}

function fillMissingHeights(heights) {
  const first = heights.findIndex(Number.isFinite);
  if (first < 0) return false;

  for (let i = 0; i < first; i++) heights[i] = heights[first];
  let left = first;
  for (let right = first + 1; right < heights.length; right++) {
    if (!Number.isFinite(heights[right])) continue;
    const start = heights[left], end = heights[right];
    for (let i = left + 1; i < right; i++) {
      const t = (i - left) / (right - left);
      heights[i] = start + (end - start) * t;
    }
    left = right;
  }
  for (let i = left + 1; i < heights.length; i++) heights[i] = heights[left];
  return true;
}

function bucketKey(x, y) {
  return `${Math.floor(x / TERRAIN_BUCKET_SIZE)}:${Math.floor(y / TERRAIN_BUCKET_SIZE)}`;
}

function boxContainsXY(box, x, y) {
  return x >= box.min.x && x <= box.max.x && y >= box.min.y && y <= box.max.y;
}

function addQuad(indices, a, b, c, d) {
  indices.push(a, b, c, a, c, d);
}

export function setActiveTraces(traces, { followTerrain = true } = {}) {
  activeTraces = traces;
  activeFollowTerrain = followTerrain;
  const update = redrawActiveTraces();
  update.catch((error) => console.warn("GPX terrain sampling failed", error));
  return update;
}

export function installGpxOverlay(view, tilesLayer) {
  const group = new THREE.Group();
  const ribbonMaterial = new THREE.MeshBasicMaterial({
    color: 0xff4b37,
    transparent: true,
    opacity: RIBBON_OPACITY,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
  const raycaster = new THREE.Raycaster();
  raycaster.far = RAY_FAR;
  const rayOrigin = new THREE.Vector3();
  const down = new THREE.Vector3(0, 0, -1);
  const terrainMeshes = new Map();
  const terrainBuckets = new Map();
  const largeTerrainMeshes = new Set();
  const routeSampleBuckets = new Map();
  const pendingSamples = new Set();
  let routes = [];
  let routeGeneration = 0;
  let samplingPromise = null;
  let refreshTimer = null;
  const changedBuckets = new Set();

  function disposeRouteMeshes(route) {
    for (const [chunkIndex, mesh] of route.chunks) {
      group.remove(mesh);
      mesh.geometry.dispose();
      route.chunks.delete(chunkIndex);
    }
  }

  function meshBucketKeys(box) {
    const minX = Math.floor(box.min.x / TERRAIN_BUCKET_SIZE);
    const maxX = Math.floor(box.max.x / TERRAIN_BUCKET_SIZE);
    const minY = Math.floor(box.min.y / TERRAIN_BUCKET_SIZE);
    const maxY = Math.floor(box.max.y / TERRAIN_BUCKET_SIZE);
    if ((maxX - minX + 1) * (maxY - minY + 1) > MAX_BUCKETS_PER_MESH) return null;

    const keys = [];
    for (let x = minX; x <= maxX; x++) {
      for (let y = minY; y <= maxY; y++) keys.push(`${x}:${y}`);
    }
    return keys;
  }

  function addTerrainMesh(mesh, changed) {
    if (!mesh.isMesh || terrainMeshes.has(mesh)) return;
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    mesh.updateWorldMatrix(true, false);

    const box = mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld);
    const keys = meshBucketKeys(box);
    const entry = { mesh, box, keys };
    terrainMeshes.set(mesh, entry);
    if (keys === null) {
      largeTerrainMeshes.add(entry);
      changed.add("*");
      return;
    }
    for (const key of keys) {
      let bucket = terrainBuckets.get(key);
      if (!bucket) terrainBuckets.set(key, bucket = new Set());
      bucket.add(entry);
      changed.add(key);
    }
  }

  function removeTerrainMesh(mesh, changed) {
    const entry = terrainMeshes.get(mesh);
    if (!entry) return;
    terrainMeshes.delete(mesh);
    if (entry.keys === null) {
      largeTerrainMeshes.delete(entry);
      changed.add("*");
      return;
    }
    for (const key of entry.keys) {
      const bucket = terrainBuckets.get(key);
      bucket?.delete(entry);
      if (!bucket?.size) terrainBuckets.delete(key);
      changed.add(key);
    }
  }

  function visitMeshes(scene, callback) {
    scene.traverse((object) => {
      if (object.isMesh) callback(object);
    });
  }

  function terrainHeightAt(point) {
    const candidates = new Set([
      ...(terrainBuckets.get(bucketKey(point.x, point.y)) ?? []),
      ...largeTerrainMeshes,
    ]);
    const meshes = [...candidates]
      .filter(({ box }) => boxContainsXY(box, point.x, point.y))
      .map(({ mesh }) => mesh);
    if (!meshes.length) return null;

    rayOrigin.set(point.x, point.y, RAY_START_Z);
    raycaster.set(rayOrigin, down);
    return raycaster.intersectObjects(meshes, false)[0]?.point.z ?? null;
  }

  function disposeRouteChunk(route, chunkIndex) {
    const mesh = route.chunks.get(chunkIndex);
    if (!mesh) return;
    group.remove(mesh);
    mesh.geometry.dispose();
    route.chunks.delete(chunkIndex);
  }

  function renderRouteChunk(route, chunkIndex) {
    const start = chunkIndex * ROUTE_CHUNK_SIZE;
    const end = Math.min(route.points.length - 1, start + ROUTE_CHUNK_SIZE);
    const endExclusive = end + 1;
    const heights = route.heights.slice(start, endExclusive);
    if (heights.length < 2 || !fillMissingHeights(heights)) {
      disposeRouteChunk(route, chunkIndex);
      return;
    }

    const positions = [];
    for (let i = start; i < endExclusive; i++) {
      const point = route.points[i];
      const height = heights[i - start];
      const previous = route.points[Math.max(start, i - 1)];
      const next = route.points[Math.min(end, i + 1)];
      let dx = next.x - previous.x;
      let dy = next.y - previous.y;
      let length = Math.hypot(dx, dy);
      if (length < 1e-6) {
        dx = next.x - point.x;
        dy = next.y - point.y;
        length = Math.hypot(dx, dy);
      }
      if (length < 1e-6) {
        dx = point.x - previous.x;
        dy = point.y - previous.y;
        length = Math.hypot(dx, dy);
      }
      if (length < 1e-6) {
        dx = 1;
        dy = 0;
        length = 1;
      }
      const offsetX = (-dy / length) * RIBBON_HALF_WIDTH;
      const offsetY = (dx / length) * RIBBON_HALF_WIDTH;
      const lower = height - RIBBON_HALF_HEIGHT;
      const upper = height + RIBBON_HALF_HEIGHT;
      positions.push(
        point.x + offsetX, point.y + offsetY, lower,
        point.x + offsetX, point.y + offsetY, upper,
        point.x - offsetX, point.y - offsetY, lower,
        point.x - offsetX, point.y - offsetY, upper,
      );
    }
    const indices = [];
    for (let i = 0; i < heights.length - 1; i++) {
      const startVertex = i * 4;
      const endVertex = startVertex + 4;
      addQuad(indices, startVertex, startVertex + 1, endVertex + 1, endVertex);
      addQuad(indices, startVertex + 2, endVertex + 2, endVertex + 3, startVertex + 3);
      addQuad(indices, startVertex + 1, startVertex + 3, endVertex + 3, endVertex + 1);
      addQuad(indices, startVertex, endVertex, endVertex + 2, startVertex + 2);
    }

    disposeRouteChunk(route, chunkIndex);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setIndex(indices);
    const mesh = new THREE.Mesh(geometry, ribbonMaterial);
    mesh.renderOrder = 10_001;
    mesh.frustumCulled = false;
    group.add(mesh);
    route.chunks.set(chunkIndex, mesh);
  }

  function makeRoute(trace, followTerrain) {
    const data = tracePoints(trace);
    if (!data) return null;
    const { points, elevations } = data;
    const heights = elevations.map((elevation) => (
      !followTerrain && Number.isFinite(elevation) ? elevation : null
    ));
    const route = { points, heights, chunks: new Map() };
    return route;
  }

  function addRouteSample(route, index, refs) {
    const key = bucketKey(route.points[index].x, route.points[index].y);
    let bucket = routeSampleBuckets.get(key);
    if (!bucket) routeSampleBuckets.set(key, bucket = new Set());
    const ref = { route, index };
    bucket.add(ref);
    refs.push(ref);
  }

  function renderSampledChunks(dirtyChunks) {
    for (const [route, chunks] of dirtyChunks) {
      for (const chunkIndex of chunks) renderRouteChunk(route, chunkIndex);
    }
    if (dirtyChunks.size) view.notifyChange(view.camera3D);
  }

  async function drainSamples() {
    while (pendingSamples.size) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const generation = routeGeneration;
      const started = performance.now();
      let sampled = 0;
      const dirtyChunks = new Map();
      while (
        pendingSamples.size
        && sampled < MAX_SAMPLES_PER_FRAME
        && performance.now() - started < SAMPLE_BUDGET_MS
      ) {
        const ref = pendingSamples.values().next().value;
        pendingSamples.delete(ref);
        const { route, index } = ref;
        if (generation !== routeGeneration) break;
        route.heights[index] = terrainHeightAt(route.points[index]);
        let chunks = dirtyChunks.get(route);
        if (!chunks) dirtyChunks.set(route, chunks = new Set());
        chunks.add(Math.floor(index / ROUTE_CHUNK_SIZE));
        if (index > 0 && index % ROUTE_CHUNK_SIZE === 0) {
          chunks.add(Math.floor(index / ROUTE_CHUNK_SIZE) - 1);
        }
        sampled++;
      }

      if (generation !== routeGeneration) continue;
      renderSampledChunks(dirtyChunks);
    }
  }

  function queueSamples(refs) {
    for (const ref of refs) pendingSamples.add(ref);
    if (!samplingPromise && pendingSamples.size) {
      samplingPromise = drainSamples().finally(() => {
        samplingPromise = null;
        if (pendingSamples.size) queueSamples([]);
      });
    }
    return samplingPromise ?? Promise.resolve();
  }

  function refreshRoutesForBuckets(keys) {
    const refs = new Set();
    if (keys.has("*")) {
      for (const bucket of routeSampleBuckets.values()) {
        for (const ref of bucket) refs.add(ref);
      }
    } else {
      for (const key of keys) {
        for (const ref of routeSampleBuckets.get(key) ?? []) refs.add(ref);
      }
    }
    return queueSamples(refs);
  }

  function scheduleTerrainRefresh(keys) {
    for (const key of keys) changedBuckets.add(key);
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      const changed = new Set(changedBuckets);
      changedBuckets.clear();
      refreshRoutesForBuckets(changed).catch((error) => {
        console.warn("GPX terrain refresh failed", error);
      });
    }, TERRAIN_REFRESH_DELAY_MS);
  }

  function onLoadModel(event) {
    const changed = new Set();
    visitMeshes(event.scene, (mesh) => addTerrainMesh(mesh, changed));
    if (changed.size) scheduleTerrainRefresh(changed);
  }

  function onDisposeModel(event) {
    const changed = new Set();
    visitMeshes(event.scene, (mesh) => removeTerrainMesh(mesh, changed));
    if (changed.size) scheduleTerrainRefresh(changed);
  }

  function rebuildRoutes() {
    routeGeneration++;
    pendingSamples.clear();
    for (const route of routes) disposeRouteMeshes(route);
    routeSampleBuckets.clear();
    routes = activeTraces.map((trace) => makeRoute(trace, activeFollowTerrain)).filter(Boolean);
    const refs = [];
    for (const route of routes) {
      for (let i = 0; i < route.points.length; i++) {
        if (!Number.isFinite(route.heights[i])) addRouteSample(route, i, refs);
      }
      const chunkCount = Math.ceil((route.points.length - 1) / ROUTE_CHUNK_SIZE);
      for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex++) {
        renderRouteChunk(route, chunkIndex);
      }
    }
    if (routes.length) view.notifyChange(view.camera3D);
    return queueSamples(refs);
  }

  if (tilesLayer.tilesRenderer.forEachLoadedModel) {
    tilesLayer.tilesRenderer.forEachLoadedModel((scene) => {
      visitMeshes(scene, (mesh) => addTerrainMesh(mesh, new Set()));
    });
  } else {
    visitMeshes(tilesLayer.object3d, (mesh) => addTerrainMesh(mesh, new Set()));
  }
  view.scene.add(group);
  redrawActiveTraces = rebuildRoutes;
  rebuildRoutes();
  tilesLayer.addEventListener("load-model", onLoadModel);
  tilesLayer.addEventListener("dispose-model", onDisposeModel);

  return {
    group,
    dispose() {
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      tilesLayer.removeEventListener("load-model", onLoadModel);
      tilesLayer.removeEventListener("dispose-model", onDisposeModel);
      routeGeneration++;
      pendingSamples.clear();
      for (const route of routes) disposeRouteMeshes(route);
      group.removeFromParent();
      ribbonMaterial.dispose();
      if (redrawActiveTraces === rebuildRoutes) redrawActiveTraces = () => Promise.resolve();
    },
  };
}
