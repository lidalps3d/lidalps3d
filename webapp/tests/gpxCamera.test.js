import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";

globalThis.__API_BASE_URL__ = "";
vi.mock("../src/gpxOverlay.js", () => ({ setActiveTraces: vi.fn() }));
const { setActiveTraces } = await import("../src/gpxOverlay.js");
const { cumulativeDist, initGpsCamera, parseGpx, pointAt } = await import("../src/gpxCamera.js");

const GPX = `<?xml version="1.0"?>
<gpx version="1.1">
  <trk><trkseg>
    <trkpt lat="44.92" lon="6.35"><ele>3000</ele></trkpt>
    <trkpt lat="44.93" lon="6.36"><ele>3100</ele></trkpt>
  </trkseg>
  <trkseg>
    <trkpt lat="45.0" lon="6.4"/>
  </trkseg></trk>
</gpx>`;

afterEach(() => {
  document.getElementById("gpx-panel")?.remove();
  vi.unstubAllGlobals();
});

describe("parseGpx", () => {
  it("keeps segments of at least two points and records which elevations are present", () => {
    const segs = parseGpx(GPX);
    expect(segs).toHaveLength(1);
    expect(segs[0]).toEqual([
      { lat: 44.92, lon: 6.35, ele: 3000, hasElevation: true },
      { lat: 44.93, lon: 6.36, ele: 3100, hasElevation: true },
    ]);
  });

  it("falls back to route points when there is no track", () => {
    const segs = parseGpx(`<gpx><rte>
      <rtept lat="1" lon="2"/><rtept lat="3" lon="4"/>
    </rte></gpx>`);
    expect(segs[0].map((p) => p.ele)).toEqual([0, 0]);
    expect(segs[0].map((p) => p.hasElevation)).toEqual([false, false]);
    expect(segs[0][1]).toEqual({ lat: 3, lon: 4, ele: 0, hasElevation: false });
  });

  it("rejects garbage", () => {
    expect(() => parseGpx("not xml at all <")).toThrow();
  });
});

describe("pointAt", () => {
  const points = [
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(30, 0, 30),
    new THREE.Vector3(30, 40, 130),
  ];
  const cumDist = cumulativeDist(points);

  it("measures distance horizontally only", () => {
    expect(cumDist).toEqual([0, 30, 70]);
  });

  it("interpolates along the segment and clamps outside the track", () => {
    expect(pointAt(points, cumDist, 15).toArray()).toEqual([15, 0, 15]);
    expect(pointAt(points, cumDist, 50).toArray()).toEqual([30, 20, 80]);
    expect(pointAt(points, cumDist, -5).toArray()).toEqual([0, 0, 0]);
    expect(pointAt(points, cumDist, 999).toArray()).toEqual([30, 40, 130]);
  });
});

describe("initGpsCamera", () => {
  it("keeps playback within iTowns' pitch range and leaves the camera free afterward", async () => {
    setActiveTraces.mockClear();
    document.body.innerHTML = `
      <div id="gpx-panel">
        <span id="gpx-status"></span>
        <button id="gpx-play" disabled></button>
        <input id="gpx-pos" type="range" max="1000" disabled>
        <input id="gpx-speed" value="1">
        <input id="gpx-file" type="file">
        <input id="gpx-follow-ground" type="checkbox" checked>
      </div>`;
    let frame;
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback) => { frame = callback; }));

    const camera3D = new THREE.PerspectiveCamera();
    camera3D.position.set(123, 456, 789);
    camera3D.quaternion.setFromEuler(new THREE.Euler(0.2, 0.3, 0.4));
    const position = camera3D.position.clone();
    const quaternion = camera3D.quaternion.clone();
    const controls = {
      enabled: true,
      minZenithAngle: THREE.MathUtils.degToRad(5),
      maxZenithAngle: THREE.MathUtils.degToRad(80),
    };
    const view = { camera3D, controls, notifyChange: vi.fn() };
    initGpsCamera(view, { object3d: new THREE.Group() });

    const fileInput = document.getElementById("gpx-file");
    const loadFile = async () => {
      const file = { text: vi.fn().mockResolvedValue(GPX) };
      Object.defineProperty(fileInput, "files", { configurable: true, value: [file] });
      fileInput.dispatchEvent(new Event("change"));
      await vi.waitFor(() => expect(file.text).toHaveBeenCalled());
      await vi.waitFor(() => expect(document.getElementById("gpx-status").textContent).toContain("points"));
    };

    await loadFile();
    expect(setActiveTraces).toHaveBeenLastCalledWith(
      expect.arrayContaining([expect.arrayContaining([
        expect.arrayContaining([expect.any(Number), expect.any(Number), 3000]),
        expect.arrayContaining([expect.any(Number), expect.any(Number), 3100]),
      ])]),
      { followTerrain: true },
    );
    expect(controls.enabled).toBe(true);
    expect(camera3D.position.equals(position)).toBe(true);
    expect(camera3D.quaternion.equals(quaternion)).toBe(true);

    const followGround = document.getElementById("gpx-follow-ground");
    followGround.checked = false;
    followGround.dispatchEvent(new Event("change"));
    expect(setActiveTraces).toHaveBeenLastCalledWith(expect.any(Array), { followTerrain: false });

    document.getElementById("gpx-play").click();
    expect(controls.enabled).toBe(false);
    frame(performance.now() + 100);
    const cameraDirection = new THREE.Vector3(0, 0, -1).applyQuaternion(camera3D.quaternion);
    const zenithAngle = Math.acos(THREE.MathUtils.clamp(-cameraDirection.z, -1, 1));
    expect(zenithAngle).toBeGreaterThan(controls.minZenithAngle);
    expect(zenithAngle).toBeLessThan(controls.maxZenithAngle - THREE.MathUtils.degToRad(1));

    document.getElementById("gpx-play").click();
    expect(controls.enabled).toBe(true);
    await loadFile();
    expect(controls.enabled).toBe(true);
    expect(camera3D.position.equals(position)).toBe(false);
  });
});
