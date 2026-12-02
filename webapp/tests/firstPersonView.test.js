import * as itowns from "itowns";
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  enterFirstPerson,
  EXIT_VIEW_DISTANCE,
  EXIT_VIEW_ZENITH,
} = await import("../src/firstPersonView.js");

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("first-person camera transitions", () => {
  it("starts looking horizontally and exits looking down from a zoomed-out position", async () => {
    vi.stubGlobal("Worker", class {
      postMessage() { }
      terminate() { }
    });

    const camera3D = new THREE.PerspectiveCamera();
    camera3D.up.set(0, 0, 1);
    camera3D.position.set(0, -100, 100);
    camera3D.lookAt(0, 0, 0);

    const requesters = new Map();
    const view = {
      camera3D,
      controls: { enabled: true, _handlerUpdate: vi.fn() },
      addFrameRequester: vi.fn((event, callback) => requesters.set(event, callback)),
      removeFrameRequester: vi.fn(),
      notifyChange: vi.fn(),
      domElement: document.createElement("div"),
    };
    const tilesLayer = { tilesRenderer: { forEachLoadedModel: vi.fn() } };

    const spawnPoint = new THREE.Vector3(10, 20, 100);
    const exit = await enterFirstPerson(view, tilesLayer, spawnPoint);
    requesters.get(itowns.MAIN_LOOP_EVENTS.BEFORE_RENDER)(16);

    const walkDirection = camera3D.getWorldDirection(new THREE.Vector3());
    expect(Math.abs(walkDirection.z)).toBeLessThan(1e-10);

    exit();

    const exitDirection = camera3D.getWorldDirection(new THREE.Vector3());
    expect(exitDirection.z).toBeLessThan(0);
    expect(camera3D.position.z).toBeCloseTo(
      spawnPoint.z + EXIT_VIEW_DISTANCE * Math.cos(EXIT_VIEW_ZENITH),
    );
    expect(view.controls.enabled).toBe(true);
  });
});
