/** The files of the clone: folders that open, a filter, and what has changed. */
import type { ChangeFile } from "@holt/shared";
import { useEffect, useMemo, useState } from "react";
import { ChevronRightIcon } from "../components/icons.js";

const FOUND_SHOWN = 200;

interface Folder {
  folders: Map<string, Folder>;
  files: string[];
}

function treeOf(paths: readonly string[]): Folder {
  const root: Folder = { folders: new Map(), files: [] };
  for (const path of paths) {
    const parts = path.split("/");
    let at = root;
    for (const part of parts.slice(0, -1)) {
      let next = at.folders.get(part);
      if (next === undefined) {
        next = { folders: new Map(), files: [] };
        at.folders.set(part, next);
      }
      at = next;
    }
    at.files.push(path);
  }
  return root;
}

/** Every folder above a file. */
export function foldersOf(path: string): string[] {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_part, index) => parts.slice(0, index + 1).join("/"));
}

/** The paths that hold all that was typed, those whose file name does first. */
export function findFiles(paths: readonly string[], text: string): string[] {
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const found = paths.filter((path) => words.every((word) => path.toLowerCase().includes(word)));
  const named = found.filter((path) => words.every((word) => nameOf(path).includes(word)));
  return [...named, ...found.filter((path) => !named.includes(path))];
}

const MARKS: Partial<Record<ChangeFile["status"], string>> = { A: "A", M: "M", R: "R", T: "M" };
const MARK_NAMES: Record<string, string> = { A: "added", M: "changed", R: "renamed" };

function FileButton({
  path,
  whole,
  active,
  mark,
  depth,
  onOpen,
}: {
  path: string;
  /** Shows the folder too. */
  whole: boolean;
  active: boolean;
  mark: string | undefined;
  depth: number;
  onOpen: (path: string) => void;
}) {
  const cut = path.lastIndexOf("/") + 1;
  return (
    <button
      type="button"
      className="tree-row"
      style={{ paddingInlineStart: `${depth * 0.75 + 1.5}rem` }}
      aria-current={active}
      data-mark={mark}
      title={path}
      onClick={() => onOpen(path)}
    >
      <span className="tree-name">
        {path.slice(cut)}
        {whole && cut > 0 ? <span className="tree-folder">{path.slice(0, cut - 1)}</span> : null}
      </span>
      {mark === undefined ? null : (
        <span className="tree-mark">
          <span aria-hidden="true">{mark}</span>
          <span className="visually-hidden"> {MARK_NAMES[mark]}</span>
        </span>
      )}
    </button>
  );
}

export function FileTree({
  paths,
  cut,
  changes,
  active,
  onOpen,
}: {
  paths: readonly string[];
  cut: boolean;
  changes: readonly Pick<ChangeFile, "path" | "status">[];
  active: string | null;
  onOpen: (path: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const tree = useMemo(() => treeOf(paths), [paths]);
  const marks = useMemo(
    () => new Map(changes.map(({ path, status }) => [path, MARKS[status]])),
    [changes],
  );
  const changedFolders = useMemo(
    () => new Set(changes.flatMap(({ path }) => foldersOf(path))),
    [changes],
  );
  useEffect(() => {
    if (active === null) return;
    setOpen((current) => new Set([...current, ...foldersOf(active)]));
  }, [active]);
  const found = useMemo(
    () => (query.trim() === "" ? null : findFiles(paths, query)),
    [paths, query],
  );

  const file = (path: string, depth: number, whole = false) => (
    <li key={path}>
      <FileButton
        path={path}
        whole={whole}
        depth={depth}
        active={path === active}
        mark={marks.get(path)}
        onOpen={onOpen}
      />
    </li>
  );
  const folder = ({ folders, files }: Folder, above: string, depth: number) => (
    <ul>
      {[...folders]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, inside]) => {
          const path = above === "" ? name : `${above}/${name}`;
          const shown = open.has(path);
          return (
            <li key={path}>
              <button
                type="button"
                className="tree-row"
                style={{ paddingInlineStart: `${depth * 0.75 + 0.5}rem` }}
                aria-expanded={shown}
                data-mark={changedFolders.has(path) ? "in" : undefined}
                onClick={() =>
                  setOpen((current) => {
                    const next = new Set(current);
                    if (!next.delete(path)) next.add(path);
                    return next;
                  })
                }
              >
                <ChevronRightIcon />
                <span className="tree-name">{name}</span>
              </button>
              {shown ? folder(inside, path, depth + 1) : null}
            </li>
          );
        })}
      {[...files].sort((a, b) => a.localeCompare(b)).map((path) => file(path, depth))}
    </ul>
  );
  return (
    <nav className="file-tree" aria-label="Files">
      <input
        type="search"
        aria-label="Find a file"
        placeholder="Find a file"
        spellCheck={false}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          const [first] = found ?? [];
          if (event.key === "Enter" && first !== undefined) onOpen(first);
        }}
      />
      <div className="file-tree-rows">
        {found === null ? (
          folder(tree, "", 0)
        ) : found.length === 0 ? (
          <p className="bench-note">No file matches.</p>
        ) : (
          <ul>{found.slice(0, FOUND_SHOWN).map((path) => file(path, -1, true))}</ul>
        )}
        {cut ? <p className="bench-note">There are more files than are listed.</p> : null}
      </div>
    </nav>
  );
}
