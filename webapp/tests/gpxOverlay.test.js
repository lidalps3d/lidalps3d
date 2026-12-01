import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localToMerc } from "../src/workFrame.js";

const { installGpxOverlay, setActiveTraces } = await import("../src/gpxOverlay.js");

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

  it("draws smooth terrain-following lines that render over other geometry", async () => {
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

    const start = localToMerc(0, 0);
    const end = localToMerc(100, 50);
    const update = setActiveTraces([[ [...start, 9000], [...end, 9000] ]]);
    expect(overlay.group.children).toHaveLength(0);
    await update;

    expect(overlay.group.children).toHaveLength(2);
    expect(overlay.group.children[0].material.depthTest).toBe(false);
    expect(overlay.group.children[1].material.depthTest).toBe(true);
    for (const line of overlay.group.children) {
      expect(line.material.depthWrite).toBe(false);
      expect(line.frustumCulled).toBe(false);
      const startAttribute = line.geometry.getAttribute("instanceStart");
      expect(startAttribute.count).toBeGreaterThan(1);
      for (let i = 0; i < startAttribute.count; i++) {
        expect(startAttribute.getZ(i)).toBeCloseTo(126);
      }
    }
    expect(overlay.group.children[0].renderOrder).toBeLessThan(overlay.group.children[1].renderOrder);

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

  it("limits terrain raycasts for a 100 km route", async () => {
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

    await setActiveTraces([[localToMerc(0, 0), localToMerc(100_000, 0)]]);

    expect(overlay.group.children.length).toBeGreaterThan(2);
    expect(raycasts.mock.calls.length).toBeLessThan(2500);
  });
});
