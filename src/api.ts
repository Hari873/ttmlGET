import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  AppleSong,
  AppLogEntry,
  AppSettings,
  AuthStatus,
  BatchProgressPayload,
  DirectoryEntry,
  ScanProgressPayload,
  TrackRecord,
  TtmlFetchResult,
} from "./types";

export const api = {
  getSettings: () => invoke<AppSettings>("get_settings"),
  setAlsoSaveLrc: (enabled: boolean) =>
    invoke<AppSettings>("set_also_save_lrc", { enabled }),
  setFetchDelayMs: (delayMs: number) =>
    invoke<AppSettings>("set_fetch_delay_ms", { delayMs }),

  getAuthStatus: () => invoke<AuthStatus>("get_auth_status"),
  startAppleLogin: () => invoke<void>("start_apple_login"),
  saveManualToken: (mediaUserToken: string) =>
    invoke<AuthStatus>("save_manual_token", { mediaUserToken }),
  logoutApple: () => invoke<void>("logout_apple"),

  getDirectories: () => invoke<DirectoryEntry[]>("get_directories"),
  addAndScanDirectory: (path: string) =>
    invoke<number>("add_and_scan_directory", { path }),
  rescanAllDirectories: () => invoke<number>("rescan_all_directories"),
  removeDirectory: (id: number) => invoke<void>("remove_directory", { id }),

  getTracks: () => invoke<TrackRecord[]>("get_tracks"),
  fetchTtmlForTrack: (trackId: number) =>
    invoke<TrackRecord>("fetch_ttml_for_track", { trackId }),
  batchFetchMissingTtml: (includeNotFound = false) =>
    invoke<number>("batch_fetch_missing_ttml", { includeNotFound }),
  stopBatchFetch: () => invoke<void>("stop_batch_fetch"),

  searchAppleMusic: (query: string) =>
    invoke<AppleSong[]>("search_apple_music", { query }),
  previewSongTtml: (songId: string) =>
    invoke<TtmlFetchResult>("preview_song_ttml", { songId }),
  saveTtmlFromSongId: (trackId: number, songId: string) =>
    invoke<TrackRecord>("save_ttml_from_song_id", { trackId, songId }),
  audioFileUrl: (filePath: string) => convertFileSrc(filePath),

  readTtmlFile: (ttmlPath: string) =>
    invoke<string>("read_ttml_file", { ttmlPath }),
  writeTtmlFile: (trackId: number, content: string) =>
    invoke<TrackRecord>("write_ttml_file", { trackId, content }),
  deleteTtmlFile: (trackId: number) =>
    invoke<TrackRecord>("delete_ttml_file", { trackId }),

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
  ): Promise<UnlistenFn> => listen("apple-auth-success", (e) => cb(e.payload as any)),

  onAuthError: (cb: (msg: string) => void): Promise<UnlistenFn> =>
    listen("apple-auth-error", (e) => cb(String(e.payload))),

  onAuthCancelled: (cb: () => void): Promise<UnlistenFn> =>
    listen("apple-auth-cancelled", () => cb()),

  onScanProgress: (cb: (p: ScanProgressPayload) => void): Promise<UnlistenFn> =>
    listen("scan-progress", (e) => cb(e.payload as ScanProgressPayload)),

  onTrackUpdated: (cb: (t: TrackRecord) => void): Promise<UnlistenFn> =>
    listen("track-updated", (e) => cb(e.payload as TrackRecord)),

  onBatchProgress: (
    cb: (p: BatchProgressPayload) => void
  ): Promise<UnlistenFn> =>
    listen("batch-progress", (e) => cb(e.payload as BatchProgressPayload)),

  onBatchComplete: (cb: (synced: number) => void): Promise<UnlistenFn> =>
    listen("batch-complete", (e) => cb(Number(e.payload))),

  onAppLog: (cb: (entry: AppLogEntry) => void): Promise<UnlistenFn> =>
    listen("app-log", (e) => cb(e.payload as AppLogEntry)),
};
