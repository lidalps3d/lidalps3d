import * as THREE from "three";

import { IS_MOBILE } from "./deviceInfo.js";
import { retireTexture } from "./layers.js";
import { effectiveTile, tileUrl } from "./wmts.js";

const CACHE_MAX = IS_MOBILE ? 200 : 800;
const FETCH_TIMEOUT_MS = 10_000;
export const MAX_CONCURRENT_TILE_REQUESTS = 8;
const MIN_TILE_REQUEST_INTERVAL_MS = 50;
const PLACEHOLDER_MAX_LEVELS = 6;
const TILE_RETRY_BASE_MS = 1000;
const TILE_RETRY_MAX_MS = 60_000;
const SENTINEL_MOSAIC_URL = "https://planetarycomputer.microsoft.com/api/data/v1/mosaic/register";
const SENTINEL_STAC_SEARCH_URL = "https://planetarycomputer.microsoft.com/api/stac/v1/search";
const SENTINEL_MOSAIC_MAX_AGE_MS = 6 * 60 * 60 * 1000;
export const SENTINEL_DATA_MAX_AGE_MS = 15 * 24 * 60 * 60 * 1000;
export const SENTINEL_MAX_CLOUD_COVER = 20;
const SENTINEL_DATE_CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const SENTINEL_BBOX = [4, 42, 16, 48];
const SENTINEL_DATE_CACHE_MAX = 500;

let currentSource = "ortho";
let sourceGeneration = 0;
let sentinelMosaicPromise = null;
let sentinelMosaicCreatedAt = 0;
const cache = new Map();
const sentinelDateCache = new Map();
const textures = new Set();
const pendingTileRequests = [];
const activeTileRequests = new Set();
let nextTileRequestAt = 0;
let tileRequestTimer = null;

function retryDelay(response, request) {
  request.retryDelayMs = Math.min(
    request.retryDelayMs ? request.retryDelayMs * 2 : TILE_RETRY_BASE_MS,
    TILE_RETRY_MAX_MS,
  );
  let serverDelay = 0;
  const retryAfter = response.headers?.get("Retry-After");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) serverDelay = Math.max(0, seconds * 1000);
    const date = Date.parse(retryAfter);
    if (!Number.isFinite(seconds) && Number.isFinite(date)) {
      serverDelay = Math.max(0, date - Date.now());
    }
  }
  return Math.max(request.retryDelayMs, serverDelay);
}

function scheduleTilePump(delay) {
  if (tileRequestTimer !== null) return;
  tileRequestTimer = setTimeout(() => {
    tileRequestTimer = null;
    pumpTileRequests();
  }, delay);
}

function pumpTileRequests() {
  while (activeTileRequests.size < MAX_CONCURRENT_TILE_REQUESTS && pendingTileRequests.length) {
    const request = pendingTileRequests.shift();
    if (request.generation !== sourceGeneration) {
      request.reject(new DOMException("Map source changed before tile request started", "AbortError"));
      continue;
    }

    const wait = nextTileRequestAt - Date.now();
    if (wait > 0) {
      pendingTileRequests.unshift(request);
      scheduleTilePump(wait);
      return;
    }

    activeTileRequests.add(request);
    nextTileRequestAt = Date.now() + MIN_TILE_REQUEST_INTERVAL_MS;
    fetch(request.url, {
      signal: AbortSignal.any([request.controller.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
    })
      .then(async (res) => {
        if (res.status === 429) {
          nextTileRequestAt = Math.max(nextTileRequestAt, Date.now() + retryDelay(res, request));
          pendingTileRequests.push(request);
          return null;
        }
        if (!res.ok) throw new Error(`Failed to load tile: ${request.url} (${res.status})`);
        return createImageBitmap(await res.blob(), { imageOrientation: "flipY" });
      })
      .then((bitmap) => {
        if (bitmap) request.resolve(bitmap);
      }, request.reject)
      .finally(() => {
        activeTileRequests.delete(request);
        pumpTileRequests();
      });
  }
}

function fetchTile(url, generation) {
  return new Promise((resolve, reject) => {
    pendingTileRequests.push({
      url,
      generation,
      controller: new AbortController(),
      retryDelayMs: 0,
      resolve,
      reject,
    });
    pumpTileRequests();
  });
}

function buildTexture(bitmap) {
  const texture = new THREE.Texture(bitmap);
  texture.flipY = false;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  return texture;
}

async function load(entry, url) {
  entry.bitmap = await fetchTile(url, entry.generation);
  entry.texture = buildTexture(entry.bitmap);
  textures.add(entry.texture);
  if (!entry.cached || entry.generation !== sourceGeneration) {
    textures.delete(entry.texture);
    retireTexture(entry.texture);
  }
  return entry.texture;
}

function removeEntry(url, entry) {
  if (cache.get(url) !== entry) return;
  cache.delete(url);
  entry.cached = false;
  if (entry.texture) {
    textures.delete(entry.texture);
    retireTexture(entry.texture);
  }
}

function entryForUrl(url, key) {
  const hit = cache.get(url);
  if (hit) {
    cache.delete(url);
    cache.set(url, hit);
    return hit;
  }

  const entry = { key, bitmap: null, texture: null, generation: sourceGeneration, cached: true };
  entry.promise = load(entry, url);
  entry.promise.catch(() => removeEntry(url, entry));
  cache.set(url, entry);
  if (cache.size > CACHE_MAX) {
    const oldestUrl = cache.keys().next().value;
    removeEntry(oldestUrl, cache.get(oldestUrl));
  }
  return entry;
}

function entryFor(sourceKey, key) {
  return entryForUrl(tileUrl(sourceKey, key.x, key.y, key.z), key);
}

function latestSentinelSearch(now, spatialFilter = { bbox: SENTINEL_BBOX }) {
  const from = new Date(now.getTime() - SENTINEL_DATA_MAX_AGE_MS);
  return {
    collections: ["sentinel-2-l2a"],
    ...spatialFilter,
    datetime: `${from.toISOString()}/${now.toISOString()}`,
    query: { "eo:cloud_cover": { lte: SENTINEL_MAX_CLOUD_COVER } },
    sortby: [{ field: "properties.datetime", direction: "desc" }],
  };
}

export async function latestSentinelDate() {
  const res = await fetch(SENTINEL_STAC_SEARCH_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...latestSentinelSearch(new Date()), limit: 1 }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Failed to check Sentinel data (${res.status})`);
  const { features } = await res.json();
  return features?.[0]?.properties?.datetime ?? null;
}

export function latestSentinelDateAt(lon, lat, tileKey) {
  const hit = sentinelDateCache.get(tileKey);
  if (hit && Date.now() - hit.createdAt < SENTINEL_DATE_CACHE_MAX_AGE_MS) {
    sentinelDateCache.delete(tileKey);
    sentinelDateCache.set(tileKey, hit);
    return hit.promise;
  }
  if (hit) sentinelDateCache.delete(tileKey);

  const entry = { createdAt: Date.now(), promise: null };
  const promise = fetch(SENTINEL_STAC_SEARCH_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...latestSentinelSearch(new Date(), {
        intersects: { type: "Point", coordinates: [lon, lat] },
      }),
      limit: 1,
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  }).then(async (res) => {
    if (!res.ok) throw new Error(`Failed to check Sentinel tile date (${res.status})`);
    const { features } = await res.json();
    return features?.[0]?.properties?.datetime ?? null;
  }).catch((err) => {
    if (sentinelDateCache.get(tileKey) === entry) sentinelDateCache.delete(tileKey);
    throw err;
  });
  entry.promise = promise;
  sentinelDateCache.set(tileKey, entry);
  if (sentinelDateCache.size > SENTINEL_DATE_CACHE_MAX) {
    sentinelDateCache.delete(sentinelDateCache.keys().next().value);
  }
  return promise;
}

function latestSentinelMosaicId() {
  if (!sentinelMosaicPromise || Date.now() - sentinelMosaicCreatedAt >= SENTINEL_MOSAIC_MAX_AGE_MS) {
    const now = new Date();
    const createdAt = now.getTime();
    sentinelMosaicCreatedAt = createdAt;
    sentinelMosaicPromise = fetch(SENTINEL_MOSAIC_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(latestSentinelSearch(now)),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    }).then(async (res) => {
      if (!res.ok) throw new Error(`Failed to register Sentinel mosaic (${res.status})`);
      const { id } = await res.json();
      if (!id) throw new Error("Sentinel mosaic registration returned no id");
      return id;
    }).catch((err) => {
      if (sentinelMosaicCreatedAt === createdAt) sentinelMosaicPromise = null;
      throw err;
    });
  }
  return sentinelMosaicPromise;
}

export function setMapSource(sourceKey) {
  currentSource = sourceKey;
  sourceGeneration++;
  for (const request of pendingTileRequests.splice(0)) {
    request.reject(new DOMException("Map source changed before tile request started", "AbortError"));
  }
  for (const request of activeTileRequests) {
    request.controller.abort();
  }
  for (const texture of textures) retireTexture(texture);
  textures.clear();
  cache.clear();
}

/** The source subsequent fetches use, to detect a switch across an await. */
export const currentMapSource = () => currentSource;
export const currentMapSourceGeneration = () => sourceGeneration;

/**
 * The shared texture covering (x, y, z), plus the WMTS key it actually spans —
 * one source tile serves 4, 16 or 64 terrain tiles, so callers bake their UVs
 * against `key`, not against the tile they asked for.
 */
export function wmtsTexture(x, y, z, sourceKey = currentSource) {
  const key = effectiveTile(sourceKey, x, y, z);
  return { key, texture: entryFor(sourceKey, key).promise };
}

export function sentinelTexture(x, y, z) {
  const key = effectiveTile("sentinel", x, y, z);
  const texture = latestSentinelMosaicId().then((id) => {
    const query = new URLSearchParams({
      collection: "sentinel-2-l2a",
      assets: "visual",
      asset_bidx: "visual|1,2,3",
      nodata: "0",
      pixel_selection: "first",
    });
    const url = `https://planetarycomputer.microsoft.com/api/data/v1/mosaic/${id}` +
      `/tiles/WebMercatorQuad/${key.z}/${key.x}/${key.y}.png?${query}`;
    return entryForUrl(url, key).promise;
  });
  return { key, texture };
}

/** The nearest already-loaded ancestor texture, for use until the real one arrives. */
export function peekWmtsTexture(x, y, z, sourceKey = currentSource) {
  if (sourceKey === "sentinel") return null;
  for (let dz = 1; dz <= Math.min(PLACEHOLDER_MAX_LEVELS, z); dz++) {
    const key = effectiveTile(sourceKey, x >> dz, y >> dz, z - dz);
    const entry = cache.get(tileUrl(sourceKey, key.x, key.y, key.z));
    if (entry?.texture) return { key, texture: entry.texture };
  }
  return null;
}
