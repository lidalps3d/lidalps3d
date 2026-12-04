import { afterEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import {
  initEnvironment,
  SHADOW_GROUND_Z,
  SHADOW_TEXEL_SIZE,
  snapShadowTargetToTexelGrid,
} from "../src/environment.js";
import { getSunDirection } from "../src/sunLighting.js";

afterEach(() => vi.unstubAllGlobals());

function createEnvironment() {
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ fillRect() {} }),
  };
  vi.stubGlobal("document", { createElement: () => canvas });
  const view = {
    mainLoop: { gfxEngine: { renderer: { shadowMap: {} } } },
    scene: new THREE.Scene(),
    camera3D: new THREE.PerspectiveCamera(),
    addFrameRequester() {},
    notifyChange() {},
  };
  return initEnvironment(view);
}

describe("shadow target stabilization", () => {
  it("snaps sub-texel target movement to the same light-space grid point", () => {
    const right = new THREE.Vector3(Math.SQRT1_2, Math.SQRT1_2, 0);
    const up = new THREE.Vector3(-Math.SQRT1_2, Math.SQRT1_2, 0);
    const target = new THREE.Vector3()
      .addScaledVector(right, SHADOW_TEXEL_SIZE * 1.2)
      .addScaledVector(up, SHADOW_TEXEL_SIZE * 2.2)
      .setZ(SHADOW_GROUND_Z);
    const nearbyTarget = target.clone()
      .addScaledVector(right, SHADOW_TEXEL_SIZE * 0.25)
      .addScaledVector(up, SHADOW_TEXEL_SIZE * 0.25);

    snapShadowTargetToTexelGrid(target, right, up, SHADOW_TEXEL_SIZE);
    snapShadowTargetToTexelGrid(nearbyTarget, right, up, SHADOW_TEXEL_SIZE);

    expect(nearbyTarget.distanceTo(target)).toBeCloseTo(0);
    expect(target.dot(right)).toBeCloseTo(Math.round(1.2) * SHADOW_TEXEL_SIZE);
    expect(target.dot(up)).toBeCloseTo(Math.round(2.2) * SHADOW_TEXEL_SIZE);
    expect(target.z).toBe(SHADOW_GROUND_Z);
  });
});

describe("simple sun direction", () => {
  it("uses east and west azimuths at 70 degrees elevation", () => {
    const { setLightingMode, setSimpleSunDirection } = createEnvironment();
    const expectedHorizontal = Math.cos(THREE.MathUtils.degToRad(70));
    const expectedVertical = Math.sin(THREE.MathUtils.degToRad(70));

    expect(() => setLightingMode("relief")).toThrow("Unknown lighting mode: relief");
    setLightingMode("simple");
    setSimpleSunDirection("east");
    expect(getSunDirection().x).toBeCloseTo(expectedHorizontal);
    expect(getSunDirection().y).toBeCloseTo(0);
    expect(getSunDirection().z).toBeCloseTo(expectedVertical);

    setSimpleSunDirection("west");
    expect(getSunDirection().x).toBeCloseTo(-expectedHorizontal);
    expect(getSunDirection().y).toBeCloseTo(0);
    expect(getSunDirection().z).toBeCloseTo(expectedVertical);
  });
});
