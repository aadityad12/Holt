/** Ref names as `git check-ref-format` accepts them, for the settings that hold one. */

// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[\s\u0000-\u001f\u007f~^:?*[\\]|\.\.|@\{|\/\/|^\/|\/$/;

/** True for a full ref name or a prefix of one. No wildcard is accepted. */
export function isValidGitRefname(name: string): boolean {
  return (
    name !== "" &&
    name !== "@" &&
    !FORBIDDEN.test(name) &&
    !name.endsWith(".") &&
    name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"))
  );
}

const below = (ref: string, folder: string, orSame: boolean): boolean =>
  ref.startsWith(`${folder}/`) || (orSame && ref === folder);

/**
 * True for a fetch refspec that only moves the remote-tracking refs of `origin`:
 * `[+]refs/heads/<ref>:refs/remotes/origin/<ref>`, where both sides may end in
 * `/*`.
 */
export function isOriginFetchRefspec(refspec: string): boolean {
  const sides = (refspec.startsWith("+") ? refspec.slice(1) : refspec).split(":");
  if (sides.length !== 2) return false;
  const [source, destination] = sides as [string, string];
  const wildcard = destination.endsWith("/*");
  if (source.endsWith("/*") !== wildcard) return false;
  const from = wildcard ? source.slice(0, -2) : source;
  const to = wildcard ? destination.slice(0, -2) : destination;
  // Before a `/*`, the last part is not the end of the name.
  const whole = (side: string): string => (wildcard ? `${side}/x` : side);
  return (
    isValidGitRefname(whole(from)) &&
    isValidGitRefname(whole(to)) &&
    below(from, "refs/heads", wildcard) &&
    below(to, "refs/remotes/origin", wildcard)
  );
}

/** True for a branch, which is a valid ref name under `refs/heads/`. */
export function isBranchRef(ref: string): boolean {
  return isValidGitRefname(ref) && below(ref, "refs/heads", false);
}
