/**
 * The followed pull requests, under /api/scout/pulls. The plugin's hooks require sign-in. Each
 * route refuses a foreign Origin, the agent socket and a request with no signed-in session.
 * None of them writes to GitHub.
 */
import {
  followPullRequestSchema,
  issueResponseSchema,
  pullChatRequestSchema,
  pullDetailResponseSchema,
  pullKeyParts,
  pullKeyRequestSchema,
  pullResponseSchema,
  pullReviewResponseSchema,
  pullsResponseSchema,
  settlePullRequestSchema,
  type PullsResponse,
} from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { peerOf, refuseForeignOrigin, sessionOf } from "../../auth/rules.js";
import type { FetchLike } from "../../credentials.js";
import { isAgentSocketRequest } from "../../sessions/channel.js";
import { registerImages } from "./images.js";
import { GithubProblem } from "./reader.js";
import type { PullContext, PullFollower, PullOutcome } from "./service.js";

export interface PullsApiDependencies {
  /** Absent without Scout. */
  pulls: PullFollower | undefined;
  imageFetch?: FetchLike | undefined;
  publicOrigin?: string | undefined;
  /** True for a request that arrived on the internal agent socket. Defaults to the real check. */
  isAgentRequest?: (request: FastifyRequest) => boolean;
}

function contextOf(request: FastifyRequest): PullContext {
  return { actor: `owner:${sessionOf(request)?.device_label ?? ""}`, peer: peerOf(request) };
}

function answer(reply: FastifyReply, outcome: PullOutcome) {
  return outcome.ok
    ? reply.send(pullResponseSchema.parse({ pull: outcome.pull }))
    : reply.code(outcome.status).send({ error: outcome.error });
}

interface PullParams {
  owner: string;
  repo: string;
  number: string;
}

function keyOf({ owner, repo, number }: PullParams): string | undefined {
  const key = `${owner}/${repo}#${number}`;
  return pullKeyParts(key) === undefined ? undefined : key;
}

/** What was read, or why GitHub gave no answer. */
async function fromGithub(reply: FastifyReply, read: () => Promise<object>) {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof GithubProblem)) throw error;
    const status = { missing: 404, moved: 404, limited: 429, failed: 502 }[error.kind];
    return reply.code(status).send({ error: error.message });
  }
}

export function registerPullsApi(api: FastifyInstance, deps: PullsApiDependencies): void {
  const { pulls } = deps;
  const isAgentRequest = deps.isAgentRequest ?? isAgentSocketRequest;
  const ownerOnly = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("cache-control", "no-store");
    return isAgentRequest(request) || sessionOf(request) === undefined
      ? reply.code(403).send({ error: "pull requests need a signed-in browser" })
      : undefined;
  };
  const read = { onRequest: [refuseForeignOrigin(deps.publicOrigin), ownerOnly] };
  const write = { ...read, bodyLimit: 1024, config: { auditRefusals: true } };

  api.get("/scout/pulls", read, async (): Promise<PullsResponse> =>
    pullsResponseSchema.parse(pulls?.list() ?? { available: false, pulls: [] }),
  );
  if (pulls === undefined) return;
  registerImages(api, read, deps.imageFetch);

  api.get<{ Params: PullParams }>(
    "/scout/pulls/:owner/:repo/:number",
    read,
    async (request, reply) => {
      const key = keyOf(request.params);
      return key === undefined
        ? reply.code(400).send({ error: "bad request" })
        : fromGithub(reply, async () => pullDetailResponseSchema.parse(await pulls.detail(key)));
    },
  );

  api.get<{ Params: PullParams }>(
    "/scout/pulls/:owner/:repo/:number/review",
    read,
    async (request, reply) => {
      const key = keyOf(request.params);
      return key === undefined
        ? reply.code(400).send({ error: "bad request" })
        : fromGithub(reply, async () => pullReviewResponseSchema.parse(await pulls.review(key)));
    },
  );

  api.get<{ Params: PullParams }>(
    "/scout/issues/:owner/:repo/:number",
    read,
    async (request, reply) => {
      const key = keyOf(request.params);
      return key === undefined
        ? reply.code(400).send({ error: "bad request" })
        : fromGithub(reply, async () => issueResponseSchema.parse(await pulls.issue(key)));
    },
  );

  api.post("/scout/pulls", write, async (request, reply) => {
    const body = followPullRequestSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "bad request" });
    return answer(reply, await pulls.follow(body.data.link, contextOf(request)));
  });

  api.post("/scout/pulls/check", write, async (request, reply) => {
    const body = pullKeyRequestSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "bad request" });
    return answer(reply, await pulls.check(body.data.key));
  });

  api.post("/scout/pulls/settle", write, async (request, reply) => {
    const body = settlePullRequestSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "bad request" });
    return answer(reply, pulls.settle(body.data.key, body.data.seen_at, contextOf(request)));
  });

  api.post("/scout/pulls/unfollow", write, async (request, reply) => {
    const body = pullKeyRequestSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "bad request" });
    return pulls.unfollow(body.data.key, contextOf(request))
      ? { ok: true }
      : reply.code(404).send({ error: "Holt does not follow this pull request." });
  });

  api.post("/scout/pulls/chats", write, async (request, reply) => {
    const body = pullChatRequestSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "bad request" });
    return answer(reply, pulls.linkChat(body.data.key, body.data.session_id, contextOf(request)));
  });
}
