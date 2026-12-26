import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TranscriptionSettings } from "@/components/transcription/TranscriptionSettings";
import {
  DEFAULT_PARAMS,
  type TranscriptionParams,
} from "@/components/transcription/transcriptionParams";
import "@/i18n";

/** Holds the parameters the way the drop zone does. */
function Harness({
  initial,
  onChange,
}: {
  initial: TranscriptionParams;
  onChange: (params: TranscriptionParams) => void;
}) {
  const [params, setParams] = useState(initial);
  return (
    <TranscriptionSettings
      params={params}
      onChange={(next) => {
        onChange(next);
        setParams(next);
      }}
      models={[]}
      selectedModelId=""
      onModelChange={() => {}}
    />
  );
}

function renderAdvanced(initial: TranscriptionParams) {
  const onChange = vi.fn();
  render(<Harness initial={initial} onChange={onChange} />);
  fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
  const [beamSize] = screen.getAllByRole("slider");
  return { onChange, beamSize };
}

describe("TranscriptionSettings", () => {
  it("offers at most the eight beams whisper.cpp supports", () => {
    const { beamSize, onChange } = renderAdvanced(DEFAULT_PARAMS);

    expect(beamSize).toHaveAttribute("max", "8");
    fireEvent.change(beamSize, { target: { value: "10" } });

    expect(onChange).toHaveBeenLastCalledWith({ ...DEFAULT_PARAMS, beamSize: 8 });
  });

  it("shows and keeps a larger beam size as 8", () => {
    const { beamSize, onChange } = renderAdvanced({ ...DEFAULT_PARAMS, beamSize: 10 });

    expect(onChange).toHaveBeenCalledWith({ ...DEFAULT_PARAMS, beamSize: 8 });
    expect(beamSize).toHaveValue("8");
    expect(beamSize.nextElementSibling).toHaveTextContent("8");
  });
});
