/**
 * A reader of git config files that follows git's own parser (`config.c`), so
 * that a setting git would act on cannot be spelled in a way this misses. It
 * only reads text: nothing is run, expanded or included here.
 */

export interface ConfigEntry {
  /** Lower case, as git compares it. */
  section: string;
  /** As written in `[section "Sub"]`; lower case in the old `[section.sub]` form. */
  subsection: string | undefined;
  /** The variable name, lower case. */
  name: string;
  /** undefined for a name with no `=`, which git reads as true. */
  value: string | undefined;
  /**
   * Set when unquoted space inside the value was read as a single space. git
   * versions differ on such a run, so a value that names a file cannot be
   * trusted then.
   */
  respaced?: true;
}

export interface ParsedConfig {
  /** Every setting read before the first error, if any. */
  entries: ConfigEntry[];
  /** Why the rest could not be read. git refuses such a file too. */
  error: string | undefined;
}

/** What git's `isspace` accepts. */
const SPACE = new Set([" ", "\t", "\n", "\r"]);
const ALPHA = /^[A-Za-z]$/;
const KEY_CHAR = /^[A-Za-z0-9-]$/;

class ParseError extends Error {}

class Source {
  private position = 0;
  line = 1;
  eof = false;

  constructor(private readonly text: string) {
    // A UTF-8 byte order mark, read as three Latin-1 characters.
    if (text.startsWith("ï»¿")) {
      this.position = 3;
    }
  }

  /** The next character, with CRLF as LF. The end of the file is one last LF. */
  next(): string {
    const character = this.text[this.position];
    if (character === undefined) {
      this.eof = true;
      return "\n";
    }
    this.position += 1;
    if (character === "\r" && this.text[this.position] === "\n") {
      this.position += 1;
      this.line += 1;
      return "\n";
    }
    if (character === "\n") {
      this.line += 1;
    }
    return character;
  }
}

/** `[section]`, `[section.sub]` or `[section "Sub"]`, after the `[`. */
function readHeader(source: Source): { section: string; subsection: string | undefined } {
  let name = "";
  for (;;) {
    let character = source.next();
    if (source.eof) {
      throw new ParseError();
    }
    if (character === "]") {
      break;
    }
    if (SPACE.has(character)) {
      let subsection = "";
      do {
        if (character === "\n") {
          throw new ParseError();
        }
        character = source.next();
      } while (SPACE.has(character));
      if (character !== '"') {
        throw new ParseError();
      }
      for (;;) {
        character = source.next();
        if (character === "\n") {
          throw new ParseError();
        }
        if (character === '"') {
          break;
        }
        if (character === "\\") {
          character = source.next();
          if (character === "\n") {
            throw new ParseError();
          }
        }
        subsection += character;
      }
      if (source.next() !== "]") {
        throw new ParseError();
      }
      // `[a.b "c"]` names section `a`, subsection `b.c`.
      const dot = name.indexOf(".");
      return dot === -1
        ? { section: name, subsection }
        : { section: name.slice(0, dot), subsection: `${name.slice(dot + 1)}.${subsection}` };
    }
    if (!KEY_CHAR.test(character) && character !== ".") {
      throw new ParseError();
    }
    name += character.toLowerCase();
  }
  if (name === "") {
    throw new ParseError();
  }
  const dot = name.indexOf(".");
  return dot === -1
    ? { section: name, subsection: undefined }
    : { section: name.slice(0, dot), subsection: name.slice(dot + 1) };
}

/**
 * A value after its `=`: quotes, escapes, comments and continued lines. A run
 * of unquoted space inside it is read as one space, and leading and trailing
 * space is dropped.
 */
function readValue(source: Source): { value: string; respaced: boolean } {
  let value = "";
  let quoted = false;
  let comment = false;
  let respaced = false;
  /** Unquoted space seen since the last character of the value. */
  let run = "";
  for (;;) {
    let character = source.next();
    if (character === "\n") {
      if (quoted) {
        throw new ParseError();
      }
      return { value, respaced };
    }
    if (comment) {
      continue;
    }
    if (SPACE.has(character) && !quoted) {
      if (value !== "") {
        run += character;
      }
      continue;
    }
    if (!quoted && (character === ";" || character === "#")) {
      comment = true;
      continue;
    }
    if (run !== "") {
      respaced ||= run !== " ";
      value += " ";
      run = "";
    }
    if (character === "\\") {
      character = source.next();
      if (character === "\n") {
        continue;
      }
      if (character === "t") {
        value += "\t";
      } else if (character === "b") {
        value += "\b";
      } else if (character === "n") {
        value += "\n";
      } else if (character === "\\" || character === '"') {
        value += character;
      } else {
        throw new ParseError();
      }
      continue;
    }
    if (character === '"') {
      quoted = !quoted;
      continue;
    }
    value += character;
  }
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Throws on bytes that are not UTF-8, rather than replacing them. */
export function decodeUtf8(bytes: Uint8Array): string {
  return STRICT_UTF8.decode(bytes);
}

/** Bytes read as Latin-1, back to the UTF-8 text they are. */
function fromBytes(text: string): string {
  return Buffer.from(text, "latin1").toString("utf8");
}

export function parseGitConfig(bytes: Buffer): ParsedConfig {
  const entries: ConfigEntry[] = [];
  // git's strings end at a NUL byte, so what follows one would be read differently.
  if (bytes.includes(0)) {
    return { entries, error: "it holds a NUL byte" };
  }
  // A path with a byte replaced would name another file than the one git opens.
  try {
    decodeUtf8(bytes);
  } catch {
    return { entries, error: "it is not valid UTF-8" };
  }
  // One character per byte, as git's parser sees the file.
  const source = new Source(bytes.toString("latin1"));
  let section: string | undefined;
  let subsection: string | undefined;
  let comment = false;
  try {
    for (;;) {
      let character = source.next();
      if (character === "\n") {
        if (source.eof) {
          return { entries, error: undefined };
        }
        comment = false;
        continue;
      }
      if (comment || SPACE.has(character)) {
        continue;
      }
      if (character === "#" || character === ";") {
        comment = true;
        continue;
      }
      if (character === "[") {
        ({ section, subsection } = readHeader(source));
        continue;
      }
      if (!ALPHA.test(character)) {
        throw new ParseError();
      }
      let name = character.toLowerCase();
      for (;;) {
        character = source.next();
        if (source.eof || !KEY_CHAR.test(character)) {
          break;
        }
        name += character.toLowerCase();
      }
      while (character === " " || character === "\t") {
        character = source.next();
      }
      let value: string | undefined;
      let respaced = false;
      if (character !== "\n") {
        if (character !== "=") {
          throw new ParseError();
        }
        const read = readValue(source);
        value = fromBytes(read.value);
        respaced = read.respaced;
      }
      // A setting before the first section has no section; git ignores it.
      if (section !== undefined) {
        entries.push({
          section,
          subsection: subsection === undefined ? undefined : fromBytes(subsection),
          name,
          value,
          ...(respaced ? { respaced: true as const } : {}),
        });
      }
    }
  } catch (error) {
    if (!(error instanceof ParseError)) {
      throw error;
    }
    return { entries, error: `it is not valid git config (line ${source.line})` };
  }
}

/** `section.name` or `section.subsection.name`. */
export function configKey(entry: ConfigEntry): string {
  return entry.subsection === undefined
    ? `${entry.section}.${entry.name}`
    : `${entry.section}.${entry.subsection}.${entry.name}`;
}
