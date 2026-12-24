import { memo, useState, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff } from "lucide-react";
import type { Segment } from "@/lib/types";
import type { FindMatch } from "./FindReplace";
import { formatError } from "@/lib/formatError";

interface TranscriptViewProps {
  segments: Segment[];
  currentTimeMs: number;
  onSeek: (timeMs: number) => void;
  activeFindMatch?: FindMatch | null;
  onSaveSegment: (segmentId: string, text: string) => Promise<void>;
}

export function TranscriptView({
  segments,
  currentTimeMs,
  onSeek,
  activeFindMatch,
  onSaveSegment,
}: TranscriptViewProps) {
  const { t } = useTranslation();
  const [compactMode, setCompactMode] = useState(false);
  const [editingSegmentId, setEditingSegmentId] = useState<string | null>(null);
  const isSavingRef = useRef(false);

  // The parent may pass new callbacks on every playback tick. The rows get ones
  // that never change, so that a row renders only when its own state does.
  const callbacks = useRef({ onSeek, onSaveSegment });
  useLayoutEffect(() => {
    callbacks.current = { onSeek, onSaveSegment };
  });

  const toggleCompact = useCallback(() => setCompactMode((prev) => !prev), []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === "c") {
        e.preventDefault();
        toggleCompact();
      }
    },
    [toggleCompact]
  );

  useEffect(() => {
    if (editingSegmentId && !segments.some((segment) => segment.id === editingSegmentId)) {
      setEditingSegmentId(null);
    }
  }, [editingSegmentId, segments]);

  const seek = useCallback((timeMs: number) => callbacks.current.onSeek(timeMs), []);

  // Another row cannot take the editor while a save is unanswered: its result,
  // success or error, belongs to the row that asked for it.
  const beginEditing = useCallback((segmentId: string) => {
    if (!isSavingRef.current) setEditingSegmentId(segmentId);
  }, []);

  const endEditing = useCallback((segmentId: string) => {
    setEditingSegmentId((current) => (current === segmentId ? null : current));
  }, []);

  const saveSegment = useCallback(async (segmentId: string, text: string) => {
    isSavingRef.current = true;
    try {
      await callbacks.current.onSaveSegment(segmentId, text);
    } finally {
      isSavingRef.current = false;
    }
  }, []);

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={handleKeyDown} tabIndex={0}>
      <div className="flex flex-none items-center justify-between px-4 py-2 border-b border-border">
        <span className="text-xs text-muted-foreground">
          {segments.length} {t("transcription.segments", "segments")}
        </span>
        <button
          onClick={toggleCompact}
          className="p-1 rounded hover:bg-accent text-muted-foreground"
          title={compactMode ? "Show timestamps" : "Hide timestamps"}
        >
          {compactMode ? <Eye size={14} /> : <EyeOff size={14} />}
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-4 py-2 space-y-0.5">
        {segments.map((seg) => (
          <SegmentLine
            key={seg.id}
            segment={seg}
            isActive={currentTimeMs >= seg.startMs && currentTimeMs < seg.endMs}
            compact={compactMode}
            activeFindMatch={activeFindMatch?.segmentId === seg.id ? activeFindMatch : null}
            isEditing={editingSegmentId === seg.id}
            onSeek={seek}
            onBeginEdit={beginEditing}
            onSaveEdit={saveSegment}
            onEndEdit={endEditing}
          />
        ))}
      </div>
    </div>
  );
}

interface SegmentLineProps {
  segment: Segment;
  isActive: boolean;
  compact: boolean;
  activeFindMatch: FindMatch | null;
  isEditing: boolean;
  onSeek: (timeMs: number) => void;
  onBeginEdit: (segmentId: string) => void;
  onSaveEdit: (segmentId: string, text: string) => Promise<void>;
  onEndEdit: (segmentId: string) => void;
}

const SegmentLine = memo(function SegmentLine({
  segment,
  isActive,
  compact,
  activeFindMatch,
  isEditing,
  onSeek,
  onBeginEdit,
  onSaveEdit,
  onEndEdit,
}: SegmentLineProps) {
  const lineRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (activeFindMatch) {
      lineRef.current?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    }
  }, [activeFindMatch]);

  return (
    <div
      ref={lineRef}
      data-segment-id={segment.id}
      className={`group flex gap-2 py-1 px-2 rounded cursor-pointer transition-colors ${
        activeFindMatch
          ? "bg-amber-100/80 ring-1 ring-amber-400 dark:bg-amber-950/40"
          : isActive
            ? "bg-primary/10 border-l-2 border-primary"
            : "hover:bg-accent/50 border-l-2 border-transparent"
      }`}
      onClick={() => onSeek(segment.startMs)}
      onDoubleClick={(event) => {
        event.preventDefault();
        onBeginEdit(segment.id);
      }}
    >
      {!compact && (
        <span className="flex-none text-xs text-muted-foreground font-mono pt-0.5 w-14 text-right">
          {formatMs(segment.startMs)}
        </span>
      )}
      {isEditing ? (
        <InlineSegmentEditor segment={segment} onSave={onSaveEdit} onDone={onEndEdit} />
      ) : (
        <p
          className={`flex-1 text-sm leading-relaxed ${isActive ? "text-foreground font-medium" : ""}`}
        >
          {activeFindMatch ? (
            <>
              {segment.text.slice(0, activeFindMatch.index)}
              <mark
                data-testid="active-find-match"
                className="rounded-sm bg-amber-300 px-0.5 text-foreground dark:bg-amber-600"
              >
                {segment.text.slice(
                  activeFindMatch.index,
                  activeFindMatch.index + activeFindMatch.length
                )}
              </mark>
              {segment.text.slice(activeFindMatch.index + activeFindMatch.length)}
            </>
          ) : (
            segment.text
          )}
        </p>
      )}
    </div>
  );
});

/** The text field of the row being edited. Its draft lives here, so typing renders nothing else. */
function InlineSegmentEditor({
  segment,
  onSave,
  onDone,
}: {
  segment: Segment;
  onSave: (segmentId: string, text: string) => Promise<void>;
  onDone: (segmentId: string) => void;
}) {
  const [draftText, setDraftText] = useState(segment.text);
  const [isSaving, setIsSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const cancel = () => {
    if (!isSaving) onDone(segment.id);
  };

  const save = async () => {
    if (isSaving) return;
    const text = draftText.trim();
    if (!text) {
      setEditError("Segment text cannot be empty");
      return;
    }
    if (segment.text === text) {
      onDone(segment.id);
      return;
    }

    setIsSaving(true);
    setEditError(null);
    try {
      await onSave(segment.id, text);
      onDone(segment.id);
    } catch (error) {
      setEditError(formatError(error));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      className="flex-1 flex flex-col gap-1"
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <div className="flex items-center gap-1.5">
        <input
          autoFocus
          type="text"
          aria-label="Edit segment text"
          value={draftText}
          disabled={isSaving}
          onChange={(event) => setDraftText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void save();
            } else if (event.key === "Escape") {
              event.preventDefault();
              cancel();
            }
          }}
          className="flex-1 rounded border border-input bg-background px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-ring"
        />
        <button
          type="button"
          disabled={isSaving}
          onClick={() => void save()}
          className="rounded bg-primary px-2 py-1 text-xs text-primary-foreground disabled:opacity-50"
        >
          {isSaving ? "Saving…" : "Save"}
        </button>
        <button
          type="button"
          disabled={isSaving}
          onClick={cancel}
          className="rounded px-2 py-1 text-xs text-muted-foreground hover:bg-accent disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
      {editError && (
        <p role="alert" className="text-xs text-destructive">
          {editError}
        </p>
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
