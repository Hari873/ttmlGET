mod auth;
mod library;

use std::path::Path;

use tauri::{AppHandle, Manager};

use crate::library::ScannedTrack;

#[tauri::command]
fn start_apple_login(app: AppHandle) -> Result<(), String> {
    auth::open_apple_login_window(app)
}

#[tauri::command]
async fn scan_directory(app: AppHandle, path: String) -> Result<Vec<ScannedTrack>, String> {
    if !Path::new(&path).is_dir() {
        return Err(format!("Directory does not exist: {path}"));
    }
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || library::scan_directory(&app_handle, &path))
        .await
        .map_err(|e| format!("Scan task failed: {e}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_sql::Builder::default().build())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            start_apple_login,
            scan_directory,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
