import Database from "@tauri-apps/plugin-sql";
import type {
  AppSettings,
  AuthCredentials,
  AuthStatus,
  DirectoryEntry,
  ScannedTrack,
  TrackRecord,
} from "./types";

let dbPromise: Promise<Database> | null = null;

async function openAndInitDb(): Promise<Database> {
  const db = await Database.load("sqlite:ttmlget.db");

  await db.execute("PRAGMA journal_mode = WAL");
  await db.execute("PRAGMA foreign_keys = ON");

  await db.execute(`
    CREATE TABLE IF NOT EXISTS auth_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      media_user_token TEXT NOT NULL,
      developer_token TEXT NOT NULL,
      storefront TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS directories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL UNIQUE
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS tracks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL UNIQUE,
      file_name TEXT NOT NULL,
      directory_id INTEGER NOT NULL REFERENCES directories(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      album TEXT NOT NULL,
      track_number INTEGER,
      duration_secs REAL,
      ttml_path TEXT,
      ttml_type TEXT NOT NULL DEFAULT 'none',
      status TEXT NOT NULL DEFAULT 'missing',
      apple_song_id TEXT,
      last_error TEXT
    )
  `);

  await db.execute("CREATE INDEX IF NOT EXISTS idx_tracks_dir ON tracks(directory_id)");
  await db.execute("CREATE INDEX IF NOT EXISTS idx_tracks_status ON tracks(status)");

  // Reset Manual/error tracks back to Missing on app startup and clean up AppleDouble rows
  await db.execute("DELETE FROM tracks WHERE file_name LIKE '._%'");
  await db.execute(`
    UPDATE tracks
    SET status = 'missing', last_error = NULL
    WHERE status IN ('not_found', 'error') AND ttml_path IS NULL
  `);

  return db;
}

export function getDb(): Promise<Database> {
  if (!dbPromise) {
    dbPromise = openAndInitDb().catch((err) => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

export async function saveAuth(creds: AuthCredentials): Promise<void> {
  const db = await getDb();
  const now = Math.floor(Date.now() / 1000);
  await db.execute(
    `
    INSERT INTO auth_config (id, media_user_token, developer_token, storefront, updated_at)
    VALUES (1, $1, $2, $3, $4)
    ON CONFLICT(id) DO UPDATE SET
      media_user_token = excluded.media_user_token,
      developer_token = excluded.developer_token,
      storefront = excluded.storefront,
      updated_at = excluded.updated_at
    `,
    [creds.mediaUserToken, creds.developerToken, creds.storefront, now]
  );
}

export async function loadAuth(): Promise<AuthCredentials | null> {
  const db = await getDb();
  const rows = await db.select<
    Array<{ media_user_token: string; developer_token: string; storefront: string }>
  >("SELECT media_user_token, developer_token, storefront FROM auth_config WHERE id = 1");

  if (rows.length === 0) return null;
  const r = rows[0];
  return {
    mediaUserToken: r.media_user_token,
    developerToken: r.developer_token,
    storefront: r.storefront,
  };
}

export async function getAuthStatus(): Promise<AuthStatus> {
  const creds = await loadAuth();
  if (!creds) {
    return { authenticated: false, storefront: null, hasDeveloperToken: false };
  }
  return {
    authenticated: creds.mediaUserToken.length > 0,
    storefront: creds.storefront,
    hasDeveloperToken: creds.developerToken.length > 0,
  };
}

export async function clearAuth(): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM auth_config WHERE id = 1");
}

export async function getSettings(): Promise<AppSettings> {
  const db = await getDb();
  const rows = await db.select<Array<{ key: string; value: string }>>(
    "SELECT key, value FROM app_settings WHERE key IN ('also_save_lrc', 'fetch_delay_ms')"
  );

  let alsoSaveLrc = true;
  let fetchDelayMs = 2500;

  for (const row of rows) {
    if (row.key === "also_save_lrc") {
      alsoSaveLrc = row.value !== "false";
    } else if (row.key === "fetch_delay_ms") {
      const parsed = Number(row.value);
      if (Number.isFinite(parsed)) {
        fetchDelayMs = Math.min(15000, Math.max(500, Math.round(parsed)));
      }
    }
  }

  return { alsoSaveLrc, fetchDelayMs };
}

export async function setAlsoSaveLrc(enabled: boolean): Promise<AppSettings> {
  const db = await getDb();
  await db.execute(
    `
    INSERT INTO app_settings (key, value) VALUES ('also_save_lrc', $1)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `,
    [enabled ? "true" : "false"]
  );
  return getSettings();
}

export async function setFetchDelayMs(delayMs: number): Promise<AppSettings> {
  const db = await getDb();
  const clamped = Math.min(15000, Math.max(500, Math.round(delayMs)));
  await db.execute(
    `
    INSERT INTO app_settings (key, value) VALUES ('fetch_delay_ms', $1)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `,
    [String(clamped)]
  );
  return getSettings();
}

export async function upsertDirectory(path: string): Promise<number> {
  const db = await getDb();
  await db.execute("INSERT OR IGNORE INTO directories (path) VALUES ($1)", [path]);
  const rows = await db.select<Array<{ id: number }>>(
    "SELECT id FROM directories WHERE path = $1",
    [path]
  );
  if (rows.length === 0) {
    throw new Error(`Failed to resolve directory id for ${path}`);
  }
  return rows[0].id;
}

export async function listDirectories(): Promise<DirectoryEntry[]> {
  const db = await getDb();
  return db.select<DirectoryEntry[]>(`
    SELECT d.id, d.path, COUNT(t.id) AS trackCount
    FROM directories d
    LEFT JOIN tracks t ON t.directory_id = d.id
    GROUP BY d.id
    ORDER BY d.path ASC
  `);
}

export async function removeDirectory(id: number): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM directories WHERE id = $1", [id]);
}

export async function upsertScannedTracks(
  directoryId: number,
  tracks: ScannedTrack[]
): Promise<void> {
  if (tracks.length === 0) return;
  const db = await getDb();

  // SQLite allows up to 999 bind parameters per query; 11 params per track -> 50 tracks = 550 params
  const CHUNK_SIZE = 50;
  for (let i = 0; i < tracks.length; i += CHUNK_SIZE) {
    const chunk = tracks.slice(i, i + CHUNK_SIZE);
    const placeholders: string[] = [];
    const values: unknown[] = [];

    chunk.forEach((t, idx) => {
      const base = idx * 11;
      placeholders.push(
        `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11})`
      );
      values.push(
        t.filePath,
        t.fileName,
        directoryId,
        t.title,
        t.artist,
        t.album,
        t.trackNumber,
        t.durationSecs,
        t.ttmlPath,
        t.ttmlType,
        t.status
      );
    });

    await db.execute(
      `
      INSERT INTO tracks (
        file_path, file_name, directory_id, title, artist, album,
        track_number, duration_secs, ttml_path, ttml_type, status
      ) VALUES ${placeholders.join(", ")}
      ON CONFLICT(file_path) DO UPDATE SET
        file_name = excluded.file_name,
        directory_id = excluded.directory_id,
        title = excluded.title,
        artist = excluded.artist,
        album = excluded.album,
        track_number = excluded.track_number,
        duration_secs = excluded.duration_secs,
        ttml_path = excluded.ttml_path,
        ttml_type = excluded.ttml_type,
        status = CASE
          WHEN excluded.status = 'synced' THEN 'synced'
          WHEN tracks.status = 'not_found' AND excluded.status = 'missing' THEN 'not_found'
          ELSE excluded.status
        END
      `,
      values
    );
  }
}

export async function listTracks(): Promise<TrackRecord[]> {
  const db = await getDb();
  return db.select<TrackRecord[]>(`
    SELECT
      id,
      file_path AS filePath,
      file_name AS fileName,
      directory_id AS directoryId,
      title,
      artist,
      album,
      track_number AS trackNumber,
      duration_secs AS durationSecs,
      ttml_path AS ttmlPath,
      ttml_type AS ttmlType,
      status,
      apple_song_id AS appleSongId,
      last_error AS lastError
    FROM tracks
    ORDER BY LOWER(artist) ASC, LOWER(album) ASC, COALESCE(track_number, 9999) ASC, LOWER(title) ASC
  `);
}

export async function updateTrackTtmlStatus(
  trackId: number,
  ttmlPath: string | null,
  ttmlType: TrackRecord["ttmlType"],
  status: TrackRecord["status"],
  appleSongId: string | null,
  lastError: string | null
): Promise<TrackRecord | null> {
  const db = await getDb();
  await db.execute(
    `
    UPDATE tracks
    SET ttml_path = $2,
        ttml_type = $3,
        status = $4,
        apple_song_id = COALESCE($5, apple_song_id),
        last_error = $6
    WHERE id = $1
    `,
    [trackId, ttmlPath, ttmlType, status, appleSongId, lastError]
  );

  const rows = await db.select<TrackRecord[]>(
    `
    SELECT
      id,
      file_path AS filePath,
      file_name AS fileName,
      directory_id AS directoryId,
      title,
      artist,
      album,
      track_number AS trackNumber,
      duration_secs AS durationSecs,
      ttml_path AS ttmlPath,
      ttml_type AS ttmlType,
      status,
      apple_song_id AS appleSongId,
      last_error AS lastError
    FROM tracks
    WHERE id = $1
    `,
    [trackId]
  );
  return rows[0] ?? null;
}
