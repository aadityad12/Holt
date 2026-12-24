import type { IncomingHttpHeaders } from "node:http";

/**
 * Who is calling, as decided by the network layer in front of the server.
 * Only the network's own module in this directory knows how; everything else
 * uses this interface, so a different private network (#33) replaces one
 * module.
 */

/** Why a caller was refused. Logged and audited, never sent to the client. */
export type IdentityRefusal =
  /** No forwarded peer address. */
  | "no_peer"
  /** The forwarded peer address is not exactly one IP address. */
  | "bad_peer"
  /** The peer is this box's own node, so a local process could be posing as the owner. */
  | "own_node"
  | "local_host"
  | "local_uid"
  | "local_unverified"
  /** The peer is a subnet router or exit node, which can forward other hosts' traffic as itself. */
  | "routing_node"
  /** The network does not know the peer. */
  | "unknown_peer"
  /** The peer is a node with no user (a tagged node). */
  | "no_user"
  /** The peer belongs to another login. */
  | "wrong_login"
  /** No owner login is configured, so nobody is allowed. */
  | "no_owner"
  /** The network's local API did not answer in time or answered something unexpected. */
  | "lookup_failed";

export type IdentityVerdict =
  { ok: true; peer: string } | { ok: false; reason: IdentityRefusal; peer: string };

export interface IdentityCheck {
  /**
   * Decides from the request headers whether the caller is the owner. Never
   * rejects: every failure is a refusal. `peer` is the caller's network
   * address when one was forwarded and valid, else "".
   */
  check: (headers: IncomingHttpHeaders) => Promise<IdentityVerdict>;
}

/** Refuses everyone. The default when no identity check is configured. */
export const refuseAllIdentity: IdentityCheck = {
  check: () => Promise.resolve({ ok: false, reason: "no_owner", peer: "" }),
};
