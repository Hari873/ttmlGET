export interface AppSettings {
  alsoSaveLrc: boolean;
  fetchDelayMs: number;
}

export interface AuthCredentials {
  mediaUserToken: string;
  developerToken: string;
  storefront: string;
}

export interface AuthStatus {
  authenticated: boolean;
  storefront: string | null;
  hasDeveloperToken: boolean;
}

export interface ScannedTrack {
  filePath: string;
  fileName: string;
  title: string;
  artist: string;
  album: string;
  trackNumber: number | null;
  durationSecs: number | null;
  ttmlPath: string | null;
  ttmlType: "none" | "syllable" | "line" | "plain";
  status: "missing" | "synced";
}

export interface DirectoryEntry {
  id: number;
  path: string;
  trackCount: number;
}

export interface TrackRecord {
  id: number;
  filePath: string;
  fileName: string;
  directoryId: number;
  title: string;
  artist: string;
  album: string;
  trackNumber: number | null;
  durationSecs: number | null;
  ttmlPath: string | null;
  ttmlType: "none" | "syllable" | "line" | "plain";
  status: "missing" | "synced" | "not_found" | "error";
  appleSongId: string | null;
  lastError: string | null;
}

export interface AppleSong {
  id: string;
  name: string;
  artistName: string;
  albumName: string;
  durationMs: number | null;
  isrc: string | null;
  hasLyrics: boolean;
  hasTimeSyncedLyrics: boolean;
  artworkUrl: string | null;
}

export interface TtmlFetchResult {
  ttml: string;
  isSyllable: boolean;
  songId: string;
}

export interface AppLogEntry {
  level: "info" | "warn" | "error";
  message: string;
}

export interface BatchProgressPayload {
  current: number;
  total: number;
  trackId: number;
  title: string;
  status: string;
}

export interface ScanProgressPayload {
  scanned: number;
  total: number;
  directory: string;
}
