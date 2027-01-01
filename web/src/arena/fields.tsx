/** The fields Arena's forms are made of, and which one keeps a form from being saved. */
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { ErrorText, Fold } from "./common.js";

export interface Problem {
  field: string;
  text: string;
}

/** The field that is wrong takes the focus, out of a closed part of the form too. */
export function useProblem() {
  const [problem, setProblem] = useState<Problem>();
  const form = useRef<HTMLFormElement | null>(null);
  useEffect(() => {
    const field = form.current?.querySelector<HTMLElement>("[aria-invalid=true]");
    const fold = field?.closest("details");
    if (fold) fold.open = true;
    field?.focus();
  }, [problem]);
  return { form, problem, setProblem };
}

/** A line of text or, with `rows`, a box of it. `name` is what a problem calls it. */
export function TextField({
  label,
  note,
  value,
  onChange,
  name,
  problem,
  isCode = false,
  ...rest
}: Pick<ComponentProps<"textarea">, "rows" | "placeholder" | "maxLength"> & {
  label: string;
  note?: string;
  value: string;
  onChange: (value: string) => void;
  name?: string;
  problem?: Problem | undefined;
  /** Not prose, such as a path. */
  isCode?: boolean;
}) {
  const wrong = name !== undefined && problem?.field === name ? problem.text : "";
  const props = {
    ...rest,
    value,
    onChange: (event: { target: { value: string } }) => onChange(event.target.value),
    ...(isCode ? { className: "arena-code", spellCheck: false, autoCapitalize: "off" } : {}),
    ...(wrong === "" ? {} : { "aria-invalid": true, "aria-describedby": "arena-problem" }),
  };
  return (
    <div className="arena-input">
      <label className="arena-field">
        <span>{label}</span>
        {rest.rows === undefined ? <input type="text" {...props} /> : <textarea {...props} />}
        {note === undefined ? null : <span className="arena-note">{note}</span>}
      </label>
      <ErrorText id="arena-problem">{wrong}</ErrorText>
    </div>
  );
}

export function SelectField({
  label,
  isLabelHidden = false,
  value,
  onChange,
  children,
}: {
  label: string;
  /** Said to a screen reader only, where the page around the field shows what it is. */
  isLabelHidden?: boolean;
  value: string | number;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  return (
    <label className="arena-field">
      <span className={isLabelHidden ? "visually-hidden" : undefined}>{label}</span>
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        {children}
      </select>
    </label>
  );
}

export const replaceAt = <T,>(items: readonly T[], index: number, change: Partial<T>): T[] =>
  items.map((item, at) => (at === index ? { ...item, ...change } : item));
export const without = <T,>(items: readonly T[], index: number): T[] =>
  items.filter((_, at) => at !== index);

export interface FileDraft {
  path: string;
  content: string;
}

/** The first file with something in it and no path, which would be lost. */
export const namelessFile = (files: readonly FileDraft[]): number =>
  files.findIndex(({ path, content }) => path.trim() === "" && content.trim() !== "");

/** Files folded away under `label`. A problem calls each by `name` and its place. */
export function FileList({
  label,
  note,
  placeholder,
  files,
  onChange,
  name,
  problem,
}: {
  label: string;
  note?: string;
  placeholder: string;
  files: readonly FileDraft[];
  onChange: (files: FileDraft[]) => void;
  name: string;
  problem: Problem | undefined;
}) {
  return (
    <Fold label={counted(label, files)}>
      <div className="arena-file">
        {note === undefined ? null : <p className="arena-note">{note}</p>}
        {files.map((file, index) => (
          <div key={index} className="arena-file">
            <TextField
              label="File path"
              isCode
              placeholder={placeholder}
              value={file.path}
              onChange={(path) => onChange(replaceAt(files, index, { path }))}
              name={`${name}-${index}`}
              problem={problem}
            />
            <TextField
              label="Content"
              isCode
              rows={5}
              value={file.content}
              onChange={(content) => onChange(replaceAt(files, index, { content }))}
            />
            <button
              type="button"
              className="btn-secondary"
              onClick={() => onChange(without(files, index))}
            >
              Remove file
            </button>
          </div>
        ))}
        <button
          type="button"
          className="btn-secondary"
          disabled={files.length >= 16}
          onClick={() => onChange([...files, { path: "", content: "" }])}
        >
          Add file
        </button>
      </div>
    </Fold>
  );
}

/** "Files (2)", or "Files" without any. */
export const counted = (label: string, items: readonly unknown[]): string =>
  items.length === 0 ? label : `${label} (${items.length})`;
