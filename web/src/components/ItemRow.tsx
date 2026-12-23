import { useEffect, useId, useState, type ReactNode } from "react";
import { ChevronRightIcon } from "./icons.js";

export interface ItemRowProps {
  title: string;
  /** What to know before opening it, on one line. */
  meta?: ReactNode;
  /** Shown under the meta line even while the row is closed: errors, for example. */
  notice?: ReactNode;
  /** The one action that needs no reading first. */
  action?: ReactNode;
  children: ReactNode;
  /** Opens the row when it becomes true. The owner can still close it. */
  targeted?: boolean;
  onOpen?: () => void;
  domId?: string | undefined;
  className?: string;
}

/** One item on one line. Its title opens the rest. */
export function ItemRow({
  title,
  meta,
  notice,
  action,
  children,
  targeted = false,
  onOpen,
  domId,
  className = "",
}: ItemRowProps) {
  const bodyId = useId();
  const [open, setOpen] = useState(targeted);
  // The body stays once opened: closing the row must not drop a half-edited draft.
  const [opened, setOpened] = useState(targeted);
  useEffect(() => {
    if (targeted) {
      setOpen(true);
      setOpened(true);
    }
  }, [targeted]);

  return (
    <article
      id={domId}
      data-feed-card={domId !== undefined ? "true" : undefined}
      className={`feed-card item-row ${className}`.trim()}
    >
      <div className="item-row-head">
        <div className="item-row-main">
          <h3 className="feed-card-title">
            <button
              type="button"
              className="item-row-toggle"
              aria-expanded={open}
              aria-controls={opened ? bodyId : undefined}
              onClick={() => {
                if (!open) {
                  onOpen?.();
                  setOpened(true);
                }
                setOpen(!open);
              }}
            >
              <ChevronRightIcon />
              {title}
            </button>
          </h3>
          {meta !== undefined ? <p className="item-row-meta">{meta}</p> : null}
        </div>
        {action !== undefined && action !== null ? (
          <div className="item-row-action">{action}</div>
        ) : null}
      </div>
      {notice}
      {opened ? (
        <div id={bodyId} className="item-row-body" hidden={!open}>
          {children}
        </div>
      ) : null}
    </article>
  );
}
