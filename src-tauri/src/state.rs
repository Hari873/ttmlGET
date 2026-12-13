use std::sync::Mutex;

use rusqlite::Connection;

use crate::apple_music;
use crate::error::AppResult;

pub struct AppState {
    pub db: Mutex<Connection>,
    pub http: reqwest::Client,
    pub batch_running: std::sync::atomic::AtomicBool,
}

impl AppState {
    pub fn new(conn: Connection) -> AppResult<Self> {
        Ok(Self {
            db: Mutex::new(conn),
            http: apple_music::build_http_client()?,
            batch_running: std::sync::atomic::AtomicBool::new(false),
        })
    }
}
