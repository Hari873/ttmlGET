export function sidecarTtmlPath(audioPath: string): string {
  return audioPath.replace(/\.[^./\\]+$/, "") + ".ttml";
}

export function sidecarLrcPath(audioPath: string): string {
  return audioPath.replace(/\.[^./\\]+$/, "") + ".lrc";
}

export function detectTtmlType(
  ttmlContent: string
): "syllable" | "line" | "plain" {
  const hasWordTiming =
    ttmlContent.includes('itunes:timing="Word"') ||
    ttmlContent.includes("itunes:timing='Word'");
  const hasTimedSpans =
    ttmlContent.includes("<span ") && ttmlContent.includes("begin=");

  if (hasWordTiming || hasTimedSpans) {
    return "syllable";
  }
  if (ttmlContent.includes("<p ") && ttmlContent.includes("begin=")) {
    return "line";
  }
  return "plain";
}

export function parseTtmlTimeMs(raw: string): number | null {
  const s = raw.trim().replace(/s$/, "");
  if (!s) return null;

  const parts = s.split(":");
  let hours = 0;
  let mins = 0;
  let secsStr = "";

  if (parts.length === 1) {
    secsStr = parts[0];
  } else if (parts.length === 2) {
    mins = Number(parts[0]);
    secsStr = parts[1];
  } else if (parts.length === 3) {
    hours = Number(parts[0]);
    mins = Number(parts[1]);
    secsStr = parts[2];
  } else {
    return null;
  }

  if (!Number.isFinite(hours) || !Number.isFinite(mins)) return null;

  let secs = 0;
  let ms = 0;
  if (secsStr.includes(".")) {
    const [secPart, fracPart] = secsStr.split(".", 2);
    secs = Number(secPart);
    ms = Number(fracPart.slice(0, 3).padEnd(3, "0"));
  } else {
    secs = Number(secsStr);
  }

  if (!Number.isFinite(secs) || !Number.isFinite(ms)) return null;
  return (hours * 3600 + mins * 60 + secs) * 1000 + ms;
}

export function formatLrcTimestamp(ms: number): string {
  const totalCentis = Math.floor((ms + 5) / 10);
  const mins = Math.floor(totalCentis / 6000);
  const secs = Math.floor(totalCentis / 100) % 60;
  const centis = totalCentis % 100;
  return `[${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(centis).padStart(2, "0")}]`;
}

function unescapeXml(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'");
}

function stripXmlTags(s: string): string {
  return unescapeXml(s.replace(/<[^>]*>/g, ""))
    .replace(/\s+/g, " ")
    .trim();
}

function extractAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const match = attrs.match(re);
  return match ? (match[1] ?? match[2] ?? null) : null;
}

/**
 * Converts Apple Music TTML XML into standard universal `.lrc` text.
 */
export function convertTtmlToLrc(
  ttml: string,
  title?: string | null,
  artist?: string | null,
  album?: string | null
): string {
  const out: string[] = [];

  if (title?.trim()) out.push(`[ti:${title.trim()}]`);
  if (artist?.trim()) out.push(`[ar:${artist.trim()}]`);
  if (album?.trim()) out.push(`[al:${album.trim()}]`);
  if (out.length > 0) out.push("");

  const pRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  let match: RegExpExecArray | null;
  while ((match = pRegex.exec(ttml)) !== null) {
    const attrs = match[1];
    const inner = match[2];
    const text = stripXmlTags(inner);
    if (!text) continue;

    const beginRaw = extractAttr(attrs, "begin");
    if (beginRaw) {
      const ms = parseTtmlTimeMs(beginRaw);
      if (ms !== null) {
        out.push(`${formatLrcTimestamp(ms)}${text}`);
        continue;
      }
    }
    out.push(text);
  }

  return out.join("\n");
}
