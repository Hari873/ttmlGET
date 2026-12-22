import { useEffect, useMemo, useRef, useState } from "react";
import { Download, Pause, Play, X } from "lucide-react";
import { api } from "../api";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";

interface TimedSpan {
  beginMs: number;
  endMs: number;
  text: string;
}

interface TimedLine {
  beginMs: number;
  endMs: number;
  text: string;
  spans: TimedSpan[];
}

function parseTtmlTimeMs(raw: string | null): number {
  if (!raw) return 0;
  const s = raw.trim().replace(/s$/, "");
  const parts = s.split(":");
  let hours = 0;
  let mins = 0;
  let secsStr = "0";
  if (parts.length === 1) {
    secsStr = parts[0];
  } else if (parts.length === 2) {
    mins = Number(parts[0]) || 0;
    secsStr = parts[1];
  } else if (parts.length >= 3) {
    hours = Number(parts[0]) || 0;
    mins = Number(parts[1]) || 0;
    secsStr = parts[2];
  }
  const secs = Number(secsStr) || 0;
  return Math.round((hours * 3600 + mins * 60 + secs) * 1000);
}

function parseTtmlSynced(xml: string): { lines: TimedLine[]; isSyllable: boolean } {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xml, "application/xml");
    const paragraphs = Array.from(doc.querySelectorAll("p"));
    let hasAnySpans = false;

    const lines: TimedLine[] = paragraphs
      .map((p) => {
        const beginMs = parseTtmlTimeMs(p.getAttribute("begin"));
        const endMs = parseTtmlTimeMs(p.getAttribute("end")) || beginMs + 4000;
        const spanEls = Array.from(p.querySelectorAll("span"));
        const spans: TimedSpan[] = [];

        if (spanEls.length > 0) {
          // Walk childNodes to preserve spaces between <span> tags
          p.childNodes.forEach((node) => {
            if (node.nodeType === Node.ELEMENT_NODE) {
              const el = node as Element;
              if (el.tagName.toLowerCase() === "span") {
                const sb = parseTtmlTimeMs(el.getAttribute("begin"));
                const se = parseTtmlTimeMs(el.getAttribute("end")) || endMs;
                const txt = el.textContent ?? "";
                if (txt.length > 0) {
                  spans.push({ beginMs: sb || beginMs, endMs: se, text: txt });
                  if (el.hasAttribute("begin")) hasAnySpans = true;
                }
              }
            } else if (node.nodeType === Node.TEXT_NODE) {
              const txt = node.textContent ?? "";
              if (txt.length > 0 && spans.length > 0) {
                spans[spans.length - 1].text += txt;
              }
            }
          });
        }

        const text = (p.textContent ?? "").replace(/\s+/g, " ").trim();
        return { beginMs, endMs, text, spans };
      })
      .filter((l) => l.text.length > 0);

    return { lines, isSyllable: hasAnySpans };
  } catch {
    return { lines: [], isSyllable: false };
  }
}

function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0:00";
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

interface TtmlPreviewPlayerProps {
  filePath: string;
  trackTitle: string;
  songName: string;
  artistName: string;
  ttml: string;
  onClose: () => void;
  onSave: () => void;
}

export function TtmlPreviewPlayer({
  filePath,
  trackTitle,
  songName,
  artistName,
  ttml,
  onClose,
  onSave,
}: TtmlPreviewPlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const activeLineRef = useRef<HTMLDivElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentMs, setCurrentMs] = useState(0);
  const [durationMs, setDurationMs] = useState(0);
  const [audioError, setAudioError] = useState<string | null>(null);

  const audioSrc = useMemo(() => api.audioFileUrl(filePath), [filePath]);
  const { lines, isSyllable } = useMemo(() => parseTtmlSynced(ttml), [ttml]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    setCurrentMs(0);
    setAudioError(null);
    audio.currentTime = 0;
    void audio
      .play()
      .then(() => setPlaying(true))
      .catch(() => setPlaying(false));

    return () => {
      audio.pause();
    };
  }, [audioSrc, ttml]);

  useEffect(() => {
    if (!playing) return;
    let rafId = 0;
    const tick = () => {
      if (audioRef.current) {
        setCurrentMs(Math.round(audioRef.current.currentTime * 1000));
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [playing]);

  const activeLineIndex = useMemo(() => {
    let idx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (currentMs >= lines[i].beginMs) {
        idx = i;
      } else {
        break;
      }
    }
    return idx;
  }, [lines, currentMs]);

  useEffect(() => {
    activeLineRef.current?.scrollIntoView({
      block: "center",
      behavior: "smooth",
    });
  }, [activeLineIndex]);

  function togglePlay() {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) {
      audio.pause();
      setPlaying(false);
    } else {
      void audio.play().then(() => setPlaying(true));
    }
  }

  return (
    <div className="flex flex-col gap-3 rounded-md border border-white bg-black p-3">
      <audio
        ref={audioRef}
        src={audioSrc}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          setDurationMs(Number.isFinite(d) && d > 0 ? Math.round(d * 1000) : 0);
        }}
        onEnded={() => setPlaying(false)}
        onError={() =>
          setAudioError("Could not play this audio format in WebView.")
        }
      />

      <div className="flex items-center justify-between gap-2 border-b border-white/30 pb-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-xs font-semibold text-white">
              Crosscheck: {trackTitle}
            </span>
            <Badge variant={isSyllable ? "success" : "info"}>
              {isSyllable ? "Syllable" : "Line"}
            </Badge>
          </div>
          <div className="truncate text-[11px] text-white/60">
            TTML: {songName} — {artistName}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="default" onClick={onSave}>
            <Download className="h-3 w-3" />
            Save TTML
          </Button>
          <Button size="icon" variant="ghost" onClick={onClose} title="Close player">
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {audioError ? (
        <div className="text-xs text-red-400">{audioError}</div>
      ) : (
        <div className="flex items-center gap-2.5">
          <Button size="icon" variant="outline" onClick={togglePlay}>
            {playing ? (
              <Pause className="h-3.5 w-3.5" />
            ) : (
              <Play className="h-3.5 w-3.5" />
            )}
          </Button>
          <span className="w-10 text-right font-mono text-[11px] text-white/75">
            {formatMs(currentMs)}
          </span>
          <input
            type="range"
            min={0}
            max={Math.max(1, durationMs)}
            value={Math.min(currentMs, Math.max(1, durationMs))}
            onChange={(e) => {
              const ms = Number(e.target.value);
              setCurrentMs(ms);
              if (audioRef.current) audioRef.current.currentTime = ms / 1000;
            }}
            className="h-1.5 flex-1 cursor-pointer accent-white"
          />
          <span className="w-10 font-mono text-[11px] text-white/60">
            {formatMs(durationMs)}
          </span>
        </div>
      )}

      {/* Synced Lyrics Display */}
      <div className="flex max-h-52 flex-col gap-2 overflow-y-auto rounded border border-white/30 bg-black p-3">
        {lines.length === 0 ? (
          <span className="text-xs text-white/60">
            No timed lines found in this TTML.
          </span>
        ) : (
          lines.map((line, i) => {
            const isActive = i === activeLineIndex;
            const isPast = i < activeLineIndex;
            return (
              <div
                key={i}
                ref={isActive ? activeLineRef : null}
                onClick={() => {
                  setCurrentMs(line.beginMs);
                  if (audioRef.current) {
                    audioRef.current.currentTime = line.beginMs / 1000;
                  }
                }}
                className={`cursor-pointer text-sm leading-relaxed transition-colors ${
                  isActive
                    ? "font-semibold text-white"
                    : isPast
                      ? "text-white/45"
                      : "text-white/35 hover:text-white/70"
                }`}
              >
                {isSyllable && line.spans.length > 0 ? (
                  <span>
                    {line.spans.map((sp, j) => {
                      const spActive =
                        isActive && currentMs >= sp.beginMs && currentMs <= sp.endMs;
                      const spDone = isActive && currentMs > sp.endMs;
                      return (
                        <span
                          key={j}
                          className={
                            spActive
                              ? "text-white underline decoration-white/80 underline-offset-4"
                              : spDone
                                ? "text-white"
                                : isActive
                                  ? "text-white/45"
                                  : ""
                          }
                        >
                          {sp.text}
                        </span>
                      );
                    })}
                  </span>
                ) : (
                  <span>{line.text}</span>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
