import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileText,
  Folder,
  FolderPlus,
  Loader2,
  LogOut,
  Play,
  RefreshCw,
  Search,
  Settings,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { api } from "./api";
import appIcon from "./assets/icon.png";
import { Badge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { Dialog } from "./components/ui/dialog";
import { Input } from "./components/ui/input";
import { TtmlPreviewPlayer } from "./components/TtmlPreviewPlayer";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./components/ui/table";
import type {
  AppleSong,
  AppSettings,
  AuthStatus,
  BatchProgressPayload,
  DirectoryEntry,
  TrackRecord,
} from "./types";

type FilterTab = "all" | "missing" | "synced" | "not_found";

function formatDuration(secs: number | null): string {
  if (!secs || secs <= 0) return "--:--";
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function parseTtmlPreview(xml: string): Array<{ begin: string; text: string }> {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xml, "application/xml");
    return Array.from(doc.querySelectorAll("p"))
      .map((p) => ({
        begin: p.getAttribute("begin") ?? "",
        text: (p.textContent ?? "").replace(/\s+/g, " ").trim(),
      }))
      .filter((l) => l.text.length > 0);
  } catch {
    return [];
  }
}

export function App() {
  const [auth, setAuth] = useState<AuthStatus>({
    authenticated: false,
    storefront: null,
    hasDeveloperToken: false,
  });
  const [directories, setDirectories] = useState<DirectoryEntry[]>([]);
  const [tracks, setTracks] = useState<TrackRecord[]>([]);
  const [filter, setFilter] = useState<FilterTab>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState<{ scanned: number; total: number } | null>(null);
  const [displayLimit, setDisplayLimit] = useState(300);
  const [batching, setBatching] = useState(false);
  const [batchProgress, setBatchProgress] = useState<BatchProgressPayload | null>(null);
  const [fetchingIds, setFetchingIds] = useState<Set<number>>(new Set());
  const [sessionFetchedIds, setSessionFetchedIds] = useState<Set<number>>(new Set());
  const [toast, setToast] = useState<{ text: string; isError: boolean } | null>(null);

  // Modals
  const [settings, setSettings] = useState<AppSettings>({
    alsoSaveLrc: true,
    fetchDelayMs: 2500,
  });
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [showLogsModal, setShowLogsModal] = useState(false);
  const [logs, setLogs] = useState<Array<{ time: string; level: string; message: string }>>([]);
  const logsEndRef = useRef<HTMLDivElement | null>(null);
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [manualToken, setManualToken] = useState("");
  const [showDirsModal, setShowDirsModal] = useState(false);

  const [searchModalTrack, setSearchModalTrack] = useState<TrackRecord | null>(null);
  const [searchModalQuery, setSearchModalQuery] = useState("");
  const [searchResults, setSearchResults] = useState<AppleSong[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null);
  const [previewData, setPreviewData] = useState<{
    song: AppleSong;
    ttml: string;
  } | null>(null);

  const [editorTrack, setEditorTrack] = useState<TrackRecord | null>(null);
  const [editorContent, setEditorContent] = useState("");
  const [editorTab, setEditorTab] = useState<"preview" | "raw">("preview");

  const [colWidths, setColWidths] = useState({
    num: 48,
    track: 300,
    album: 220,
    length: 76,
    status: 140,
    actions: 268,
  });

  function startResize(
    col: keyof typeof colWidths,
    minWidth: number,
    e: React.MouseEvent
  ) {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = colWidths[col];
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMove = (ev: MouseEvent) => {
      const next = Math.max(minWidth, startWidth + (ev.clientX - startX));
      setColWidths((prev) => ({ ...prev, [col]: next }));
    };

    const onUp = () => {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  function notify(text: string, isError = false) {
    setToast({ text, isError });
  }

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 3800);
    return () => window.clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    if (showLogsModal) {
      logsEndRef.current?.scrollIntoView({ behavior: "auto" });
    }
  }, [showLogsModal, logs]);

  async function refreshLibrary() {
    const [dirs, list] = await Promise.all([
      api.getDirectories(),
      api.getTracks(),
    ]);
    setDirectories(dirs);
    setTracks(list);
  }

  function replaceTrack(updated: TrackRecord) {
    setTracks((prev) =>
      prev.map((t) => (t.id === updated.id ? updated : t))
    );
    if (updated.status === "synced") {
      setSessionFetchedIds((prev) => new Set(prev).add(updated.id));
    }
  }

  useEffect(() => {
    void (async () => {
      try {
        const [authStatus, loadedSettings] = await Promise.all([
          api.getAuthStatus(),
          api.getSettings(),
        ]);
        setAuth(authStatus);
        setSettings(loadedSettings);
        await refreshLibrary();
      } catch (e) {
        notify(String(e), true);
      }
    })();

    const unsubs: Array<Promise<() => void>> = [
      api.onAuthSuccess((payload) => {
        setAuth({
          authenticated: payload.authenticated,
          storefront: payload.storefront,
          hasDeveloperToken: true,
        });
        setShowAuthModal(false);
        notify(`Signed in to Apple Music (${payload.storefront.toUpperCase()})`);
      }),
      api.onAuthError((msg) => notify(`Apple Music auth error: ${msg}`, true)),
      api.onScanProgress((p) =>
        setScanProgress({ scanned: p.scanned, total: p.total })
      ),
      api.onTrackUpdated((t) => replaceTrack(t)),
      api.onBatchProgress((p) => setBatchProgress(p)),
      api.onBatchComplete((synced) => {
        setBatching(false);
        setBatchProgress(null);
        notify(`Batch complete: downloaded ${synced} .ttml file(s)`);
      }),
      api.onAppLog((entry) => {
        const time = new Date().toLocaleTimeString();
        setLogs((prev) => [...prev.slice(-499), { time, ...entry }]);
      }),
    ];

    return () => {
      unsubs.forEach((p) => void p.then((fn) => fn()));
    };
  }, []);

  const counts = useMemo(
    () => ({
      all: tracks.length,
      missing: tracks.filter(
        (t) => t.status === "missing" || sessionFetchedIds.has(t.id)
      ).length,
      missingActionable: tracks.filter((t) => t.status === "missing").length,
      synced: tracks.filter((t) => t.status === "synced").length,
      not_found: tracks.filter(
        (t) => t.status === "not_found" || t.status === "error"
      ).length,
    }),
    [tracks, sessionFetchedIds]
  );

  const visibleTracks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tracks.filter((t) => {
      if (
        filter === "missing" &&
        t.status !== "missing" &&
        !sessionFetchedIds.has(t.id)
      )
        return false;
      if (filter === "synced" && t.status !== "synced") return false;
      if (
        filter === "not_found" &&
        t.status !== "not_found" &&
        t.status !== "error"
      )
        return false;
      if (q) {
        const hay = `${t.title} ${t.artist} ${t.album} ${t.fileName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tracks, filter, searchQuery, sessionFetchedIds]);

  async function handleAddFolder() {
    try {
      const folder = await api.pickFolder();
      if (!folder) return;
      setScanning(true);
      setScanProgress({ scanned: 0, total: 0 });
      const count = await api.addAndScanDirectory(folder);
      await refreshLibrary();
      notify(`Scanned ${count} audio tracks`);
    } catch (e) {
      notify(String(e), true);
    } finally {
      setScanning(false);
      setScanProgress(null);
    }
  }

  async function handleRemoveDirectory(id: number) {
    try {
      const removedIds = new Set(
        tracks.filter((t) => t.directoryId === id).map((t) => t.id)
      );
      await api.removeDirectory(id);
      setSessionFetchedIds((prev) => {
        const next = new Set(prev);
        removedIds.forEach((tid) => next.delete(tid));
        return next;
      });
      await refreshLibrary();
    } catch (e) {
      notify(String(e), true);
    }
  }

  async function handleRescan() {
    try {
      setScanning(true);
      setScanProgress({ scanned: 0, total: 0 });
      const count = await api.rescanAllDirectories();
      await refreshLibrary();
      notify(`Rescanned ${count} audio tracks`);
    } catch (e) {
      notify(String(e), true);
    } finally {
      setScanning(false);
      setScanProgress(null);
    }
  }

  async function handleBatchDownload() {
    try {
      setBatching(true);
      setBatchProgress(null);
      await api.batchFetchMissingTtml(false);
    } catch (e) {
      setBatching(false);
      notify(String(e), true);
    }
  }

  async function handleFetchSingle(trackId: number) {
    setFetchingIds((prev) => new Set(prev).add(trackId));
    try {
      const updated = await api.fetchTtmlForTrack(trackId);
      replaceTrack(updated);
      notify(
        updated.status === "synced"
          ? `Saved ${updated.ttmlType} TTML for ${updated.title}`
          : `No lyrics found for ${updated.title}`,
        updated.status !== "synced"
      );
    } catch (e) {
      notify(String(e), true);
    } finally {
      setFetchingIds((prev) => {
        const next = new Set(prev);
        next.delete(trackId);
        return next;
      });
    }
  }

  async function runManualSearch(query: string) {
    if (!query.trim()) return;
    setSearchLoading(true);
    setSearchError(null);
    try {
      setSearchResults(await api.searchAppleMusic(query));
    } catch (e) {
      const msg = String(e);
      setSearchError(msg);
      notify(msg, true);
    } finally {
      setSearchLoading(false);
    }
  }

  async function openManualSearch(track: TrackRecord) {
    const q = `${track.title} ${track.artist}`.trim();
    setSearchModalTrack(track);
    setSearchModalQuery(q);
    setSearchResults([]);
    setPreviewData(null);
    await runManualSearch(q);
  }

  async function handlePreviewSong(song: AppleSong) {
    setPreviewLoadingId(song.id);
    try {
      const res = await api.previewSongTtml(song.id);
      setPreviewData({ song, ttml: res.ttml });
    } catch (e) {
      notify(String(e), true);
    } finally {
      setPreviewLoadingId(null);
    }
  }

  async function openEditor(track: TrackRecord) {
    if (!track.ttmlPath) return;
    try {
      const content = await api.readTtmlFile(track.ttmlPath);
      setEditorTrack(track);
      setEditorContent(content);
      setEditorTab("preview");
    } catch (e) {
      notify(String(e), true);
    }
  }

  const parsedLines = useMemo(
    () => (editorTrack ? parseTtmlPreview(editorContent) : []),
    [editorTrack, editorContent]
  );

  return (
    <div className="flex h-screen flex-col bg-black text-white">
      {/* Top Bar */}
      <header className="flex items-center justify-between gap-3 border-b border-white/40 px-4 py-3">
        <div className="flex items-center gap-2.5">
          <img
            src={appIcon}
            alt="ttmlGET"
            className="h-7 w-7 rounded-md border border-white/60 object-cover"
          />
          <div>
            <div className="text-sm font-semibold leading-none tracking-tight text-white">
              ttmlGET
            </div>
            <div className="mt-1 text-[11px] leading-none text-white/60">
              Apple Music .ttml Lyrics Downloader
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            onClick={() => setShowAuthModal(true)}
            className="rounded-full"
          >
            <span
              className={`h-2 w-2 rounded-full ${
                auth.authenticated ? "bg-emerald-400" : "bg-red-500"
              }`}
            />
            {auth.authenticated
              ? `Apple Music (${(auth.storefront ?? "US").toUpperCase()})`
              : "Sign in to Apple Music"}
          </Button>

          <Button
            variant="outline"
            onClick={() => setShowDirsModal(true)}
            disabled={scanning}
          >
            <Folder className="h-3.5 w-3.5" />
            Folders ({directories.length})
          </Button>

          <Button
            variant="outline"
            onClick={handleRescan}
            disabled={scanning || directories.length === 0}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${scanning ? "animate-spin" : ""}`} />
            {scanning && scanProgress
              ? `Scanning (${scanProgress.scanned}/${scanProgress.total})`
              : "Rescan"}
          </Button>

          {batching ? (
            <Button
              variant="destructive"
              onClick={async () => {
                await api.stopBatchFetch();
                setBatching(false);
              }}
            >
              <Square className="h-3 w-3" />
              Stop Batch
            </Button>
          ) : (
            <Button
              variant="default"
              onClick={handleBatchDownload}
              disabled={!auth.authenticated || counts.missingActionable === 0}
            >
              <Download className="h-3.5 w-3.5" />
              Download Missing ({counts.missingActionable})
            </Button>
          )}

          <Button
            size="icon"
            variant="outline"
            onClick={() => setShowLogsModal(true)}
            title="Activity Logs"
          >
            <Terminal className="h-3.5 w-3.5" />
          </Button>

          <Button
            size="icon"
            variant="outline"
            onClick={() => setShowSettingsModal(true)}
            title="Settings"
          >
            <Settings className="h-3.5 w-3.5" />
          </Button>
        </div>
      </header>

      {/* Toolbar */}
      <div className="flex items-center justify-between gap-3 border-b border-white/30 px-4 py-2.5">
        <div className="inline-flex items-center rounded-md border border-white/40 bg-black p-0.5">
          {(
            [
              ["all", `All (${counts.all})`],
              ["missing", `Missing (${counts.missing})`],
              ["synced", `Has TTML (${counts.synced})`],
              ["not_found", `Manual (${counts.not_found})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              className={`rounded px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                filter === key
                  ? "bg-white text-black"
                  : "text-white/70 hover:text-white"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="w-64">
          <Input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter by title, artist, album..."
          />
        </div>
      </div>

      {/* Scan Progress */}
      {scanning && scanProgress && (
        <div className="flex items-center gap-3 border-b border-white/30 px-4 py-2 text-xs">
          <span className="shrink-0 text-white">
            Importing library:{" "}
            <strong className="font-semibold">
              {scanProgress.scanned} / {scanProgress.total}
            </strong>{" "}
            tracks
          </span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full border border-white/40 bg-black">
            <div
              className="h-full bg-white transition-all"
              style={{
                width: `${
                  scanProgress.total > 0
                    ? Math.round((scanProgress.scanned / scanProgress.total) * 100)
                    : 0
                }%`,
              }}
            />
          </div>
        </div>
      )}

      {/* Batch Progress */}
      {batching && batchProgress && (
        <div className="flex items-center gap-3 border-b border-white/30 px-4 py-2 text-xs">
          <span className="shrink-0 text-white">
            Downloading {batchProgress.current} / {batchProgress.total}:{" "}
            <strong className="font-semibold">{batchProgress.title}</strong>
          </span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full border border-white/40 bg-black">
            <div
              className="h-full bg-white transition-all"
              style={{
                width: `${Math.round(
                  (batchProgress.current / Math.max(1, batchProgress.total)) * 100
                )}%`,
              }}
            />
          </div>
        </div>
      )}

      {/* Main Track Table */}
      <main className="flex-1 overflow-auto px-4 pb-6">
        {tracks.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <h2 className="text-base font-semibold text-white">
              No Music Folders Added
            </h2>
            <p className="max-w-md text-xs leading-relaxed text-white/70">
              Sign in with your Apple Music account (opens a compact Apple login
              window and captures your session cookie automatically), then add
              your music directory to download <code className="text-white">.ttml</code>{" "}
              lyrics.
            </p>
            <div className="mt-1 flex items-center gap-2">
              {!auth.authenticated && (
                <Button
                  variant="default"
                  onClick={() => void api.startAppleLogin()}
                >
                  Sign in to Apple Music
                </Button>
              )}
              <Button variant="outline" onClick={() => setShowDirsModal(true)}>
                <FolderPlus className="h-3.5 w-3.5" />
                Add Music Folder
              </Button>
            </div>
          </div>
        ) : visibleTracks.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
            <h2 className="text-sm font-semibold text-white">No Matching Tracks</h2>
            <p className="text-xs text-white/60">
              Try switching filter tabs or clearing your search query.
            </p>
          </div>
        ) : (
          <Table
            style={{
              width:
                colWidths.num +
                colWidths.track +
                colWidths.album +
                colWidths.length +
                colWidths.status +
                colWidths.actions,
            }}
          >
            <TableHeader>
              <TableRow className="hover:bg-black">
                <TableHead style={{ width: colWidths.num }}>
                  #
                  <span
                    onMouseDown={(e) => startResize("num", 36, e)}
                    className="absolute top-1.5 right-0 bottom-1.5 w-1.5 cursor-col-resize border-r border-white/25 hover:border-white"
                  />
                </TableHead>
                <TableHead style={{ width: colWidths.track }}>
                  Track
                  <span
                    onMouseDown={(e) => startResize("track", 140, e)}
                    className="absolute top-1.5 right-0 bottom-1.5 w-1.5 cursor-col-resize border-r border-white/25 hover:border-white"
                  />
                </TableHead>
                <TableHead style={{ width: colWidths.album }}>
                  Album
                  <span
                    onMouseDown={(e) => startResize("album", 100, e)}
                    className="absolute top-1.5 right-0 bottom-1.5 w-1.5 cursor-col-resize border-r border-white/25 hover:border-white"
                  />
                </TableHead>
                <TableHead style={{ width: colWidths.length }}>
                  Length
                  <span
                    onMouseDown={(e) => startResize("length", 60, e)}
                    className="absolute top-1.5 right-0 bottom-1.5 w-1.5 cursor-col-resize border-r border-white/25 hover:border-white"
                  />
                </TableHead>
                <TableHead style={{ width: colWidths.status }}>
                  TTML Status
                  <span
                    onMouseDown={(e) => startResize("status", 110, e)}
                    className="absolute top-1.5 right-0 bottom-1.5 w-1.5 cursor-col-resize border-r border-white/25 hover:border-white"
                  />
                </TableHead>
                <TableHead style={{ width: colWidths.actions }} className="text-right">
                  Actions
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleTracks.slice(0, displayLimit).map((t) => {
                const isFetching = fetchingIds.has(t.id);
                return (
                  <TableRow key={t.id}>
                    <TableCell className="text-white/60">
                      {t.trackNumber ?? "-"}
                    </TableCell>
                    <TableCell>
                      <div className="truncate font-medium text-white">
                        {t.title}
                      </div>
                      <div className="truncate text-[11px] text-white/60">
                        {t.artist || "Unknown Artist"}
                      </div>
                    </TableCell>
                    <TableCell className="text-white/75">
                      {t.album || "—"}
                    </TableCell>
                    <TableCell className="text-white/70">
                      {formatDuration(t.durationSecs)}
                    </TableCell>
                    <TableCell>
                      {isFetching ? (
                        <Badge variant="default">Fetching...</Badge>
                      ) : t.status === "synced" ? (
                        t.ttmlType === "syllable" ? (
                          <Badge variant="success">TTML • Syllable</Badge>
                        ) : t.ttmlType === "line" ? (
                          <Badge variant="info">TTML • Line</Badge>
                        ) : (
                          <Badge variant="default">TTML • Plain</Badge>
                        )
                      ) : t.status === "not_found" ? (
                        <Badge
                          variant="warning"
                          className="gap-1"
                          title={t.lastError ?? "No exact match — use Search"}
                        >
                          <AlertTriangle className="h-3 w-3" />
                          Manual
                        </Badge>
                      ) : t.status === "error" ? (
                        <Badge variant="destructive" title={t.lastError ?? ""}>
                          Error
                        </Badge>
                      ) : (
                        <Badge variant="default">Missing</Badge>
                      )}
                    </TableCell>
                    <TableCell className="overflow-visible text-right">
                      <div className="flex items-center justify-end gap-1.5">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!auth.authenticated || isFetching}
                          onClick={() => void handleFetchSingle(t.id)}
                        >
                          {isFetching ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Download className="h-3 w-3" />
                          )}
                          Fetch
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!auth.authenticated}
                          onClick={() => void openManualSearch(t)}
                        >
                          <Search className="h-3 w-3" />
                          Search
                        </Button>
                        {t.ttmlPath && (
                          <Button
                            size="sm"
                            variant="default"
                            onClick={() => void openEditor(t)}
                          >
                            <FileText className="h-3 w-3" />
                            TTML
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
        {visibleTracks.length > displayLimit && (
          <div className="mt-4 flex items-center justify-center gap-2">
            <Button
              variant="outline"
              onClick={() => setDisplayLimit((n) => n + 300)}
            >
              Show 300 More ({visibleTracks.length - displayLimit} remaining)
            </Button>
            <Button
              variant="outline"
              onClick={() => setDisplayLimit(visibleTracks.length)}
            >
              Show All ({visibleTracks.length})
            </Button>
          </div>
        )}
      </main>

      {/* Activity Logs Modal */}
      <Dialog
        open={showLogsModal}
        onOpenChange={setShowLogsModal}
        title={`Activity Logs (${logs.length})`}
        maxWidthClass="max-w-2xl"
        footer={
          <>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                onClick={() => {
                  const text = logs
                    .map((l) => `[${l.time}] [${l.level.toUpperCase()}] ${l.message}`)
                    .join("\n");
                  void navigator.clipboard.writeText(text);
                  notify("Copied logs to clipboard");
                }}
                disabled={logs.length === 0}
              >
                Copy Logs
              </Button>
              <Button
                variant="destructive"
                onClick={() => setLogs([])}
                disabled={logs.length === 0}
              >
                Clear
              </Button>
            </div>
            <Button variant="outline" onClick={() => setShowLogsModal(false)}>
              Close
            </Button>
          </>
        }
      >
        <div className="flex max-h-80 flex-col gap-1 overflow-y-auto rounded-md border border-white/40 bg-black p-3 font-mono text-[11px]">
          {logs.length === 0 ? (
            <span className="text-white/55">
              No logs yet. Fetch, Download Missing, or Search to see live logs here.
            </span>
          ) : (
            logs.map((l, idx) => (
              <div
                key={idx}
                className={
                  l.level === "error"
                    ? "text-red-400"
                    : l.level === "warn"
                      ? "text-amber-300"
                      : "text-white/85"
                }
              >
                <span className="text-white/45">[{l.time}]</span> {l.message}
              </div>
            ))
          )}
          <div ref={logsEndRef} />
        </div>
      </Dialog>

      {/* Settings Modal */}
      <Dialog
        open={showSettingsModal}
        onOpenChange={setShowSettingsModal}
        title="Settings"
        maxWidthClass="max-w-md"
        footer={
          <Button variant="outline" onClick={() => setShowSettingsModal(false)}>
            Done
          </Button>
        }
      >
        <div className="flex items-center justify-between gap-4 rounded-md border border-white/50 bg-black p-3">
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium text-white">
              Also save .lrc fallback file
            </div>
            <div className="mt-1 text-[11px] leading-relaxed text-white/60">
              Convert downloaded Apple Music <code>.ttml</code> into standard{" "}
              <code>.lrc</code> alongside each track for players that don&apos;t
              support TTML.
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={settings.alsoSaveLrc}
            onClick={async () => {
              try {
                const next = await api.setAlsoSaveLrc(!settings.alsoSaveLrc);
                setSettings(next);
                notify(
                  next.alsoSaveLrc
                    ? "Enabled .lrc fallback generation"
                    : "Disabled .lrc fallback generation (TTML only)"
                );
              } catch (e) {
                notify(String(e), true);
              }
            }}
            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer ${
              settings.alsoSaveLrc
                ? "border-white bg-white"
                : "border-white/60 bg-black"
            }`}
          >
            <span
              className={`inline-block h-3.5 w-3.5 rounded-full transition-transform ${
                settings.alsoSaveLrc
                  ? "translate-x-4 bg-black"
                  : "translate-x-0.5 bg-white"
              }`}
            />
          </button>
        </div>

        <div className="flex flex-col gap-2.5 rounded-md border border-white/50 bg-black p-3">
          <div className="flex items-center justify-between gap-4">
            <div className="text-xs font-medium text-white">
              Batch fetch delay
            </div>
            <span className="font-mono text-xs font-semibold text-white">
              {(settings.fetchDelayMs / 1000).toFixed(1)}s
            </span>
          </div>
          <input
            type="range"
            min={500}
            max={10000}
            step={500}
            value={settings.fetchDelayMs}
            onChange={(e) => {
              const delayMs = Number(e.target.value);
              setSettings((prev) => ({ ...prev, fetchDelayMs: delayMs }));
            }}
            onMouseUp={async (e) => {
              const delayMs = Number((e.target as HTMLInputElement).value);
              try {
                setSettings(await api.setFetchDelayMs(delayMs));
              } catch (err) {
                notify(String(err), true);
              }
            }}
            onTouchEnd={async (e) => {
              const delayMs = Number((e.target as HTMLInputElement).value);
              try {
                setSettings(await api.setFetchDelayMs(delayMs));
              } catch (err) {
                notify(String(err), true);
              }
            }}
            className="h-1.5 w-full cursor-pointer accent-white"
          />
          <div className="text-[11px] leading-relaxed text-white/60">
            Pause between tracks during <strong>Download Missing</strong> to avoid
            Apple Music <code>429</code> rate limits (recommended: <code>2.0s–4.0s</code>).
          </div>
        </div>
      </Dialog>

      {/* Directories Modal (LRCGET-style) */}
      <Dialog
        open={showDirsModal}
        onOpenChange={setShowDirsModal}
        title="Music Directories"
        maxWidthClass="max-w-lg"
        footer={
          <>
            <Button
              variant="default"
              onClick={() => void handleAddFolder()}
              disabled={scanning}
            >
              <FolderPlus className="h-3.5 w-3.5" />
              {scanning && scanProgress
                ? `Scanning (${scanProgress.scanned}/${scanProgress.total})...`
                : "Add Directory"}
            </Button>
            <Button variant="outline" onClick={() => setShowDirsModal(false)}>
              Done
            </Button>
          </>
        }
      >
        {directories.length === 0 ? (
          <p className="py-6 text-center text-xs text-white/65">
            No folders added yet. Click <strong className="text-white">Add Directory</strong> below to choose your music folder.
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {directories.map((d) => (
              <div
                key={d.id}
                className="flex items-center justify-between gap-3 rounded-md border border-white/50 bg-black px-3 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium text-white" title={d.path}>
                    {d.path}
                  </div>
                  <div className="mt-0.5 text-[11px] text-white/60">
                    {d.trackCount} track{d.trackCount === 1 ? "" : "s"}
                  </div>
                </div>
                <Button
                  size="icon"
                  variant="destructive"
                  onClick={() => void handleRemoveDirectory(d.id)}
                  title="Remove directory"
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))}
          </div>
        )}
      </Dialog>

      {/* Apple Music Auth Modal */}
      <Dialog
        open={showAuthModal}
        onOpenChange={setShowAuthModal}
        title="Apple Music Account"
        maxWidthClass="max-w-md"
      >
        <p className="text-xs leading-relaxed text-white/75">
          Open the Apple Music sign-in window and log in with your Apple ID and
          password. ttmlGET automatically captures your{" "}
          <code className="text-white">media-user-token</code> cookie and
          storefront.
        </p>

        <Button
          variant="default"
          className="h-9 w-full"
          onClick={async () => {
            try {
              await api.startAppleLogin();
              notify("Apple Music login window opened");
            } catch (e) {
              notify(String(e), true);
            }
          }}
        >
          Open Apple Music Login Window
        </Button>

        {auth.authenticated && (
          <div className="flex items-center justify-between rounded-md border border-white/50 bg-black px-3 py-2 text-xs">
            <span className="flex items-center gap-2 text-white">
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
              Signed in • Storefront:{" "}
              <strong>{(auth.storefront ?? "US").toUpperCase()}</strong>
            </span>
            <Button
              size="sm"
              variant="destructive"
              onClick={async () => {
                await api.logoutApple();
                setAuth(await api.getAuthStatus());
                setShowAuthModal(false);
                notify("Signed out of Apple Music");
              }}
            >
              <LogOut className="h-3 w-3" />
              Sign Out
            </Button>
          </div>
        )}

        <details className="pt-1 text-xs text-white/65">
          <summary className="cursor-pointer hover:text-white">
            Advanced: Paste media-user-token manually
          </summary>
          <div className="mt-2 flex gap-2">
            <Input
              type="password"
              value={manualToken}
              onChange={(e) => setManualToken(e.target.value)}
              placeholder="Paste media-user-token cookie..."
            />
            <Button
              variant="outline"
              onClick={async () => {
                try {
                  const status = await api.saveManualToken(manualToken);
                  setAuth(status);
                  setManualToken("");
                  setShowAuthModal(false);
                  notify(
                    `Connected to Apple Music (${status.storefront?.toUpperCase()})`
                  );
                } catch (e) {
                  notify(String(e), true);
                }
              }}
            >
              Save
            </Button>
          </div>
        </details>
      </Dialog>

      {/* Manual Apple Music Search Modal */}
      <Dialog
        open={Boolean(searchModalTrack)}
        onOpenChange={(open) => {
          if (!open) {
            setSearchModalTrack(null);
            setPreviewData(null);
          }
        }}
        title={
          searchModalTrack
            ? `Search Apple Music — ${searchModalTrack.title}`
            : "Search Apple Music"
        }
        maxWidthClass="max-w-2xl"
      >
        {previewData && searchModalTrack && (
          <TtmlPreviewPlayer
            filePath={searchModalTrack.filePath}
            trackTitle={searchModalTrack.title}
            songName={previewData.song.name}
            artistName={previewData.song.artistName}
            ttml={previewData.ttml}
            onClose={() => setPreviewData(null)}
            onSave={async () => {
              try {
                const updated = await api.saveTtmlFromSongId(
                  searchModalTrack.id,
                  previewData.song.id
                );
                replaceTrack(updated);
                setPreviewData(null);
                setSearchModalTrack(null);
                notify(
                  updated.status === "synced"
                    ? `Downloaded ${updated.ttmlType} TTML for ${updated.title}`
                    : "No TTML lyrics available for that track",
                  updated.status !== "synced"
                );
              } catch (e) {
                notify(String(e), true);
              }
            }}
          />
        )}

        <div className="flex gap-2">
          <Input
            value={searchModalQuery}
            onChange={(e) => setSearchModalQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void runManualSearch(searchModalQuery);
            }}
            placeholder="Song title, artist..."
          />
          <Button
            variant="default"
            disabled={searchLoading}
            onClick={() => void runManualSearch(searchModalQuery)}
          >
            {searchLoading ? "Searching..." : "Search"}
          </Button>
        </div>

        {searchError ? (
          <div className="rounded-md border border-red-400/70 bg-black px-3 py-2 text-xs text-red-300">
            {searchError}
          </div>
        ) : searchResults.length === 0 && !searchLoading ? (
          <p className="py-4 text-center text-xs text-white/60">
            No results yet. Try adjusting your search query.
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {searchResults.map((s) => (
              <div
                key={s.id}
                className="flex items-center gap-3 rounded-md border border-white/40 bg-black p-2.5"
              >
                {s.artworkUrl ? (
                  <img
                    src={s.artworkUrl}
                    alt=""
                    className="h-10 w-10 shrink-0 rounded border border-white/30 object-cover"
                  />
                ) : (
                  <div className="h-10 w-10 shrink-0 rounded border border-white/30 bg-black" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-semibold text-white">
                    {s.name}
                  </div>
                  <div className="truncate text-[11px] text-white/65">
                    {s.artistName} • {s.albumName} •{" "}
                    {formatDuration(s.durationMs ? s.durationMs / 1000 : null)}
                  </div>
                </div>
                <Badge
                  variant={
                    s.hasTimeSyncedLyrics
                      ? "success"
                      : s.hasLyrics
                        ? "info"
                        : "default"
                  }
                >
                  {s.hasTimeSyncedLyrics
                    ? "Synced"
                    : s.hasLyrics
                      ? "Plain"
                      : "No Lyrics"}
                </Badge>
                <Button
                  size="icon"
                  variant="outline"
                  className="shrink-0"
                  disabled={previewLoadingId === s.id}
                  onClick={() => void handlePreviewSong(s)}
                  title="Preview synced TTML with local audio"
                >
                  {previewLoadingId === s.id ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                </Button>
                <Button
                  size="sm"
                  variant="default"
                  className="shrink-0"
                  onClick={async () => {
                    if (!searchModalTrack) return;
                    try {
                      const updated = await api.saveTtmlFromSongId(
                        searchModalTrack.id,
                        s.id
                      );
                      replaceTrack(updated);
                      setPreviewData(null);
                      setSearchModalTrack(null);
                      notify(
                        updated.status === "synced"
                          ? `Downloaded ${updated.ttmlType} TTML for ${updated.title}`
                          : "No TTML lyrics available for that track",
                        updated.status !== "synced"
                      );
                    } catch (e) {
                      notify(String(e), true);
                    }
                  }}
                >
                  Download TTML
                </Button>
              </div>
            ))}
          </div>
        )}
      </Dialog>

      {/* TTML Viewer / Editor Modal */}
      <Dialog
        open={Boolean(editorTrack)}
        onOpenChange={(open) => {
          if (!open) setEditorTrack(null);
        }}
        title={editorTrack ? `TTML Lyrics — ${editorTrack.title}` : "TTML Lyrics"}
        footer={
          <>
            <Button
              variant="destructive"
              onClick={async () => {
                if (!editorTrack) return;
                try {
                  const updated = await api.deleteTtmlFile(editorTrack.id);
                  replaceTrack(updated);
                  setEditorTrack(null);
                  notify("Deleted .ttml file");
                } catch (e) {
                  notify(String(e), true);
                }
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete .ttml
            </Button>
            <div className="flex items-center gap-2">
              {editorTab === "raw" && (
                <Button
                  variant="default"
                  onClick={async () => {
                    if (!editorTrack) return;
                    try {
                      const updated = await api.writeTtmlFile(
                        editorTrack.id,
                        editorContent
                      );
                      replaceTrack(updated);
                      notify("Saved .ttml file");
                    } catch (e) {
                      notify(String(e), true);
                    }
                  }}
                >
                  Save Changes
                </Button>
              )}
              <Button variant="outline" onClick={() => setEditorTrack(null)}>
                Close
              </Button>
            </div>
          </>
        }
      >
        <div className="inline-flex self-start rounded-md border border-white/40 bg-black p-0.5">
          <button
            type="button"
            onClick={() => setEditorTab("preview")}
            className={`rounded px-2.5 py-1 text-xs font-medium cursor-pointer ${
              editorTab === "preview"
                ? "bg-white text-black"
                : "text-white/70 hover:text-white"
            }`}
          >
            Preview ({parsedLines.length} lines)
          </button>
          <button
            type="button"
            onClick={() => setEditorTab("raw")}
            className={`rounded px-2.5 py-1 text-xs font-medium cursor-pointer ${
              editorTab === "raw"
                ? "bg-white text-black"
                : "text-white/70 hover:text-white"
            }`}
          >
            Raw TTML XML
          </button>
        </div>

        {editorTab === "preview" ? (
          <div className="flex max-h-80 flex-col gap-1.5 overflow-y-auto rounded-md border border-white/40 bg-black p-3">
            {parsedLines.length === 0 ? (
              <span className="text-xs text-white/60">
                No &lt;p&gt; lines parsed. Switch to Raw TTML XML to inspect.
              </span>
            ) : (
              parsedLines.map((l, idx) => (
                <div key={idx} className="flex gap-3 text-xs">
                  <span className="w-16 shrink-0 font-mono text-[11px] text-white/55">
                    {l.begin}
                  </span>
                  <span className="text-white">{l.text}</span>
                </div>
              ))
            )}
          </div>
        ) : (
          <textarea
            value={editorContent}
            onChange={(e) => setEditorContent(e.target.value)}
            className="min-h-80 w-full rounded-md border border-white/50 bg-black p-3 font-mono text-[11.5px] leading-relaxed text-white focus:border-white focus:outline-none"
          />
        )}
      </Dialog>

      {/* Toast */}
      {toast && (
        <div
          className={`fixed right-4 bottom-4 z-50 rounded-md border px-3.5 py-2 text-xs font-medium shadow-xl ${
            toast.isError
              ? "border-red-400 bg-black text-red-300"
              : "border-white bg-black text-white"
          }`}
        >
          {toast.text}
        </div>
      )}
    </div>
  );
}
