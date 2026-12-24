import { formatError } from "./formatError";

/** The backend's wording for a start rejected while another job runs. */
const BUSY_MESSAGE = "transcription job is already running";

/**
 * Whether a transcription could not start only because another job holds the
 * single transcription slot, so it is worth trying again later.
 */
export function isTranscriptionBusyError(error: unknown): boolean {
  return formatError(error).toLowerCase().includes(BUSY_MESSAGE);
}
