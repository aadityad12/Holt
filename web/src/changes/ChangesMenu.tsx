/** What is needed now and then while one reads changes, behind one button. */
import type { ChangesScope } from "@holt/shared";
import { useEffect, useRef, useState } from "react";
import { MoreIcon } from "../components/icons.js";
import { useBackCloses } from "../phone.js";

const SCOPES: readonly { id: ChangesScope; label: string }[] = [
  { id: "everything", label: "Everything that changed" },
  { id: "uncommitted", label: "Only what is not committed yet" },
];

export function ChangesMenu({
  scope,
  onScope,
  loading,
  onRefresh,
  onAll,
}: {
  scope: ChangesScope;
  onScope: (scope: ChangesScope) => void;
  loading: boolean;
  onRefresh: () => void;
  /** Opens or closes every file. Absent when there is none. */
  onAll?: ((open: boolean) => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  useBackCloses(open, () => setOpen(false));
  useEffect(() => {
    if (!open) return undefined;
    first.current?.focus();
    const onDown = (event: MouseEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  const pick = (act: () => void) => () => {
    setOpen(false);
    button.current?.focus();
    act();
  };
  return (
    <div
      ref={box}
      className="changes-menu"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.stopPropagation();
        setOpen(false);
        button.current?.focus();
      }}
    >
      <button
        ref={button}
        type="button"
        aria-label="More for these changes"
        title="More for these changes"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <MoreIcon />
      </button>
      {open ? (
        <div role="group" aria-label="More for these changes">
          {SCOPES.map(({ id, label }, index) => (
            <button
              key={id}
              ref={index === 0 ? first : undefined}
              type="button"
              aria-pressed={scope === id}
              onClick={pick(() => onScope(id))}
            >
              {label}
            </button>
          ))}
          <hr />
          {onAll === undefined ? null : (
            <>
              <button type="button" onClick={pick(() => onAll(true))}>
                Expand all
              </button>
              <button type="button" onClick={pick(() => onAll(false))}>
                Collapse all
              </button>
            </>
          )}
          <button type="button" disabled={loading} onClick={pick(onRefresh)}>
            Refresh
          </button>
        </div>
      ) : null}
    </div>
  );
}
