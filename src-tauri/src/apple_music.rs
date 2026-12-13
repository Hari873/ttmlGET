use regex::Regex;
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, ORIGIN, REFERER, USER_AGENT};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

const APPLE_MUSIC_BASE: &str = "https://music.apple.com";
const AMP_API_BASE: &str = "https://amp-api.music.apple.com";
const BROWSER_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppleSong {
    pub id: String,
    pub name: String,
    pub artist_name: String,
    pub album_name: String,
    pub duration_ms: Option<u64>,
    pub isrc: Option<String>,
    pub has_lyrics: bool,
    pub has_time_synced_lyrics: bool,
    pub artwork_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TtmlFetchResult {
    pub ttml: String,
    pub is_syllable: bool,
    pub song_id: String,
}

#[derive(Debug, Clone)]
pub struct TrackQuery<'a> {
    pub title: &'a str,
    pub artist: &'a str,
    pub album: &'a str,
    pub duration_secs: Option<f64>,
}

pub fn build_http_client() -> AppResult<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .user_agent(BROWSER_UA)
        .timeout(std::time::Duration::from_secs(20))
        .build()?)
}

fn amp_headers(dev_token: &str, media_user_token: &str) -> AppResult<HeaderMap> {
    let mut headers = HeaderMap::new();
    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", dev_token))
            .map_err(|e| AppError::Message(format!("Invalid developer token header: {e}")))?,
    );
    headers.insert(
        "Media-User-Token",
        HeaderValue::from_str(media_user_token)
            .map_err(|e| AppError::Message(format!("Invalid media-user-token header: {e}")))?,
    );
    headers.insert(ORIGIN, HeaderValue::from_static(APPLE_MUSIC_BASE));
    headers.insert(REFERER, HeaderValue::from_static("https://music.apple.com/"));
    headers.insert(USER_AGENT, HeaderValue::from_static(BROWSER_UA));
    Ok(headers)
}

/// Sends a GET request and automatically backs off & retries on HTTP 429 Too Many Requests.
async fn get_with_retry(
    client: &reqwest::Client,
    url: &str,
    headers: HeaderMap,
) -> AppResult<reqwest::Response> {
    let mut backoff_secs = 10u64;
    for attempt in 0..=3 {
        let resp = client.get(url).headers(headers.clone()).send().await?;
        if resp.status().as_u16() != 429 || attempt == 3 {
            return Ok(resp);
        }

        let wait_secs = resp
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<u64>().ok())
            .unwrap_or(backoff_secs)
            .clamp(5, 120);

        tokio::time::sleep(std::time::Duration::from_secs(wait_secs)).await;
        backoff_secs = (backoff_secs * 2).min(60);
    }
    unreachable!()
}

/// Fetches the public Apple Music web developer JWT from music.apple.com's JS bundle.
pub async fn fetch_developer_token(client: &reqwest::Client) -> AppResult<String> {
    let html = client
        .get(APPLE_MUSIC_BASE)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;

    let script_re = Regex::new(r#"src="(/assets/index[^"]*\.js[^"]*)""#)
        .map_err(|e| AppError::Message(e.to_string()))?;

    let mut script_paths: Vec<String> = script_re
        .captures_iter(&html)
        .filter_map(|cap| cap.get(1).map(|m| m.as_str().to_string()))
        .collect();

    if script_paths.is_empty() {
        let fallback_re = Regex::new(r#"src="(/assets/[^"]*\.js[^"]*)""#)
            .map_err(|e| AppError::Message(e.to_string()))?;
        script_paths = fallback_re
            .captures_iter(&html)
            .filter_map(|cap| cap.get(1).map(|m| m.as_str().to_string()))
            .collect();
    }

    let jwt_re = Regex::new(r#"(eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})"#)
        .map_err(|e| AppError::Message(e.to_string()))?;

    for path in script_paths.into_iter().take(6) {
        let url = format!("{APPLE_MUSIC_BASE}{path}");
        if let Ok(resp) = client.get(&url).send().await {
            if let Ok(js) = resp.text().await {
                if let Some(cap) = jwt_re.captures(&js) {
                    if let Some(tok) = cap.get(1) {
                        return Ok(tok.as_str().to_string());
                    }
                }
            }
        }
    }

    Err(AppError::Message(
        "Could not extract Apple Music developer token from music.apple.com".to_string(),
    ))
}

#[derive(Deserialize)]
struct StorefrontResponse {
    data: Vec<StorefrontItem>,
}

#[derive(Deserialize)]
struct StorefrontItem {
    id: String,
}

pub async fn fetch_storefront(
    client: &reqwest::Client,
    dev_token: &str,
    media_user_token: &str,
) -> AppResult<String> {
    let headers = amp_headers(dev_token, media_user_token)?;
    let resp = client
        .get(format!("{AMP_API_BASE}/v1/me/storefront"))
        .headers(headers)
        .send()
        .await?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::Message(format!(
            "Apple Music storefront check failed ({status}): {body}"
        )));
    }

    let parsed: StorefrontResponse = resp.json().await?;
    parsed
        .data
        .into_iter()
        .next()
        .map(|s| s.id)
        .ok_or_else(|| AppError::Message("Empty storefront response from Apple Music".to_string()))
}

#[derive(Deserialize)]
struct SearchResponse {
    results: Option<SearchResults>,
}

#[derive(Deserialize)]
struct SearchResults {
    songs: Option<SongCollection>,
}

#[derive(Deserialize)]
struct SongCollection {
    data: Vec<SongResource>,
}

#[derive(Deserialize)]
struct SongResource {
    id: String,
    attributes: Option<SongAttributes>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SongAttributes {
    name: Option<String>,
    artist_name: Option<String>,
    album_name: Option<String>,
    duration_in_millis: Option<u64>,
    isrc: Option<String>,
    has_lyrics: Option<bool>,
    has_time_synced_lyrics: Option<bool>,
    artwork: Option<Artwork>,
}

#[derive(Deserialize)]
struct Artwork {
    url: Option<String>,
}

pub async fn search_songs(
    client: &reqwest::Client,
    dev_token: &str,
    media_user_token: &str,
    storefront: &str,
    query: &str,
    limit: usize,
) -> AppResult<Vec<AppleSong>> {
    search_songs_inner(client, dev_token, media_user_token, storefront, query, limit, true).await
}

pub async fn search_songs_no_wait(
    client: &reqwest::Client,
    dev_token: &str,
    media_user_token: &str,
    storefront: &str,
    query: &str,
    limit: usize,
) -> AppResult<Vec<AppleSong>> {
    search_songs_inner(client, dev_token, media_user_token, storefront, query, limit, false).await
}

async fn search_songs_inner(
    client: &reqwest::Client,
    dev_token: &str,
    media_user_token: &str,
    storefront: &str,
    query: &str,
    limit: usize,
    retry_429: bool,
) -> AppResult<Vec<AppleSong>> {
    let headers = amp_headers(dev_token, media_user_token)?;
    let encoded = urlencoding::encode(query);
    let url = format!(
        "{AMP_API_BASE}/v1/catalog/{storefront}/search?types=songs&term={encoded}&limit={limit}"
    );

    let resp = if retry_429 {
        get_with_retry(client, &url, headers).await?
    } else {
        client.get(&url).headers(headers).send().await?
    };
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::Message(format!(
            "Apple Music search failed ({status}): {body}"
        )));
    }

    let parsed: SearchResponse = resp.json().await?;
    let songs = parsed
        .results
        .and_then(|r| r.songs)
        .map(|s| s.data)
        .unwrap_or_default();

    Ok(songs
        .into_iter()
        .filter_map(|item| {
            let attr = item.attributes?;
            let artwork_url = attr
                .artwork
                .and_then(|a| a.url)
                .map(|u| u.replace("{w}", "120").replace("{h}", "120"));
            Some(AppleSong {
                id: item.id,
                name: attr.name.unwrap_or_default(),
                artist_name: attr.artist_name.unwrap_or_default(),
                album_name: attr.album_name.unwrap_or_default(),
                duration_ms: attr.duration_in_millis,
                isrc: attr.isrc,
                has_lyrics: attr.has_lyrics.unwrap_or(false),
                has_time_synced_lyrics: attr.has_time_synced_lyrics.unwrap_or(false),
                artwork_url,
            })
        })
        .collect())
}

#[derive(Deserialize)]
struct LyricsResponse {
    data: Option<Vec<LyricsResource>>,
}

#[derive(Deserialize)]
struct LyricsResource {
    attributes: Option<LyricsAttributes>,
}

#[derive(Deserialize)]
struct LyricsAttributes {
    ttml: Option<String>,
}

async fn fetch_lyrics_endpoint(
    client: &reqwest::Client,
    dev_token: &str,
    media_user_token: &str,
    storefront: &str,
    song_id: &str,
    endpoint: &str,
) -> AppResult<Option<String>> {
    let headers = amp_headers(dev_token, media_user_token)?;
    let url = format!("{AMP_API_BASE}/v1/catalog/{storefront}/songs/{song_id}/{endpoint}");

    let resp = get_with_retry(&client, &url, headers).await?;
    if resp.status().as_u16() == 404 {
        return Ok(None);
    }
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::Message(format!(
            "Apple Music lyrics request ({endpoint}) failed ({status}): {body}"
        )));
    }

    let parsed: LyricsResponse = resp.json().await?;
    let ttml = parsed
        .data
        .and_then(|d| d.into_iter().next())
        .and_then(|r| r.attributes)
        .and_then(|a| a.ttml)
        .filter(|t| !t.trim().is_empty());

    Ok(ttml)
}

/// Fetches syllable-level TTML first when time-synced lyrics exist, or goes
/// directly to `/lyrics` when only unsynced/line lyrics are indicated.
pub async fn fetch_song_ttml_for_song(
    client: &reqwest::Client,
    dev_token: &str,
    media_user_token: &str,
    storefront: &str,
    song: &AppleSong,
) -> AppResult<TtmlFetchResult> {
    if !song.has_lyrics && !song.has_time_synced_lyrics {
        return Err(AppError::Message(
            "Apple Music reports no lyrics for this track".to_string(),
        ));
    }

    if song.has_time_synced_lyrics {
        if let Some(ttml) = fetch_lyrics_endpoint(
            client,
            dev_token,
            media_user_token,
            storefront,
            &song.id,
            "syllable-lyrics",
        )
        .await?
        {
            return Ok(TtmlFetchResult {
                ttml,
                is_syllable: true,
                song_id: song.id.clone(),
            });
        }
    }

    if let Some(ttml) = fetch_lyrics_endpoint(
        client,
        dev_token,
        media_user_token,
        storefront,
        &song.id,
        "lyrics",
    )
    .await?
    {
        return Ok(TtmlFetchResult {
            ttml,
            is_syllable: false,
            song_id: song.id.clone(),
        });
    }

    Err(AppError::Message(
        "No TTML lyrics available on Apple Music for this track".to_string(),
    ))
}

/// Fetches syllable-level TTML first, falling back to line-level TTML.
pub async fn fetch_song_ttml(
    client: &reqwest::Client,
    dev_token: &str,
    media_user_token: &str,
    storefront: &str,
    song_id: &str,
) -> AppResult<TtmlFetchResult> {
    if let Some(ttml) = fetch_lyrics_endpoint(
        client,
        dev_token,
        media_user_token,
        storefront,
        song_id,
        "syllable-lyrics",
    )
    .await?
    {
        return Ok(TtmlFetchResult {
            ttml,
            is_syllable: true,
            song_id: song_id.to_string(),
        });
    }

    if let Some(ttml) = fetch_lyrics_endpoint(
        client,
        dev_token,
        media_user_token,
        storefront,
        song_id,
        "lyrics",
    )
    .await?
    {
        return Ok(TtmlFetchResult {
            ttml,
            is_syllable: false,
            song_id: song_id.to_string(),
        });
    }

    Err(AppError::Message(
        "No TTML lyrics available on Apple Music for this track".to_string(),
    ))
}

fn strip_bracketed_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut depth_paren = 0usize;
    let mut depth_bracket = 0usize;
    for ch in s.chars() {
        match ch {
            '(' => depth_paren += 1,
            ')' => depth_paren = depth_paren.saturating_sub(1),
            '[' => depth_bracket += 1,
            ']' => depth_bracket = depth_bracket.saturating_sub(1),
            _ if depth_paren == 0 && depth_bracket == 0 => out.push(ch),
            _ => {}
        }
    }
    out
}

fn normalize(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() || c.is_whitespace() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn token_overlap(a: &str, b: &str) -> f64 {
    let na = normalize(a);
    let nb = normalize(b);
    if na.is_empty() || nb.is_empty() {
        return 0.0;
    }
    if na == nb {
        return 1.0;
    }
    let set_a: std::collections::HashSet<&str> = na.split_whitespace().collect();
    let set_b: std::collections::HashSet<&str> = nb.split_whitespace().collect();
    if set_a.is_empty() || set_b.is_empty() {
        return 0.0;
    }
    let inter = set_a.intersection(&set_b).count() as f64;
    if inter == 0.0 {
        return 0.0;
    }
    if set_a.is_subset(&set_b) || set_b.is_subset(&set_a) {
        let ratio = (set_a.len().min(set_b.len()) as f64) / (set_a.len().max(set_b.len()) as f64);
        return (0.75 + 0.25 * ratio).min(0.95);
    }
    let union = set_a.union(&set_b).count() as f64;
    inter / union
}

/// Robust, direct matcher:
/// Only matches when BOTH track title and artist match closely; if either fails,
/// the candidate is rejected immediately.
pub fn pick_best_match<'a>(track: &TrackQuery<'_>, candidates: &'a [AppleSong]) -> Option<&'a AppleSong> {
    let mut best: Option<(&AppleSong, f64)> = None;

    // If local title or artist is missing, never hit/guess a match
    if normalize(track.artist).is_empty() || normalize(track.title).is_empty() {
        return None;
    }

    let stripped_local_title = strip_bracketed_tags(track.title);
    let primary_local_artist = track
        .artist
        .split(&[',', '&', ';'][..])
        .next()
        .unwrap_or(track.artist)
        .trim();

    for song in candidates {
        // 1. Title check
        let raw_title_sim = token_overlap(track.title, &song.name);
        let stripped_am_title = strip_bracketed_tags(&song.name);
        let clean_title_sim = token_overlap(&stripped_local_title, &stripped_am_title);
        let title_sim = raw_title_sim.max(clean_title_sim);
        if title_sim < 0.85 {
            continue;
        }

        // 2. Artist check (full artist string OR primary artist vs Apple Music artist)
        let full_artist_sim = token_overlap(track.artist, &song.artist_name);
        let primary_artist_sim = token_overlap(primary_local_artist, &song.artist_name);
        let artist_sim = full_artist_sim.max(primary_artist_sim);
        if artist_sim < 0.80 {
            continue;
        }

        // 3. Duration sanity check (if both known, reject > 8s mismatch)
        let duration_score = match (track.duration_secs, song.duration_ms) {
            (Some(local_s), Some(am_ms)) => {
                let diff = (local_s - (am_ms as f64 / 1000.0)).abs();
                if diff > 8.0 {
                    continue;
                }
                15.0 - diff * 1.5
            }
            _ => 0.0,
        };

        // 4. Lyrics availability check
        if !song.has_lyrics && !song.has_time_synced_lyrics {
            continue;
        }
        let lyrics_bonus = if song.has_time_synced_lyrics { 10.0 } else { 4.0 };

        // Album is only a tie-breaker when title + artist both passed
        let album_bonus = if !normalize(track.album).is_empty() {
            token_overlap(track.album, &song.album_name) * 8.0
        } else {
            0.0
        };

        let total = title_sim * 50.0 + artist_sim * 45.0 + duration_score + lyrics_bonus + album_bonus;

        match best {
            Some((_, best_score)) if total <= best_score => {}
            _ => best = Some((song, total)),
        }
    }

    best.map(|(s, _)| s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_best_matching_song() {
        let query = TrackQuery {
            title: "Blinding Lights",
            artist: "The Weeknd",
            album: "After Hours",
            duration_secs: Some(200.0),
        };
        let candidates = vec![
            AppleSong {
                id: "1".into(),
                name: "Blinding Lights (Live)".into(),
                artist_name: "Someone Else".into(),
                album_name: "Covers".into(),
                duration_ms: Some(240_000),
                isrc: None,
                has_lyrics: false,
                has_time_synced_lyrics: false,
                artwork_url: None,
            },
            AppleSong {
                id: "2".into(),
                name: "Blinding Lights".into(),
                artist_name: "The Weeknd".into(),
                album_name: "After Hours".into(),
                duration_ms: Some(200_040),
                isrc: None,
                has_lyrics: true,
                has_time_synced_lyrics: true,
                artwork_url: None,
            },
        ];

        let picked = pick_best_match(&query, &candidates).expect("should match");
        assert_eq!(picked.id, "2");
    }

    #[test]
    fn rejects_unrelated_artist_even_with_exact_title() {
        let query = TrackQuery {
            title: "Cookin",
            artist: "21 Savage",
            album: "Grand Theft Auto VI",
            duration_secs: Some(162.0),
        };
        let candidates = vec![AppleSong {
            id: "99".into(),
            name: "Cookin".into(),
            artist_name: "Unrelated Artist".into(),
            album_name: "Other Album".into(),
            duration_ms: Some(162_000),
            isrc: None,
            has_lyrics: true,
            has_time_synced_lyrics: true,
            artwork_url: None,
        }];

        assert!(pick_best_match(&query, &candidates).is_none());
    }
}
