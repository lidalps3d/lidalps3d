import { afterEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";

vi.mock("../src/deviceInfo.js", () => ({ IS_MOBILE: false }));

const { mercBounds } = await import("../src/wmts.js");
const { installWmtsDraping } = await import("../src/tilesTexture.js");
const {
  latestSentinelDate,
  latestSentinelDateAt,
  sentinelTexture,
  setMapSource,
  wmtsTexture,
} = await import("../src/wmtsTextures.js");
const {
  buildVerticalDiffuseMaterial,
  replaceMeshMaterial,
  setTerrainLightingMode,
} = await import("../src/layers.js");

function requestedTile(url) {
  const p = new URLSearchParams(url.split("?")[1]);
  return { z: p.get("TILEMATRIX"), x: p.get("TILECOL"), y: p.get("TILEROW"), layer: p.get("LAYER") };
}

const OK = { ok: true, status: 200, blob: () => Promise.resolve({}) };
const NOT_FOUND = { ok: false, status: 404 };

function stubFetch(urls, respond = () => OK) {
  vi.stubGlobal("fetch", (url) => {
    urls.push(url);
    return Promise.resolve(respond(url));
  });
  vi.stubGlobal("createImageBitmap", () => Promise.resolve({ width: 256, height: 256 }));
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("wmtsTexture", () => {
  it("applies lighting mode changes to existing and newly built terrain materials", () => {
    const existing = buildVerticalDiffuseMaterial(null);
    expect(existing.uniforms.uLightingMode.value).toBe(0);

    setTerrainLightingMode("sun");
    expect(existing.uniforms.uLightingMode.value).toBe(1);

    const future = buildVerticalDiffuseMaterial(null);
    expect(future.uniforms.uLightingMode.value).toBe(1);

    setTerrainLightingMode("relief");
    replaceMeshMaterial({ material: existing }, future);
    replaceMeshMaterial({ material: future }, null);
  });

  it("fetches one level coarser, so one source tile serves four terrain tiles", async () => {
    const urls = [];
    stubFetch(urls);
    const source = wmtsTexture(1057, 736, 11, "ortho");
    await source.texture;
    expect(urls.length).toBe(1);
    expect(requestedTile(urls[0])).toEqual({ z: "10", x: "528", y: "368", layer: "ORTHOIMAGERY.ORTHOPHOTOS" });
    expect(source.key).toEqual({ z: 10, x: 528, y: 368 });
  });

  it("gives the four terrain tiles of one source tile the same texture", async () => {
    const urls = [];
    stubFetch(urls);
    const textures = await Promise.all([
      wmtsTexture(2000, 1500, 11, "ortho").texture,
      wmtsTexture(2001, 1500, 11, "ortho").texture,
      wmtsTexture(2000, 1501, 11, "ortho").texture,
      wmtsTexture(2001, 1501, 11, "ortho").texture,
    ]);
    expect(urls.length).toBe(1);
    expect(new Set(textures).size).toBe(1);
  });

  it("returns the key of the source tile, not of the tile asked for", () => {
    stubFetch([]);
    expect(wmtsTexture(4000, 3000, 20, "plan").key).toEqual({ z: 17, x: 500, y: 375 });
  });

  it("fetches the mountain-slope layer at the exact extent of the selected map tile", async () => {
    const urls = [];
    stubFetch(urls);
    const source = wmtsTexture(4000, 3000, 20, "slopes");
    await source.texture;
    const params = new URLSearchParams(urls[0].split("?")[1]);
    expect(requestedTile(urls[0])).toEqual({
      z: "16",
      x: "250",
      y: "187",
      layer: "GEOGRAPHICALGRIDSYSTEMS.SLOPES.MOUNTAIN",
    });
    expect(params.get("TILEMATRIXSET")).toBe("PM_0_16");
  });

  it("uses the highest matrix advertised by the slope layer", () => {
    expect(wmtsTexture(4000, 3000, 20, "slopes").key).toEqual({ z: 16, x: 250, y: 187 });
  });

  it("registers one latest Sentinel mosaic for 15 days and requests a Web Mercator image tile", async () => {
    const requests = [];
    vi.stubGlobal("fetch", (url, options) => {
      requests.push({ url: String(url), options });
      if (String(url).endsWith("/mosaic/register")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ id: "latest-test" }) });
      }
      return Promise.resolve(OK);
    });
    vi.stubGlobal("createImageBitmap", () => Promise.resolve({ width: 256, height: 256 }));
    setMapSource("sentinel");

    const source = sentinelTexture(4000, 3000, 20);
    await source.texture;

    expect(source.key).toEqual({ z: 17, x: 500, y: 375 });
    expect(requests).toHaveLength(2);
    const search = JSON.parse(requests[0].options.body);
    const [from, to] = search.datetime.split("/").map(Date.parse);
    expect(to - from).toBe(15 * 24 * 60 * 60 * 1000);
    expect(search.collections).toEqual(["sentinel-2-l2a"]);
    expect(search.sortby).toEqual([{ field: "properties.datetime", direction: "desc" }]);
    const tileUrl = new URL(requests[1].url);
    expect(tileUrl.pathname).toContain("/mosaic/latest-test/tiles/WebMercatorQuad/17/500/375.png");
    expect(tileUrl.searchParams.get("collection")).toBe("sentinel-2-l2a");
    expect(tileUrl.searchParams.get("assets")).toBe("visual");
    setMapSource("ortho");
  });

  it("returns the date of the latest Sentinel scene within the 15-day window", async () => {
    const now = new Date();
    const sceneDate = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const requests = [];
    vi.stubGlobal("fetch", (url, options) => {
      requests.push({ url: String(url), options });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ features: [{ properties: { datetime: sceneDate } }] }),
      });
    });

    await expect(latestSentinelDate()).resolves.toBe(sceneDate);
    expect(requests[0].url).toBe("https://planetarycomputer.microsoft.com/api/stac/v1/search");
    const search = JSON.parse(requests[0].options.body);
    const [from, to] = search.datetime.split("/").map(Date.parse);
    expect(to - from).toBe(15 * 24 * 60 * 60 * 1000);
    expect(search.limit).toBe(1);
  });

  it("looks up and caches the latest scene date for the center image tile", async () => {
    const urls = [];
    const sceneDate = "2026-11-29T10:34:01.025Z";
    vi.stubGlobal("fetch", (url, options) => {
      urls.push({ url: String(url), options });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ features: [{ properties: { datetime: sceneDate } }] }),
      });
    });

    await expect(latestSentinelDateAt(6.75539, 45.41508, "center-tile")).resolves.toBe(sceneDate);
    await expect(latestSentinelDateAt(6.7554, 45.4151, "center-tile")).resolves.toBe(sceneDate);
    expect(urls).toHaveLength(1);
    const search = JSON.parse(urls[0].options.body);
    expect(search.intersects).toEqual({ type: "Point", coordinates: [6.75539, 45.41508] });
    expect(search).not.toHaveProperty("bbox");
  });

  it("rejects on a 404 and drops the entry, so a later call retries", async () => {
    const urls = [];
    stubFetch(urls, () => NOT_FOUND);
    await expect(wmtsTexture(1, 2, 3, "plan").texture).rejects.toThrow();
    await expect(wmtsTexture(1, 2, 3, "plan").texture).rejects.toThrow();
    expect(urls.length).toBe(2);
  });

  it("releases a cached texture after switching layers and its last material is replaced", async () => {
    stubFetch([]);
    setMapSource("ortho");
    const texture = await wmtsTexture(10, 20, 7).texture;
    const mesh = { material: buildVerticalDiffuseMaterial(texture) };
    let disposeCount = 0;
    texture.addEventListener("dispose", () => { disposeCount++; });

    setMapSource("plan");
    expect(disposeCount).toBe(0);
    replaceMeshMaterial(mesh, buildVerticalDiffuseMaterial(null));
    expect(disposeCount).toBe(1);
  });

  it("does not let an old failed fetch evict the cache entry from a later layer switch", async () => {
    const pending = [];
    const urls = [];
    vi.stubGlobal("fetch", (url) => {
      urls.push(url);
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    });
    vi.stubGlobal("createImageBitmap", () => Promise.resolve({ width: 256, height: 256 }));
    setMapSource("ortho");
    const oldRequest = wmtsTexture(10, 20, 7).texture;
    setMapSource("plan");
    setMapSource("ortho");
    const currentRequest = wmtsTexture(10, 20, 7).texture;

    pending[0].reject(new Error("stale request failed"));
    await expect(oldRequest).rejects.toThrow("stale request failed");
    expect(wmtsTexture(10, 20, 7).texture).toBe(currentRequest);
    expect(urls).toHaveLength(2);

    pending[1].resolve(OK);
    await currentRequest;
  });

  it("replaces a stale Sentinel image when the selected source tile fails", async () => {
    vi.stubGlobal("fetch", (url) => {
      if (String(url).endsWith("/mosaic/register")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ id: "failed-test" }) });
      }
      return Promise.resolve(NOT_FOUND);
    });
    setMapSource("sentinel");

    const listeners = new Map();
    const tilesLayer = {
      tilesRenderer: { registerPlugin: vi.fn() },
      addEventListener: (name, listener) => listeners.set(name, listener),
    };
    const view = { notifyChange: vi.fn() };
    const oldTexture = new THREE.Texture();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute([
      -1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0,
    ], 3));
    geometry.setIndex([0, 1, 2, 0, 2, 3]);
    const mesh = new THREE.Mesh(
      geometry,
      buildVerticalDiffuseMaterial(oldTexture, null, 0.5, undefined, true),
    );
    mesh.userData.tileTransform = new THREE.Matrix4();
    const scene = new THREE.Group();
    scene.add(mesh);

    installWmtsDraping(view, tilesLayer);
    listeners.get("load-model")({
      tile: { content: { uri: "1008.6384/0/0.0.glb" } },
      scene,
    });

    await vi.waitFor(() => {
      expect(mesh.material.defines).toMatchObject({ NO_TEXTURE: 1 });
    });
    expect(mesh.material.defines).not.toHaveProperty("SENTINEL_NODATA");
  });
});

describe("mercBounds", () => {
  it("covers the full Web Mercator extent at level 0", () => {
    const { x0, y0, s } = mercBounds(0, 0, 0);
    expect(x0).toBeCloseTo(-20037508.342789244, 3);
    expect(y0).toBeCloseTo(-20037508.342789244, 3);
    expect(s).toBeCloseTo(2 * 20037508.342789244, 3);
  });

  it("halves in size each level, tiling without gaps", () => {
    const a = mercBounds(5, 3, 3);
    const b = mercBounds(6, 6, 6);
    expect(b.s).toBeCloseTo(a.s / 2, 6);
    expect(b.x0).toBeCloseTo(a.x0, 6);
    expect(b.y0).toBeCloseTo(a.y0 + a.s / 2, 6);
  });
});
