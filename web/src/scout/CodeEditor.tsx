/** The editor of one open file. What the agent writes appears in it while the owner types. */
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyField,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import {
  Compartment,
  EditorState,
  StateEffect,
  StateField,
  Transaction,
  type Extension,
} from "@codemirror/state";
import {
  Decoration,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  type DecorationSet,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useEffect, useRef } from "react";
import type { FileBuffer } from "./file-buffer.js";
import { loadLanguage } from "./languages.js";
import { edits } from "./merge.js";

/** How long the lines that the agent just wrote stay marked. */
const MARK_MS = 2600;

const colours = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.operatorKeyword], color: "var(--code-keyword)" },
  { tag: [tags.string, tags.regexp, tags.special(tags.string)], color: "var(--code-string)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--code-number)" },
  { tag: [tags.typeName, tags.className, tags.namespace], color: "var(--code-type)" },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.definition(tags.function(tags.variableName)),
      tags.macroName,
      tags.tagName,
    ],
    color: "var(--code-name)",
  },
  { tag: [tags.comment, tags.meta], color: "var(--muted)", fontStyle: "italic" },
  { tag: tags.heading, fontWeight: "700" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: [tags.link, tags.url], color: "var(--accent)" },
  { tag: tags.invalid, color: "var(--red)" },
]);

const look = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--surface)", color: "var(--ink)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)", lineHeight: "1.6" },
  ".cm-content": { padding: "0.5rem 0", caretColor: "var(--ink)" },
  ".cm-cursor": { borderLeftColor: "var(--ink)" },
  ".cm-gutters": { backgroundColor: "var(--surface)", color: "var(--muted)", border: "0" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 0.5rem 0 1rem" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--surface-alt) 45%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--ink)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground":
    { backgroundColor: "var(--accent-bg)" },
  ".cm-selectionMatch": { backgroundColor: "var(--amber-bg)" },
  ".cm-searchMatch": { backgroundColor: "var(--amber-bg)" },
  ".cm-panels": {
    backgroundColor: "var(--bg)",
    color: "var(--ink)",
    borderColor: "var(--line)",
    fontFamily: "var(--font)",
  },
  ".cm-textfield": {
    backgroundColor: "var(--surface)",
    border: "1px solid var(--line-strong)",
    borderRadius: "var(--radius-s)",
    fontSize: "var(--text-xs)",
  },
  ".cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--surface)",
    border: "1px solid var(--line-strong)",
    borderRadius: "var(--radius-s)",
    fontSize: "var(--text-xs)",
  },
  ".cm-foldPlaceholder": {
    backgroundColor: "var(--surface-alt)",
    border: "0",
    color: "var(--muted)",
  },
});

const mark = StateEffect.define<readonly { from: number; to: number }[] | null>();
const line = Decoration.line({ class: "cm-agent-line" });
/** The lines that somebody else than the owner just changed. */
const marked = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(found, transaction) {
    let next = found.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (!effect.is(mark)) continue;
      if (effect.value === null) {
        next = Decoration.none;
        continue;
      }
      const { doc } = transaction.state;
      const starts = new Set<number>();
      for (const { from, to } of effect.value) {
        for (let at = doc.lineAt(from).number; at <= doc.lineAt(to).number; at += 1) {
          starts.add(doc.line(at).from);
        }
      }
      next = Decoration.set([...starts].sort((a, b) => a - b).map((start) => line.range(start)));
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** What a closed tab's editor leaves for when it is opened again: undo, selection, place. */
export interface KeptView {
  state: unknown;
  top: number;
}

export interface Selected {
  from: number;
  to: number;
  text: string;
}

function indentOf(text: string): string {
  if (/^\t/m.test(text)) return "\t";
  const widths = [...text.slice(0, 20_000).matchAll(/^( {2,8})\S/gm)].map(([, gap]) => gap!.length);
  return " ".repeat(widths.some((width) => width === 2) ? 2 : 4);
}

export function CodeEditor({
  path,
  buffer,
  kept,
  goTo,
  onSelect,
}: {
  path: string;
  buffer: Pick<FileBuffer, "text" | "edit" | "save" | "subscribe" | "readOnly" | "remoteChanges">;
  kept: Map<string, KeptView>;
  /** The line to show. */
  goTo: { line: number | null } | null;
  onSelect: (selected: Selected | null) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const select = useRef(onSelect);
  select.current = onSelect;
  useEffect(() => {
    if (box.current === null) return undefined;
    const language = new Compartment();
    const editable = new Compartment();
    const locked = (): Extension => [
      EditorState.readOnly.of(buffer.readOnly !== null),
      EditorView.contentAttributes.of({ "aria-readonly": String(buffer.readOnly !== null) }),
    ];
    let clearMark: ReturnType<typeof setTimeout> | undefined;
    // Its listeners belong to this editor, so a state that was kept gives only what it held.
    const extensions: Extension = [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter(),
      drawSelection(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      indentUnit.of(indentOf(buffer.text)),
      syntaxHighlighting(colours),
      bracketMatching(),
      closeBrackets(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      marked,
      look,
      language.of([]),
      editable.of(locked()),
      EditorView.contentAttributes.of({ "aria-label": path }),
      keymap.of([
        {
          key: "Mod-s",
          preventDefault: true,
          run: () => {
            void buffer.save();
            return true;
          },
        },
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        indentWithTab,
      ]),
      EditorView.updateListener.of((update) => {
        if (
          update.docChanged &&
          update.transactions.some(
            (one) => one.docChanged && one.annotation(Transaction.remote) !== true,
          )
        ) {
          buffer.edit(update.state.doc.toString());
        }
        if (update.selectionSet || update.docChanged) {
          const { main } = update.state.selection;
          select.current(
            main.empty
              ? null
              : {
                  from: update.state.doc.lineAt(main.from).number,
                  to: update.state.doc.lineAt(main.to).number,
                  text: update.state.sliceDoc(main.from, main.to),
                },
          );
        }
      }),
    ];
    const before = kept.get(path);
    const view = new EditorView({
      parent: box.current,
      state:
        before === undefined
          ? EditorState.create({ doc: buffer.text, extensions })
          : EditorState.fromJSON(before.state, { extensions }, { history: historyField }),
    });
    editor.current = view;
    const { scrollDOM } = view;
    if (before !== undefined) requestAnimationFrame(() => (scrollDOM.scrollTop = before.top));
    // Followed here: once it is off the page, its scroller says 0.
    let top = before?.top ?? 0;
    const onScroll = () => (top = scrollDOM.scrollTop);
    scrollDOM.addEventListener("scroll", onScroll);
    // A window that gets lower must not hide the line one types in.
    let height = scrollDOM.clientHeight;
    const follow = () => {
      const last = height;
      height = scrollDOM.clientHeight;
      if (height >= last || !view.hasFocus) return;
      const { bottom } = view.lineBlockAt(view.state.selection.main.head);
      const end = bottom + view.documentPadding.top - scrollDOM.scrollTop;
      if (end <= last + 1 && end > height) scrollDOM.scrollTop += end - height;
    };
    const lower = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(follow);
    lower?.observe(scrollDOM);

    const take = (show: boolean) => {
      const changes = edits(view.state.doc.toString(), buffer.text);
      if (changes.length === 0) return;
      const set = view.state.changes(changes);
      const places: { from: number; to: number }[] = [];
      set.iterChangedRanges((_fromA, _toA, from, to) =>
        places.push({ from, to: Math.max(from, to - 1) }),
      );
      view.dispatch({
        changes: set,
        annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false)],
        ...(show ? { effects: mark.of(places) } : {}),
      });
      if (!show) return;
      clearTimeout(clearMark);
      clearMark = setTimeout(() => view.dispatch({ effects: mark.of(null) }), MARK_MS);
    };
    take(false);
    let seen = buffer.remoteChanges;
    let readOnly = buffer.readOnly;
    const stop = buffer.subscribe(() => {
      if (buffer.remoteChanges !== seen) {
        seen = buffer.remoteChanges;
        take(true);
      }
      if (buffer.readOnly !== readOnly) {
        readOnly = buffer.readOnly;
        view.dispatch({ effects: editable.reconfigure(locked()) });
      }
    });
    let here = true;
    void loadLanguage(path)?.then(
      (support) => {
        if (here) view.dispatch({ effects: language.reconfigure(support) });
      },
      // Without its colours the text can still be read and changed.
      () => undefined,
    );
    return () => {
      here = false;
      clearTimeout(clearMark);
      stop();
      lower?.disconnect();
      select.current(null);
      kept.set(path, {
        state: view.state.toJSON({ history: historyField }),
        top,
      });
      editor.current = null;
      view.destroy();
    };
  }, [path, buffer, kept]);
  useEffect(() => {
    const view = editor.current;
    if (view === null || goTo === null || goTo.line === null) return;
    const { from, to } = view.state.doc.line(Math.min(goTo.line, view.state.doc.lines));
    view.dispatch({
      selection: { anchor: from },
      effects: [EditorView.scrollIntoView(from, { y: "center" }), mark.of([{ from, to }])],
    });
    const clear = setTimeout(() => editor.current?.dispatch({ effects: mark.of(null) }), MARK_MS);
    return () => clearTimeout(clear);
  }, [goTo, path, buffer]);
  return <div ref={box} className="code-editor" />;
}
