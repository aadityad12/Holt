/**
 * One open file: the text the owner sees, and the version of it on the disk that both the owner
 * and the agent write. What the owner types is saved shortly after. What the agent wrote is
 * merged into it, unless both changed the same lines: then the owner says which one stays.
 */
import type { FileContent, SaveFileResponse } from "@holt/shared";
import { merge } from "./merge.js";

export type BufferState =
  | { kind: "loading" }
  | { kind: "ready" }
  /** Something keeps it from being shown. */
  | { kind: "unavailable"; reason: "missing" | "binary" | "too_large" | "not_file" }
  | { kind: "failed"; message: string };

export type SaveState =
  | "saved"
  | "waiting"
  | "saving"
  /** Tried and not done; it is tried again with the next change, and by hand. */
  | "failed"
  /** The owner and the agent changed the same lines. */
  | "conflict";

export interface BufferIo {
  read: () => Promise<FileContent>;
  save: (version: string, text: string) => Promise<SaveFileResponse>;
  messageOf: (error: unknown) => string;
}

export const SAVE_AFTER_MS = 700;

export class FileBuffer {
  state: BufferState = { kind: "loading" };
  saveState: SaveState = "saved";
  saveError = "";
  readOnly: string | null = null;
  /** Changes when the text was changed by somebody else than the owner. */
  remoteChanges = 0;
  /** The text as the owner sees it, with `\n` for every line break. */
  text = "";
  private base = { version: "", text: "" };
  private lineBreak = "\n";
  private theirs: { version: string; text: string } | null = null;
  /** Changes with every save, so that an answer read before it is not taken for a newer one. */
  private epoch = 0;
  private reading: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly io: BufferIo) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private tell(): void {
    for (const listener of [...this.listeners]) listener();
  }

  /** Whether something the owner wrote is not on the disk. */
  get dirty(): boolean {
    return this.state.kind === "ready" && this.text !== this.base.text;
  }

  /** The owner changed the text. */
  edit(text: string): void {
    if (text === this.text || this.readOnly !== null) return;
    this.text = text;
    if (this.saveState !== "conflict") this.schedule();
    this.tell();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (this.saveState === "saving") return;
    if (!this.dirty) {
      this.saveState = "saved";
      return;
    }
    this.saveState = "waiting";
    this.timer = setTimeout(() => void this.save(), SAVE_AFTER_MS);
  }

  /** Saves now what waits to be saved. */
  async save(): Promise<void> {
    clearTimeout(this.timer);
    if (!this.dirty || this.saveState === "saving" || this.saveState === "conflict") return;
    const sent = this.text;
    this.saveState = "saving";
    this.saveError = "";
    this.epoch += 1;
    this.tell();
    let answer: SaveFileResponse;
    try {
      answer = await this.io.save(this.base.version, sent.replaceAll("\n", this.lineBreak));
    } catch (error) {
      this.epoch += 1;
      this.saveState = "failed";
      this.saveError = this.io.messageOf(error);
      this.tell();
      return;
    }
    this.epoch += 1;
    if (answer.state === "saved") {
      this.base = { version: answer.version, text: sent };
      this.saveState = "saved";
      this.schedule();
      this.tell();
      return;
    }
    if (answer.state === "conflict") {
      this.saveState = "waiting";
      const before = this.base.version;
      await this.refresh();
      if (this.saveState === "waiting") {
        // Nothing newer was found, so trying again at once would only go round in a circle.
        if (this.base.version === before) {
          this.saveState = "failed";
          this.saveError = "The file changed while it was saved.";
        } else this.schedule();
      }
      this.tell();
      return;
    }
    this.saveState = "failed";
    this.saveError =
      answer.state === "missing" ? "The file was deleted." : "The file cannot be saved here.";
    this.tell();
  }

  /** Reads the file again and takes in what changed. */
  refresh(): Promise<void> {
    this.reading ??= this.read().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  private async read(): Promise<void> {
    const { epoch } = this;
    let found: FileContent;
    try {
      found = await this.io.read();
    } catch (error) {
      // What is open stays open: the next reading may work.
      if (this.state.kind !== "ready") {
        this.state = { kind: "failed", message: this.io.messageOf(error) };
        this.tell();
      }
      return;
    }
    if (epoch !== this.epoch) return;
    if (found.state !== "ok") {
      // Text that is not saved anywhere else is not taken away.
      if (this.dirty) return;
      this.state = { kind: "unavailable", reason: found.state };
      this.tell();
      return;
    }
    if (this.state.kind === "ready" && found.version === (this.theirs ?? this.base).version) return;
    this.take(found);
    this.tell();
  }

  private take(found: Extract<FileContent, { state: "ok" }>): void {
    const text = found.text.replaceAll("\r\n", "\n");
    const breaks = found.text.split("\r\n").length - 1;
    const mixed = text.includes("\r") || (breaks > 0 && breaks !== text.split("\n").length - 1);
    this.lineBreak = breaks > 0 ? "\r\n" : "\n";
    this.readOnly =
      found.read_only ??
      (mixed ? "Its lines end in two different ways, which the editor would change." : null);
    const theirs = { version: found.version, text };
    if (this.state.kind !== "ready") {
      this.state = { kind: "ready" };
      this.base = theirs;
      this.text = text;
      this.saveState = "saved";
      return;
    }
    const merged = this.readOnly === null ? merge(this.base.text, this.text, text) : text;
    if (merged === null) {
      clearTimeout(this.timer);
      this.theirs = theirs;
      this.saveState = "conflict";
      return;
    }
    this.settle(theirs, merged);
  }

  private settle(base: { version: string; text: string }, text: string): void {
    this.base = base;
    this.theirs = null;
    if (text !== this.text) {
      this.text = text;
      this.remoteChanges += 1;
    }
    if (this.saveState !== "saving") {
      this.saveState = "saved";
      this.schedule();
    }
  }

  /** Ends a conflict: with the owner's text, or with what is on the disk. */
  resolve(keep: "mine" | "theirs"): void {
    const { theirs } = this;
    if (theirs === null) return;
    this.settle(theirs, keep === "mine" ? this.text : theirs.text);
    if (keep === "mine") void this.save();
    this.tell();
  }
}
