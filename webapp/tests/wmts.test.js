import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import geoConstants from "../../geo_constants.json";

vi.mock("../src/deviceInfo.js", () => ({ IS_MOBILE: false }));

const {
  effectiveTile,
  mercBounds,
  WMTS_SOURCE_MAX_ZOOM,
  WMTS_SOURCE_MAX_ZOOM_ORTHO,
  WMTS_SOURCE_MAX_ZOOM_SLOPES,
} = await import("../src/wmts.js");
const { installWmtsDraping } = await import("../src/tilesTexture.js");
const {
  latestSentinelDate,
  latestSentinelDateAt,
  MAX_CONCURRENT_TILE_REQUESTS,
  SENTINEL_DATA_MAX_AGE_MS,
  SENTINEL_MAX_CLOUD_COVER,
  sentinelTexture,
  setMapSource,
  wmtsTexture,
} = await import("../src/wmtsTextures.js");
const {
  buildVerticalDiffuseMaterial,
  replaceMeshMaterial,
  DEFAULT_TERRAIN_AMBIENT_INTENSITY,
  DEFAULT_TERRAIN_DIRECTIONAL_INTENSITY,
  DEFAULT_TERRAIN_FILL_LIGHT_RATIO,
  setTerrainDirectionalIntensity,
  setTerrainLightingParameters,
} = await import("../src/layers.js");

function expectedSourceTile(x, y, z, maxZoom) {
  const sourceZ = Math.min(z - 1, maxZoom);
  const scale = 2 ** (z - sourceZ);
  return {
    z: sourceZ,
    x: Math.floor(x / scale),
    y: Math.floor(y / scale),
  };
}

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
  it("uses ambient, sky fill, and opposing directional lights without the snow threshold", () => {
    const existing = buildVerticalDiffuseMaterial(null);
    expect(existing.uniforms.uDirectionalIntensity.value).toBeCloseTo(DEFAULT_TERRAIN_DIRECTIONAL_INTENSITY);
    expect(existing.uniforms.uAmbientIntensity.value).toBeCloseTo(DEFAULT_TERRAIN_AMBIENT_INTENSITY);
    expect(existing.uniforms.uFillLightRatio.value).toBeCloseTo(DEFAULT_TERRAIN_FILL_LIGHT_RATIO);
    expect(existing.fragmentShader).toContain("vec3 fillDirection = normalize(vec3(-uSunDir.x, -uSunDir.y, uSunDir.z))");
    expect(existing.fragmentShader).toContain("vec3 ambient = SKY_COLOR * uAmbientIntensity * hemisphere");
    expect(existing.fragmentShader).toContain("vec3 lighting = ambient + vec3(direct + fill)");
    expect(existing.fragmentShader).toContain("float sunlight = sunVisible * max(0.0, uSunDir.z)");
    expect(existing.fragmentShader).not.toContain("terrainSlope");
    expect(existing.fragmentShader).not.toContain("SNOW_MAX_SLOPE");
    expect(existing.fragmentShader).not.toContain("uLightingMode");

    setTerrainDirectionalIntensity(0.75);
    expect(existing.uniforms.uDirectionalIntensity.value).toBeCloseTo(0.75);

    const future = buildVerticalDiffuseMaterial(null);
    expect(future.uniforms.uDirectionalIntensity.value).toBeCloseTo(0.75);

    setTerrainLightingParameters(0.3, DEFAULT_TERRAIN_FILL_LIGHT_RATIO);
    expect(existing.uniforms.uAmbientIntensity.value).toBeCloseTo(0.3);
    expect(existing.uniforms.uFillLightRatio.value).toBeCloseTo(DEFAULT_TERRAIN_FILL_LIGHT_RATIO);
    expect(future.uniforms.uAmbientIntensity.value).toBeCloseTo(0.3);

    setTerrainDirectionalIntensity(DEFAULT_TERRAIN_DIRECTIONAL_INTENSITY);
    setTerrainLightingParameters(DEFAULT_TERRAIN_AMBIENT_INTENSITY, DEFAULT_TERRAIN_FILL_LIGHT_RATIO);
    replaceMeshMaterial({ material: existing }, future);
    replaceMeshMaterial({ material: future }, null);
  });

  it("applies highlight-optimized true-color only to Sentinel materials", () => {
    const sentinel = buildVerticalDiffuseMaterial(new THREE.Texture(), null, undefined, undefined, true);
    const aerial = buildVerticalDiffuseMaterial(new THREE.Texture());

    expect(sentinel.defines).toHaveProperty("SENTINEL_HIGHLIGHT_OPTIMIZED", 1);
    expect(sentinel.fragmentShader).toContain("pow(max(c.rgb * 0.6, vec3(0.0)), vec3(1.0 / 3.0))");
    expect(aerial.defines).not.toHaveProperty("SENTINEL_HIGHLIGHT_OPTIMIZED");

    replaceMeshMaterial({ material: sentinel }, null);
    replaceMeshMaterial({ material: aerial }, null);
  });

  it("fetches one level coarser, so one source tile serves four terrain tiles", async () => {
    const urls = [];
    stubFetch(urls);
    const source = wmtsTexture(1057, 736, 11, "ortho");
    await source.texture;
    expect(urls.length).toBe(1);
    const expectedKey = expectedSourceTile(1057, 736, 11, WMTS_SOURCE_MAX_ZOOM_ORTHO);
    expect(requestedTile(urls[0])).toEqual({
      z: String(expectedKey.z),
      x: String(expectedKey.x),
      y: String(expectedKey.y),
      layer: "ORTHOIMAGERY.ORTHOPHOTOS",
    });
    expect(source.key).toEqual(expectedKey);
  });

  it("retries a tile after a 429 response", async () => {
    const urls = [];
    let attempts = 0;
    vi.stubGlobal("fetch", (url) => {
      urls.push(url);
      attempts++;
      if (attempts === 1) {
        return Promise.resolve({
          ok: false,
          status: 429,
          headers: { get: () => "0" },
        });
      }
      return Promise.resolve(OK);
    });
    vi.stubGlobal("createImageBitmap", () => Promise.resolve({ width: 256, height: 256 }));

    await expect(wmtsTexture(100, 200, 8, "plan").texture).resolves.toBeInstanceOf(THREE.Texture);
    expect(urls).toHaveLength(2);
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

  it("limits concurrent tile requests and starts queued requests as slots become free", async () => {
    const requests = [];
    let active = 0;
    let maxActive = 0;
    vi.stubGlobal("fetch", (url) => {
      active++;
      maxActive = Math.max(maxActive, active);
      return new Promise((resolve) => requests.push({
        url,
        resolve: (response) => {
          active--;
          resolve(response);
        },
      }));
    });
    vi.stubGlobal("createImageBitmap", () => Promise.resolve({ width: 256, height: 256 }));

    const requestCount = MAX_CONCURRENT_TILE_REQUESTS + 1;
    const pending = Array.from({ length: requestCount }, (_, i) =>
      wmtsTexture(i * 2, 0, 6, "plan").texture);
    for (let i = 0; i < requestCount; i += MAX_CONCURRENT_TILE_REQUESTS) {
      const batchSize = Math.min(MAX_CONCURRENT_TILE_REQUESTS, requestCount - i);
      await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(i + batchSize));
      requests.slice(i, i + batchSize).forEach(({ resolve }) => resolve(OK));
    }
    await Promise.all(pending);

    expect(maxActive).toBe(MAX_CONCURRENT_TILE_REQUESTS);
  });

  it("drops queued requests for the previous source when switching layers", async () => {
    const requests = [];
    vi.stubGlobal("fetch", (url, options) => new Promise((resolve) => requests.push({ url, options, resolve })));
    vi.stubGlobal("createImageBitmap", () => Promise.resolve({ width: 256, height: 256 }));
    setMapSource("plan");

    const oldRequests = Array.from({ length: MAX_CONCURRENT_TILE_REQUESTS + 1 }, (_, i) =>
      wmtsTexture(i * 2, 0, 6, "plan").texture);
    await vi.waitFor(() => expect(requests).toHaveLength(MAX_CONCURRENT_TILE_REQUESTS));
    const queuedRejections = oldRequests.slice(MAX_CONCURRENT_TILE_REQUESTS).map((promise) =>
      expect(promise).rejects.toThrow("Map source changed"));

    setMapSource("ortho");
    await Promise.all(queuedRejections);
    expect(requests.slice(0, MAX_CONCURRENT_TILE_REQUESTS)
      .every(({ options }) => options.signal.aborted)).toBe(true);
    const currentRequest = wmtsTexture(100, 0, 6, "ortho").texture;
    requests.slice(0, MAX_CONCURRENT_TILE_REQUESTS).forEach(({ resolve }) => resolve(OK));
    await Promise.all(oldRequests.slice(0, MAX_CONCURRENT_TILE_REQUESTS));
    await vi.waitFor(() => expect(requests).toHaveLength(MAX_CONCURRENT_TILE_REQUESTS + 1));
    requests[MAX_CONCURRENT_TILE_REQUESTS].resolve(OK);
    await currentRequest;
  });

  it("returns the key of the source tile, not of the tile asked for", async () => {
    stubFetch([]);
    const source = wmtsTexture(4000, 3000, 20, "plan");
    expect(source.key).toEqual(expectedSourceTile(4000, 3000, 20, WMTS_SOURCE_MAX_ZOOM));
    await source.texture;
  });

  it("fetches the mountain-slope layer at the exact extent of the selected map tile", async () => {
    const urls = [];
    stubFetch(urls);
    const source = wmtsTexture(4000, 3000, 20, "slopes");
    await source.texture;
    const params = new URLSearchParams(urls[0].split("?")[1]);
    const expectedKey = expectedSourceTile(4000, 3000, 20, WMTS_SOURCE_MAX_ZOOM_SLOPES);
    expect(requestedTile(urls[0])).toEqual({
      z: String(expectedKey.z),
      x: String(expectedKey.x),
      y: String(expectedKey.y),
      layer: "GEOGRAPHICALGRIDSYSTEMS.SLOPES.MOUNTAIN",
    });
    expect(params.get("TILEMATRIXSET")).toBe(`PM_0_${WMTS_SOURCE_MAX_ZOOM_SLOPES}`);
  });

  it("uses the highest matrix advertised by the slope layer", async () => {
    const source = wmtsTexture(4000, 3000, 20, "slopes");
    expect(source.key).toEqual(expectedSourceTile(
      4000,
      3000,
      20,
      WMTS_SOURCE_MAX_ZOOM_SLOPES,
    ));
    await source.texture;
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

    const expectedKey = expectedSourceTile(4000, 3000, 20, WMTS_SOURCE_MAX_ZOOM);
    expect(source.key).toEqual(expectedKey);
    expect(requests).toHaveLength(2);
    const search = JSON.parse(requests[0].options.body);
    const [from, to] = search.datetime.split("/").map(Date.parse);
    expect(to - from).toBe(SENTINEL_DATA_MAX_AGE_MS);
    expect(search.collections).toEqual(["sentinel-2-l2a"]);
    expect(search.query).toEqual({ "eo:cloud_cover": { lte: SENTINEL_MAX_CLOUD_COVER } });
    expect(search.sortby).toEqual([{ field: "properties.datetime", direction: "desc" }]);
    const tileUrl = new URL(requests[1].url);
    expect(tileUrl.pathname).toContain(
      `/mosaic/latest-test/tiles/WebMercatorQuad/${expectedKey.z}/${expectedKey.x}/${expectedKey.y}.png`,
    );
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
    expect(to - from).toBe(SENTINEL_DATA_MAX_AGE_MS);
    expect(search.query).toEqual({ "eo:cloud_cover": { lte: SENTINEL_MAX_CLOUD_COVER } });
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
    expect(search.query).toEqual({ "eo:cloud_cover": { lte: SENTINEL_MAX_CLOUD_COVER } });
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
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    setMapSource("plan");
    setMapSource("ortho");
    const currentRequest = wmtsTexture(10, 20, 7).texture;

    pending[0].reject(new Error("stale request failed"));
    await expect(oldRequest).rejects.toThrow("stale request failed");
    expect(wmtsTexture(10, 20, 7).texture).toBe(currentRequest);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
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
    const rendererListeners = new Map();
    const tile = { content: { uri: "1008.6384/0/0.0.glb" } };
    const tilesLayer = {
      tilesRenderer: {
        registerPlugin: vi.fn(),
        visibleTiles: new Set([tile]),
        addEventListener: (name, listener) => rendererListeners.set(name, listener),
      },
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
      buildVerticalDiffuseMaterial(oldTexture, null, undefined, undefined, true),
    );
    mesh.userData.tileTransform = new THREE.Matrix4();
    const scene = new THREE.Group();
    scene.add(mesh);

    installWmtsDraping(view, tilesLayer);
    listeners.get("load-model")({
      tile,
      scene,
    });

    await vi.waitFor(() => {
      expect(mesh.material.defines).toMatchObject({ NO_TEXTURE: 1 });
    });
    expect(mesh.material.defines).not.toHaveProperty("SENTINEL_NODATA");
    listeners.get("dispose-model")({ scene });
  });

  it("does not retry the same failed imagery tile on visibility changes", async () => {
    const urls = [];
    vi.stubGlobal("fetch", (url) => {
      urls.push(url);
      return Promise.resolve(NOT_FOUND);
    });
    setMapSource("plan");

    const listeners = new Map();
    const rendererListeners = new Map();
    const tile = { content: { uri: "1008.6384/0/0.0.glb" } };
    const visibleTiles = new Set([tile]);
    const tilesLayer = {
      tilesRenderer: {
        registerPlugin: vi.fn(),
        visibleTiles,
        addEventListener: (name, listener) => rendererListeners.set(name, listener),
      },
      addEventListener: (name, listener) => listeners.set(name, listener),
    };
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute([
      -1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0,
    ], 3));
    geometry.setIndex([0, 1, 2, 0, 2, 3]);
    const mesh = new THREE.Mesh(geometry, buildVerticalDiffuseMaterial(null));
    mesh.userData.tileTransform = new THREE.Matrix4();
    const scene = new THREE.Group();
    scene.add(mesh);

    const view = { notifyChange: vi.fn() };
    installWmtsDraping(view, tilesLayer);
    listeners.get("load-model")({ tile, scene });
    await vi.waitFor(() => expect(urls).toHaveLength(1));
    await vi.waitFor(() => expect(view.notifyChange).toHaveBeenCalledTimes(1));
    expect(mesh.material.defines).toMatchObject({ NO_TEXTURE: 1 });

    visibleTiles.delete(tile);
    rendererListeners.get("tile-visibility-change")({ tile, scene, visible: false });
    visibleTiles.add(tile);
    rendererListeners.get("tile-visibility-change")({ tile, scene, visible: true });
    await Promise.resolve();

    expect(urls).toHaveLength(1);
    listeners.get("dispose-model")({ scene });
  });

  it("requests a frame as each loaded tile gets its texture without camera movement", async () => {
    const requests = [];
    vi.stubGlobal("fetch", (url) => new Promise((resolve) => requests.push({ url, resolve })));
    vi.stubGlobal("createImageBitmap", () => Promise.resolve({ width: 256, height: 256 }));
    setMapSource("plan");

    const listeners = new Map();
    const rendererListeners = new Map();
    const tileA = { content: { uri: "1008.6384/0/0.0.glb" } };
    const tileB = { content: { uri: "1010.6384/0/0.0.glb" } };
    const tilesLayer = {
      tilesRenderer: {
        registerPlugin: vi.fn(),
        visibleTiles: new Set([tileA, tileB]),
        addEventListener: (name, listener) => rendererListeners.set(name, listener),
      },
      addEventListener: (name, listener) => listeners.set(name, listener),
    };
    const view = { camera3D: { position: new THREE.Vector3() }, notifyChange: vi.fn() };
    const makeScene = () => {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute([
        -1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0,
      ], 3));
      geometry.setIndex([0, 1, 2, 0, 2, 3]);
      const scene = new THREE.Group();
      const mesh = new THREE.Mesh(geometry, buildVerticalDiffuseMaterial(null));
      mesh.userData.tileTransform = new THREE.Matrix4();
      scene.add(mesh);
      return scene;
    };
    const draping = installWmtsDraping(view, tilesLayer);
    const sceneA = makeScene();
    const sceneB = makeScene();
    listeners.get("load-model")({ tile: tileA, scene: sceneA });
    listeners.get("load-model")({ tile: tileB, scene: sceneB });

    await vi.waitFor(() => expect(requests).toHaveLength(2));
    requests[0].resolve(OK);
    await vi.waitFor(() => expect(view.notifyChange).toHaveBeenCalledTimes(1));
    expect(requests[1].resolve).toBeTypeOf("function");

    requests[1].resolve(OK);
    await vi.waitFor(() => expect(view.notifyChange).toHaveBeenCalledTimes(2));
    await draping.refreshTextures();
    listeners.get("dispose-model")({ scene: sceneA });
    listeners.get("dispose-model")({ scene: sceneB });
  });

  it("refreshes only visible tiles, nearest first, and drapes them when they become visible", async () => {
    const requests = [];
    vi.stubGlobal("fetch", (url) => new Promise((resolve) => requests.push({ url, resolve })));
    vi.stubGlobal("createImageBitmap", () => Promise.resolve({ width: 256, height: 256 }));
    setMapSource("ortho");

    const listeners = new Map();
    const rendererListeners = new Map();
    const farTileObject = { content: { uri: "1010.6384/0/0.0.glb" } };
    const nearTileObject = { content: { uri: "1008.6384/0/0.0.glb" } };
    const hiddenTileObject = { content: { uri: "1012.6384/0/0.0.glb" } };
    const tilesLayer = {
      tilesRenderer: {
        registerPlugin: vi.fn(),
        visibleTiles: new Set([farTileObject, nearTileObject]),
        addEventListener: (name, listener) => rendererListeners.set(name, listener),
      },
      addEventListener: (name, listener) => listeners.set(name, listener),
    };
    const view = { camera3D: { position: new THREE.Vector3() }, notifyChange: vi.fn() };
    const makeScene = (centerX) => {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute([
        centerX - 1, -1, 0, centerX + 1, -1, 0,
        centerX + 1, 1, 0, centerX - 1, 1, 0,
      ], 3));
      geometry.setIndex([0, 1, 2, 0, 2, 3]);
      const scene = new THREE.Group();
      const mesh = new THREE.Mesh(geometry, buildVerticalDiffuseMaterial(null));
      mesh.userData.tileTransform = new THREE.Matrix4();
      scene.add(mesh);
      return scene;
    };
    const draping = installWmtsDraping(view, tilesLayer);

    const farScene = makeScene(1_000_000);
    const nearScene = makeScene(0);
    const hiddenScene = makeScene(100);
    listeners.get("load-model")({ tile: farTileObject, scene: farScene });
    listeners.get("load-model")({ tile: nearTileObject, scene: nearScene });
    listeners.get("load-model")({ tile: hiddenTileObject, scene: hiddenScene });

    await vi.waitFor(() => expect(requests).toHaveLength(2));
    requests.slice(0, 2).forEach(({ resolve }) => resolve(OK));
    await vi.waitFor(() => expect(view.notifyChange).toHaveBeenCalledTimes(2));

    setMapSource("plan");
    const refresh = draping.refreshTextures();
    await vi.waitFor(() => expect(requests).toHaveLength(4));

    const nearTileKey = effectiveTile("plan", 1008, 6384, geoConstants.cell_level.value);
    const farTileKey = effectiveTile("plan", 1010, 6384, geoConstants.cell_level.value);
    expect(requestedTile(requests[2].url)).toMatchObject({
      z: String(nearTileKey.z),
      x: String(nearTileKey.x),
      y: String(nearTileKey.y),
    });
    expect(requestedTile(requests[3].url)).toMatchObject({
      z: String(farTileKey.z),
      x: String(farTileKey.x),
      y: String(farTileKey.y),
    });

    requests.slice(2, 4).forEach(({ resolve }) => resolve(OK));
    await refresh;

    const notifyCallsBeforeVisibility = view.notifyChange.mock.calls.length;
    rendererListeners.get("tile-visibility-change")({
      scene: hiddenScene,
      tile: hiddenTileObject,
      visible: true,
    });
    await vi.waitFor(() => expect(requests).toHaveLength(5));
    const newlyVisibleTile = effectiveTile("plan", 1012, 6384, geoConstants.cell_level.value);
    expect(requestedTile(requests[4].url)).toMatchObject({
      z: String(newlyVisibleTile.z),
      x: String(newlyVisibleTile.x),
      y: String(newlyVisibleTile.y),
    });
    requests[4].resolve(OK);
    await vi.waitFor(() =>
      expect(view.notifyChange).toHaveBeenCalledTimes(notifyCallsBeforeVisibility + 1));

    listeners.get("dispose-model")({ scene: farScene });
    listeners.get("dispose-model")({ scene: nearScene });
    listeners.get("dispose-model")({ scene: hiddenScene });
  });
});

describe("mercBounds", () => {
  it("covers the full Web Mercator extent at level 0", () => {
    const { x0, y0, s } = mercBounds(0, 0, 0);
    const extent = geoConstants.wmq_extent.value;
    expect(x0).toBeCloseTo(-extent, 3);
    expect(y0).toBeCloseTo(-extent, 3);
    expect(s).toBeCloseTo(2 * extent, 3);
  });

  it("halves in size each level, tiling without gaps", () => {
    const a = mercBounds(5, 3, 3);
    const b = mercBounds(6, 6, 6);
    expect(b.s).toBeCloseTo(a.s / 2, 6);
    expect(b.x0).toBeCloseTo(a.x0, 6);
    expect(b.y0).toBeCloseTo(a.y0 + a.s / 2, 6);
  });
});
