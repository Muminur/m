import { useState, useCallback, useRef, useEffect } from "react";
import WaveSurfer from "wavesurfer.js";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { formatError } from "@/lib/formatError";

export interface PlayerState {
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  playbackRate: number;
}

export type AudioProblem =
  /** The file is missing, or cannot be read or played. */
  | "unavailable"
  /** The file plays, but it could not be decoded to draw its waveform. */
  | "no-waveform";

const IDLE: PlayerState = { isPlaying: false, currentTime: 0, duration: 0, playbackRate: 1 };

export function usePlayer(
  containerRef: React.RefObject<HTMLDivElement | null>,
  audioUrl: string | undefined,
  transcriptId?: string
) {
  const wsRef = useRef<WaveSurfer | null>(null);
  const [state, setState] = useState<PlayerState>(IDLE);
  // Kept with its URL, so that it never shows for audio loaded afterwards.
  const [failure, setFailure] = useState<{ url: string; problem: AudioProblem } | null>(null);

  useEffect(() => {
    if (!containerRef.current || !audioUrl) return;

    // Set once this player is gone. Nothing it reports after that counts, least
    // of all the failure of the load that destroy() aborts.
    let disposed = false;
    setState(IDLE);
    setFailure(null);

    const ws = WaveSurfer.create({
      container: containerRef.current,
      waveColor: "#94a3b8",
      progressColor: "#3b82f6",
      cursorColor: "#1d4ed8",
      height: 80,
      barWidth: 2,
      barGap: 1,
      barRadius: 2,
      normalize: true,
    });
    const update = (patch: Partial<PlayerState>) => {
      if (!disposed) setState((prev) => ({ ...prev, ...patch }));
    };

    const fail = (error: unknown) => {
      if (disposed) return;
      console.warn("[player] could not load the audio:", error);
      // When only decoding it for the picture failed, the audio element has the file.
      const duration = ws.getDuration();
      const playable = duration > 0 && !ws.getMediaElement().error;
      if (playable) update({ duration });
      setFailure({ url: audioUrl, problem: playable ? "no-waveform" : "unavailable" });
    };

    // A file the audio element rejects is only reported here: load() never settles.
    ws.on("error", fail);
    ws.on("ready", () => update({ duration: ws.getDuration() }));
    ws.on("timeupdate", (time: number) => update({ currentTime: time }));
    ws.on("play", () => update({ isPlaying: true }));
    ws.on("pause", () => update({ isPlaying: false }));
    ws.on("finish", () => update({ isPlaying: false }));

    const load = async () => {
      if (transcriptId) {
        // The file may be outside what the webview may read until the backend allows it.
        try {
          await invoke("allow_transcript_audio", { transcriptId });
        } catch (error) {
          console.debug("[player] audio access was not granted:", formatError(error));
        }
      }
      if (disposed) return;
      // Tauri webviews can't fetch raw file:// paths — convert to the
      // asset:// protocol (enabled in tauri.conf.json) for filesystem paths.
      // Leave http(s) and existing asset:// URLs alone.
      const src =
        audioUrl.startsWith("http") || audioUrl.startsWith("asset:")
          ? audioUrl
          : convertFileSrc(audioUrl);
      await ws.load(src);
    };
    load().catch(fail);

    wsRef.current = ws;

    return () => {
      disposed = true;
      ws.destroy();
      wsRef.current = null;
    };
  }, [audioUrl, transcriptId, containerRef]);

  const play = useCallback(() => wsRef.current?.play(), []);
  const pause = useCallback(() => wsRef.current?.pause(), []);
  const togglePlay = useCallback(() => wsRef.current?.playPause(), []);

  const seekTo = useCallback((timeMs: number) => {
    if (!wsRef.current) return;
    const duration = wsRef.current.getDuration();
    if (duration > 0) {
      wsRef.current.seekTo(timeMs / 1000 / duration);
    }
  }, []);

  const setPlaybackRate = useCallback((rate: number) => {
    if (!wsRef.current) return;
    wsRef.current.setPlaybackRate(rate);
    setState((prev) => ({ ...prev, playbackRate: rate }));
  }, []);

  const problem = failure && failure.url === audioUrl ? failure.problem : null;

  return { ...state, problem, play, pause, togglePlay, seekTo, setPlaybackRate, wavesurfer: wsRef };
}
