import { readFileSync, readlinkSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { endianness } from "node:os";

export const LOOPBACK_ADDRESSES = ["127.0.0.1", "::1"] as const;

/** Set by the local HTTPS listener before routing, including for upgrades. */
export const localBrowserRequests = new WeakSet<IncomingMessage>();

const littleEndian = endianness() === "LE";
const procAddresses = {
  "127.0.0.1": littleEndian ? "0100007F" : "7F000001",
  "::1": littleEndian ? "00000000000000000000000001000000" : "00000000000000000000000000000001",
};

interface TcpRow {
  uid: number;
  inode: string;
}

/** Look up one direction of the tuple in a Linux /proc/net/tcp[6] snapshot. */
export function establishedRow(table: string, local: string, remote: string): TcpRow | undefined {
  let match: TcpRow | undefined;
  for (const line of table.split("\n")) {
    const [, from, to, state, , , , uid, , inode] = line.trim().split(/\s+/);
    if (from !== local || to !== remote) {
      continue;
    }
    if (
      match !== undefined ||
      state !== "01" ||
      uid === undefined ||
      !/^\d{1,10}$/.test(uid) ||
      Number(uid) >= 0xffffffff ||
      inode === undefined ||
      !/^[1-9]\d*$/.test(inode)
    ) {
      return undefined;
    }
    match = { uid: Number(uid), inode };
  }
  return match;
}

export type ClientUidLookup = (socket: Socket) => number | undefined;

/** Both ends must still be established. The second scan pins the lookup to this accepted fd. */
export const lookupLoopbackClientUid: ClientUidLookup = (socket) => {
  const { localAddress, localPort, remoteAddress, remotePort } = socket;
  // Node 22 exposes the accepted TCP descriptor here, with no public equivalent.
  const fd = (socket as Socket & { _handle?: { fd?: number } })._handle?.fd;
  if (
    socket.destroyed ||
    (localAddress !== "127.0.0.1" && localAddress !== "::1") ||
    remoteAddress !== localAddress ||
    localPort === undefined ||
    remotePort === undefined ||
    fd === undefined ||
    !Number.isInteger(fd) ||
    fd < 0
  ) {
    return undefined;
  }
  const fdLink = readlinkSync(`/proc/self/fd/${fd}`);
  const inode = /^socket:\[([1-9]\d*)\]$/.exec(fdLink)?.[1];
  if (inode === undefined) return undefined;

  const address = procAddresses[localAddress];
  const server = `${address}:${localPort.toString(16).toUpperCase().padStart(4, "0")}`;
  const client = `${address}:${remotePort.toString(16).toUpperCase().padStart(4, "0")}`;
  const file = localAddress === "::1" ? "/proc/net/tcp6" : "/proc/net/tcp";
  const clientRow = establishedRow(readFileSync(file, "utf8"), client, server);
  // A disconnected peer can free the tuple before this callback runs. Its
  // replacement cannot put the accepted socket's inode back in ESTABLISHED.
  if (
    clientRow === undefined ||
    establishedRow(readFileSync(file, "utf8"), server, client)?.inode !== inode
  ) {
    return undefined;
  }
  return clientRow.uid;
};
