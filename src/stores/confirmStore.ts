import { create } from "zustand";

/** A yes-or-no question before something that cannot be undone. */
export interface Question {
  message: string;
  title: string;
  labels: { confirm: string; cancel: string };
  /** What had the focus when it was asked. */
  opener: Element | null;
  answer: (confirmed: boolean) => void;
}

interface ConfirmState {
  /** Whether the dialog that shows questions is mounted. */
  hosted: boolean;
  /** The one question open, if any. */
  question: Question | null;
}

export const useConfirmStore = create<ConfirmState>(() => ({ hosted: false, question: null }));
