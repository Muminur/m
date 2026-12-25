import { useEffect, useCallback, useRef, memo, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useLibraryStore } from "@/stores/libraryStore";
import { usePlatformStore } from "@/stores/platformStore";
import { useTranslation } from "react-i18next";
import { formatDistanceToNow } from "date-fns";
import { de, nl } from "date-fns/locale";
import {
  FileText,
  Mic,
  Monitor,
  Star,
  Clock,
  ArrowUp,
  ArrowDown,
  Trash2,
  RotateCcw,
} from "lucide-react";
import type { Transcript, TranscriptFilter, TranscriptSort } from "@/lib/types";
import { confirmDestructive } from "@/lib/confirmDestructive";
import { formatDuration } from "@/lib/formatDuration";

/**
 * A title as the delete question shows it. A very long one keeps both its ends:
 * the question stays short enough for its buttons to stay on screen, and titles
 * that begin alike can still be told apart.
 */
function titleInQuestion(title: string): string {
  // By code point, so that no character is cut in half.
  const characters = [...title];
  if (characters.length <= 150) return title;
  return `${characters.slice(0, 100).join("")}…${characters.slice(-49).join("")}`;
}

export function LibraryList() {
  const { id } = useParams<{ id: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  // Opening a row keeps the query string, so the current view stays selected.
  const { search } = useLocation();
  const { t } = useTranslation();
  const canTranscribe = usePlatformStore((s) => s.transcription);
  const transcripts = useLibraryStore((s) => s.transcripts);
  const total = useLibraryStore((s) => s.total);
  const loadMore = useLibraryStore((s) => s.loadMore);
  const isLoadingMore = useLibraryStore((s) => s.isLoadingMore);
  const loadMoreError = useLibraryStore((s) => s.loadMoreError);
  const isLoading = useLibraryStore((s) => s.isLoading);
  const error = useLibraryStore((s) => s.error);
  const sort = useLibraryStore((s) => s.sort);
  const loadTranscripts = useLibraryStore((s) => s.loadTranscripts);
  const setSort = useLibraryStore((s) => s.setSort);
  const starTranscript = useLibraryStore((s) => s.starTranscript);
  const deleteTranscript = useLibraryStore((s) => s.deleteTranscript);
  const restoreTranscript = useLibraryStore((s) => s.restoreTranscript);

  // Sync the libraryStore filter to the URL's ?filter= query param. The
  // sidebar uses ?filter=starred and ?filter=trash to switch views without
  // re-renders. Without this effect those URLs do nothing and the list
  // always shows all non-deleted transcripts.
  const filterParam = searchParams.get("filter");
  useEffect(() => {
    const filter: TranscriptFilter = { isDeleted: false };
    if (filterParam === "starred") {
      filter.isStarred = true;
    } else if (filterParam === "trash") {
      filter.isDeleted = true;
    }
    useLibraryStore.setState({ filter, page: 0 });
  }, [filterParam]);

  useEffect(() => {
    loadTranscripts();
    // filterParam is a dependency so the list reloads after the filter
    // effect above mutates the store.
  }, [loadTranscripts, sort, filterParam]);

  const handleSelectTranscript = useCallback(
    (transcriptId: string) => navigate({ pathname: `/library/${transcriptId}`, search }),
    [navigate, search]
  );

  // A double click must not put the question twice.
  const isAskingRef = useRef(false);
  const handlePermanentDelete = useCallback(
    async ({ id: transcriptId, title }: Transcript) => {
      if (isAskingRef.current) return;
      isAskingRef.current = true;
      // The question covers the list, so it names the row it was asked from.
      const isConfirmed = await confirmDestructive(
        title.trim()
          ? t("library.delete_confirm_message_named", { title: titleInQuestion(title) })
          : t("library.delete_confirm_message"),
        t("library.delete_confirm_title"),
        { confirm: t("common.delete"), cancel: t("common.cancel") }
      );
      isAskingRef.current = false;
      if (isConfirmed) await deleteTranscript(transcriptId, true);
    },
    [deleteTranscript, t]
  );

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-full text-muted-foreground">
        <span className="text-sm">{t("library.loading")}</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-center justify-center h-full text-destructive">
        <span className="text-sm">{error}</span>
      </div>
    );
  }

  if (transcripts.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-3 text-muted-foreground">
        <FileText size={48} strokeWidth={1} />
        <p className="text-sm">{t("library.empty")}</p>
        {/* A file cannot be turned into a transcript without the engine. */}
        <p className="text-xs">
          {t(canTranscribe ? "library.empty_hint" : "library.empty_hint_record")}
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full overflow-auto">
      {/* Header with sortable columns */}
      <div className="sticky top-0 bg-background border-b border-border px-4 py-3 pt-10">
        <h1 className="text-base font-semibold mb-2">{t("nav.library")}</h1>
        <SortableHeaders sort={sort} onSort={setSort} />
      </div>

      {/* Transcript list */}
      <ul className="flex-1 divide-y divide-border">
        {transcripts.map((transcript) => (
          <MemoTranscriptRow
            key={transcript.id}
            transcript={transcript}
            isSelected={transcript.id === id}
            search={search}
            onSelect={handleSelectTranscript}
            onStar={starTranscript}
            onTrash={(transcriptId) => deleteTranscript(transcriptId)}
            onRestore={restoreTranscript}
            onPermanentDelete={handlePermanentDelete}
          />
        ))}
      </ul>

      {transcripts.length < total && (
        <div className="flex-none border-t border-border px-4 py-3">
          {loadMoreError && (
            <p role="alert" className="mb-2 text-xs text-destructive">
              {t("library.load_more_failed", { error: loadMoreError })}
            </p>
          )}
          <button
            type="button"
            onClick={() => void loadMore()}
            disabled={isLoadingMore}
            className="w-full rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-50"
          >
            {isLoadingMore ? t("common.loading") : t("library.load_more")}
          </button>
        </div>
      )}
    </div>
  );
}

const SORT_COLUMNS: { field: TranscriptSort["field"]; nameKey: string }[] = [
  { field: "created_at", nameKey: "library.sort_date" },
  { field: "title", nameKey: "library.sort_title" },
  { field: "duration_ms", nameKey: "library.sort_duration" },
  { field: "language", nameKey: "library.sort_language" },
];

/** For relative dates; English is date-fns' own default. */
const DATE_LOCALES = { de, nl };

function SortableHeaders({
  sort,
  onSort,
}: {
  sort: TranscriptSort;
  onSort: (sort: TranscriptSort) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-1">
      {SORT_COLUMNS.map((col) => {
        const isActive = sort.field === col.field;
        return (
          <button
            key={col.field}
            onClick={() =>
              onSort({
                field: col.field,
                direction: isActive && sort.direction === "desc" ? "asc" : "desc",
              })
            }
            className={`flex items-center gap-0.5 px-2 py-1 text-xs rounded ${
              isActive ? "bg-accent font-medium" : "hover:bg-accent/50 text-muted-foreground"
            }`}
          >
            {t(col.nameKey)}
            {isActive &&
              (sort.direction === "asc" ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
          </button>
        );
      })}
    </div>
  );
}

const MemoTranscriptRow = memo(TranscriptRow);

/**
 * One part of a row's second line. When there is no room for it beside the
 * others it moves down whole, and only one wider than the line itself, as a date
 * is in some fonts, breaks between its words. Its dot hangs before it, where it
 * is cut away if the part starts a line. The first part, which always does, has
 * none.
 */
function RowDetail({
  isFirst,
  className = "",
  children,
}: {
  isFirst: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span className={`relative flex items-center gap-2 pl-4 ${className}`}>
      {!isFirst && <span className="absolute left-1.5">·</span>}
      {children}
    </span>
  );
}

function TranscriptRow({
  transcript,
  isSelected,
  search,
  onSelect,
  onStar,
  onTrash,
  onRestore,
  onPermanentDelete,
}: {
  transcript: Transcript;
  isSelected: boolean;
  search: string;
  onSelect: (id: string) => void;
  onStar: (id: string) => Promise<void>;
  onTrash: (id: string) => Promise<void>;
  onRestore: (id: string) => Promise<void>;
  onPermanentDelete: (transcript: Transcript) => void;
}) {
  const { t, i18n } = useTranslation();
  const dateLocale = DATE_LOCALES[i18n.language?.split("-")[0] as keyof typeof DATE_LOCALES];
  const handleClick = useCallback(() => {
    if (!transcript.isDeleted) onSelect(transcript.id);
  }, [onSelect, transcript.id, transcript.isDeleted]);

  const SourceIcon =
    transcript.sourceType === "mic" ? Mic : transcript.sourceType === "system" ? Monitor : FileText;

  return (
    <li
      className={`flex items-start gap-3 px-4 py-3 transition-colors ${
        transcript.isDeleted ? "cursor-default" : "cursor-pointer"
      } ${isSelected ? "bg-accent" : "hover:bg-accent/50"}`}
      onClick={handleClick}
    >
      <div className="mt-0.5 text-muted-foreground flex-none">
        <SourceIcon size={16} />
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          {transcript.isDeleted ? (
            <span className="text-sm font-medium truncate">{transcript.title}</span>
          ) : (
            <Link
              to={{ pathname: `/library/${transcript.id}`, search }}
              // The row handles clicks too; one open must add one history entry.
              onClick={(event) => event.stopPropagation()}
              className="text-sm font-medium truncate"
            >
              {transcript.title}
            </Link>
          )}
          {transcript.isStarred && (
            <Star
              size={12}
              className="text-amber-700 dark:text-yellow-500 flex-none fill-current"
            />
          )}
        </div>
        <div className="mt-0.5 overflow-hidden text-xs text-muted-foreground">
          <div className="-ml-4 flex flex-wrap items-center gap-y-0.5">
            {transcript.durationMs != null && (
              <RowDetail isFirst>
                <Clock size={11} className="flex-none" />
                <span>{formatDuration(transcript.durationMs, t)}</span>
              </RowDetail>
            )}
            {transcript.language && (
              <RowDetail isFirst={transcript.durationMs == null} className="uppercase">
                {transcript.language}
              </RowDetail>
            )}
            {/* Last: it is the longest, so it is the one to move down. */}
            <RowDetail isFirst={transcript.durationMs == null && !transcript.language}>
              <span>
                {formatDistanceToNow(new Date(transcript.createdAt * 1000), {
                  addSuffix: true,
                  locale: dateLocale,
                })}
              </span>
            </RowDetail>
          </div>
        </div>
      </div>
      <div
        className="flex flex-none items-center gap-1"
        onClick={(event) => event.stopPropagation()}
      >
        {transcript.isDeleted ? (
          <>
            <button
              type="button"
              onClick={() => void onRestore(transcript.id)}
              className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
              title={t("library.restore")}
              aria-label={t("library.restore_named", { title: transcript.title })}
            >
              <RotateCcw size={14} />
            </button>
            <button
              type="button"
              onClick={() => onPermanentDelete(transcript)}
              className="rounded p-1.5 text-destructive hover:bg-destructive/10"
              title={t("library.delete_permanently")}
              aria-label={t("library.delete_permanently_named", { title: transcript.title })}
            >
              <Trash2 size={14} />
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={() => void onStar(transcript.id)}
              className={`rounded p-1.5 hover:bg-accent ${
                transcript.isStarred
                  ? "text-amber-700 dark:text-yellow-500"
                  : "text-muted-foreground"
              }`}
              title={t(transcript.isStarred ? "library.unstar" : "library.star")}
              aria-label={t(transcript.isStarred ? "library.unstar_named" : "library.star_named", {
                title: transcript.title,
              })}
            >
              <Star size={14} className={transcript.isStarred ? "fill-current" : ""} />
            </button>
            <button
              type="button"
              onClick={() => void onTrash(transcript.id)}
              className="rounded p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              title={t("library.trash")}
              aria-label={t("library.trash_named", { title: transcript.title })}
            >
              <Trash2 size={14} />
            </button>
          </>
        )}
      </div>
    </li>
  );
}
