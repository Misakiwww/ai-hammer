import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const STANDARD_STEAM_ROOTS = Object.freeze([
  "C:/Program Files (x86)/Steam",
  "C:/Program Files/Steam",
  "C:/Steam",
  "C:/SteamLibrary",
  "D:/Steam",
  "D:/SteamLibrary",
  "E:/Steam",
  "E:/SteamLibrary",
  "F:/Steam",
  "F:/SteamLibrary",
  "G:/Steam",
  "G:/SteamLibrary",
]);

function parseLibraryFoldersVdf(text) {
  const roots = [];
  if (typeof text !== "string" || !text.length) return roots;
  for (const match of text.matchAll(/"path"\s+"([^"]+)"/gi)) {
    const raw = match[1].replace(/\\\\/g, "/").trim();
    if (raw) roots.push(raw);
  }
  return roots;
}

/**
 * Discover all Steam library roots on the current machine (env overrides first,
 * then libraryfolders.vdf, then common drive roots). Never throws.
 */
export function discoverSteamLibraries({ env = process.env, extraRoots = [] } = {}) {
  const seen = new Set();
  const libraries = [];
  const push = (candidate) => {
    if (typeof candidate !== "string" || !candidate.trim()) return;
    const norm = candidate.replace(/\\/g, "/").replace(/\/+$/, "");
    const key = norm.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    libraries.push(norm);
  };

  for (const r of extraRoots) push(r);
  for (const envKey of ["SOURCE_EDITOR_STEAM_ROOT", "STEAM_ROOT", "STEAM_LIBRARY"]) {
    const val = env?.[envKey];
    if (val) {
      // Allow pointing directly at .../steamapps/common or the Steam root itself
      push(val.replace(/[\\/]+steamapps[\\/]+common$/i, ""));
    }
  }
  for (const root of STANDARD_STEAM_ROOTS) {
    if (existsSync(root)) push(root);
    const vdf = join(root, "steamapps", "libraryfolders.vdf");
    if (existsSync(vdf)) {
      try {
        for (const lib of parseLibraryFoldersVdf(readFileSync(vdf, "utf8"))) {
          if (existsSync(lib)) push(lib);
        }
      } catch {
        // Ignore unreadable VDF files
      }
    }
  }
  return Object.freeze(libraries);
}

/**
 * Resolve the steamapps/common directory that actually contains `appDirName`,
 * falling back to the first discovered library or standard Windows path.
 */
export function resolveSteamCommonRoot(appDirName = null, opts = {}) {
  const envCommon = opts.env?.SOURCE_EDITOR_STEAM_ROOT ?? process.env.SOURCE_EDITOR_STEAM_ROOT;
  if (envCommon && /[\\/]+steamapps[\\/]+common$/i.test(envCommon)) {
    return envCommon.replace(/\\/g, "/").replace(/\/+$/, "");
  }
  const libs = discoverSteamLibraries(opts);
  if (appDirName) {
    for (const lib of libs) {
      const common = `${lib}/steamapps/common`;
      if (existsSync(join(common, appDirName))) return common;
    }
  }
  for (const lib of libs) {
    const common = `${lib}/steamapps/common`;
    if (existsSync(common)) return common;
  }
  return "C:/Program Files (x86)/Steam/steamapps/common";
}

/**
 * Resolve a path inside a Steam game installation (e.g. GarrysMod, Counter-Strike Source, Half-Life 2).
 */
export function resolveGameSubpath(appDirName, ...segments) {
  const common = resolveSteamCommonRoot(appDirName);
  return [common, appDirName, ...segments].join("/");
}

/**
 * Resolve a Steam Workshop content directory for a given appId (e.g. "4000" for Garry's Mod).
 */
export function resolveWorkshopDir(appId, opts = {}) {
  const libs = discoverSteamLibraries(opts);
  for (const lib of libs) {
    const dir = `${lib}/steamapps/workshop/content/${appId}`;
    if (existsSync(dir)) return dir;
  }
  const base = libs[0] ?? "C:/Program Files (x86)/Steam";
  return `${base}/steamapps/workshop/content/${appId}`;
}

/**
 * Resolve the actual CS:GO Legacy installation directory (containing `csgo/pak01_dir.vpk`),
 * checking both `csgo legacy` and `Counter-Strike Global Offensive` across all Steam libraries.
 */
export function resolveCsgoLegacyDir(opts = {}) {
  const libs = discoverSteamLibraries(opts);
  for (const lib of libs) {
    const common = `${lib}/steamapps/common`;
    for (const dirName of ["csgo legacy", "Counter-Strike Global Offensive"]) {
      const candidate = `${common}/${dirName}`;
      if (existsSync(join(candidate, "csgo", "pak01_dir.vpk"))) return candidate;
    }
  }
  return null;
}

export { resolve };
