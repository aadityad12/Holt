import { createServer } from "node:net";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { makeTempDir } from "./helpers.js";

// Make the chmod that follows the bind fail, as it would on a filesystem
// that rejects it.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    chmodSync: () => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    },
  };
});

const { listenOnUnixSocket } = await import("../src/sockets.js");

describe("listenOnUnixSocket", () => {
  it("closes the server again when the mode cannot be set after the bind", async () => {
    const server = createServer();
    const path = join(makeTempDir(), "w.sock");
    await expect(listenOnUnixSocket(server, path)).rejects.toThrow(/operation not permitted/);
    expect(server.listening).toBe(false);
  });
});
