// The picker with a second provider: what a chat may not use says why and cannot be chosen.
// @vitest-environment jsdom
import type { ChatProviderModelsDto, SessionProviderDto } from "@holt/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatModelLabel, ModelPicker } from "../src/components/ModelPicker.js";
import { pickChatProvider } from "../src/pick-helpers.js";

afterEach(cleanup);

const claude: ChatProviderModelsDto = {
  provider: "claude",
  label: "Claude",
  models: [{ id: "opus", display_name: "Opus", supported_efforts: [] }],
  default_model: "opus",
  default_effort: null,
  source: "cli",
};
const codex: ChatProviderModelsDto = {
  provider: "codex",
  label: "Codex",
  models: [
    {
      id: "default",
      display_name: "Codex default",
      resolved_model: "gpt-x",
      supported_efforts: [],
    },
  ],
  default_model: "default",
  default_effort: null,
  source: "cli",
};
const choice = { provider: "claude", model: "opus", effort: null };

function open(providers: ChatProviderModelsDto[]) {
  const onSelect = vi.fn();
  render(<ModelPicker providers={providers} choice={choice} onSelect={onSelect} />);
  fireEvent.click(screen.getByRole("button", { name: /opus/i }));
  return onSelect;
}

describe("ModelPicker with Codex", () => {
  it("lets the other provider's model be chosen", () => {
    const onSelect = open([claude, codex]);
    fireEvent.click(screen.getByText("Codex default"));
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "codex", model: "default" }),
    );
  });

  it("says why a provider cannot be used, and does not let it be chosen", () => {
    const why = "Codex is not available in own mode.";
    const onSelect = open([claude, { ...codex, unavailable: why }]);
    expect(screen.getByText(why)).toBeTruthy();
    fireEvent.click(screen.getByText("Codex default"));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("names Codex's own default even when the list does not have it", () => {
    expect(formatModelLabel("default", [claude, codex], "codex")).toBe("gpt-x");
  });
});

describe("pickChatProvider", () => {
  const both: SessionProviderDto[] = [
    { name: "claude", supports_read_only: true, chat: true, problems: [] },
    { name: "codex", supports_read_only: false, chat: true, problems: [] },
  ];

  it("follows the owner's last provider, except where it cannot run", () => {
    expect(pickChatProvider("draft", both, "codex")?.name).toBe("codex");
    expect(pickChatProvider("pair", both)?.name).toBe("claude");
    expect(pickChatProvider("own", both, "codex")?.name).toBe("claude");
  });
});
