// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSharedClock } from "../src/use-clock.js";

function ClockView({ active, intervalMs = 1000 }: { active: boolean; intervalMs?: number }) {
  const now = useSharedClock(active, intervalMs);
  return <span data-testid="clock">{now}</span>;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useSharedClock", () => {
  it("shares one interval across multiple active subscribers and stops when all unmount", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    const view = render(
      <>
        <ClockView active />
        <ClockView active />
        <ClockView active />
      </>,
    );

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId("clock").map((el) => el.textContent)).toEqual([
      "10000",
      "10000",
      "10000",
    ]);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getAllByTestId("clock").map((el) => el.textContent)).toEqual([
      "11000",
      "11000",
      "11000",
    ]);

    view.unmount();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });

  it("starts no interval while inactive", () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    render(<ClockView active={false} />);
    expect(setIntervalSpy).not.toHaveBeenCalled();
  });
});
