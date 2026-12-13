mod apple_music;
mod auth;
mod db;
mod error;
mod library;
mod state;
mod ttml_to_lrc;

use std::path::Path;
use std::sync::atomic::Ordering;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::apple_music::{AppleSong, TrackQuery};
use crate::auth::AuthStatus;
use crate::db::{DirectoryEntry, TrackRecord};
use crate::error::{AppError, AppResult};
use crate::state::AppState;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LogEntryPayload {
    level: &'static str, // "info" | "warn" | "error"
    message: String,
}

fn emit_log(app: &AppHandle, level: &'static str, message: impl Into<String>) {
    let msg = message.into();
    let _ = app.emit("app-log", LogEntryPayload { level, message: msg });
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchProgressPayload {
    current: usize,
    total: usize,
    track_id: i64,
    title: String,
    status: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppSettings {
    also_save_lrc: bool,
    fetch_delay_ms: u64,
}

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> AppResult<AppSettings> {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
    Ok(AppSettings {
        also_save_lrc: db::get_also_save_lrc(&conn)?,
        fetch_delay_ms: db::get_fetch_delay_ms(&conn)?,
    })
}

#[tauri::command]
fn set_also_save_lrc(state: State<'_, AppState>, enabled: bool) -> AppResult<AppSettings> {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
    db::set_also_save_lrc(&conn, enabled)?;
    Ok(AppSettings {
        also_save_lrc: enabled,
        fetch_delay_ms: db::get_fetch_delay_ms(&conn)?,
    })
}

#[tauri::command]
fn set_fetch_delay_ms(state: State<'_, AppState>, delay_ms: u64) -> AppResult<AppSettings> {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
    db::set_fetch_delay_ms(&conn, delay_ms)?;
    Ok(AppSettings {
        also_save_lrc: db::get_also_save_lrc(&conn)?,
        fetch_delay_ms: db::get_fetch_delay_ms(&conn)?,
    })
}

#[tauri::command]
fn get_auth_status(state: State<'_, AppState>) -> AppResult<AuthStatus> {
    auth::get_auth_status_inner(&state)
}

#[tauri::command]
fn start_apple_login(app: AppHandle) -> AppResult<()> {
    auth::open_apple_login_window(app)
}

#[tauri::command]
async fn save_manual_token(
    state: State<'_, AppState>,
    media_user_token: String,
) -> AppResult<AuthStatus> {
    let trimmed = media_user_token.trim().to_string();
    if trimmed.is_empty() {
        return Err(AppError::Message(
            "Media-User-Token cannot be empty".to_string(),
        ));
    }
    let storefront = auth::complete_login_with_token(&state, trimmed).await?;
    Ok(AuthStatus {
        authenticated: true,
        storefront: Some(storefront),
        has_developer_token: true,
    })
}

#[tauri::command]
fn logout_apple(state: State<'_, AppState>) -> AppResult<()> {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
    db::clear_auth(&conn)
}

#[tauri::command]
fn get_directories(state: State<'_, AppState>) -> AppResult<Vec<DirectoryEntry>> {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
    db::list_directories(&conn)
}

#[tauri::command]
async fn add_and_scan_directory(
    app: AppHandle,
    path: String,
) -> AppResult<usize> {
    if !Path::new(&path).is_dir() {
        return Err(AppError::Message(format!("Directory does not exist: {path}")));
    }
    let app_handle = app.clone();
    tokio::task::spawn_blocking(move || {
        let st = app_handle.state::<AppState>();
        library::scan_directory_into_db(&app_handle, &st.db, &path)
    })
    .await
    .map_err(|e| AppError::Message(format!("Scan task failed: {e}")))?
}

#[tauri::command]
async fn rescan_all_directories(app: AppHandle, state: State<'_, AppState>) -> AppResult<usize> {
    let dirs = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
        db::list_directories(&conn)?
    };
    let app_handle = app.clone();
    tokio::task::spawn_blocking(move || {
        let st = app_handle.state::<AppState>();
        let mut total = 0usize;
        for dir in dirs {
            if Path::new(&dir.path).is_dir() {
                total += library::scan_directory_into_db(&app_handle, &st.db, &dir.path)?;
            }
        }
        Ok(total)
    })
    .await
    .map_err(|e| AppError::Message(format!("Rescan task failed: {e}")))?
}

#[tauri::command]
fn remove_directory(state: State<'_, AppState>, id: i64) -> AppResult<()> {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
    db::remove_directory(&conn, id)
}

#[tauri::command]
fn get_tracks(state: State<'_, AppState>) -> AppResult<Vec<TrackRecord>> {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
    db::list_tracks(&conn)
}

fn load_creds_or_err(state: &AppState) -> AppResult<db::AuthCredentials> {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
    db::load_auth(&conn)?.ok_or_else(|| {
        AppError::Message("Please sign in to Apple Music first.".to_string())
    })
}

async fn fetch_and_save_for_track(
    app: &AppHandle,
    state: &AppState,
    creds: &db::AuthCredentials,
    track: &TrackRecord,
) -> AppResult<TrackRecord> {
    // Skip API call completely if title or artist metadata is missing
    if track.title.trim().is_empty() || track.artist.trim().is_empty() {
        emit_log(
            app,
            "warn",
            format!(
                "[MANUAL] Skipped \"{}\" — missing title or artist tag",
                track.title
            ),
        );
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
        db::update_track_ttml_status(
            &conn,
            track.id,
            None,
            "none",
            "not_found",
            None,
            Some("Missing title or artist metadata — use Search"),
        )?;
        return db::get_track_by_id(&conn, track.id)?
            .ok_or_else(|| AppError::Message("Track not found".into()));
    }

    let query_str = format!("{} {}", track.title.trim(), track.artist.trim());
    emit_log(app, "info", format!("[FETCH] Searching \"{query_str}\""));

    let candidates = apple_music::search_songs(
        &state.http,
        &creds.developer_token,
        &creds.media_user_token,
        &creds.storefront,
        &query_str,
        10,
    )
    .await?;

    let query = TrackQuery {
        title: &track.title,
        artist: &track.artist,
        album: &track.album,
        duration_secs: track.duration_secs,
    };

    let Some(best_song) = apple_music::pick_best_match(&query, &candidates).cloned() else {
        emit_log(
            app,
            "warn",
            format!(
                "[MANUAL] No title+artist match for \"{}\" — {} ({} candidate(s) checked)",
                track.title,
                track.artist,
                candidates.len()
            ),
        );
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
        db::update_track_ttml_status(
            &conn,
            track.id,
            None,
            "none",
            "not_found",
            None,
            Some("Title and artist did not match — use Search"),
        )?;
        return db::get_track_by_id(&conn, track.id)?
            .ok_or_else(|| AppError::Message("Track not found".into()));
    };

    emit_log(
        app,
        "info",
        format!(
            "[MATCH] \"{}\" — {} (id: {})",
            best_song.name, best_song.artist_name, best_song.id
        ),
    );

    let result = match apple_music::fetch_song_ttml_for_song(
        &state.http,
        &creds.developer_token,
        &creds.media_user_token,
        &creds.storefront,
        &best_song,
    )
    .await
    {
        Ok(res) => res,
        Err(e) => {
            emit_log(
                app,
                "warn",
                format!("[LYRICS] \"{}\" (song {}): {e}", track.title, best_song.id),
            );
            let conn = state
                .db
                .lock()
                .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
            db::update_track_ttml_status(
                &conn,
                track.id,
                None,
                "none",
                "not_found",
                Some(&best_song.id),
                Some(&e.to_string()),
            )?;
            return db::get_track_by_id(&conn, track.id)?
                .ok_or_else(|| AppError::Message("Track not found".into()));
        }
    };

    persist_ttml_result(app, state, track, &best_song.id, &result.ttml)
}

fn persist_ttml_result(
    app: &AppHandle,
    state: &AppState,
    track: &TrackRecord,
    song_id: &str,
    ttml: &str,
) -> AppResult<TrackRecord> {
    let audio_path = Path::new(&track.file_path);
    let ttml_path = library::sidecar_ttml_path(audio_path);
    std::fs::write(&ttml_path, ttml)?;

    let also_save_lrc = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
        db::get_also_save_lrc(&conn)?
    };

    let mut saved_lrc = false;
    if also_save_lrc {
        let lrc_content = ttml_to_lrc::convert_ttml_to_lrc(
            ttml,
            Some(&track.title),
            Some(&track.artist),
            Some(&track.album),
        );
        if !lrc_content.trim().is_empty() {
            let lrc_path = ttml_to_lrc::sidecar_lrc_path(audio_path);
            std::fs::write(&lrc_path, lrc_content)?;
            saved_lrc = true;
        }
    }

    let ttml_type = library::detect_ttml_type(ttml);
    let ttml_path_str = ttml_path.to_string_lossy().to_string();

    emit_log(
        app,
        "info",
        format!(
            "[SAVED] \"{}\" -> {ttml_type} TTML{}",
            track.title,
            if saved_lrc { " + .lrc" } else { "" }
        ),
    );

    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
    db::update_track_ttml_status(
        &conn,
        track.id,
        Some(&ttml_path_str),
        ttml_type,
        "synced",
        Some(song_id),
        None,
    )?;

    db::get_track_by_id(&conn, track.id)?
        .ok_or_else(|| AppError::Message("Track not found".into()))
}

async fn save_ttml_for_song(
    app: &AppHandle,
    state: &AppState,
    creds: &db::AuthCredentials,
    track: &TrackRecord,
    song_id: &str,
) -> AppResult<TrackRecord> {
    let result = match apple_music::fetch_song_ttml(
        &state.http,
        &creds.developer_token,
        &creds.media_user_token,
        &creds.storefront,
        song_id,
    )
    .await
    {
        Ok(res) => res,
        Err(e) => {
            emit_log(
                app,
                "warn",
                format!("[LYRICS] \"{}\" (song {song_id}): {e}", track.title),
            );
            let conn = state
                .db
                .lock()
                .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
            db::update_track_ttml_status(
                &conn,
                track.id,
                None,
                "none",
                "not_found",
                Some(song_id),
                Some(&e.to_string()),
            )?;
            return db::get_track_by_id(&conn, track.id)?
                .ok_or_else(|| AppError::Message("Track not found".into()));
        }
    };

    persist_ttml_result(app, state, track, song_id, &result.ttml)
}

#[tauri::command]
async fn fetch_ttml_for_track(
    app: AppHandle,
    state: State<'_, AppState>,
    track_id: i64,
) -> AppResult<TrackRecord> {
    let creds = load_creds_or_err(&state)?;
    let track = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
        db::get_track_by_id(&conn, track_id)?
            .ok_or_else(|| AppError::Message("Track not found".into()))?
    };
    fetch_and_save_for_track(&app, &state, &creds, &track).await
}

#[tauri::command]
async fn batch_fetch_missing_ttml(
    app: AppHandle,
    state: State<'_, AppState>,
    include_not_found: Option<bool>,
) -> AppResult<usize> {
    if state.batch_running.swap(true, Ordering::SeqCst) {
        return Err(AppError::Message("Batch download already running".into()));
    }

    let creds = match load_creds_or_err(&state) {
        Ok(c) => c,
        Err(e) => {
            state.batch_running.store(false, Ordering::SeqCst);
            return Err(e);
        }
    };

    let include_nf = include_not_found.unwrap_or(false);
    let (targets, fetch_delay_ms): (Vec<TrackRecord>, u64) = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
        let list = db::list_tracks(&conn)?
            .into_iter()
            .filter(|t| {
                t.status == "missing"
                    || t.status == "error"
                    || (include_nf && t.status == "not_found")
            })
            .collect();
        let delay = db::get_fetch_delay_ms(&conn)?;
        (list, delay)
    };

    let total = targets.len();
    let mut synced_count = 0usize;

    for (idx, track) in targets.into_iter().enumerate() {
        if !state.batch_running.load(Ordering::SeqCst) {
            break;
        }

        let updated = match fetch_and_save_for_track(&app, &state, &creds, &track).await {
            Ok(t) => t,
            Err(e) => {
                emit_log(
                    &app,
                    "error",
                    format!("[ERROR] \"{}\": {e}", track.title),
                );
                let conn = state
                    .db
                    .lock()
                    .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
                let _ = db::update_track_ttml_status(
                    &conn,
                    track.id,
                    None,
                    "none",
                    "error",
                    None,
                    Some(&e.to_string()),
                );
                db::get_track_by_id(&conn, track.id)?.unwrap_or(track)
            }
        };

        if updated.status == "synced" {
            synced_count += 1;
        }

        let _ = app.emit("track-updated", &updated);
        let _ = app.emit(
            "batch-progress",
            BatchProgressPayload {
                current: idx + 1,
                total,
                track_id: updated.id,
                title: updated.title.clone(),
                status: updated.status.clone(),
            },
        );

        // Configured rate-limit pacing between tracks (skip sleep if track was skipped locally)
        if !updated.artist.trim().is_empty() && !updated.title.trim().is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(fetch_delay_ms)).await;
        }
    }

    state.batch_running.store(false, Ordering::SeqCst);
    let _ = app.emit("batch-complete", synced_count);
    Ok(synced_count)
}

#[tauri::command]
fn stop_batch_fetch(state: State<'_, AppState>) -> AppResult<()> {
    state.batch_running.store(false, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
async fn search_apple_music(
    app: AppHandle,
    state: State<'_, AppState>,
    query: String,
) -> AppResult<Vec<AppleSong>> {
    let creds = load_creds_or_err(&state)?;
    emit_log(&app, "info", format!("[SEARCH] \"{query}\""));
    match apple_music::search_songs_no_wait(
        &state.http,
        &creds.developer_token,
        &creds.media_user_token,
        &creds.storefront,
        &query,
        15,
    )
    .await
    {
        Ok(res) => {
            emit_log(&app, "info", format!("[SEARCH] Found {} result(s)", res.len()));
            Ok(res)
        }
        Err(e) => {
            emit_log(&app, "error", format!("[SEARCH] Failed: {e}"));
            Err(e)
        }
    }
}

#[tauri::command]
async fn preview_song_ttml(
    state: State<'_, AppState>,
    song_id: String,
) -> AppResult<apple_music::TtmlFetchResult> {
    let creds = load_creds_or_err(&state)?;
    apple_music::fetch_song_ttml(
        &state.http,
        &creds.developer_token,
        &creds.media_user_token,
        &creds.storefront,
        &song_id,
    )
    .await
}

#[tauri::command]
async fn save_ttml_from_song_id(
    app: AppHandle,
    state: State<'_, AppState>,
    track_id: i64,
    song_id: String,
) -> AppResult<TrackRecord> {
    let creds = load_creds_or_err(&state)?;
    let track = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
        db::get_track_by_id(&conn, track_id)?
            .ok_or_else(|| AppError::Message("Track not found".into()))?
    };
    save_ttml_for_song(&app, &state, &creds, &track, &song_id).await
}

#[tauri::command]
fn read_ttml_file(ttml_path: String) -> AppResult<String> {
    Ok(std::fs::read_to_string(&ttml_path)?)
}

#[tauri::command]
fn write_ttml_file(
    state: State<'_, AppState>,
    track_id: i64,
    content: String,
) -> AppResult<TrackRecord> {
    let track = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
        db::get_track_by_id(&conn, track_id)?
            .ok_or_else(|| AppError::Message("Track not found".into()))?
    };

    let audio_path = Path::new(&track.file_path);
    let ttml_path = library::sidecar_ttml_path(audio_path);
    std::fs::write(&ttml_path, &content)?;

    let also_save_lrc = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
        db::get_also_save_lrc(&conn)?
    };

    if also_save_lrc {
        let lrc_content = ttml_to_lrc::convert_ttml_to_lrc(
            &content,
            Some(&track.title),
            Some(&track.artist),
            Some(&track.album),
        );
        if !lrc_content.trim().is_empty() {
            let lrc_path = ttml_to_lrc::sidecar_lrc_path(audio_path);
            std::fs::write(&lrc_path, lrc_content)?;
        }
    }
    let ttml_type = library::detect_ttml_type(&content);
    let ttml_path_str = ttml_path.to_string_lossy().to_string();

    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
    db::update_track_ttml_status(
        &conn,
        track_id,
        Some(&ttml_path_str),
        ttml_type,
        "synced",
        None,
        None,
    )?;

    db::get_track_by_id(&conn, track_id)?
        .ok_or_else(|| AppError::Message("Track not found".into()))
}

#[tauri::command]
fn delete_ttml_file(state: State<'_, AppState>, track_id: i64) -> AppResult<TrackRecord> {
    let track = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
        db::get_track_by_id(&conn, track_id)?
            .ok_or_else(|| AppError::Message("Track not found".into()))?
    };

    if let Some(ref p) = track.ttml_path {
        let path = Path::new(p);
        if path.exists() {
            std::fs::remove_file(path)?;
        }
    }
    let lrc_path = ttml_to_lrc::sidecar_lrc_path(Path::new(&track.file_path));
    if lrc_path.exists() {
        let _ = std::fs::remove_file(lrc_path);
    }

    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
    db::update_track_ttml_status(&conn, track_id, None, "none", "missing", None, None)?;

    db::get_track_by_id(&conn, track_id)?
        .ok_or_else(|| AppError::Message("Track not found".into()))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            let db_path = data_dir.join("ttmlget.db");
            let conn = rusqlite::Connection::open(db_path)?;
            db::init_db(&conn)?;
            db::reset_manual_statuses(&conn)?;
            let state = AppState::new(conn).map_err(|e| std::io::Error::other(e.to_string()))?;
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            set_also_save_lrc,
            set_fetch_delay_ms,
            get_auth_status,
            start_apple_login,
            save_manual_token,
            logout_apple,
            get_directories,
            add_and_scan_directory,
            rescan_all_directories,
            remove_directory,
            get_tracks,
            fetch_ttml_for_track,
            batch_fetch_missing_ttml,
            stop_batch_fetch,
            search_apple_music,
            preview_song_ttml,
            save_ttml_from_song_id,
            read_ttml_file,
            write_ttml_file,
            delete_ttml_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
