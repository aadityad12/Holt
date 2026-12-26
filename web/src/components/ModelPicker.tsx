/**
 * The model and effort controls of a chat composer, and of the default for new
 * chats. Models are grouped by provider and only the efforts the chosen model
 * supports are offered. On a phone each list opens as a bottom sheet.
 */
import type {
  ChatEffort,
  ChatModelChoice,
  ChatModelOption,
  ChatProviderModelsDto,
} from "@holt/shared";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { PHONE, useBackCloses } from "../phone.js";
import { CheckIcon, ChevronDownIcon } from "./icons.js";

const EFFORT_LABELS: Readonly<Record<ChatEffort, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

export function formatEffortLabel(effort: ChatEffort | null | undefined): string {
  return effort === null || effort === undefined ? "Default effort" : EFFORT_LABELS[effort];
}

/** The catalog entry an id names: the entry itself, or the one that resolves to it. */
function findModel(models: readonly ChatModelOption[], id: string): ChatModelOption | undefined {
  return (
    models.find((m) => m.id === id) ??
    // `default` resolves to the same model as an alias: name the alias.
    models.find((m) => m.resolved_model === id && m.id !== "default") ??
    models.find((m) => m.resolved_model === id)
  );
}

/** What to call a model: `claude-opus-5-5` and `default` become `Opus 5.5`. */
export function formatModelLabel(
  modelId: string | undefined,
  providers: readonly ChatProviderModelsDto[],
  providerName?: string,
): string | undefined {
  if (modelId === undefined || modelId === "") return undefined;
  const groups = providers.filter((p) => providerName === undefined || p.provider === providerName);
  for (const group of groups) {
    const match = findModel(group.models, modelId);
    if (match === undefined) continue;
    if (match.id !== "default" || match.resolved_model === undefined) return match.display_name;
    const named = findModel(group.models, match.resolved_model);
    if (named !== undefined && named.id !== "default") return named.display_name;
    // Codex's own default may be a model it does not list: its id still says which.
    return group.provider === "claude" ? "Default model" : match.resolved_model;
  }
  return modelId;
}

/** The space between a list and its button, and between a list and the window's edge. */
const GAP = 8;

/**
 * Puts an open list wholly inside the window: on the asked side of its button if it fits there,
 * else on the side with more room, no taller than that room. A phone's sheet is left to the CSS.
 */
function place(popover: HTMLElement, trigger: HTMLElement, placement: "up" | "down"): void {
  const scrolled = popover.scrollTop;
  popover.removeAttribute("style");
  if (typeof window.matchMedia === "function" && window.matchMedia(PHONE).matches) return;
  const { clientWidth, clientHeight } = document.documentElement;
  const button = trigger.getBoundingClientRect();
  const own = popover.getBoundingClientRect();
  // What the offsets are measured from: the control, or the composer's bar where it is static.
  const base = (popover.offsetParent ?? popover.parentElement!).getBoundingClientRect();
  const above = button.top - 2 * GAP;
  const below = clientHeight - button.bottom - 2 * GAP;
  const [preferred, other] = placement === "up" ? [above, below] : [below, above];
  const flip = own.height > preferred && other > preferred;
  const up = (placement === "up") !== flip;
  const left = Math.max(GAP, Math.min(own.left, clientWidth - own.width - GAP));
  Object.assign(popover.style, {
    top: up ? "auto" : `${button.bottom + GAP - base.top}px`,
    bottom: up ? `${base.bottom - button.top + GAP}px` : "auto",
    left: `${left - base.left}px`,
    maxHeight: `${Math.max(0, Math.min(own.height, up ? above : below))}px`,
  });
  popover.scrollTop = scrolled;
}

/** A button and the list it opens. Arrow keys move in the list, Escape closes it. */
export function Menu({
  label,
  listLabel,
  text,
  icon,
  open,
  onOpen,
  disabled,
  placement,
  children,
}: {
  label: string;
  listLabel: string;
  text: string;
  icon?: ReactNode;
  open: boolean;
  onOpen: (open: boolean) => void;
  disabled: boolean;
  placement: "up" | "down";
  children: ReactNode;
}) {
  const id = useId();
  const control = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  const popover = useRef<HTMLDivElement | null>(null);
  const latest = useRef(onOpen);
  latest.current = onOpen;
  useBackCloses(open, () => onOpen(false));

  // Before the focus below, which would scroll the window to a list outside it. After each
  // render, since the list may have grown.
  useLayoutEffect(() => {
    if (!open) return;
    const fit = () => place(popover.current!, trigger.current!, placement);
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  });

  useEffect(() => {
    if (!open) return;
    const chosen = panel.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    (chosen ?? panel.current?.querySelector<HTMLElement>('[role="option"]:enabled'))?.focus();
    const onPointerDown = (event: MouseEvent) => {
      if (!control.current?.contains(event.target as Node)) latest.current(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      // The option that had the focus is gone with the list.
      if (document.activeElement === document.body) trigger.current?.focus();
    };
  }, [open]);

  const close = (): void => {
    onOpen(false);
    trigger.current?.focus();
  };

  const onKeyDown = (event: ReactKeyboardEvent): void => {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const options = [
      ...(panel.current?.querySelectorAll<HTMLElement>('[role="option"]:enabled') ?? []),
    ];
    const at = options.indexOf(document.activeElement as HTMLElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    options[(at + step + options.length) % options.length]?.focus();
  };

  return (
    <div className="model-picker-control" ref={control}>
      <button
        ref={trigger}
        type="button"
        className="model-picker-trigger"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={id}
        aria-label={`${label}: ${text}`}
        onClick={() => onOpen(!open)}
      >
        {icon}
        <span className="model-picker-trigger-text">{text}</span>
        <ChevronDownIcon />
      </button>
      {open ? (
        <>
          <div className="model-picker-backdrop" aria-hidden="true" onClick={close} />
          <div
            ref={popover}
            className="model-picker-popover"
            data-placement={placement}
            onKeyDown={onKeyDown}
          >
            <p className="model-picker-title">{listLabel}</p>
            <div
              ref={panel}
              id={id}
              className="model-picker-list"
              role="listbox"
              aria-label={listLabel}
            >
              {children}
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}

export function Option({
  name,
  description,
  level,
  selected,
  disabled = false,
  unavailable = false,
  onPick,
}: {
  name: string;
  description?: string | undefined;
  /** The permission level it stands for, for its colour. */
  level?: string;
  selected: boolean;
  disabled?: boolean;
  /** Cannot be chosen, but can be reached, so that its description says why. */
  unavailable?: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      aria-disabled={unavailable || undefined}
      className="model-picker-option"
      data-level={level}
      disabled={disabled}
      onClick={unavailable ? undefined : onPick}
    >
      <span className="model-picker-option-main">
        <span className="model-picker-option-name">{name}</span>
        {description === undefined ? null : (
          <span className="model-picker-option-desc">{description}</span>
        )}
      </span>
      <span className="model-picker-check">{selected ? <CheckIcon /> : null}</span>
    </button>
  );
}

export interface ModelPickerProps {
  providers: readonly ChatProviderModelsDto[];
  /** What runs, or what waits to run: what the controls show as chosen. */
  choice: ChatModelChoice;
  disabled?: boolean;
  /** Where the lists open on a wide screen: "up" from a composer at the bottom. */
  placement?: "up" | "down";
  onSelect: (choice: ChatModelChoice) => void;
}

export function ModelPicker({
  providers,
  choice,
  disabled = false,
  placement = "up",
  onSelect,
}: ModelPickerProps) {
  const [open, setOpen] = useState<"model" | "effort" | null>(null);
  const [showMore, setShowMore] = useState(false);

  const group = providers.find((p) => p.provider === choice.provider);
  if (group === undefined) return null;
  const model = findModel(group.models, choice.model);
  const efforts = model?.supported_efforts ?? [];
  const effort = choice.effort ?? null;

  const pickModel = (provider: string, next: ChatModelOption) => {
    setOpen(null);
    onSelect({
      provider,
      model: next.id,
      effort: effort !== null && next.supported_efforts.includes(effort) ? effort : null,
    });
  };
  const pickEffort = (next: ChatEffort | null) => {
    setOpen(null);
    onSelect({ provider: choice.provider, model: choice.model, effort: next });
  };

  return (
    <div className="model-picker">
      <Menu
        label="Choose model"
        listLabel="Model"
        text={formatModelLabel(choice.model, providers, choice.provider) ?? choice.model}
        open={open === "model"}
        onOpen={(next) => setOpen(next ? "model" : null)}
        disabled={disabled}
        placement={placement}
      >
        {providers.map((p) => {
          const extra = p.models.filter((m) => m.overflow === true);
          // The chosen model is listed even while the older ones are folded away.
          const shown = p.models.filter(
            (m) => m.overflow !== true || showMore || (p === group && m === model),
          );
          return (
            <div key={p.provider} className="model-picker-group" role="group" aria-label={p.label}>
              <div className="model-picker-group-label" aria-hidden="true">
                {p.label}
              </div>
              {p.unavailable === undefined ? null : (
                <p className="model-picker-unavailable">{p.unavailable}</p>
              )}
              {shown.map((m) => (
                <Option
                  key={m.id}
                  name={m.display_name}
                  description={m.description}
                  selected={p === group && m === model}
                  disabled={p.unavailable !== undefined}
                  onPick={() => pickModel(p.provider, m)}
                />
              ))}
              {extra.length === 0 || p.unavailable !== undefined ? null : (
                <button
                  type="button"
                  className="model-picker-more"
                  aria-expanded={showMore}
                  onClick={() => setShowMore((value) => !value)}
                >
                  {showMore ? "Fewer models" : "More models"}
                </button>
              )}
            </div>
          );
        })}
      </Menu>
      {efforts.length === 0 ? null : (
        <Menu
          label="Choose effort level"
          listLabel="Effort"
          text={formatEffortLabel(effort)}
          open={open === "effort"}
          onOpen={(next) => setOpen(next ? "effort" : null)}
          disabled={disabled}
          placement={placement}
        >
          <Option name="Default" selected={effort === null} onPick={() => pickEffort(null)} />
          {efforts.map((level) => (
            <Option
              key={level}
              name={EFFORT_LABELS[level]}
              selected={effort === level}
              onPick={() => pickEffort(level)}
            />
          ))}
        </Menu>
      )}
    </div>
  );
}
