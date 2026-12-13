use std::path::{Path, PathBuf};
use std::sync::Mutex;

use lofty::file::AudioFile;
use lofty::prelude::{Accessor, TaggedFileExt};
use lofty::probe::Probe;
use rusqlite::Connection;
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use walkdir::WalkDir;

use crate::db;
use crate::error::{AppError, AppResult};

const AUDIO_EXTENSIONS: &[&str] = &[
    "mp3", "flac", "m4a", "aac", "ogg", "opus", "wav", "alac", "aiff", "wma",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgressPayload {
    pub scanned: usize,
    pub total: usize,
    pub directory: String,
}

struct ParsedTrack {
    file_path: String,
    file_name: String,
    title: String,
    artist: String,
    album: String,
    track_number: Option<u32>,
    duration_secs: Option<f64>,
    ttml_path: Option<String>,
    ttml_type: &'static str,
    status: &'static str,
}

pub fn is_audio_file(path: &Path) -> bool {
    let is_hidden_or_apple_double = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|name| name.starts_with("._") || name.starts_with('.'))
        .unwrap_or(false);
    if is_hidden_or_apple_double {
        return false;
    }

    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| AUDIO_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

pub fn sidecar_ttml_path(audio_path: &Path) -> PathBuf {
    audio_path.with_extension("ttml")
}

pub fn detect_ttml_type(ttml_content: &str) -> &'static str {
    let has_word_timing = ttml_content.contains("itunes:timing=\"Word\"")
        || ttml_content.contains("itunes:timing='Word'");
    let has_timed_spans = ttml_content.contains("<span ") && ttml_content.contains("begin=");

    if has_word_timing || has_timed_spans {
        "syllable"
    } else if ttml_content.contains("<p ") && ttml_content.contains("begin=") {
        "line"
    } else {
        "plain"
    }
}

pub fn collect_audio_files(dir_path: &str) -> Vec<PathBuf> {
    WalkDir::new(dir_path)
        .follow_links(true)
        .into_iter()
        .flatten()
        .filter(|e| e.path().is_file() && is_audio_file(e.path()))
        .map(|e| e.into_path())
        .collect()
}

/// Scans `dir_path` in batches using SQLite transactions without holding the DB lock
/// while reading audio metadata from disk.
pub fn scan_directory_into_db(
    app: &AppHandle,
    db_mutex: &Mutex<Connection>,
    dir_path: &str,
) -> AppResult<usize> {
    let (dir_id, also_save_lrc) = {
        let conn = db_mutex
            .lock()
            .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
        (
            db::upsert_directory(&conn, dir_path)?,
            db::get_also_save_lrc(&conn)?,
        )
    };

    let files = collect_audio_files(dir_path);
    let total = files.len();

    let _ = app.emit(
        "scan-progress",
        ScanProgressPayload {
            scanned: 0,
            total,
            directory: dir_path.to_string(),
        },
    );

    let mut scanned = 0usize;
    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(2, 16);
    let batch_size = (workers * 16).max(64);

    for chunk in files.chunks(batch_size) {
        let sub_len = (chunk.len() + workers - 1) / workers;
        let parsed_batch: Vec<ParsedTrack> = std::thread::scope(|s| {
            let mut handles = Vec::new();
            for sub in chunk.chunks(sub_len.max(1)) {
                handles.push(s.spawn(move || {
                    sub.iter()
                        .map(|path| parse_single_track(path, also_save_lrc))
                        .collect::<Vec<_>>()
                }));
            }
            let mut merged = Vec::with_capacity(chunk.len());
            for h in handles {
                if let Ok(part) = h.join() {
                    merged.extend(part);
                }
            }
            merged
        });

        {
            let mut conn = db_mutex
                .lock()
                .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
            let tx = conn.transaction()?;
            for t in &parsed_batch {
                db::upsert_track(
                    &tx,
                    &t.file_path,
                    &t.file_name,
                    dir_id,
                    &t.title,
                    &t.artist,
                    &t.album,
                    t.track_number,
                    t.duration_secs,
                    t.ttml_path.as_deref(),
                    t.ttml_type,
                    t.status,
                )?;
            }
            tx.commit()?;
        }

        scanned += parsed_batch.len();
        let _ = app.emit(
            "scan-progress",
            ScanProgressPayload {
                scanned,
                total,
                directory: dir_path.to_string(),
            },
        );
    }

    Ok(scanned)
}

fn parse_single_track(path: &Path, also_save_lrc: bool) -> ParsedTrack {
    let file_path = path.to_string_lossy().to_string();
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_string();
    let fallback_title = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Unknown Title")
        .to_string();

    let (title, artist, album, track_number, duration_secs) =
        read_audio_metadata(path, &fallback_title);

    let ttml_file = sidecar_ttml_path(path);
    let (ttml_path, ttml_type, status) = if ttml_file.exists() {
        let content = std::fs::read_to_string(&ttml_file).unwrap_or_default();
        let kind = detect_ttml_type(&content);

        // Backfill companion .lrc if enabled and .ttml exists without .lrc
        if also_save_lrc {
            let lrc_file = crate::ttml_to_lrc::sidecar_lrc_path(path);
            if !lrc_file.exists() && !content.trim().is_empty() {
                let lrc = crate::ttml_to_lrc::convert_ttml_to_lrc(
                    &content,
                    Some(&title),
                    Some(&artist),
                    Some(&album),
                );
                if !lrc.trim().is_empty() {
                    let _ = std::fs::write(&lrc_file, lrc);
                }
            }
        }

        (
            Some(ttml_file.to_string_lossy().to_string()),
            kind,
            "synced",
        )
    } else {
        (None, "none", "missing")
    };

    ParsedTrack {
        file_path,
        file_name,
        title,
        artist,
        album,
        track_number,
        duration_secs,
        ttml_path,
        ttml_type,
        status,
    }
}

fn read_audio_metadata(
    path: &Path,
    fallback_title: &str,
) -> (String, String, String, Option<u32>, Option<f64>) {
    let Ok(tagged_file) = Probe::open(path).and_then(|p| p.read()) else {
        return (
            fallback_title.to_string(),
            String::new(),
            String::new(),
            None,
            None,
        );
    };

    let duration_secs = {
        let secs = tagged_file.properties().duration().as_secs_f64();
        if secs > 0.0 {
            Some(secs)
        } else {
            None
        }
    };

    let tag = tagged_file
        .primary_tag()
        .or_else(|| tagged_file.first_tag());

    if let Some(tag) = tag {
        let title = tag
            .title()
            .map(|s| s.to_string())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| fallback_title.to_string());
        let artist = tag.artist().map(|s| s.to_string()).unwrap_or_default();
        let album = tag.album().map(|s| s.to_string()).unwrap_or_default();
        let track_num = tag.track();
        (title, artist, album, track_num, duration_secs)
    } else {
        (
            fallback_title.to_string(),
            String::new(),
            String::new(),
            None,
            duration_secs,
        )
    }
}
