/** The keys of the extra row under the terminal (a phone keyboard has none of them). */
export type ExtraKeyId =
  | "esc"
  | "tab"
  | "ctrl-c"
  | "up"
  | "down"
  | "left"
  | "right"
  | "home"
  | "end"
  | "pageup"
  | "pagedown"
  | "pipe"
  | "tilde"
  | "slash"
  | "dash";

export type Modifier = "ctrl" | "alt";

export interface ModifierState {
  ctrl: boolean;
  alt: boolean;
}

export const NO_MODIFIERS: Readonly<ModifierState> = { ctrl: false, alt: false };

export interface ExtraKeyDef {
  id: ExtraKeyId;
  label: string;
  /** What a screen reader says. */
  name: string;
}

export const EXTRA_KEYS: readonly ExtraKeyDef[] = [
  { id: "esc", label: "Esc", name: "Escape" },
  { id: "tab", label: "Tab", name: "Tab" },
  { id: "ctrl-c", label: "^C", name: "Control C" },
  { id: "up", label: "↑", name: "Arrow up" },
  { id: "down", label: "↓", name: "Arrow down" },
  { id: "left", label: "←", name: "Arrow left" },
  { id: "right", label: "→", name: "Arrow right" },
  { id: "home", label: "Home", name: "Home" },
  { id: "end", label: "End", name: "End" },
  { id: "pageup", label: "PgUp", name: "Page up" },
  { id: "pagedown", label: "PgDn", name: "Page down" },
  { id: "pipe", label: "|", name: "Pipe" },
  { id: "tilde", label: "~", name: "Tilde" },
  { id: "slash", label: "/", name: "Slash" },
  { id: "dash", label: "-", name: "Dash" },
];

const LITERAL: Partial<Record<ExtraKeyId, string>> = {
  esc: "\u001b",
  tab: "\t",
  pipe: "|",
  tilde: "~",
  slash: "/",
  dash: "-",
};

/** Final byte of the cursor keys, `CSI 1 ; <modifier> <final>` when a modifier is held. */
const CURSOR_FINAL: Partial<Record<ExtraKeyId, string>> = {
  up: "A",
  down: "B",
  right: "C",
  left: "D",
  home: "H",
  end: "F",
};

const PAGE_PARAM: Partial<Record<ExtraKeyId, string>> = { pageup: "5", pagedown: "6" };

/** xterm's modifier parameter: 1 plus 2 for Alt and 4 for Ctrl. */
function modifierParam(mods: ModifierState): number {
  return 1 + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0);
}

/**
 * The exact bytes a key of the extra row sends. `applicationCursor` is the
 * terminal's DECCKM mode: programs such as `less` and vim switch it on, and
 * then the cursor keys are `ESC O A`, not `ESC [ A`.
 */
export function keySequence(
  key: ExtraKeyId,
  mods: ModifierState = NO_MODIFIERS,
  applicationCursor = false,
): string {
  if (key === "ctrl-c") {
    return "\u0003";
  }
  const literal = LITERAL[key];
  if (literal !== undefined) {
    if (mods.ctrl && literal.length === 1 && literal !== "\u001b" && literal !== "\t") {
      return applyModifiers(literal, mods);
    }
    return mods.alt ? `\u001b${literal}` : literal;
  }
  const final = CURSOR_FINAL[key];
  if (final !== undefined) {
    if (mods.ctrl || mods.alt) {
      return `\u001b[1;${String(modifierParam(mods))}${final}`;
    }
    return `\u001b${applicationCursor ? "O" : "["}${final}`;
  }
  const page = PAGE_PARAM[key];
  if (page !== undefined) {
    return mods.ctrl || mods.alt
      ? `\u001b[${page};${String(modifierParam(mods))}~`
      : `\u001b[${page}~`;
  }
  return "";
}

/**
 * Applies the sticky Ctrl and Alt to what the keyboard typed. Ctrl turns one
 * letter (or `@ [ \ ] ^ _` or Space) into its control byte, so Ctrl then `c`
 * is `0x03`. Alt puts an ESC in front. Longer input (a paste) is left alone.
 */
export function applyModifiers(data: string, mods: ModifierState): string {
  if (!mods.ctrl && !mods.alt) {
    return data;
  }
  if ([...data].length !== 1) {
    return data;
  }
  let out = data;
  if (mods.ctrl) {
    const code = data.toUpperCase().charCodeAt(0);
    if (data === " ") {
      out = "\u0000";
    } else if (code >= 0x40 && code <= 0x5f) {
      out = String.fromCharCode(code - 0x40);
    } else if (data === "?") {
      out = "\u007f";
    }
  }
  return mods.alt ? `\u001b${out}` : out;
}
