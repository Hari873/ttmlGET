use std::path::{Path, PathBuf};

pub fn sidecar_lrc_path(audio_path: &Path) -> PathBuf {
    audio_path.with_extension("lrc")
}

/// Parses a TTML timestamp such as:
/// - "00:12.450" (MM:SS.mmm)
/// - "01:02:12.450" (HH:MM:SS.mmm)
/// - "12.450" or "12.45s" (SS.mmm)
pub fn parse_ttml_time_ms(raw: &str) -> Option<u64> {
    let s = raw.trim().trim_end_matches('s');
    if s.is_empty() {
        return None;
    }

    let parts: Vec<&str> = s.split(':').collect();
    let (hours, mins, secs_str) = match parts.len() {
        1 => (0u64, 0u64, parts[0]),
        2 => (0u64, parts[0].parse::<u64>().ok()?, parts[1]),
        3 => (
            parts[0].parse::<u64>().ok()?,
            parts[1].parse::<u64>().ok()?,
            parts[2],
        ),
        _ => return None,
    };

    let (secs, ms) = if let Some((sec_part, frac_part)) = secs_str.split_once('.') {
        let sec = sec_part.parse::<u64>().ok()?;
        let mut frac = frac_part.chars().take(3).collect::<String>();
        while frac.len() < 3 {
            frac.push('0');
        }
        let millis = frac.parse::<u64>().ok()?;
        (sec, millis)
    } else {
        (secs_str.parse::<u64>().ok()?, 0u64)
    };

    Some(((hours * 3600 + mins * 60 + secs) * 1000) + ms)
}

pub fn format_lrc_timestamp(ms: u64) -> String {
    let total_centis = (ms + 5) / 10;
    let mins = total_centis / 6000;
    let secs = (total_centis / 100) % 60;
    let centis = total_centis % 100;
    format!("[{mins:02}:{secs:02}.{centis:02}]")
}

fn unescape_xml(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
}

fn strip_xml_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for ch in s.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    unescape_xml(&out)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn extract_attr(attrs: &str, name: &str) -> Option<String> {
    let needle = format!("{name}=");
    let idx = attrs.find(&needle)?;
    let after = attrs[idx + needle.len()..].trim_start();
    let quote = after.chars().next()?;
    if quote != '"' && quote != '\'' {
        return None;
    }
    let rest = &after[1..];
    let end = rest.find(quote)?;
    Some(rest[..end].to_string())
}

/// Converts Apple Music TTML XML into standard universal `.lrc` text.
pub fn convert_ttml_to_lrc(
    ttml: &str,
    title: Option<&str>,
    artist: Option<&str>,
    album: Option<&str>,
) -> String {
    let mut out = Vec::new();

    if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
        out.push(format!("[ti:{t}]"));
    }
    if let Some(a) = artist.map(str::trim).filter(|s| !s.is_empty()) {
        out.push(format!("[ar:{a}]"));
    }
    if let Some(al) = album.map(str::trim).filter(|s| !s.is_empty()) {
        out.push(format!("[al:{al}]"));
    }
    if !out.is_empty() {
        out.push(String::new());
    }

    let mut cursor = 0usize;
    while let Some(rel_start) = ttml[cursor..].find("<p") {
        let p_start = cursor + rel_start;
        // Ensure it's `<p ` or `<p>`
        let next_char = ttml[p_start + 2..].chars().next();
        if !matches!(next_char, Some(' ') | Some('>') | Some('\n') | Some('\r') | Some('\t')) {
            cursor = p_start + 2;
            continue;
        }

        let Some(rel_tag_end) = ttml[p_start..].find('>') else {
            break;
        };
        let tag_end = p_start + rel_tag_end;
        let attrs = &ttml[p_start + 2..tag_end];

        // Self-closing <p .../>
        if attrs.ends_with('/') {
            cursor = tag_end + 1;
            continue;
        }

        let Some(rel_close) = ttml[tag_end + 1..].find("</p>") else {
            break;
        };
        let close_start = tag_end + 1 + rel_close;
        let inner = &ttml[tag_end + 1..close_start];
        let text = strip_xml_tags(inner);

        if !text.is_empty() {
            if let Some(begin_raw) = extract_attr(attrs, "begin") {
                if let Some(ms) = parse_ttml_time_ms(&begin_raw) {
                    out.push(format!("{}{}", format_lrc_timestamp(ms), text));
                } else {
                    out.push(text);
                }
            } else {
                out.push(text);
            }
        }

        cursor = close_start + 4;
    }

    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_syllable_ttml_to_standard_lrc() {
        let ttml = r#"
        <tt xmlns="http://www.w3.org/ns/ttml" itunes:timing="Word">
          <body>
            <div>
              <p begin="00:12.404" end="00:15.800">
                <span begin="00:12.404" end="00:12.900">I&apos;ve </span>
                <span begin="00:12.900" end="00:13.450">been </span>
                <span begin="00:13.450" end="00:15.800">waiting</span>
              </p>
              <p begin="1:02:03.50" end="1:02:05.00">Next line &amp; more</p>
            </div>
          </body>
        </tt>
        "#;

        let lrc = convert_ttml_to_lrc(ttml, Some("Song"), Some("Artist"), None);
        assert!(lrc.contains("[ti:Song]"));
        assert!(lrc.contains("[ar:Artist]"));
        assert!(lrc.contains("[00:12.40]I've been waiting"));
        assert!(lrc.contains("[62:03.50]Next line & more"));
    }
}
