import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import {
  exists,
  readTextFile,
  remove,
  writeTextFile,
} from "@tauri-apps/plugin-fs";
import * as appleMusic from "./appleMusic";
import * as db from "./db";
import {
  convertTtmlToLrc,
  detectTtmlType,
  sidecarLrcPath,
  sidecarTtmlPath,
} from "./ttmlToLrc";
import type {
  AppleSong,
  AppLogEntry,
  AppSettings,
  AuthCredentials,
  AuthStatus,
  BatchProgressPayload,
  DirectoryEntry,
  ScannedTrack,
  ScanProgressPayload,
  TrackRecord,
  TtmlFetchResult,
} from "./types";

type Listener<T> = (payload: T) => void;

const logListeners = new Set<Listener<AppLogEntry>>();
const trackUpdatedListeners = new Set<Listener<TrackRecord>>();
const batchProgressListeners = new Set<Listener<BatchProgressPayload>>();
const batchCompleteListeners = new Set<Listener<number>>();

let batchAbort = false;
let batchRunning = false;

function emitLog(level: AppLogEntry["level"], message: string) {
  const entry: AppLogEntry = { level, message };
  logListeners.forEach((cb) => cb(entry));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function requireCreds(): Promise<AuthCredentials> {
  const creds = await db.loadAuth();
  if (!creds || !creds.mediaUserToken || !creds.developerToken) {
    throw new Error("Please sign in to Apple Music first.");
  }
  return creds;
}

async function requireTrack(trackId: number): Promise<TrackRecord> {
  const tracks = await db.listTracks();
  const track = tracks.find((t) => t.id === trackId);
  if (!track) {
    throw new Error("Track not found");
  }
  return track;
}

async function persistTrackStatus(
  track: TrackRecord,
  ttmlPath: string | null,
  ttmlType: TrackRecord["ttmlType"],
  status: TrackRecord["status"],
  appleSongId: string | null,
  lastError: string | null
): Promise<TrackRecord> {
  const saved = await db.updateTrackTtmlStatus(
    track.id,
    ttmlPath,
    ttmlType,
    status,
    appleSongId,
    lastError
  );
  return (
    saved ?? {
      ...track,
      ttmlPath,
      ttmlType,
      status,
      appleSongId: appleSongId ?? track.appleSongId,
      lastError,
    }
  );
}

async function persistTtmlResult(
  track: TrackRecord,
  songId: string,
  ttml: string,
  alsoSaveLrc: boolean
): Promise<TrackRecord> {
  const ttmlPath = sidecarTtmlPath(track.filePath);
  await writeTextFile(ttmlPath, ttml);

  let savedLrc = false;
  if (alsoSaveLrc) {
    const lrcContent = convertTtmlToLrc(
      ttml,
      track.title,
      track.artist,
      track.album
    );
    if (lrcContent.trim().length > 0) {
      await writeTextFile(sidecarLrcPath(track.filePath), lrcContent);
      savedLrc = true;
    }
  }

  const ttmlType = detectTtmlType(ttml);
  emitLog(
    "info",
    `[SAVED] "${track.title}" -> ${ttmlType} TTML${savedLrc ? " + .lrc" : ""}`
  );

  return persistTrackStatus(
    track,
    ttmlPath,
    ttmlType,
    "synced",
    songId,
    null
  );
}

async function fetchAndSaveForTrack(
  creds: AuthCredentials,
  track: TrackRecord,
  alsoSaveLrc: boolean
): Promise<TrackRecord> {
  if (!track.title.trim() || !track.artist.trim()) {
    emitLog(
      "warn",
      `[MANUAL] Skipped "${track.title}" — missing title or artist tag`
    );
    return persistTrackStatus(
      track,
      null,
      "none",
      "not_found",
      null,
      "Missing title or artist metadata — use Search"
    );
  }

  const queryStr = `${track.title.trim()} ${track.artist.trim()}`;
  emitLog("info", `[FETCH] Searching "${queryStr}"`);

  const candidates = await appleMusic.searchSongs(
    creds.developerToken,
    creds.mediaUserToken,
    creds.storefront,
    queryStr,
    10,
    true
  );

  const bestSong = appleMusic.pickBestMatch(
    {
      title: track.title,
      artist: track.artist,
      album: track.album,
      durationSecs: track.durationSecs,
    },
    candidates
  );

  if (!bestSong) {
    emitLog(
      "warn",
      `[MANUAL] No title+artist match for "${track.title}" — ${track.artist} (${candidates.length} candidate(s) checked)`
    );
    return persistTrackStatus(
      track,
      null,
      "none",
      "not_found",
      null,
      "Title and artist did not match — use Search"
    );
  }

  emitLog(
    "info",
    `[MATCH] "${bestSong.name}" — ${bestSong.artistName} (id: ${bestSong.id})`
  );

  try {
    const res = await appleMusic.fetchSongTtmlForSong(
      creds.developerToken,
      creds.mediaUserToken,
      creds.storefront,
      bestSong
    );
    return persistTtmlResult(track, bestSong.id, res.ttml, alsoSaveLrc);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitLog("warn", `[LYRICS] "${track.title}" (song ${bestSong.id}): ${msg}`);
    return persistTrackStatus(
      track,
      null,
      "none",
      "not_found",
      bestSong.id,
      msg
    );
  }
}

async function backfillLrcForScannedTracks(
  scanned: ScannedTrack[]
): Promise<void> {
  for (const t of scanned) {
    if (!t.ttmlPath) continue;
    try {
      const lrcPath = sidecarLrcPath(t.filePath);
      if (await exists(lrcPath)) continue;
      const content = await readTextFile(t.ttmlPath);
      if (!content.trim()) continue;
      const lrc = convertTtmlToLrc(content, t.title, t.artist, t.album);
      if (lrc.trim()) {
        await writeTextFile(lrcPath, lrc);
      }
    } catch {
      // ignore individual backfill failures
    }
  }
}

export const api = {
  getSettings: (): Promise<AppSettings> => db.getSettings(),
  setAlsoSaveLrc: (enabled: boolean): Promise<AppSettings> =>
    db.setAlsoSaveLrc(enabled),
  setFetchDelayMs: (delayMs: number): Promise<AppSettings> =>
    db.setFetchDelayMs(delayMs),

  getAuthStatus: (): Promise<AuthStatus> => db.getAuthStatus(),
  startAppleLogin: () => invoke<void>("start_apple_login"),
  saveManualToken: async (mediaUserToken: string): Promise<AuthStatus> => {
    const trimmed = mediaUserToken.trim();
    if (!trimmed) {
      throw new Error("Media-User-Token cannot be empty");
    }
    const devToken = await appleMusic.fetchDeveloperToken();
    const storefront = await appleMusic.fetchStorefront(devToken, trimmed);
    await db.saveAuth({
      mediaUserToken: trimmed,
      developerToken: devToken,
      storefront,
    });
    return db.getAuthStatus();
  },
  logoutApple: (): Promise<void> => db.clearAuth(),

  getDirectories: (): Promise<DirectoryEntry[]> => db.listDirectories(),
  addAndScanDirectory: async (path: string): Promise<number> => {
    const settings = await db.getSettings();
    const dirId = await db.upsertDirectory(path);
    const scanned = await invoke<ScannedTrack[]>("scan_directory", { path });
    await db.upsertScannedTracks(dirId, scanned);
    if (settings.alsoSaveLrc) {
      await backfillLrcForScannedTracks(scanned);
    }
    return scanned.length;
  },
  rescanAllDirectories: async (): Promise<number> => {
    const [settings, dirs] = await Promise.all([
      db.getSettings(),
      db.listDirectories(),
    ]);
    let total = 0;
    for (const dir of dirs) {
      const scanned = await invoke<ScannedTrack[]>("scan_directory", {
        path: dir.path,
      });
      await db.upsertScannedTracks(dir.id, scanned);
      if (settings.alsoSaveLrc) {
        await backfillLrcForScannedTracks(scanned);
      }
      total += scanned.length;
    }
    return total;
  },
  removeDirectory: (id: number): Promise<void> => db.removeDirectory(id),

  getTracks: (): Promise<TrackRecord[]> => db.listTracks(),
  fetchTtmlForTrack: async (trackId: number): Promise<TrackRecord> => {
    const [creds, track, settings] = await Promise.all([
      requireCreds(),
      requireTrack(trackId),
      db.getSettings(),
    ]);
    return fetchAndSaveForTrack(creds, track, settings.alsoSaveLrc);
  },

  batchFetchMissingTtml: async (includeNotFound = false): Promise<number> => {
    if (batchRunning) {
      throw new Error("Batch download already running");
    }
    batchRunning = true;
    batchAbort = false;

    try {
      const [creds, settings, allTracks] = await Promise.all([
        requireCreds(),
        db.getSettings(),
        db.listTracks(),
      ]);

      const targets = allTracks.filter(
        (t) =>
          t.status === "missing" ||
          t.status === "error" ||
          (includeNotFound && t.status === "not_found")
      );

      const delayMs = Math.min(15000, Math.max(500, settings.fetchDelayMs));
      const total = targets.length;
      let syncedCount = 0;

      for (let idx = 0; idx < total; idx++) {
        if (batchAbort) break;
        const track = targets[idx];

        let updated: TrackRecord;
        try {
          updated = await fetchAndSaveForTrack(
            creds,
            track,
            settings.alsoSaveLrc
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          emitLog("error", `[ERROR] "${track.title}": ${msg}`);
          updated = await persistTrackStatus(
            track,
            null,
            "none",
            "error",
            null,
            msg
          );
        }

        if (updated.status === "synced") {
          syncedCount++;
        }

        trackUpdatedListeners.forEach((cb) => cb(updated));
        const progress: BatchProgressPayload = {
          current: idx + 1,
          total,
          trackId: updated.id,
          title: updated.title,
          status: updated.status,
        };
        batchProgressListeners.forEach((cb) => cb(progress));

        if (!batchAbort && track.artist.trim() && track.title.trim()) {
          await sleep(delayMs);
        }
      }

      batchCompleteListeners.forEach((cb) => cb(syncedCount));
      return syncedCount;
    } finally {
      batchRunning = false;
    }
  },
  stopBatchFetch: async (): Promise<void> => {
    batchAbort = true;
  },

  searchAppleMusic: async (query: string): Promise<AppleSong[]> => {
    const creds = await requireCreds();
    emitLog("info", `[SEARCH] "${query}"`);
    try {
      const res = await appleMusic.searchSongs(
        creds.developerToken,
        creds.mediaUserToken,
        creds.storefront,
        query,
        15,
        false
      );
      emitLog("info", `[SEARCH] Found ${res.length} result(s)`);
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      emitLog("error", `[SEARCH] Failed: ${msg}`);
      throw err;
    }
  },
  previewSongTtml: async (songId: string): Promise<TtmlFetchResult> => {
    const creds = await requireCreds();
    return appleMusic.fetchSongTtml(
      creds.developerToken,
      creds.mediaUserToken,
      creds.storefront,
      songId
    );
  },
  saveTtmlFromSongId: async (
    trackId: number,
    songId: string
  ): Promise<TrackRecord> => {
    const [creds, track, settings] = await Promise.all([
      requireCreds(),
      requireTrack(trackId),
      db.getSettings(),
    ]);
    try {
      const res = await appleMusic.fetchSongTtml(
        creds.developerToken,
        creds.mediaUserToken,
        creds.storefront,
        songId
      );
      return persistTtmlResult(track, songId, res.ttml, settings.alsoSaveLrc);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      emitLog("warn", `[LYRICS] "${track.title}" (song ${songId}): ${msg}`);
      return persistTrackStatus(track, null, "none", "not_found", songId, msg);
    }
  },
  audioFileUrl: (filePath: string) => convertFileSrc(filePath),

  readTtmlFile: (ttmlPath: string): Promise<string> => readTextFile(ttmlPath),
  writeTtmlFile: async (
    trackId: number,
    content: string
  ): Promise<TrackRecord> => {
    const [track, settings] = await Promise.all([
      requireTrack(trackId),
      db.getSettings(),
    ]);
    const ttmlPath = sidecarTtmlPath(track.filePath);
    await writeTextFile(ttmlPath, content);

    if (settings.alsoSaveLrc) {
      const lrcContent = convertTtmlToLrc(
        content,
        track.title,
        track.artist,
        track.album
      );
      if (lrcContent.trim().length > 0) {
        await writeTextFile(sidecarLrcPath(track.filePath), lrcContent);
      }
    }

    const ttmlType = detectTtmlType(content);
    return persistTrackStatus(track, ttmlPath, ttmlType, "synced", null, null);
  },
  deleteTtmlFile: async (trackId: number): Promise<TrackRecord> => {
    const track = await requireTrack(trackId);
    if (track.ttmlPath && (await exists(track.ttmlPath))) {
      await remove(track.ttmlPath);
    }
    const lrcPath = sidecarLrcPath(track.filePath);
    if (await exists(lrcPath)) {
      await remove(lrcPath).catch(() => {});
    }
    return persistTrackStatus(track, null, "none", "missing", null, null);
  },

  pickFolder: async (): Promise<string | null> => {
    const selected = await open({
      directory: true,
      multiple: false,
      title: "Select Music Library Folder",
    });
    return typeof selected === "string" ? selected : null;
  },

  onAuthSuccess: (
    cb: (payload: { authenticated: boolean; storefront: string }) => void
  ): Promise<UnlistenFn> =>
    listen<{ mediaUserToken: string }>(
      "apple-auth-token",
      async (e) => {
        try {
          const mediaUserToken = e.payload.mediaUserToken;
          const devToken = await appleMusic.fetchDeveloperToken();
          const storefront = await appleMusic.fetchStorefront(
            devToken,
            mediaUserToken
          );
          await db.saveAuth({
            mediaUserToken,
            developerToken: devToken,
            storefront,
          });
          cb({ authenticated: true, storefront });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          emitLog("error", `[AUTH] ${msg}`);
        }
      }
    ),

  onAuthError: (cb: (msg: string) => void): Promise<UnlistenFn> =>
    listen("apple-auth-error", (e) => cb(String(e.payload))),

  onAuthCancelled: (cb: () => void): Promise<UnlistenFn> =>
    listen("apple-auth-cancelled", () => cb()),

  onScanProgress: (cb: (p: ScanProgressPayload) => void): Promise<UnlistenFn> =>
    listen("scan-progress", (e) => cb(e.payload as ScanProgressPayload)),

  onTrackUpdated: (cb: (t: TrackRecord) => void): Promise<UnlistenFn> => {
    trackUpdatedListeners.add(cb);
    return Promise.resolve(() => {
      trackUpdatedListeners.delete(cb);
    });
  },

  onBatchProgress: (
    cb: (p: BatchProgressPayload) => void
  ): Promise<UnlistenFn> => {
    batchProgressListeners.add(cb);
    return Promise.resolve(() => {
      batchProgressListeners.delete(cb);
    });
  },

  onBatchComplete: (cb: (synced: number) => void): Promise<UnlistenFn> => {
    batchCompleteListeners.add(cb);
    return Promise.resolve(() => {
      batchCompleteListeners.delete(cb);
    });
  },

  onAppLog: (cb: (entry: AppLogEntry) => void): Promise<UnlistenFn> => {
    logListeners.add(cb);
    return Promise.resolve(() => {
      logListeners.delete(cb);
    });
  },
};
