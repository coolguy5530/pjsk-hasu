// Vendored from hasu-web-reader bac8a45:src/remoteAssets.ts by scripts/sync_hasu.py; don't edit here.
import * as THREE from "three";
import { ASSET_VERSIONS } from "./assetVersions";

/**
 * Optional remote asset hosting (the hasu-web-reader-assets GCS bucket / Cloud Run signer)
 * and subpath-aware URL resolution (e.g. `/hasu-web-reader/` on GitHub Pages).
 */
const BASE = String(import.meta.env.VITE_ASSET_BASE_URL ?? "").replace(/\/+$/, "");
const APP_BASE = String(import.meta.env.BASE_URL || "/").replace(/\/?$/, "/");
const PREFIXES = String(import.meta.env.VITE_REMOTE_ASSET_PREFIXES ?? "")
  .split(",")
  .map((p) => p.trim())
  .filter(Boolean);

/**
 * Resolve a file under `public/data/` respecting Vite's `base` subpath. `?b=` is this build's id, so a
 * deploy's new code never reads the previous deploy's JSON from the browser cache (Pages caches 10 min).
 */
export function dataUrl(relPath: string): string {
  return `${APP_BASE}data/${relPath.replace(/^\/+/, "")}?b=${__BUILD_ID__}`;
}

function extractAssetRelPath(url: string): string | null {
  if (url.startsWith("/assets/")) {
    return url.slice("/assets/".length);
  }
  if (APP_BASE !== "/" && url.startsWith(`${APP_BASE}assets/`)) {
    return url.slice(`${APP_BASE}assets/`.length);
  }
  try {
    const u = new URL(url, window.location.href);
    if (u.origin === window.location.origin) {
      if (u.pathname.startsWith("/assets/")) {
        return u.pathname.slice("/assets/".length) + u.search;
      }
      if (APP_BASE !== "/" && u.pathname.startsWith(`${APP_BASE}assets/`)) {
        return u.pathname.slice(`${APP_BASE}assets/`.length) + u.search;
      }
    }
  } catch {
    // not a URL we handle
  }
  return null;
}

function matchesPrefixList(relPath: string, list: string[]): boolean {
  const withSlash = relPath.endsWith("/") ? relPath : `${relPath}/`;
  return list.some((p) => {
    const norm = p.endsWith("/") ? p : `${p}/`;
    return relPath.startsWith(p) || withSlash.startsWith(norm);
  });
}

function matchesPrefix(relPath: string): boolean {
  if (PREFIXES.length === 0) return true;
  return matchesPrefixList(relPath, PREFIXES);
}

/**
 * Append `v=<version of the file's directory>` (src/assetVersions.ts, scripts/update_asset_versions.py).
 * The signer keys its signed URLs on it, so after a re-export is uploaded and the versions redeployed,
 * the browser asks for URLs it has never cached instead of serving old copies (a versioned signed link
 * stays the same for a 6-day window, and the bucket's objects are cached for 7 days).
 */
function versioned(path: string): string {
  const q = path.indexOf("?");
  const file = q < 0 ? path : path.slice(0, q);
  // only files (a name with an extension): a directory base (a prop's textureDir, `/assets/live/costume`)
  // gets joined with file names, and those URLs are versioned when they come through here
  const slash = file.lastIndexOf("/");
  if (slash < 0 || !file.slice(slash + 1).includes(".") || /[?&]v=/.test(path)) return path;
  let dir = file.slice(0, slash);
  try {
    dir = decodeURIComponent(dir);
  } catch {
    // keep it encoded
  }
  const v = ASSET_VERSIONS[dir];
  return v ? `${path}${q < 0 ? "?" : "&"}v=${v}` : path;
}

export function assetUrl(url: string): string {
  // a bucket URL built from an unversioned base (textureDir + file, a GLB's external textures)
  if (BASE && url.startsWith(`${BASE}/`)) {
    return `${BASE}/${versioned(url.slice(BASE.length + 1))}`;
  }
  const path = extractAssetRelPath(url);
  if (path === null) return url;
  if (BASE && matchesPrefix(path)) return `${BASE}/${versioned(path)}`;
  if (APP_BASE !== "/" && url.startsWith("/assets/")) {
    return `${APP_BASE}assets/${path}`;
  }
  return url;
}

/**
 * Rewrite every "/assets/..." string inside loaded scenario/catalog data to its resolved URL,
 * so all consumers (audio elements, <img>, prefetch, Three.js) pick up remote or subpath hosting
 * without each call site knowing about it.
 */
export function rewriteAssetUrls<T>(data: T): T {
  if (!BASE && APP_BASE === "/") return data;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return v.startsWith("/assets/") ? assetUrl(v) : v;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) v[i] = walk(v[i]);
      return v;
    }
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      for (const k of Object.keys(o)) o[k] = walk(o[k]);
      return o;
    }
    return v;
  };
  return walk(data) as T;
}

/**
 * "Reload latest files": after a deploy the browser can keep serving old copies (the signer's redirects
 * and the files are cached under them, and some loads ask for force-cache). JS can't
 * empty the HTTP cache, but a request can skip it: refreshAssets() flags the next page load and reloads,
 * and on that load fetches go to the network (`cache: "reload"`) until a URL has come back once, which
 * also replaces its cached copy for later visits. Three.js TextureLoader images and <audio> elements
 * don't go through fetch and aren't covered.
 */
const REFRESH_FLAG = "hasu-reader.refreshAssets";
const REFRESH_PARAM = "refreshAssets"; // the flag when sessionStorage isn't available
const refreshing = (() => {
  if (typeof window === "undefined") return false;
  let on = false;
  try {
    on = sessionStorage.getItem(REFRESH_FLAG) === "1";
    sessionStorage.removeItem(REFRESH_FLAG);
  } catch {
    // storage blocked: the URL parameter below
  }
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has(REFRESH_PARAM)) {
      on = true;
      url.searchParams.delete(REFRESH_PARAM);
      window.history.replaceState(null, "", url.toString());
    }
  } catch {
    // ignore URL errors
  }
  return on;
})();

export function refreshAssets(): void {
  try {
    sessionStorage.setItem(REFRESH_FLAG, "1");
    window.location.reload();
  } catch {
    const url = new URL(window.location.href);
    url.searchParams.set(REFRESH_PARAM, "1");
    window.location.assign(url.toString());
  }
}

/**
 * On a refreshing load, requests skip the HTTP cache until their URL has come back successfully once
 * (so a request racing the first, or a retry after a failure, is fresh too; later ones use the cache).
 */
function installRefreshFetch() {
  const fresh = new Set<string>();
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let key: string;
    try {
      key = new URL(raw, window.location.href).href;
    } catch {
      return nativeFetch(input, init);
    }
    if (!/^https?:/.test(key) || fresh.has(key)) return nativeFetch(input, init);
    return nativeFetch(input, { ...init, cache: "reload" }).then((res) => {
      if (res.ok) fresh.add(key);
      return res;
    });
  };
  console.info("[assets] reloading files from the network (Reload latest files)");
}

/**
 * A dropped connection fails every request riding on it at once: on 2026-12-14 every download of a
 * live in flight from storage.googleapis.com failed in the same instant (ERR_QUIC_PROTOCOL_ERROR,
 * "Failed to fetch"), and the members stayed skeletons and the stage missing until a reload. So a GET
 * or HEAD that fails at the network level (fetch rejects; an HTTP error status resolves and isn't
 * retried, and the bucket's 404s for files a live lacks do resolve) is tried again after about 1 s and
 * then 3 s (±25%, so the requests that failed together don't return together), unless the browser is
 * offline or the request was aborted. A failure partway through a body isn't covered (none was seen),
 * nor are TextureLoader images and <audio>, which don't use fetch.
 */
const RETRY_DELAYS_MS = [1000, 3000];

function installFetchRetry() {
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    for (let attempt = 0; ; attempt++) {
      try {
        return await nativeFetch(input, init);
      } catch (e) {
        const retry = (method === "GET" || method === "HEAD") && attempt < RETRY_DELAYS_MS.length &&
          e instanceof TypeError && !signal?.aborted && navigator.onLine !== false;
        if (!retry) throw e;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", done);
            resolve(); // an abort meanwhile: the next fetch rejects with it at once
          };
          const timer = setTimeout(done, RETRY_DELAYS_MS[attempt] * (0.75 + Math.random() * 0.5));
          signal?.addEventListener("abort", done, { once: true });
        });
      }
    }
  };
}

export function installRemoteAssets() {
  installFetchRetry(); // underneath everything below
  if (refreshing) installRefreshFetch(); // underneath the rewrite below, which hands it final URLs
  if (!BASE && APP_BASE === "/") return;
  THREE.DefaultLoadingManager.setURLModifier(assetUrl);
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) =>
    nativeFetch(typeof input === "string" ? assetUrl(input) : input, init);
  if (BASE) {
    console.info(
      `[assets] ${PREFIXES.length ? PREFIXES.map((p) => `/assets/${p}*`).join(", ") : "all /assets/*"} -> ${BASE}`
    );
  }
}
