import { applyModifiers, type ModifierState } from "./keys.js";

export interface StickyImeBridgeOptions {
  /** Element enclosing xterm's helper textarea so capture listeners run before xterm's. */
  container: HTMLElement;
  /** Returns xterm's helper textarea once `term.open` has created it. */
  getTextarea: () => HTMLTextAreaElement | undefined;
  /** Returns the currently latched sticky modifiers. */
  getModifiers: () => ModifierState;
  /** Releases latched sticky modifiers once consumed by input. */
  clearModifiers: () => void;
  /** Writes terminal input bytes to the PTY. */
  sendInput: (data: string) => void;
}

export interface StickyImeBridge {
  /**
   * Prepares the IME textarea right before latching a sticky modifier on:
   * commits any in-progress composition and clears leftover textarea text so
   * the next mobile keystroke starts cleanly on its own.
   */
  prepareForModifier(): void;
  dispose(): void;
}

function makeCompositionEndEvent(): Event {
  if (typeof CompositionEvent === "function") {
    return new CompositionEvent("compositionend", { data: "" });
  }
  return new Event("compositionend");
}

/**
 * Bridges Android/IME composition input with sticky Ctrl and Alt buttons.
 *
 * On Android Chrome with Gboard predictive text enabled, typing a letter such
 * as `c` opens an IME composition (`keydown` with keyCode 229,
 * `compositionstart`, `compositionupdate` with `"c"`, `input` with
 * `insertCompositionText`) and keeps it open without firing `compositionend`
 * while the suggestion strip is active. xterm.js displays that text in its
 * `.composition-view` overlay and does not fire `term.onData` until the
 * composition ends, leaving sticky Ctrl latched and never sending `0x03`.
 *
 * When a sticky modifier is latched, this bridge intercepts composition and
 * keyCode-229 IME input in the capture phase before xterm's textarea handlers:
 * - Single-character input is transformed with `applyModifiers`, sent
 *   immediately, clears the sticky latch, and resets the textarea value so the
 *   IME drops its active composition without blurring or hiding the keyboard.
 * - Multi-character input (pastes, swipe typing, suggestion chips) is never
 *   turned into control bytes; it clears the sticky latch so the modifier does
 *   not linger on the next key, and forwards the text verbatim.
 * - When no sticky modifier is latched, events pass untouched to xterm.js.
 */
export function createStickyImeBridge({
  container,
  getTextarea,
  getModifiers,
  clearModifiers,
  sendInput,
}: StickyImeBridgeOptions): StickyImeBridge {
  /** True while xterm owns an active composition (started with no sticky modifier). */
  let xtermComposing = false;
  /** Latest text of an xterm-owned composition, flushed if a modifier is latched mid-word. */
  let xtermCompositionData = "";
  /** True while this bridge intercepted `compositionstart` because a modifier was latched. */
  let intercepting = false;
  /** True once a single-character modified keypress was emitted for the current composition. */
  let consumed = false;
  /** True when the next `compositionend` must be hidden from xterm. */
  let suppressNextEnd = false;
  /** Latest text of a multi-character intercepted composition, forwarded verbatim on end. */
  let passthroughData = "";
  /** Textarea value captured before an intercepted composition so restoring it avoids DEL diffs. */
  let preCompositionValue = "";
  /** True after suppressing a keyCode-229 `keydown` so its matching non-composition `input` is handled. */
  let suppressedKeyDown229 = false;
  /** Textarea value captured before suppressing keyCode-229 `keydown`. */
  let preKeyDownValue = "";
  /** Guard so a synthetic `compositionend` dispatched to reset xterm passes through our listener. */
  let dispatchingSyntheticEnd = false;

  const isTargetTextarea = (target: EventTarget | null): target is HTMLTextAreaElement => {
    const textarea = getTextarea();
    return textarea !== undefined && target === textarea;
  };

  const hasModifiers = (): boolean => {
    const mods = getModifiers();
    return mods.ctrl || mods.alt;
  };

  const handleCompositionData = (data: string, textarea: HTMLTextAreaElement): void => {
    if (data === "") {
      return;
    }
    if (consumed) {
      // If an IME continues updating the same composition after textarea.value was cleared,
      // apply newly latched modifiers or treat fresh non-empty text as passthrough.
      if (hasModifiers() && [...data].length === 1) {
        const next = applyModifiers(data, getModifiers());
        clearModifiers();
        sendInput(next);
        textarea.value = preCompositionValue;
        return;
      }
      consumed = false;
      passthroughData = data;
      return;
    }
    const mods = getModifiers();
    if ((mods.ctrl || mods.alt) && [...data].length === 1) {
      const next = applyModifiers(data, mods);
      clearModifiers();
      sendInput(next);
      consumed = true;
      textarea.value = preCompositionValue;
      return;
    }
    // Multi-character composition (paste/swipe/prediction): never turn into control bytes;
    // release the sticky latch so it does not apply to a later key, and send verbatim on end.
    if (mods.ctrl || mods.alt) {
      clearModifiers();
    }
    passthroughData = data;
  };

  const onKeyDown = (event: Event): void => {
    if (!isTargetTextarea(event.target)) {
      return;
    }
    const keyEvent = event as KeyboardEvent;
    if (keyEvent.keyCode === 229 && (hasModifiers() || intercepting)) {
      suppressedKeyDown229 = true;
      preKeyDownValue = event.target.value;
      event.stopPropagation();
      return;
    }
    suppressedKeyDown229 = false;
    // Mirror xterm's CompositionHelper: a non-IME key (e.g. Enter) while a multi-char
    // intercepted composition is still open commits that text before the key runs.
    if (
      intercepting &&
      !consumed &&
      passthroughData.length > 0 &&
      keyEvent.keyCode !== 20 &&
      keyEvent.keyCode !== 16 &&
      keyEvent.keyCode !== 17 &&
      keyEvent.keyCode !== 18
    ) {
      const pending = passthroughData;
      passthroughData = "";
      consumed = true;
      event.target.value = preCompositionValue;
      sendInput(pending);
    }
  };

  const onKeyUp = (event: Event): void => {
    if (!isTargetTextarea(event.target)) {
      return;
    }
    suppressedKeyDown229 = false;
  };

  const onCompositionStart = (event: Event): void => {
    if (!isTargetTextarea(event.target)) {
      return;
    }
    suppressedKeyDown229 = false;
    if (hasModifiers()) {
      intercepting = true;
      consumed = false;
      suppressNextEnd = true;
      passthroughData = "";
      preCompositionValue = event.target.value;
      xtermComposing = false;
      xtermCompositionData = "";
      event.stopPropagation();
      return;
    }
    // A fresh unmodified composition supersedes any earlier unended intercepted one.
    intercepting = false;
    consumed = false;
    suppressNextEnd = false;
    passthroughData = "";
    xtermComposing = true;
    xtermCompositionData = "";
  };

  const onCompositionUpdate = (event: Event): void => {
    if (!isTargetTextarea(event.target)) {
      return;
    }
    const data = (event as CompositionEvent).data ?? "";
    if (intercepting) {
      event.stopPropagation();
      handleCompositionData(data, event.target);
      return;
    }
    if (xtermComposing) {
      xtermCompositionData = data;
    }
  };

  const onInput = (event: Event): void => {
    if (!isTargetTextarea(event.target)) {
      return;
    }
    const inputEvent = event as InputEvent;
    const isCompositionInput =
      inputEvent.inputType === "insertCompositionText" || inputEvent.isComposing;

    if (intercepting && isCompositionInput) {
      event.stopPropagation();
      if (consumed) {
        // Keep textarea restored if the browser mutated it between compositionupdate and input.
        event.target.value = preCompositionValue;
      } else if (typeof inputEvent.data === "string" && inputEvent.data.length > 0) {
        handleCompositionData(inputEvent.data, event.target);
      }
      return;
    }

    // Fallback for IMEs that fire insertCompositionText without a preceding compositionstart.
    if (
      !intercepting &&
      !xtermComposing &&
      inputEvent.inputType === "insertCompositionText" &&
      hasModifiers() &&
      typeof inputEvent.data === "string" &&
      inputEvent.data.length > 0
    ) {
      event.stopPropagation();
      const mods = getModifiers();
      const next = applyModifiers(inputEvent.data, mods);
      clearModifiers();
      sendInput(next);
      event.target.value = preKeyDownValue;
      suppressedKeyDown229 = false;
      return;
    }

    // Non-composition Android IME key (e.g. punctuation or suggestions-off Gboard) whose
    // keyCode-229 keydown was suppressed above.
    if (
      suppressedKeyDown229 &&
      inputEvent.inputType === "insertText" &&
      typeof inputEvent.data === "string" &&
      inputEvent.data.length > 0
    ) {
      suppressedKeyDown229 = false;
      event.stopPropagation();
      const mods = getModifiers();
      const next = applyModifiers(inputEvent.data, mods);
      if (mods.ctrl || mods.alt) {
        clearModifiers();
      }
      sendInput(next);
      event.target.value = preKeyDownValue;
    }
  };

  const onCompositionEnd = (event: Event): void => {
    if (!isTargetTextarea(event.target)) {
      return;
    }
    if (dispatchingSyntheticEnd) {
      return;
    }
    if (intercepting || suppressNextEnd) {
      event.stopPropagation();
      if (intercepting && !consumed) {
        const finalData = (event as CompositionEvent).data || passthroughData;
        if (finalData.length > 0) {
          const mods = getModifiers();
          const next = applyModifiers(finalData, mods);
          if (mods.ctrl || mods.alt) {
            clearModifiers();
          }
          sendInput(next);
        }
        event.target.value = preCompositionValue;
      }
      intercepting = false;
      consumed = false;
      suppressNextEnd = false;
      passthroughData = "";
      return;
    }
    xtermComposing = false;
    xtermCompositionData = "";
  };

  const prepareForModifier = (): void => {
    const textarea = getTextarea();
    if (textarea === undefined) {
      return;
    }
    if (xtermComposing) {
      const pending = xtermCompositionData;
      xtermCompositionData = "";
      // Clearing textarea.value cancels Gboard's active composition without blurring or
      // dismissing the soft keyboard.
      textarea.value = "";
      if (xtermComposing) {
        // Chromium typically clears composition silently on `.value = ""` without firing
        // compositionend; close xterm's overlay with an empty textarea so xterm will not
        // double-send, and suppress any delayed browser compositionend.
        xtermComposing = false;
        suppressNextEnd = true;
        dispatchingSyntheticEnd = true;
        try {
          textarea.dispatchEvent(makeCompositionEndEvent());
        } finally {
          dispatchingSyntheticEnd = false;
        }
      }
      if (pending.length > 0) {
        sendInput(pending);
      }
      return;
    }
    // Clear leftover committed text so Gboard does not re-attach a new letter to the
    // previous word and emit a multi-character composition update.
    if (!intercepting && textarea.value !== "") {
      textarea.value = "";
    }
  };

  container.addEventListener("keydown", onKeyDown, true);
  container.addEventListener("keyup", onKeyUp, true);
  container.addEventListener("compositionstart", onCompositionStart, true);
  container.addEventListener("compositionupdate", onCompositionUpdate, true);
  container.addEventListener("input", onInput, true);
  container.addEventListener("compositionend", onCompositionEnd, true);

  return {
    prepareForModifier,
    dispose: () => {
      container.removeEventListener("keydown", onKeyDown, true);
      container.removeEventListener("keyup", onKeyUp, true);
      container.removeEventListener("compositionstart", onCompositionStart, true);
      container.removeEventListener("compositionupdate", onCompositionUpdate, true);
      container.removeEventListener("input", onInput, true);
      container.removeEventListener("compositionend", onCompositionEnd, true);
    },
  };
}
