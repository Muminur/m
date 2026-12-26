import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { useTranslation } from "react-i18next";
import { usePlayer } from "@/hooks/usePlayer";
import { Play, Pause, SkipBack, SkipForward } from "lucide-react";

interface WaveformProps {
  audioUrl?: string;
  /** The transcript the audio belongs to; the backend grants access by it. */
  transcriptId?: string;
  onTimeUpdate?: (timeMs: number) => void;
}

export interface WaveformHandle {
  seekTo: (timeMs: number) => void;
}

export const Waveform = forwardRef<WaveformHandle, WaveformProps>(function Waveform(
  { audioUrl, transcriptId, onTimeUpdate },
  ref
) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const {
    isPlaying,
    currentTime,
    duration,
    playbackRate,
    problem,
    togglePlay,
    seekTo,
    setPlaybackRate,
  } = usePlayer(containerRef, audioUrl, transcriptId);
  const unavailable = problem === "unavailable";
  const playLabel = t(isPlaying ? "player.pause" : "player.play");

  useImperativeHandle(ref, () => ({ seekTo }), [seekTo]);

  useEffect(() => {
    onTimeUpdate?.(currentTime * 1000);
  }, [currentTime, onTimeUpdate]);

  const rates = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];

  return (
    <div className="flex flex-col gap-2 px-4 py-3 bg-muted/30 border-b border-border">
      {/* The player draws into this element, so it stays mounted when hidden. */}
      <div
        ref={containerRef}
        className={unavailable ? "hidden" : "w-full cursor-pointer rounded"}
      />
      {unavailable && (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 px-3 py-2 text-xs text-destructive"
        >
          <p>{t("player.audio_unavailable")}</p>
          <p className="mt-0.5 break-all text-muted-foreground">{audioUrl}</p>
        </div>
      )}
      {problem === "no-waveform" && (
        <p className="text-xs text-muted-foreground">{t("player.waveform_unavailable")}</p>
      )}
      <div className="flex items-center gap-3">
        <button
          onClick={() => seekTo(Math.max(0, (currentTime - 5) * 1000))}
          disabled={unavailable}
          className="p-1 rounded hover:bg-accent disabled:opacity-40"
          title={t("player.back_5s")}
        >
          <SkipBack size={16} />
        </button>
        <button
          onClick={togglePlay}
          disabled={unavailable}
          aria-label={playLabel}
          title={playLabel}
          className="p-1.5 rounded-full bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
        >
          {isPlaying ? <Pause size={16} /> : <Play size={16} />}
        </button>
        <button
          onClick={() => seekTo((currentTime + 5) * 1000)}
          disabled={unavailable}
          className="p-1 rounded hover:bg-accent disabled:opacity-40"
          title={t("player.forward_5s")}
        >
          <SkipForward size={16} />
        </button>
        <span className="text-xs text-muted-foreground font-mono min-w-[80px]">
          {formatTime(currentTime)} / {formatTime(duration)}
        </span>
        <div className="ml-auto flex items-center gap-1">
          {rates.map((rate) => (
            <button
              key={rate}
              onClick={() => setPlaybackRate(rate)}
              disabled={unavailable}
              className={`px-1.5 py-0.5 text-xs rounded disabled:opacity-40 ${
                playbackRate === rate
                  ? "bg-primary text-primary-foreground"
                  : "hover:bg-accent text-muted-foreground"
              }`}
            >
              {rate}x
            </button>
          ))}
        </div>
      </div>
    </div>
  );
});

function formatTime(secs: number): string {
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}
