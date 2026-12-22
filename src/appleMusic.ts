import { fetch } from "@tauri-apps/plugin-http";
import type { AppleSong, TtmlFetchResult } from "./types";

const APPLE_MUSIC_BASE = "https://music.apple.com";
const AMP_API_BASE = "https://amp-api.music.apple.com";
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

export interface TrackQuery {
  title: string;
  artist: string;
  album: string;
  durationSecs: number | null;
}

function ampHeaders(devToken: string, mediaUserToken: string): HeadersInit {
  return {
    Authorization: `Bearer ${devToken}`,
    "Media-User-Token": mediaUserToken,
    Origin: APPLE_MUSIC_BASE,
    Referer: "https://music.apple.com/",
    "User-Agent": BROWSER_UA,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getWithRetry(
  url: string,
  headers: HeadersInit
): Promise<Response> {
  let backoffSecs = 10;
  for (let attempt = 0; attempt <= 3; attempt++) {
    const resp = await fetch(url, { method: "GET", headers });
    if (resp.status !== 429 || attempt === 3) {
      return resp;
    }

    const retryAfter = resp.headers.get("retry-after");
    const parsed = retryAfter ? Number(retryAfter.trim()) : NaN;
    const waitSecs = Math.min(
      120,
      Math.max(5, Number.isFinite(parsed) ? parsed : backoffSecs)
    );
    await sleep(waitSecs * 1000);
    backoffSecs = Math.min(60, backoffSecs * 2);
  }
  throw new Error("Unreachable");
}

/**
 * Fetches the public Apple Music web developer JWT from music.apple.com's JS bundle.
 */
export async function fetchDeveloperToken(): Promise<string> {
  const htmlResp = await fetch(APPLE_MUSIC_BASE, {
    method: "GET",
    headers: { "User-Agent": BROWSER_UA },
  });
  if (!htmlResp.ok) {
    throw new Error(`Failed to load music.apple.com (${htmlResp.status})`);
  }
  const html = await htmlResp.text();

  const indexMatches = Array.from(
    html.matchAll(/src="(\/assets\/index[^"]*\.js[^"]*)"/g)
  ).map((m) => m[1]);

  const scriptPaths =
    indexMatches.length > 0
      ? indexMatches
      : Array.from(html.matchAll(/src="(\/assets\/[^"]*\.js[^"]*)"/g)).map(
          (m) => m[1]
        );

  const jwtRegex =
    /(eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})/;

  for (const path of scriptPaths.slice(0, 6)) {
    try {
      const resp = await fetch(`${APPLE_MUSIC_BASE}${path}`, {
        method: "GET",
        headers: { "User-Agent": BROWSER_UA },
      });
      if (!resp.ok) continue;
      const js = await resp.text();
      const match = js.match(jwtRegex);
      if (match?.[1]) {
        return match[1];
      }
    } catch {
      // try next script bundle
    }
  }

  throw new Error(
    "Could not extract Apple Music developer token from music.apple.com"
  );
}

export async function fetchStorefront(
  devToken: string,
  mediaUserToken: string
): Promise<string> {
  const resp = await fetch(`${AMP_API_BASE}/v1/me/storefront`, {
    method: "GET",
    headers: ampHeaders(devToken, mediaUserToken),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(
      `Apple Music storefront check failed (${resp.status}): ${body}`
    );
  }
  const data = (await resp.json()) as { data?: Array<{ id?: string }> };
  const id = data.data?.[0]?.id;
  if (!id) {
    throw new Error("Empty storefront response from Apple Music");
  }
  return id;
}

interface AppleSearchResponse {
  results?: {
    songs?: {
      data?: Array<{
        id: string;
        attributes?: {
          name?: string;
          artistName?: string;
          albumName?: string;
          durationInMillis?: number;
          isrc?: string;
          hasLyrics?: boolean;
          hasTimeSyncedLyrics?: boolean;
          artwork?: { url?: string };
        };
      }>;
    };
  };
}

export async function searchSongs(
  devToken: string,
  mediaUserToken: string,
  storefront: string,
  query: string,
  limit: number,
  retry429 = true
): Promise<AppleSong[]> {
  const headers = ampHeaders(devToken, mediaUserToken);
  const url = `${AMP_API_BASE}/v1/catalog/${encodeURIComponent(storefront)}/search?types=songs&term=${encodeURIComponent(query)}&limit=${limit}`;

  const resp = retry429
    ? await getWithRetry(url, headers)
    : await fetch(url, { method: "GET", headers });

  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Apple Music search failed (${resp.status}): ${body}`);
  }

  const parsed = (await resp.json()) as AppleSearchResponse;
  const items = parsed.results?.songs?.data ?? [];

  return items
    .filter((item) => Boolean(item.attributes))
    .map((item) => {
      const attr = item.attributes!;
      const artworkUrl = attr.artwork?.url
        ? attr.artwork.url.replace("{w}", "120").replace("{h}", "120")
        : null;

      return {
        id: item.id,
        name: attr.name ?? "",
        artistName: attr.artistName ?? "",
        albumName: attr.albumName ?? "",
        durationMs: attr.durationInMillis ?? null,
        isrc: attr.isrc ?? null,
        hasLyrics: attr.hasLyrics ?? false,
        hasTimeSyncedLyrics: attr.hasTimeSyncedLyrics ?? false,
        artworkUrl,
      };
    });
}

async function fetchLyricsEndpoint(
  devToken: string,
  mediaUserToken: string,
  storefront: string,
  songId: string,
  endpoint: "syllable-lyrics" | "lyrics"
): Promise<string | null> {
  const headers = ampHeaders(devToken, mediaUserToken);
  const url = `${AMP_API_BASE}/v1/catalog/${encodeURIComponent(storefront)}/songs/${encodeURIComponent(songId)}/${endpoint}`;

  const resp = await getWithRetry(url, headers);
  if (resp.status === 404) {
    return null;
  }
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(
      `Apple Music lyrics request (${endpoint}) failed (${resp.status}): ${body}`
    );
  }

  const parsed = (await resp.json()) as {
    data?: Array<{ attributes?: { ttml?: string } }>;
  };
  const ttml = parsed.data?.[0]?.attributes?.ttml;
  return ttml && ttml.trim().length > 0 ? ttml : null;
}

export async function fetchSongTtmlForSong(
  devToken: string,
  mediaUserToken: string,
  storefront: string,
  song: AppleSong
): Promise<TtmlFetchResult> {
  if (!song.hasLyrics && !song.hasTimeSyncedLyrics) {
    throw new Error("Apple Music reports no lyrics for this track");
  }

  if (song.hasTimeSyncedLyrics) {
    const ttml = await fetchLyricsEndpoint(
      devToken,
      mediaUserToken,
      storefront,
      song.id,
      "syllable-lyrics"
    );
    if (ttml) {
      return { ttml, isSyllable: true, songId: song.id };
    }
  }

  const ttml = await fetchLyricsEndpoint(
    devToken,
    mediaUserToken,
    storefront,
    song.id,
    "lyrics"
  );
  if (ttml) {
    return { ttml, isSyllable: false, songId: song.id };
  }

  throw new Error("No TTML lyrics available on Apple Music for this track");
}

export async function fetchSongTtml(
  devToken: string,
  mediaUserToken: string,
  storefront: string,
  songId: string
): Promise<TtmlFetchResult> {
  const syllable = await fetchLyricsEndpoint(
    devToken,
    mediaUserToken,
    storefront,
    songId,
    "syllable-lyrics"
  );
  if (syllable) {
    return { ttml: syllable, isSyllable: true, songId };
  }

  const line = await fetchLyricsEndpoint(
    devToken,
    mediaUserToken,
    storefront,
    songId,
    "lyrics"
  );
  if (line) {
    return { ttml: line, isSyllable: false, songId };
  }

  throw new Error("No TTML lyrics available on Apple Music for this track");
}

function stripBracketedTags(s: string): string {
  return s.replace(/\([^)]*\)|\[[^\]]*\]/g, "");
}

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenOverlap(a: string, b: string): number {
  const na = normalize(a);
  const nb = normalize(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;

  const setA = new Set(na.split(" "));
  const setB = new Set(nb.split(" "));
  if (setA.size === 0 || setB.size === 0) return 0;

  let inter = 0;
  for (const tok of setA) {
    if (setB.has(tok)) inter++;
  }
  if (inter === 0) return 0;

  if (inter === setA.size || inter === setB.size) {
    const ratio = Math.min(setA.size, setB.size) / Math.max(setA.size, setB.size);
    return Math.min(0.95, 0.75 + 0.25 * ratio);
  }

  const union = setA.size + setB.size - inter;
  return inter / union;
}

/**
 * Robust, direct matcher:
 * Only matches when BOTH track title and artist match closely; if either fails,
 * the candidate is rejected immediately.
 */
export function pickBestMatch(
  track: TrackQuery,
  candidates: AppleSong[]
): AppleSong | null {
  if (!normalize(track.artist) || !normalize(track.title)) {
    return null;
  }

  const strippedLocalTitle = stripBracketedTags(track.title);
  const primaryLocalArtist =
    track.artist.split(/[,&;]/)[0]?.trim() || track.artist;

  let best: { song: AppleSong; score: number } | null = null;

  for (const song of candidates) {
    const rawTitleSim = tokenOverlap(track.title, song.name);
    const cleanTitleSim = tokenOverlap(
      strippedLocalTitle,
      stripBracketedTags(song.name)
    );
    const titleSim = Math.max(rawTitleSim, cleanTitleSim);
    if (titleSim < 0.85) continue;

    const fullArtistSim = tokenOverlap(track.artist, song.artistName);
    const primaryArtistSim = tokenOverlap(primaryLocalArtist, song.artistName);
    const artistSim = Math.max(fullArtistSim, primaryArtistSim);
    if (artistSim < 0.8) continue;

    let durationScore = 0;
    if (track.durationSecs !== null && song.durationMs !== null) {
      const diff = Math.abs(track.durationSecs - song.durationMs / 1000);
      if (diff > 8.0) continue;
      durationScore = 15.0 - diff * 1.5;
    }

    if (!song.hasLyrics && !song.hasTimeSyncedLyrics) continue;
    const lyricsBonus = song.hasTimeSyncedLyrics ? 10.0 : 4.0;

    const albumBonus = normalize(track.album)
      ? tokenOverlap(track.album, song.albumName) * 8.0
      : 0;

    const total =
      titleSim * 50.0 +
      artistSim * 45.0 +
      durationScore +
      lyricsBonus +
      albumBonus;

    if (!best || total > best.score) {
      best = { song, score: total };
    }
  }

  return best ? best.song : null;
}
