import { describe, expect, it } from "vitest";
import * as THREE from "three";
import {
  SHADOW_GROUND_Z,
  SHADOW_TEXEL_SIZE,
  snapShadowTargetToTexelGrid,
} from "../src/environment.js";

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
