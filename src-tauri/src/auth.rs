use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindowBuilder};

const LOGIN_WINDOW_LABEL: &str = "apple-login";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AuthTokenPayload {
    media_user_token: String,
}

pub fn open_apple_login_window(app: AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(LOGIN_WINDOW_LABEL) {
        let _ = existing.set_focus();
        return Ok(());
    }

    let login_url: Url = "https://music.apple.com/login"
        .parse()
        .map_err(|e| format!("Invalid login URL: {e}"))?;

    WebviewWindowBuilder::new(&app, LOGIN_WINDOW_LABEL, WebviewUrl::External(login_url))
        .title("Sign in to Apple Music")
        .inner_size(460.0, 660.0)
        .min_inner_size(400.0, 540.0)
        .center()
        .resizable(true)
        .build()
        .map_err(|e| e.to_string())?;

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let music_url: Url = "https://music.apple.com".parse().unwrap();
        let amp_url: Url = "https://amp-api.music.apple.com".parse().unwrap();

        loop {
            std::thread::sleep(std::time::Duration::from_millis(800));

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
                let _ = app_handle.emit("apple-auth-token", AuthTokenPayload { media_user_token });
                if let Some(w) = app_handle.get_webview_window(LOGIN_WINDOW_LABEL) {
                    let _ = w.close();
                }
                break;
            }
        }
    });

    Ok(())
}
