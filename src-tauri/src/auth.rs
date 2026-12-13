use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindowBuilder};

use crate::apple_music;
use crate::db;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

const LOGIN_WINDOW_LABEL: &str = "apple-login";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatus {
    pub authenticated: bool,
    pub storefront: Option<String>,
    pub has_developer_token: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AuthSuccessPayload {
    authenticated: bool,
    storefront: String,
}

pub fn get_auth_status_inner(state: &AppState) -> AppResult<AuthStatus> {
    let conn = state.db.lock().map_err(|_| AppError::Message("DB lock poisoned".into()))?;
    let creds = db::load_auth(&conn)?;
    Ok(match creds {
        Some(c) => AuthStatus {
            authenticated: !c.media_user_token.is_empty(),
            storefront: Some(c.storefront),
            has_developer_token: !c.developer_token.is_empty(),
        },
        None => AuthStatus {
            authenticated: false,
            storefront: None,
            has_developer_token: false,
        },
    })
}

pub fn open_apple_login_window(app: AppHandle) -> AppResult<()> {
    if let Some(existing) = app.get_webview_window(LOGIN_WINDOW_LABEL) {
        let _ = existing.set_focus();
        return Ok(());
    }

    let login_url: Url = "https://music.apple.com/login"
        .parse()
        .map_err(|e| AppError::Message(format!("Invalid login URL: {e}")))?;

    WebviewWindowBuilder::new(&app, LOGIN_WINDOW_LABEL, WebviewUrl::External(login_url))
        .title("Sign in to Apple Music")
        .inner_size(460.0, 660.0)
        .min_inner_size(400.0, 540.0)
        .center()
        .resizable(true)
        .build()?;

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let music_url: Url = "https://music.apple.com".parse().unwrap();
        let amp_url: Url = "https://amp-api.music.apple.com".parse().unwrap();

        loop {
            tokio::time::sleep(std::time::Duration::from_millis(800)).await;

            let Some(win) = app_handle.get_webview_window(LOGIN_WINDOW_LABEL) else {
                let _ = app_handle.emit("apple-auth-cancelled", ());
                break;
            };

            let mut found_token: Option<String> = None;

            for target_url in [&music_url, &amp_url] {
                if let Ok(cookies) = win.cookies_for_url(target_url.clone()) {
                    if let Some(cookie) = cookies
                        .into_iter()
                        .find(|c| c.name() == "media-user-token" && !c.value().trim().is_empty())
                    {
                        found_token = Some(cookie.value().to_string());
                        break;
                    }
                }
            }

            if let Some(media_user_token) = found_token {
                let state = app_handle.state::<AppState>();
                match complete_login_with_token(&state, media_user_token).await {
                    Ok(storefront) => {
                        let _ = app_handle.emit(
                            "apple-auth-success",
                            AuthSuccessPayload {
                                authenticated: true,
                                storefront,
                            },
                        );
                        if let Some(w) = app_handle.get_webview_window(LOGIN_WINDOW_LABEL) {
                            let _ = w.close();
                        }
                        break;
                    }
                    Err(e) => {
                        let _ = app_handle.emit("apple-auth-error", e.to_string());
                    }
                }
            }
        }
    });

    Ok(())
}

pub async fn complete_login_with_token(
    state: &AppState,
    media_user_token: String,
) -> AppResult<String> {
    let client = &state.http;
    let dev_token = apple_music::fetch_developer_token(client).await?;
    let storefront = apple_music::fetch_storefront(client, &dev_token, &media_user_token).await?;

    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::Message("DB lock poisoned".into()))?;
    db::save_auth(&conn, &media_user_token, &dev_token, &storefront)?;

    Ok(storefront)
}
