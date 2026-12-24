import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { listen, type Event, type UnlistenFn } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { toast } from "sonner";
import { useTranscriptStore } from "@/stores/transcriptStore";
import { useTranscribingStore } from "@/stores/transcribingStore";
import { useTranscriptionJobStore } from "@/stores/transcriptionJobStore";
import { useTranslation } from "react-i18next";
import { Clock, FileText, Loader2 } from "lucide-react";
import type { Segment } from "@/lib/types";
import { formatError } from "@/lib/formatError";
import { PerformanceBar } from "@/components/transcription/PerformanceBar";
import { FindReplace, type FindMatch } from "@/components/editor/FindReplace";
import { Waveform, type WaveformHandle } from "@/components/editor/Waveform";
import { TranscriptView } from "@/components/editor/TranscriptView";
import { DualSubtitles } from "@/components/editor";

interface SegmentEvent {
  jobId: string;
  transcriptId: string;
  segment: {
    index: number;
    startMs: number;
    endMs: number;
    text: string;
    confidence: number;
  };
}

interface TranscriptionCompleteEvent {
  jobId: string;
  transcriptId: string;
  segmentCount: number;
  durationMs: number;
}

/** Makes each Replace All's undo group unique. */
let replaceAllCount = 0;

export function TranscriptDetail() {
  const { id } = useParams<{ id: string }>();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { search } = useLocation();
  // Only ever the transcript named by the route; null until it has been read.
  const current = useTranscriptStore((s) => (s.current?.transcript.id === id ? s.current : null));
  const error = useTranscriptStore((s) => (s.currentId === id ? s.error : null));
  const isMissing = useTranscriptStore((s) => s.currentId === id && s.notFound);
  const { loadTranscript, refreshTranscript, clearCurrent, patchSegment } =
    useTranscriptStore.getState();

  // Spinner state: the tray "Stop and Transcribe" flow registers this
  // transcript in useTranscribingStore the moment it kicks off whisper.
  // MUST live above any conditional early returns to satisfy the Rules of
  // Hooks — the early returns below render different hook-counts on different
  // ids/loading states, and a Zustand selector hook must run on every render.
  const pendingModel = useTranscribingStore((s) => (id ? s.pending[id] : undefined));
  // A recording waiting for another job to finish is queued, not transcribing.
  const isQueued = useTranscriptionJobStore(
    (s) => (id ? s.jobsByTranscript[id]?.status : undefined) === "queued"
  );

  // Real-time segments streamed via events before the full transcript loads
  const [streamingSegments, setStreamingSegments] = useState<Segment[]>([]);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  // Inactivity timeout: if 60s pass with no new segment and no
  // complete/error event, treat the transcription as stalled.
  const stallTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Editor state
  const [showFindReplace, setShowFindReplace] = useState(false);
  const [activeFindMatch, setActiveFindMatch] = useState<FindMatch | null>(null);
  const [currentTimeMs, setCurrentTimeMs] = useState(0);
  const [viewMode, setViewMode] = useState<"original" | "translated">("original");
  const waveformRef = useRef<WaveformHandle>(null);
  const isReplacingAllRef = useRef(false);

  // During transcription: show streaming segments before DB data is available
  const displaySegments: Segment[] =
    isTranscribing && streamingSegments.length > 0 ? streamingSegments : (current?.segments ?? []);

  // Load transcript from DB when ID changes
  useEffect(() => {
    if (id) {
      loadTranscript(id);
      setStreamingSegments([]);
      setActiveFindMatch(null);
    }
    return () => {
      clearCurrent();
      setStreamingSegments([]);
      setIsTranscribing(false);
      setCurrentTimeMs(0);
    };
  }, [id, loadTranscript, clearCurrent]);

  // A transcript that was deleted or moved to the trash has no page to show.
  useEffect(() => {
    if (!isMissing) return;
    toast.info(t("transcript.not_found"));
    navigate({ pathname: "/library", search }, { replace: true });
  }, [isMissing, navigate, search, t]);

  // Listen for real-time segment events from an active transcription
  useEffect(() => {
    if (!id) return;

    // Registering a listener takes a moment. One that is ready only after this
    // transcript was left is removed at once.
    let active = true;
    const unlisteners: UnlistenFn[] = [];
    const on = async <T,>(name: string, handler: (event: Event<T>) => void) => {
      try {
        const unlisten = await listen<T>(name, (event) => {
          if (active) handler(event);
        });
        if (active) unlisteners.push(unlisten);
        else unlisten();
      } catch (err) {
        console.error(`[TranscriptDetail] could not listen for ${name}:`, err);
      }
    };

    const clearStallTimer = () => {
      if (stallTimeoutRef.current) {
        clearTimeout(stallTimeoutRef.current);
        stallTimeoutRef.current = null;
      }
    };

    // The job ended without a result: nothing more will stream. Reading the
    // transcript again also finds out whether it still exists, because the
    // backend removes the empty one of a failed or cancelled file job.
    const endWithoutResult = () => {
      clearStallTimer();
      setIsTranscribing(false);
      setStreamingSegments([]);
      void refreshTranscript(id);
    };

    void on<SegmentEvent>("transcription:segment", (event) => {
      if (event.payload.transcriptId !== id) return;
      setIsTranscribing(true);
      setStreamingSegments((prev) => {
        // De-duplicate by index (in case of re-delivery)
        const exists = prev.some((s) => s.indexNum === event.payload.segment.index);
        if (exists) return prev;
        return [
          ...prev,
          {
            id: `stream-${event.payload.segment.index}`,
            transcriptId: id,
            indexNum: event.payload.segment.index,
            startMs: event.payload.segment.startMs,
            endMs: event.payload.segment.endMs,
            text: event.payload.segment.text,
            confidence: event.payload.segment.confidence,
            isDeleted: false,
          },
        ];
      });

      // Reset the 60-second inactivity timeout on every new segment
      if (stallTimeoutRef.current) clearTimeout(stallTimeoutRef.current);
      stallTimeoutRef.current = setTimeout(() => {
        console.warn("[TranscriptDetail] transcription stall detected for", id);
        setIsTranscribing(false);
        setStreamingSegments([]);
        useTranscribingStore.getState().finish(id);
        toast.warning("Transcription may have stalled — check transcript for partial results", {
          duration: 8000,
        });
        void refreshTranscript(id);
      }, 60_000);
    });

    void on<TranscriptionCompleteEvent>("transcription:complete", async (event) => {
      if (event.payload.transcriptId !== id) return;
      clearStallTimer();
      // Reload from DB to get persisted data with real IDs. The streamed rows
      // stay until then, so the page does not flash empty.
      await refreshTranscript(id);
      if (!active) return;
      setIsTranscribing(false);
      setStreamingSegments([]);
    });

    void on<{ transcriptId?: string; jobId?: string; error: string }>(
      "transcription:error",
      (event) => {
        // Only process scoped errors for this open transcript.
        if (event.payload.transcriptId !== id) return;
        endWithoutResult();
        toast.error(`Transcription failed: ${event.payload.error}`, { duration: 10000 });
      }
    );

    // Whoever cancelled says so; the page only stops showing the job.
    void on<{ transcriptId?: string }>("transcription:cancelled", (event) => {
      if (event.payload.transcriptId === id) endWithoutResult();
    });

    return () => {
      active = false;
      unlisteners.forEach((unlisten) => unlisten());
      clearStallTimer();
    };
  }, [id, refreshTranscript]);

  // Auto-scroll to bottom as new segments stream in
  useEffect(() => {
    if (streamingSegments.length > 0) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [streamingSegments.length]);

  // Streamed rows use temporary IDs until the backend commits the final
  // segments. Never expose editing controls for those synthetic rows.
  useEffect(() => {
    if (isTranscribing) {
      setShowFindReplace(false);
      setActiveFindMatch(null);
    }
  }, [isTranscribing]);

  // Global keyboard shortcuts: undo/redo and find
  useEffect(() => {
    if (!id) return;

    const applyHistory = async (command: "undo" | "redo") => {
      try {
        const applied = await invoke<boolean>(command, { transcriptId: id });
        if (applied) await refreshTranscript(id);
      } catch (err) {
        const values = { error: formatError(err) };
        toast.error(
          command === "undo"
            ? t("transcript.undo_failed", values)
            : t("transcript.redo_failed", values)
        );
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey) {
        // With Shift held (or Caps Lock on) the key is reported as "Z".
        if (e.key.toLowerCase() === "z") {
          // Text fields keep the browser's own undo.
          if (isTextField(e.target)) return;
          e.preventDefault();
          // Undoing now would split the replacement into two steps.
          if (isReplacingAllRef.current) return;
          void applyHistory(e.shiftKey ? "redo" : "undo");
        } else if (e.key === "f") {
          e.preventDefault();
          if (!isTranscribing) {
            setViewMode("original");
            setShowFindReplace(true);
          }
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [id, isTranscribing, refreshTranscript, t]);

  const handleSeek = useCallback((timeMs: number) => {
    waveformRef.current?.seekTo(timeMs);
    setCurrentTimeMs(timeMs);
  }, []);

  const handleReplace = async (
    match: FindMatch,
    oldText: string,
    newText: string,
    caseSensitive: boolean
  ) => {
    if (!oldText) return;
    if (isTranscribing) {
      throw new Error("Wait for transcription to finish before editing segments.");
    }

    const segment = displaySegments.find((candidate) => candidate.id === match.segmentId);
    if (!segment) {
      throw new Error("The selected match is no longer available. Search again and retry.");
    }

    // Replace the exact match selected by FindReplace. This avoids replacing an
    // earlier occurrence in the same segment when the user navigates forward.
    const matchedText = segment.text.slice(match.index, match.index + match.length);
    const stillMatches = new RegExp(
      `^(?:${escapeRegExp(oldText)})$`,
      caseSensitive ? "" : "i"
    ).test(matchedText);
    if (!stillMatches) {
      throw new Error("The selected match changed. Search again and retry.");
    }

    const updated =
      segment.text.slice(0, match.index) + newText + segment.text.slice(match.index + match.length);
    await invoke("update_segment", { segmentId: segment.id, text: updated });
    patchSegment(segment.id, updated);
  };

  const handleReplaceAll = async (oldText: string, newText: string, caseSensitive: boolean) => {
    if (!oldText) return;
    if (isTranscribing) {
      throw new Error("Wait for transcription to finish before editing segments.");
    }

    if (!id || isReplacingAllRef.current) return;

    const regex = new RegExp(escapeRegExp(oldText), caseSensitive ? "g" : "gi");
    // Edits with the same group are undone as one step.
    const undoGroup = `replace-all-${Date.now()}-${++replaceAllCount}`;
    let replaced = 0;
    let failure: string | null = null;
    isReplacingAllRef.current = true;
    try {
      for (const segment of displaySegments) {
        let inSegment = 0;
        const updated = segment.text.replace(regex, (match) => {
          if (match !== newText) inSegment += 1;
          return newText;
        });
        if (inSegment === 0) continue;
        await invoke("update_segment", { segmentId: segment.id, text: updated, undoGroup });
        replaced += inSegment;
      }
    } catch (err) {
      failure = formatError(err);
    } finally {
      isReplacingAllRef.current = false;
    }

    // Also after a failure, because the segments before it have changed. Does
    // nothing if another transcript was opened meanwhile.
    await refreshTranscript(id);
    if (failure === null) {
      toast.success(t("transcript.replaced", { count: replaced }));
    } else {
      toast.error(t("transcript.replace_stopped", { count: replaced, error: failure }), {
        duration: 10000,
      });
    }
  };

  const handleSaveSegment = async (segmentId: string, text: string) => {
    if (isTranscribing || segmentId.startsWith("stream-")) {
      throw new Error("Wait for transcription to finish before editing segments.");
    }
    await invoke("update_segment", { segmentId, text });
    patchSegment(segmentId, text);
  };

  if (!id) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-3 text-muted-foreground">
        <FileText size={48} strokeWidth={1} />
        <p className="text-sm">{t("library.select_prompt", "Select a transcript to view")}</p>
      </div>
    );
  }

  // Without data there is nothing to show yet. A refresh keeps the data it has,
  // so it never takes the player, the scroll position or the find bar down.
  if (!current && !isTranscribing) {
    return error ? (
      <div className="flex flex-col items-center justify-center h-full gap-3 px-6 text-center">
        <span role="alert" className="text-sm text-destructive">
          {error}
        </span>
        <button
          type="button"
          onClick={() => void loadTranscript(id)}
          className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted"
        >
          {t("transcript.retry")}
        </button>
      </div>
    ) : (
      <div className="flex items-center justify-center h-full text-muted-foreground">
        <span className="text-sm">{t("common.loading")}</span>
      </div>
    );
  }

  const showStartupSpinner = pendingModel !== undefined && displaySegments.length === 0;

  return (
    <div className="flex flex-col h-full overflow-hidden" tabIndex={0}>
      {/* Header */}
      <div className="flex-none bg-background border-b border-border px-6 py-4 pt-10">
        <div className="flex items-center gap-2">
          <h1 className="text-lg font-semibold truncate flex-1">
            {current?.transcript.title ??
              (isTranscribing ? t("transcription.in_progress", "Transcribing…") : "…")}
          </h1>
          {isTranscribing && <Loader2 size={16} className="animate-spin text-primary flex-none" />}
        </div>
        <p className="text-xs text-muted-foreground mt-0.5">
          {displaySegments.length} {t("transcription.segments", "segments")}
          {current?.transcript.durationMs &&
            ` · ${Math.round(current.transcript.durationMs / 60000)} min`}
          {current?.transcript.wordCount ? ` · ${current.transcript.wordCount} words` : null}
        </p>
        <div className="mt-2 flex items-center gap-1">
          <button
            onClick={() => setViewMode("original")}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              viewMode === "original"
                ? "bg-primary text-primary-foreground"
                : "border border-border text-muted-foreground hover:bg-muted hover:text-foreground"
            }`}
          >
            {t("transcription.view_original", "Original")}
          </button>
          <button
            onClick={() => setViewMode("translated")}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              viewMode === "translated"
                ? "bg-primary text-primary-foreground"
                : "border border-border text-muted-foreground hover:bg-muted hover:text-foreground"
            }`}
          >
            {t("transcription.view_translated", "Translated")}
          </button>
        </div>
        <PerformanceBar transcriptId={id} />
      </div>

      {/* Waveform */}
      {current?.transcript.audioPath && (
        <Waveform
          ref={waveformRef}
          transcriptId={id}
          audioUrl={current.transcript.audioPath}
          onTimeUpdate={setCurrentTimeMs}
        />
      )}

      {/* FindReplace bar */}
      {showFindReplace && !isTranscribing && (
        <FindReplace
          segments={displaySegments}
          onActiveMatchChange={setActiveFindMatch}
          onReplace={handleReplace}
          onReplaceAll={handleReplaceAll}
          onClose={() => {
            setShowFindReplace(false);
            setActiveFindMatch(null);
          }}
        />
      )}

      {/* Takes what the header, player and find bar leave. Each view scrolls
          inside it, so it and they must be able to shrink below their content. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* Startup spinner: transcript exists but transcription job is still
            warming up (no segments emitted yet). Replaced as soon as the first
            streaming segment arrives. */}
        {showStartupSpinner ? (
          <div className="flex flex-col items-center justify-center flex-1 gap-3 text-muted-foreground">
            <Loader2 size={28} className="animate-spin text-primary" />
            <p className="text-sm">
              {t("transcription.starting_with_model", "Transcribing with {{model}}…", {
                model: pendingModel,
              })}
            </p>
          </div>
        ) : isQueued && displaySegments.length === 0 ? (
          <div className="flex flex-col items-center justify-center flex-1 gap-3 px-6 text-center text-muted-foreground">
            <Clock size={28} />
            <p className="text-sm">
              {t(
                "transcription_jobs.queued",
                "Another transcription is running. This one is queued and will start when it finishes."
              )}
            </p>
          </div>
        ) : isTranscribing && streamingSegments.length > 0 ? (
          <div className="min-h-0 flex-1 overflow-auto px-6 py-4 space-y-1">
            {displaySegments.length === 0 && isTranscribing && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground py-4">
                <Loader2 size={14} className="animate-spin" />
                <span>{t("transcription.waiting_for_segments", "Waiting for segments…")}</span>
              </div>
            )}
            {streamingSegments.map((seg) => (
              <SegmentRow key={seg.id} segment={seg} />
            ))}
            <div ref={bottomRef} />
          </div>
        ) : viewMode === "translated" ? (
          <DualSubtitles
            transcriptId={id!}
            segments={displaySegments}
            currentTimeMs={currentTimeMs}
          />
        ) : (
          <TranscriptView
            segments={displaySegments}
            currentTimeMs={currentTimeMs}
            onSeek={handleSeek}
            activeFindMatch={activeFindMatch}
            onSaveSegment={handleSaveSegment}
          />
        )}
      </div>
    </div>
  );
}

function SegmentRow({ segment }: { segment: Segment }) {
  return (
    <div className="group flex gap-3 py-1">
      <span className="flex-none text-xs text-muted-foreground font-mono pt-0.5 w-16 text-right">
        {formatMs(segment.startMs)}
      </span>
      <p className="flex-1 text-sm leading-relaxed">{segment.text}</p>
      {segment.confidence != null && segment.confidence < 0.6 && (
        <span
          className="flex-none text-xs text-yellow-500 self-start pt-0.5"
          title={`Confidence: ${Math.round(segment.confidence * 100)}%`}
        >
          ⚠
        </span>
      )}
    </div>
  );
}

function formatMs(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${String(sec).padStart(2, "0")}`;
}

function isTextField(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !==
      null
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
