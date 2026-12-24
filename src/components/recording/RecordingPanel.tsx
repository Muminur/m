import { useEffect, useCallback, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Mic, Square, Pause, Play, Radio } from "lucide-react";
import { useRecordingStore } from "@/stores/recordingStore";
import { DeviceSelector } from "./DeviceSelector";
import { handleRecordingStopped } from "@/lib/onRecordingStopped";
import { invoke } from "@tauri-apps/api/core";

/** Pause between a level reply and the next request. */
const LEVEL_POLL_MS = 100;

export function RecordingPanel() {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const {
    status,
    audioSource,
    durationMs,
    audioLevel,
    error,
    devices,
    selectedDeviceId,
    isStarting,
    loadDevices,
    startRecording,
    stopRecording,
    pauseRecording,
    resumeRecording,
    setAudioSource,
    setSelectedDevice,
  } = useRecordingStore();

  const [systemAudioAvailable, setSystemAudioAvailable] = useState<boolean | null>(null);

  useEffect(() => {
    loadDevices();
  }, [loadDevices]);

  useEffect(() => {
    let cancelled = false;
    invoke<boolean>("is_system_audio_available")
      .then((available) => {
        if (cancelled) return;
        setSystemAudioAvailable(available);
        if (!available && useRecordingStore.getState().audioSource !== "Microphone") {
          setAudioSource("Microphone");
        }
      })
      .catch(() => {
        if (!cancelled) setSystemAudioAvailable(false);
      });
    return () => {
      cancelled = true;
    };
  }, [setAudioSource]);

  // Read the level and elapsed time about ten times a second while recording,
  // one request at a time. Paused, neither changes: one read is enough.
  useEffect(() => {
    if (status !== "recording" && status !== "paused") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const read = async () => {
      try {
        const level = await invoke<{
          levelDb?: number;
          level_db?: number;
          durationMs?: number;
          duration_ms?: number;
          status: string;
        }>("get_recording_level");
        if (cancelled) return;
        useRecordingStore.setState({
          audioLevel: level.levelDb ?? level.level_db ?? -60,
          durationMs: level.durationMs ?? level.duration_ms ?? 0,
        });
      } catch {
        // The next read may succeed.
      }
      if (!cancelled && status === "recording") timer = setTimeout(read, LEVEL_POLL_MS);
    };
    void read();

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [status]);

  const handleStart = useCallback(async () => {
    await startRecording();
  }, [startRecording]);

  const handleStop = useCallback(async () => {
    const result = await stopRecording();
    if (result?.audioPath) {
      // Redirect to the just-recorded transcript and auto-start
      // transcription — same flow as the tray's "Stop and Transcribe".
      // If stopRecording returned null, the store already set an error
      // that the UI displays below; we simply do nothing here.
      handleRecordingStopped(navigate, result);
    }
  }, [stopRecording, navigate]);

  const formatDuration = (ms: number) => {
    const totalSec = Math.floor(ms / 1000);
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    return `${min.toString().padStart(2, "0")}:${sec.toString().padStart(2, "0")}`;
  };

  // Normalize level from dB (-60..0) to 0..100
  const levelPercent = Math.max(0, Math.min(100, ((audioLevel + 60) / 60) * 100));

  const isRecording = status === "recording";
  const isPaused = status === "paused";
  const isIdle = status === "idle";

  // A selected device that has gone would otherwise read as "Default device"
  // while Start still asks for it.
  const listedDevices =
    selectedDeviceId && !devices.some((device) => device.id === selectedDeviceId)
      ? [
          ...devices,
          {
            id: selectedDeviceId,
            name: t("recording.device_not_connected", { device: selectedDeviceId }),
            isDefault: false,
            isInput: true,
          },
        ]
      : devices;

  return (
    <div className="flex flex-col h-full">
      <div className="flex-none bg-background border-b border-border px-6 py-4 pt-10">
        <h1 className="text-lg font-semibold">Recording</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Capture audio from microphone or system audio
        </p>
      </div>

      <div className="flex-1 px-6 py-6 space-y-6 max-w-lg">
        {/* Device & Source Selection */}
        <section className="space-y-4">
          <DeviceSelector
            devices={listedDevices}
            selectedDeviceId={selectedDeviceId}
            onSelect={setSelectedDevice}
            disabled={!isIdle}
          />

          <div>
            <label className="text-sm font-medium mb-2 block">Audio Source</label>
            <div className="flex gap-2">
              {(["Microphone", "System", "Both"] as const).map((src) => (
                <button
                  key={src}
                  onClick={() => setAudioSource(src)}
                  disabled={!isIdle || (src !== "Microphone" && systemAudioAvailable !== true)}
                  title={
                    src !== "Microphone" && systemAudioAvailable === false
                      ? "System audio capture is not supported on this platform"
                      : undefined
                  }
                  className={`flex-1 px-3 py-2 rounded-md text-sm border transition-colors ${
                    audioSource === src
                      ? "bg-primary text-primary-foreground border-primary"
                      : "bg-background border-border hover:bg-accent"
                  } disabled:opacity-50 disabled:cursor-not-allowed`}
                >
                  {src === "Microphone" && <Mic className="inline w-4 h-4 mr-1" />}
                  {src === "System" && <Radio className="inline w-4 h-4 mr-1" />}
                  {src}
                </button>
              ))}
            </div>
            {systemAudioAvailable === false && (
              <p className="text-xs text-muted-foreground mt-2">
                System and combined audio capture are unavailable on this platform. Use Microphone.
              </p>
            )}
          </div>
        </section>

        {/* VU Meter */}
        <section className="space-y-2">
          <div className="flex justify-between text-sm">
            <span className="text-muted-foreground">Level</span>
            <span className="font-mono text-xs text-muted-foreground">
              {audioLevel.toFixed(1)} dB
            </span>
          </div>
          <div className="h-3 bg-muted rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-75 ${
                levelPercent > 80
                  ? "bg-red-500"
                  : levelPercent > 50
                    ? "bg-yellow-500"
                    : "bg-green-500"
              }`}
              style={{ width: `${levelPercent}%` }}
            />
          </div>
        </section>

        {/* Timer */}
        <div className="text-center">
          <span className="text-5xl font-mono font-light tabular-nums">
            {formatDuration(durationMs)}
          </span>
        </div>

        {/* Controls */}
        <div className="flex justify-center gap-4">
          {isIdle ? (
            <button
              onClick={handleStart}
              disabled={isStarting}
              className="flex items-center gap-2 px-6 py-3 bg-red-500 text-white rounded-full hover:bg-red-600 transition-colors text-sm font-medium disabled:opacity-50"
            >
              <Mic size={18} />
              Start Recording
            </button>
          ) : (
            <>
              {isPaused ? (
                <button
                  onClick={resumeRecording}
                  className="flex items-center gap-2 px-4 py-3 bg-primary text-primary-foreground rounded-full hover:opacity-90 transition-colors text-sm"
                >
                  <Play size={18} />
                  Resume
                </button>
              ) : (
                <button
                  onClick={pauseRecording}
                  className="flex items-center gap-2 px-4 py-3 bg-yellow-500 text-white rounded-full hover:bg-yellow-600 transition-colors text-sm"
                >
                  <Pause size={18} />
                  Pause
                </button>
              )}
              <button
                onClick={handleStop}
                disabled={status === "stopping"}
                className="flex items-center gap-2 px-4 py-3 bg-red-600 text-white rounded-full hover:bg-red-700 transition-colors text-sm disabled:opacity-50"
              >
                <Square size={18} />
                Stop
              </button>
            </>
          )}
        </div>

        {/* Recording indicator */}
        {isRecording && (
          <div className="flex items-center justify-center gap-2 text-red-500 text-sm">
            <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" />
            Recording...
          </div>
        )}
        {isPaused && (
          <div className="flex items-center justify-center gap-2 text-yellow-500 text-sm">
            <span className="w-2 h-2 rounded-full bg-yellow-500" />
            Paused
          </div>
        )}

        {/* Error display */}
        {error && (
          <div className="p-3 rounded-md bg-destructive/10 text-destructive text-sm">{error}</div>
        )}
      </div>
    </div>
  );
}
