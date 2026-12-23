const NUM_RE = /^(?:0|[1-9]\d*)$/;
const IDENT_RE = /^[0-9A-Za-z-]+$/;
const DIGITS_RE = /^\d+$/;

export function parseSemver(input) {
  if (typeof input !== "string" || input.length === 0) return null;
  let mainPart = input;
  let buildPart = null;
  const plusIdx = mainPart.indexOf("+");
  if (plusIdx !== -1) {
    buildPart = mainPart.slice(plusIdx + 1);
    mainPart = mainPart.slice(0, plusIdx);
  }
  let prePart = null;
  const dashIdx = mainPart.indexOf("-");
  if (dashIdx !== -1) {
    prePart = mainPart.slice(dashIdx + 1);
    mainPart = mainPart.slice(0, dashIdx);
  }
  const core = mainPart.split(".");
  if (core.length !== 3) return null;
  if (!core.every((part) => NUM_RE.test(part))) return null;
  const major = Number(core[0]);
  const minor = Number(core[1]);
  const patch = Number(core[2]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }

  const prerelease = [];
  if (prePart !== null) {
    if (prePart.length === 0) return null;
    for (const part of prePart.split(".")) {
      if (part.length === 0 || !IDENT_RE.test(part)) return null;
      if (DIGITS_RE.test(part)) {
        if (!NUM_RE.test(part)) return null;
        prerelease.push(Number(part));
      } else {
        prerelease.push(part);
      }
    }
  }

  const build = [];
  if (buildPart !== null) {
    if (buildPart.length === 0) return null;
    for (const part of buildPart.split(".")) {
      if (part.length === 0 || !IDENT_RE.test(part)) return null;
      build.push(part);
    }
  }

  return { major, minor, patch, prerelease, build };
}

function coerceSemver(value) {
  if (typeof value === "string") {
    const parsed = parseSemver(value);
    if (parsed === null) throw new TypeError(`Invalid semver: ${value}`);
    return parsed;
  }
  if (
    value !== null &&
    typeof value === "object" &&
    Number.isSafeInteger(value.major) &&
    Number.isSafeInteger(value.minor) &&
    Number.isSafeInteger(value.patch) &&
    Array.isArray(value.prerelease) &&
    Array.isArray(value.build)
  ) {
    return value;
  }
  throw new TypeError("Invalid semver argument");
}

function cmpNum(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareSemver(a, b) {
  const va = coerceSemver(a);
  const vb = coerceSemver(b);
  let d = cmpNum(va.major, vb.major);
  if (d !== 0) return d;
  d = cmpNum(va.minor, vb.minor);
  if (d !== 0) return d;
  d = cmpNum(va.patch, vb.patch);
  if (d !== 0) return d;

  const aPre = va.prerelease;
  const bPre = vb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    const aIsNum = typeof ai === "number";
    const bIsNum = typeof bi === "number";
    if (aIsNum && bIsNum) {
      d = cmpNum(ai, bi);
      if (d !== 0) return d;
    } else if (aIsNum !== bIsNum) {
      return aIsNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return cmpNum(aPre.length, bPre.length);
}

function makeVersion(major, minor, patch) {
  return { major, minor, patch, prerelease: [], build: [] };
}

function expandToken(token) {
  if (token.startsWith("^")) {
    const v = parseSemver(token.slice(1));
    if (v === null) throw new SyntaxError(`Invalid caret comparator: ${token}`);
    let upper;
    if (v.major > 0) upper = makeVersion(v.major + 1, 0, 0);
    else if (v.minor > 0) upper = makeVersion(0, v.minor + 1, 0);
    else upper = makeVersion(0, 0, v.patch + 1);
    return [
      { op: ">=", ver: v },
      { op: "<", ver: upper },
    ];
  }
  if (token.startsWith("~")) {
    const v = parseSemver(token.slice(1));
    if (v === null) throw new SyntaxError(`Invalid tilde comparator: ${token}`);
    return [
      { op: ">=", ver: v },
      { op: "<", ver: makeVersion(v.major, v.minor + 1, 0) },
    ];
  }
  const match = /^(>=|<=|>|<|=)?(.+)$/.exec(token);
  if (match === null) throw new SyntaxError(`Invalid comparator: ${token}`);
  const op = match[1] ?? "=";
  const v = parseSemver(match[2]);
  if (v === null) throw new SyntaxError(`Invalid version in comparator: ${token}`);
  return [{ op, ver: v }];
}

function parseRange(range) {
  if (typeof range !== "string" || range.trim().length === 0) {
    throw new SyntaxError("Range must be a non-empty string");
  }
  const branches = range.split("||");
  return branches.map((rawBranch) => {
    const trimmed = rawBranch.trim();
    if (trimmed.length === 0) {
      throw new SyntaxError("Empty branch in range");
    }
    const tokens = trimmed.split(/\s+/);
    const comparators = [];
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i + 1] === "-") {
        if (i + 2 >= tokens.length) {
          throw new SyntaxError("Incomplete hyphen range");
        }
        const left = parseSemver(tokens[i]);
        const right = parseSemver(tokens[i + 2]);
        if (left === null || right === null) {
          throw new SyntaxError("Invalid version in hyphen range");
        }
        comparators.push({ op: ">=", ver: left }, { op: "<=", ver: right });
        i += 2;
      } else {
        if (tokens[i] === "-") {
          throw new SyntaxError("Unexpected hyphen in range");
        }
        comparators.push(...expandToken(tokens[i]));
      }
    }
    return comparators;
  });
}

function matchesComparator(ver, comp) {
  const cmp = compareSemver(ver, comp.ver);
  if (comp.op === "=") return cmp === 0;
  if (comp.op === ">") return cmp > 0;
  if (comp.op === ">=") return cmp >= 0;
  if (comp.op === "<") return cmp < 0;
  if (comp.op === "<=") return cmp <= 0;
  return false;
}

function matchesBranch(ver, branch) {
  for (const comp of branch) {
    if (!matchesComparator(ver, comp)) return false;
  }
  if (ver.prerelease.length > 0) {
    const allowed = branch.some(
      (comp) =>
        comp.ver.prerelease.length > 0 &&
        comp.ver.major === ver.major &&
        comp.ver.minor === ver.minor &&
        comp.ver.patch === ver.patch,
    );
    if (!allowed) return false;
  }
  return true;
}

export function satisfies(version, range) {
  const parsedRange = parseRange(range);
  const parsedVersion = parseSemver(version);
  if (parsedVersion === null) return false;
  return parsedRange.some((branch) => matchesBranch(parsedVersion, branch));
}

export function maxSatisfying(versions, range) {
  const parsedRange = parseRange(range);
  let bestStr = null;
  let bestVer = null;
  for (const candidate of versions) {
    const parsed = parseSemver(candidate);
    if (parsed === null) continue;
    if (!parsedRange.some((branch) => matchesBranch(parsed, branch))) continue;
    if (bestVer === null || compareSemver(parsed, bestVer) > 0) {
      bestVer = parsed;
      bestStr = candidate;
    }
  }
  return bestStr;
}
