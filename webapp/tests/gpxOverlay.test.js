import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localToMerc } from "../src/workFrame.js";
import {
  installGpxOverlay,
  RIBBON_HALF_HEIGHT,
  RIBBON_HALF_WIDTH,
  RIBBON_OPACITY,
  setActiveTraces,
} from "../src/gpxOverlay.js";

function flatTerrain(z, halfX = 1000, halfY = 1000) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute([
    -halfX, -halfY, z,
    halfX, -halfY, z,
    halfX, halfY, z,
    -halfX, halfY, z,
  ], 3));
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
  const object3d = new THREE.Group();
  object3d.add(mesh);
  return object3d;
}

describe("gpx terrain overlay", () => {
  let overlay;

  afterEach(() => {
    setActiveTraces([]);
    overlay?.dispose();
    overlay = null;
    vi.restoreAllMocks();
  });

  it("draws a translucent, occluded terrain ribbon without adding route points", async () => {
    const view = {
      scene: new THREE.Scene(),
      domElement: { clientWidth: 800, clientHeight: 600 },
      camera3D: new THREE.PerspectiveCamera(),
      notifyChange: vi.fn(),
    };
    const tilesLayer = new THREE.EventDispatcher();
    tilesLayer.object3d = flatTerrain(123);
    tilesLayer.tilesRenderer = new THREE.EventDispatcher();
    overlay = installGpxOverlay(view, tilesLayer);

    const trace = [
      localToMerc(0, 0),
      localToMerc(50, 20),
      localToMerc(100, 50),
    ];
    const update = setActiveTraces([trace]);
    expect(overlay.group.children).toHaveLength(0);
    await update;

    expect(overlay.group.children).toHaveLength(1);
    const ribbon = overlay.group.children[0];
    expect(ribbon.material.depthTest).toBe(true);
    expect(ribbon.material.transparent).toBe(true);
    expect(ribbon.material.opacity).toBe(RIBBON_OPACITY);
    expect(ribbon.material.depthWrite).toBe(false);
    expect(ribbon.frustumCulled).toBe(false);
    const positions = ribbon.geometry.getAttribute("position");
    expect(positions.count).toBe(trace.length * 4);
    expect(ribbon.geometry.index.count).toBe((trace.length - 1) * 24);
    for (let i = 0; i < trace.length; i++) {
      const base = i * 4;
      expect(positions.getZ(base)).toBeCloseTo(123 - RIBBON_HALF_HEIGHT);
      expect(positions.getZ(base + 1)).toBeCloseTo(123 + RIBBON_HALF_HEIGHT);
      expect(positions.getZ(base + 2)).toBeCloseTo(123 - RIBBON_HALF_HEIGHT);
      expect(positions.getZ(base + 3)).toBeCloseTo(123 + RIBBON_HALF_HEIGHT);
      const width = Math.hypot(
        positions.getX(base) - positions.getX(base + 2),
        positions.getY(base) - positions.getY(base + 2),
      );
      expect(width).toBeCloseTo(2 * RIBBON_HALF_WIDTH);
    }

    setActiveTraces([]);
    expect(overlay.group.children).toHaveLength(0);
  });

  it("raycasts only terrain meshes whose bounding boxes contain route samples", async () => {
    const view = {
      scene: new THREE.Scene(),
      domElement: { clientWidth: 800, clientHeight: 600 },
      camera3D: new THREE.PerspectiveCamera(),
      notifyChange: vi.fn(),
    };
    const tilesLayer = new THREE.EventDispatcher();
    tilesLayer.object3d = flatTerrain(123);
    const distantTerrain = flatTerrain(999);
    distantTerrain.position.x = 5_000;
    tilesLayer.object3d.add(distantTerrain);
    tilesLayer.tilesRenderer = new THREE.EventDispatcher();
    const raycasts = vi.spyOn(THREE.Raycaster.prototype, "intersectObjects");
    overlay = installGpxOverlay(view, tilesLayer);

    const start = localToMerc(0, 0);
    const end = localToMerc(100, 50);
    const update = setActiveTraces([[start, end]]);
    expect(raycasts).not.toHaveBeenCalled();
    await update;

    expect(raycasts).toHaveBeenCalled();
    expect(raycasts.mock.calls.every(([meshes]) => meshes.length === 1)).toBe(true);
  });

  it("does not add vertices to a long route", async () => {
    const view = {
      scene: new THREE.Scene(),
      domElement: { clientWidth: 800, clientHeight: 600 },
      camera3D: new THREE.PerspectiveCamera(),
      notifyChange: vi.fn(),
    };
    const tilesLayer = new THREE.EventDispatcher();
    tilesLayer.object3d = flatTerrain(123, 100_000, 1000);
    tilesLayer.tilesRenderer = new THREE.EventDispatcher();
    const raycasts = vi.spyOn(THREE.Raycaster.prototype, "intersectObjects");
    overlay = installGpxOverlay(view, tilesLayer);

    const trace = [
      localToMerc(0, 0),
      localToMerc(50_000, 0),
      localToMerc(100_000, 0),
    ];
    await setActiveTraces([trace]);

    expect(overlay.group.children).toHaveLength(1);
    expect(overlay.group.children[0].geometry.getAttribute("position").count).toBe(trace.length * 4);
    expect(overlay.group.children[0].geometry.index.count).toBe((trace.length - 1) * 24);
    expect(raycasts).toHaveBeenCalledTimes(trace.length);
  });

  it("uses GPX elevations when ground following is off and samples terrain where ele is missing", async () => {
    const view = {
      scene: new THREE.Scene(),
      domElement: { clientWidth: 800, clientHeight: 600 },
      camera3D: new THREE.PerspectiveCamera(),
      notifyChange: vi.fn(),
    };
    const tilesLayer = new THREE.EventDispatcher();
    tilesLayer.object3d = flatTerrain(123);
    tilesLayer.tilesRenderer = new THREE.EventDispatcher();
    const raycasts = vi.spyOn(THREE.Raycaster.prototype, "intersectObjects");
    overlay = installGpxOverlay(view, tilesLayer);

    const trace = [
      [...localToMerc(0, 0), 210],
      [...localToMerc(50, 20), null],
      [...localToMerc(100, 50), 0],
    ];
    await setActiveTraces([trace], { followTerrain: false });

    expect(raycasts).toHaveBeenCalledTimes(1);
    const positions = overlay.group.children[0].geometry.getAttribute("position");
    expect(positions.getZ(0)).toBe(210 - RIBBON_HALF_HEIGHT);
    expect(positions.getZ(1)).toBe(210 + RIBBON_HALF_HEIGHT);
    expect(positions.getZ(4)).toBe(123 - RIBBON_HALF_HEIGHT);
    expect(positions.getZ(5)).toBe(123 + RIBBON_HALF_HEIGHT);
    expect(positions.getZ(8)).toBe(-RIBBON_HALF_HEIGHT);
    expect(positions.getZ(9)).toBe(RIBBON_HALF_HEIGHT);
  });
});
