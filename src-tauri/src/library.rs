use std::path::{Path, PathBuf};

use lofty::file::AudioFile;
use lofty::prelude::{Accessor, TaggedFileExt};
use lofty::probe::Probe;
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use walkdir::WalkDir;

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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedTrack {
    pub file_path: String,
    pub file_name: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub track_number: Option<u32>,
    pub duration_secs: Option<f64>,
    pub ttml_path: Option<String>,
    pub ttml_type: &'static str,
    pub status: &'static str,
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

/// Scans `dir_path` in parallel across CPU cores and returns parsed track metadata.
pub fn scan_directory(app: &AppHandle, dir_path: &str) -> Vec<ScannedTrack> {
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

    let mut all_tracks = Vec::with_capacity(total);
    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(2, 16);
    let batch_size = (workers * 16).max(64);

    for chunk in files.chunks(batch_size) {
        let sub_len = (chunk.len() + workers - 1) / workers;
        let parsed_batch: Vec<ScannedTrack> = std::thread::scope(|s| {
            let mut handles = Vec::new();
            for sub in chunk.chunks(sub_len.max(1)) {
                handles.push(s.spawn(move || {
                    sub.iter().map(|path| parse_single_track(path)).collect::<Vec<_>>()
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

        all_tracks.extend(parsed_batch);
        let _ = app.emit(
            "scan-progress",
            ScanProgressPayload {
                scanned: all_tracks.len(),
                total,
                directory: dir_path.to_string(),
            },
        );
    }

    all_tracks
}

fn parse_single_track(path: &Path) -> ScannedTrack {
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

    let ttml_file = path.with_extension("ttml");
    let (ttml_path, ttml_type, status) = if ttml_file.exists() {
        let content = std::fs::read_to_string(&ttml_file).unwrap_or_default();
        let kind = detect_ttml_type(&content);
        (
            Some(ttml_file.to_string_lossy().to_string()),
            kind,
            "synced",
        )
    } else {
        (None, "none", "missing")
    };

    ScannedTrack {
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
