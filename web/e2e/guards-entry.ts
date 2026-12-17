/**
 * Holt's terminal guards, built for a bare page (see `boundaries.spec.ts`).
 * This file is test-only: the app never loads it.
 */
export { Terminal } from "@xterm/xterm";
export {
  createGuardedTerminal,
  installTerminalGuards,
  TerminalStreamSanitizer,
} from "../src/terminal/guards.js";
