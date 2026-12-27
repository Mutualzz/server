import { readFile } from "node:fs/promises";
import { SERVER_ROOT } from "./serverRoot.ts";
import path from "node:path";

export interface GameCatalogEntry {
  id: string;
  name: string;
  exes: string[];
  paths?: string[];
  iconHash?: string;
}

export interface GameCatalogFile {
  updatedAt: number;
  source?: string;
  games: GameCatalogEntry[];
}

const GENERIC_RUNTIME_EXES = new Set([
  "sh.exe",
  "bash.exe",
  "zsh.exe",
  "fish.exe",
  "dash.exe",
  "cmd.exe",
  "powershell.exe",
  "pwsh.exe",
  "conhost.exe",
  "java.exe",
  "javaw.exe",
  "python.exe",
  "pythonw.exe",
  "python3.exe",
  "node.exe",
  "electron.exe",
]);

const EMPTY: GameCatalogFile = {
  updatedAt: 0,
  source: "empty",
  games: [],
};

let cached: GameCatalogFile | null = null;
let etag: string | null = null;

const catalogPath = path.join(SERVER_ROOT, "data", "game-catalog.json");

function computeEtag(catalog: GameCatalogFile) {
  return `"${catalog.updatedAt}-${catalog.games.length}"`;
}

function parseCatalog(raw: unknown): GameCatalogFile | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  if (!Array.isArray(data.games)) return null;

  const games: GameCatalogEntry[] = [];
  for (const row of data.games) {
    if (!row || typeof row !== "object") continue;
    const game = row as Record<string, unknown>;
    if (typeof game.id !== "string" || typeof game.name !== "string") continue;
    if (!Array.isArray(game.exes)) continue;

    const exes = game.exes
      .filter((exe): exe is string => typeof exe === "string")
      .map((exe) => exe.trim().toLowerCase())
      .filter((exe) => exe && !GENERIC_RUNTIME_EXES.has(exe));
    const paths = Array.isArray(game.paths)
      ? game.paths
          .filter((exePath): exePath is string => typeof exePath === "string")
          .map((exePath) => exePath.trim().toLowerCase())
          .filter(Boolean)
      : [];
    if (!exes.length && !paths.length) continue;

    games.push({
      id: game.id,
      name: game.name,
      exes,
      ...(paths.length ? { paths } : {}),
      ...(typeof game.iconHash === "string" ? { iconHash: game.iconHash } : {}),
    });
  }

  return {
    updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : Date.now(),
    source: typeof data.source === "string" ? data.source : "game-catalog.json",
    games,
  };
}

export async function loadGameCatalog(force = false): Promise<GameCatalogFile> {
  if (cached && !force) return cached;

  try {
    const raw = await readFile(catalogPath, "utf8");
    const parsed = parseCatalog(JSON.parse(raw));
    cached = parsed ?? EMPTY;
    etag = computeEtag(cached);
    return cached;
  } catch {
    cached = EMPTY;
    etag = computeEtag(EMPTY);
    return cached;
  }
}

export function getGameCatalogEtag() {
  return etag;
}

export function getGameCatalogPublic(catalog: GameCatalogFile) {
  return {
    updatedAt: catalog.updatedAt,
    games: catalog.games.map(({ id, name, exes, paths }) => ({
      id,
      name,
      exes,
      ...(paths ? { paths } : {}),
    })),
  };
}

export async function findGameByName(
  name: string,
): Promise<GameCatalogEntry | null> {
  const catalog = await loadGameCatalog();
  const key = name.trim().toLowerCase();
  if (!key) return null;
  return (
    catalog.games.find((game) => game.name.trim().toLowerCase() === key) ?? null
  );
}
