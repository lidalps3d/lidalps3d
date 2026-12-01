import * as THREE from "three";
import { Line2 } from "three/addons/lines/Line2.js";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { mercToLocal } from "./workFrame.js";

const SAMPLE_SPACING = 20;
const MAX_SAMPLES = 20_000;
const HEIGHT_SAMPLE_STRIDE = 3;
const MAX_SAMPLES_PER_FRAME = 128;
const SAMPLE_BUDGET_MS = 5;
const ROUTE_CHUNK_SIZE = MAX_SAMPLES_PER_FRAME;
const TERRAIN_BUCKET_SIZE = 1_000;
const MAX_BUCKETS_PER_MESH = 4_096;
const RAY_START_Z = 10_000;
const RAY_FAR = 20_000;
const TERRAIN_LIFT = 3;
const TERRAIN_REFRESH_DELAY_MS = 150;

let activeTraces = [];
let redrawActiveTraces = () => Promise.resolve();

function resampleTrace(trace) {
  const points = [];
  for (const [mx, my] of trace) {
    if (!Number.isFinite(mx) || !Number.isFinite(my)) continue;
    const [x, y] = mercToLocal([mx, my]);
    const point = new THREE.Vector3(x, y, 0);
    if (!points.length || point.distanceToSquared(points[points.length - 1]) > 1e-4) {
      points.push(point);
    }
  }
  if (points.length < 2) return [];

  const curve = new THREE.CatmullRomCurve3(points, false, "centripetal");
  const divisions = Math.min(
    MAX_SAMPLES,
    Math.max(points.length * 2, Math.ceil(curve.getLength() / SAMPLE_SPACING)),
  );
  return curve.getPoints(divisions);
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

function lineMaterial({ color, linewidth, opacity, depthTest }) {
  return new LineMaterial({
    color,
    linewidth,
    opacity,
    transparent: true,
    depthTest,
    depthWrite: false,
    toneMapped: false,
  });
}

function addLine(group, geometry, material, renderOrder) {
  const line = new Line2(geometry, material);
  line.computeLineDistances();
  line.renderOrder = renderOrder;
  line.frustumCulled = false;
  group.add(line);
}

function bucketKey(x, y) {
  return `${Math.floor(x / TERRAIN_BUCKET_SIZE)}:${Math.floor(y / TERRAIN_BUCKET_SIZE)}`;
}

function boxContainsXY(box, x, y) {
  return x >= box.min.x && x <= box.max.x && y >= box.min.y && y <= box.max.y;
}

export function setActiveTraces(traces) {
  activeTraces = traces;
  const update = redrawActiveTraces();
  update.catch((error) => console.warn("GPX terrain sampling failed", error));
  return update;
}

export function installGpxOverlay(view, tilesLayer) {
  const group = new THREE.Group();
  const underlayMaterial = lineMaterial({
    color: 0xf52e2e, linewidth: 4, opacity: 0.22, depthTest: false,
  });
  const visibleMaterial = lineMaterial({
    color: 0xf52e2e, linewidth: 4, opacity: 0.95, depthTest: true,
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

  function updateResolution() {
    const { clientWidth, clientHeight } = view.domElement;
    const width = clientWidth || window.innerWidth;
    const height = clientHeight || window.innerHeight;
    underlayMaterial.resolution.set(width, height);
    visibleMaterial.resolution.set(width, height);
  }

  function disposeRouteLines(route) {
    for (const [chunkIndex, lines] of route.chunks) {
      for (const line of lines) {
        group.remove(line);
        line.geometry.dispose();
      }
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
    const lines = route.chunks.get(chunkIndex);
    if (!lines) return;
    for (const line of lines) {
      group.remove(line);
      line.geometry.dispose();
    }
    route.chunks.delete(chunkIndex);
  }

  function renderRouteChunk(route, chunkIndex) {
    const first = chunkIndex * ROUTE_CHUNK_SIZE;
    const start = Math.max(0, first - 1);
    const end = Math.min(route.points.length, first + ROUTE_CHUNK_SIZE + 1);
    const heights = route.heights.slice(start, end);
    if (heights.length < 2 || !fillMissingHeights(heights)) {
      disposeRouteChunk(route, chunkIndex);
      return;
    }

    const positions = [];
    for (let i = start; i < end; i++) {
      positions.push(route.points[i].x, route.points[i].y, heights[i - start] + TERRAIN_LIFT);
    }

    disposeRouteChunk(route, chunkIndex);
    const underlayGeometry = new LineGeometry().setPositions(positions);
    const visibleGeometry = new LineGeometry().setPositions(positions);
    addLine(group, underlayGeometry, underlayMaterial, 10_000);
    addLine(group, visibleGeometry, visibleMaterial, 10_001);
    route.chunks.set(chunkIndex, group.children.slice(-2));
  }

  function makeRoute(trace) {
    const points = resampleTrace(trace);
    if (points.length < 2) return null;
    const route = { points, heights: Array(points.length).fill(null), chunks: new Map() };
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
    for (const route of routes) disposeRouteLines(route);
    routeSampleBuckets.clear();
    routes = activeTraces.map(makeRoute).filter(Boolean);
    const refs = [];
    for (const route of routes) {
      for (let i = 0; i < route.points.length; i += HEIGHT_SAMPLE_STRIDE) {
        addRouteSample(route, i, refs);
      }
      const lastIndex = route.points.length - 1;
      if ((lastIndex % HEIGHT_SAMPLE_STRIDE) !== 0) addRouteSample(route, lastIndex, refs);
    }
    return queueSamples(refs);
  }

  updateResolution();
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
  window.addEventListener("resize", updateResolution);
  tilesLayer.addEventListener("load-model", onLoadModel);
  tilesLayer.addEventListener("dispose-model", onDisposeModel);

  return {
    group,
    dispose() {
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      tilesLayer.removeEventListener("load-model", onLoadModel);
      tilesLayer.removeEventListener("dispose-model", onDisposeModel);
      window.removeEventListener("resize", updateResolution);
      routeGeneration++;
      pendingSamples.clear();
      for (const route of routes) disposeRouteLines(route);
      group.removeFromParent();
      underlayMaterial.dispose();
      visibleMaterial.dispose();
      if (redrawActiveTraces === rebuildRoutes) redrawActiveTraces = () => {};
    },
  };
}
