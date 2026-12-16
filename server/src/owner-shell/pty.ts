/**
 * The attach to the owner's tmux server: `sudo -n -u <owner> ownerctl attach`,
 * the one command /etc/sudoers.d/holt-ownerctl lets holt run as the owner.
 */
import { REFUSED_OWNER_USERS, UNIX_USER_PATTERN } from "../config.js";
import { spawnInPty, type NodePtyModule, type PtyFactory } from "../terminal/pty.js";
import { SUDO_PATH } from "../workspaces/agentctl.js";

export const OWNERCTL_PATH = "/usr/local/libexec/holt/ownerctl";

export function createOwnerShellPtyFactory(
  unixUser: string,
  options: { load?: () => Promise<NodePtyModule> } = {},
): PtyFactory {
  return {
    async spawn({ cols, rows }) {
      // The config allows no other name; it goes into sudo's arguments.
      if (!UNIX_USER_PATTERN.test(unixUser) || REFUSED_OWNER_USERS.has(unixUser)) {
        throw new Error("bad owner user name");
      }
      return spawnInPty(
        { file: SUDO_PATH, args: ["-n", "-u", unixUser, OWNERCTL_PATH, "attach"] },
        { cols, rows },
        options.load,
      );
    },
  };
}
