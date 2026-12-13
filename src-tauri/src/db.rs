use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::AppResult;

#[derive(Debug, Clone)]
pub struct AuthCredentials {
    pub media_user_token: String,
    pub developer_token: String,
    pub storefront: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryEntry {
    pub id: i64,
    pub path: String,
    pub track_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackRecord {
    pub id: i64,
    pub file_path: String,
    pub file_name: String,
    pub directory_id: i64,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub track_number: Option<u32>,
    pub duration_secs: Option<f64>,
    pub ttml_path: Option<String>,
    pub ttml_type: String, // "none" | "syllable" | "line"
    pub status: String,    // "missing" | "synced" | "not_found" | "error"
    pub apple_song_id: Option<String>,
    pub last_error: Option<String>,
}

pub fn init_db(conn: &Connection) -> AppResult<()> {
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS auth_config (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            media_user_token TEXT NOT NULL,
            developer_token TEXT NOT NULL,
            storefront TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS app_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS directories (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            path TEXT NOT NULL UNIQUE
        );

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
        );

        CREATE INDEX IF NOT EXISTS idx_tracks_dir ON tracks(directory_id);
        CREATE INDEX IF NOT EXISTS idx_tracks_status ON tracks(status);
        ",
    )?;
    Ok(())
}

pub fn save_auth(
    conn: &Connection,
    media_user_token: &str,
    developer_token: &str,
    storefront: &str,
) -> AppResult<()> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    conn.execute(
        "
        INSERT INTO auth_config (id, media_user_token, developer_token, storefront, updated_at)
        VALUES (1, ?1, ?2, ?3, ?4)
        ON CONFLICT(id) DO UPDATE SET
            media_user_token = excluded.media_user_token,
            developer_token = excluded.developer_token,
            storefront = excluded.storefront,
            updated_at = excluded.updated_at
        ",
        params![media_user_token, developer_token, storefront, now],
    )?;
    Ok(())
}

pub fn load_auth(conn: &Connection) -> AppResult<Option<AuthCredentials>> {
    let row = conn
        .query_row(
            "SELECT media_user_token, developer_token, storefront FROM auth_config WHERE id = 1",
            [],
            |r| {
                Ok(AuthCredentials {
                    media_user_token: r.get(0)?,
                    developer_token: r.get(1)?,
                    storefront: r.get(2)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

pub fn clear_auth(conn: &Connection) -> AppResult<()> {
    conn.execute("DELETE FROM auth_config WHERE id = 1", [])?;
    Ok(())
}

pub fn reset_manual_statuses(conn: &Connection) -> AppResult<()> {
    conn.execute("DELETE FROM tracks WHERE file_name LIKE '._%'", [])?;
    conn.execute(
        "
        UPDATE tracks
        SET status = 'missing', last_error = NULL
        WHERE status IN ('not_found', 'error') AND ttml_path IS NULL
        ",
        [],
    )?;
    Ok(())
}

pub fn get_also_save_lrc(conn: &Connection) -> AppResult<bool> {
    let val: Option<String> = conn
        .query_row(
            "SELECT value FROM app_settings WHERE key = 'also_save_lrc'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    Ok(val.map(|v| v != "false").unwrap_or(true))
}

pub fn set_also_save_lrc(conn: &Connection, enabled: bool) -> AppResult<()> {
    conn.execute(
        "
        INSERT INTO app_settings (key, value) VALUES ('also_save_lrc', ?1)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        ",
        params![if enabled { "true" } else { "false" }],
    )?;
    Ok(())
}

pub fn get_fetch_delay_ms(conn: &Connection) -> AppResult<u64> {
    let val: Option<String> = conn
        .query_row(
            "SELECT value FROM app_settings WHERE key = 'fetch_delay_ms'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    Ok(val
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(2500)
        .clamp(500, 15_000))
}

pub fn set_fetch_delay_ms(conn: &Connection, delay_ms: u64) -> AppResult<()> {
    let clamped = delay_ms.clamp(500, 15_000);
    conn.execute(
        "
        INSERT INTO app_settings (key, value) VALUES ('fetch_delay_ms', ?1)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        ",
        params![clamped.to_string()],
    )?;
    Ok(())
}

pub fn upsert_directory(conn: &Connection, path: &str) -> AppResult<i64> {
    conn.execute(
        "INSERT OR IGNORE INTO directories (path) VALUES (?1)",
        params![path],
    )?;
    let id: i64 = conn.query_row(
        "SELECT id FROM directories WHERE path = ?1",
        params![path],
        |r| r.get(0),
    )?;
    Ok(id)
}

pub fn list_directories(conn: &Connection) -> AppResult<Vec<DirectoryEntry>> {
    let mut stmt = conn.prepare(
        "
        SELECT d.id, d.path, COUNT(t.id) as track_count
        FROM directories d
        LEFT JOIN tracks t ON t.directory_id = d.id
        GROUP BY d.id
        ORDER BY d.path ASC
        ",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(DirectoryEntry {
            id: r.get(0)?,
            path: r.get(1)?,
            track_count: r.get(2)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub fn remove_directory(conn: &Connection, id: i64) -> AppResult<()> {
    conn.execute("DELETE FROM directories WHERE id = ?1", params![id])?;
    Ok(())
}

pub fn upsert_track(
    conn: &Connection,
    file_path: &str,
    file_name: &str,
    directory_id: i64,
    title: &str,
    artist: &str,
    album: &str,
    track_number: Option<u32>,
    duration_secs: Option<f64>,
    ttml_path: Option<&str>,
    ttml_type: &str,
    status: &str,
) -> AppResult<()> {
    conn.execute(
        "
        INSERT INTO tracks (
            file_path, file_name, directory_id, title, artist, album,
            track_number, duration_secs, ttml_path, ttml_type, status
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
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
        ",
        params![
            file_path,
            file_name,
            directory_id,
            title,
            artist,
            album,
            track_number,
            duration_secs,
            ttml_path,
            ttml_type,
            status,
        ],
    )?;
    Ok(())
}

pub fn list_tracks(conn: &Connection) -> AppResult<Vec<TrackRecord>> {
    let mut stmt = conn.prepare(
        "
        SELECT id, file_path, file_name, directory_id, title, artist, album,
               track_number, duration_secs, ttml_path, ttml_type, status,
               apple_song_id, last_error
        FROM tracks
        ORDER BY LOWER(artist) ASC, LOWER(album) ASC, COALESCE(track_number, 9999) ASC, LOWER(title) ASC
        ",
    )?;
    let rows = stmt.query_map([], map_track_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub fn get_track_by_id(conn: &Connection, id: i64) -> AppResult<Option<TrackRecord>> {
    conn.query_row(
        "
        SELECT id, file_path, file_name, directory_id, title, artist, album,
               track_number, duration_secs, ttml_path, ttml_type, status,
               apple_song_id, last_error
        FROM tracks WHERE id = ?1
        ",
        params![id],
        map_track_row,
    )
    .optional()
    .map_err(Into::into)
}

pub fn update_track_ttml_status(
    conn: &Connection,
    track_id: i64,
    ttml_path: Option<&str>,
    ttml_type: &str,
    status: &str,
    apple_song_id: Option<&str>,
    last_error: Option<&str>,
) -> AppResult<()> {
    conn.execute(
        "
        UPDATE tracks
        SET ttml_path = ?2,
            ttml_type = ?3,
            status = ?4,
            apple_song_id = COALESCE(?5, apple_song_id),
            last_error = ?6
        WHERE id = ?1
        ",
        params![
            track_id,
            ttml_path,
            ttml_type,
            status,
            apple_song_id,
            last_error
        ],
    )?;
    Ok(())
}

fn map_track_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<TrackRecord> {
    Ok(TrackRecord {
        id: r.get(0)?,
        file_path: r.get(1)?,
        file_name: r.get(2)?,
        directory_id: r.get(3)?,
        title: r.get(4)?,
        artist: r.get(5)?,
        album: r.get(6)?,
        track_number: r.get(7)?,
        duration_secs: r.get(8)?,
        ttml_path: r.get(9)?,
        ttml_type: r.get(10)?,
        status: r.get(11)?,
        apple_song_id: r.get(12)?,
        last_error: r.get(13)?,
    })
}
