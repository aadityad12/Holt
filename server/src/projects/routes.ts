import {
  createProjectRequestSchema,
  deleteCopyRequestSchema,
  isCopyId,
  isProjectId,
  projectBoardResponseSchema,
  projectCopiesResponseSchema,
  projectResponseSchema,
  projectsResponseSchema,
  removeProjectRequestSchema,
  renameProjectRequestSchema,
  type ProjectBoardResponse,
  type ProjectCopiesResponse,
  type ProjectDto,
  type ProjectsResponse,
} from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import { isAgentSocketRequest } from "../sessions/channel.js";
import type { SessionContext } from "../sessions/manager.js";
import type { ProjectRow } from "./store.js";
import type { ProjectOutcome, ProjectRefusal, ProjectService } from "./service.js";

export interface ProjectServices {
  service: Pick<
    ProjectService,
    "list" | "create" | "rename" | "remove" | "copies" | "deleteCopy" | "refuse"
  >;
  /** What a chat in a project may be given, by its repository. */
  chatRules?: (repo: string | null) => Pick<ProjectDto, "chat_mode" | "default_permission">;
  /** What the chats of a project work on now. */
  board: (id: string) => Promise<ProjectBoardResponse>;
  /** True for a request that arrived on the internal agent socket. Defaults to the real check. */
  isAgentRequest?: (request: FastifyRequest) => boolean;
}

export interface ProjectApiDependencies extends ProjectServices {
  /** `public_origin` from the config. Without it, every `Origin` is foreign. */
  publicOrigin?: string;
}

function contextOf(request: FastifyRequest): SessionContext {
  const session = sessionOf(request);
  return {
    actor: session === undefined ? "owner" : `owner:${session.device_label}`,
    peer: peerOf(request),
  };
}

function refused(reply: FastifyReply, { status, error, unsaved }: ProjectRefusal) {
  return reply.code(status).send({ error, ...(unsaved === undefined ? {} : { unsaved }) });
}

/** The project routes, under /api. The plugin's hooks require sign-in. */
export function registerProjectApi(api: FastifyInstance, deps: ProjectApiDependencies): void {
  const { service } = deps;
  const isAgentRequest = deps.isAgentRequest ?? isAgentSocketRequest;
  const sameOrigin = refuseForeignOrigin(deps.publicOrigin);
  const withRules = (project: ProjectRow): ProjectDto => ({
    ...project,
    ...deps.chatRules?.(project.repo),
  });
  const answer = (reply: FastifyReply, outcome: ProjectOutcome, code = 200) =>
    outcome.ok
      ? reply.code(code).send(projectResponseSchema.parse({ project: withRules(outcome.project) }))
      : refused(reply, outcome);
  /** Only the owner in a signed-in browser: never what runs as `agent`. */
  const ownerOnly = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("cache-control", "no-store");
    if (isAgentRequest(request) || sessionOf(request) === undefined) {
      return refused(
        reply,
        service.refuse(403, "projects need a signed-in browser", contextOf(request)),
      );
    }
    return undefined;
  };
  const read = { onRequest: [sameOrigin, ownerOnly] };
  const write = { ...read, bodyLimit: 1024, config: { auditRefusals: true } };
  const bad = (request: FastifyRequest, reply: FastifyReply, error: string) =>
    refused(reply, service.refuse(400, error, contextOf(request)));

  api.get("/projects", read, async (): Promise<ProjectsResponse> => {
    return projectsResponseSchema.parse({ projects: service.list().map(withRules) });
  });

  api.post("/projects", write, async (request, reply) => {
    const parsed = createProjectRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return bad(request, reply, "enter owner/repo, or a name of up to 80 characters");
    }
    return answer(reply, await service.create(parsed.data, contextOf(request)), 201);
  });

  api.patch<{ Params: { id: string } }>("/projects/:id", write, async (request, reply) => {
    const parsed = renameProjectRequestSchema.safeParse(request.body);
    if (!isProjectId(request.params.id) || !parsed.success) {
      return bad(request, reply, "enter a name of up to 80 characters");
    }
    return answer(reply, service.rename(request.params.id, parsed.data.name, contextOf(request)));
  });

  api.post<{ Params: { id: string } }>("/projects/:id/remove", write, async (request, reply) => {
    const parsed = removeProjectRequestSchema.safeParse(request.body ?? {});
    if (!isProjectId(request.params.id) || !parsed.success) {
      return bad(request, reply, "bad request");
    }
    const outcome = await service.remove(
      request.params.id,
      {
        deleteFiles: parsed.data.delete_files === true,
        confirmed: parsed.data.confirm_unsaved === true,
      },
      contextOf(request),
    );
    return outcome.ok ? reply.send({ ok: true }) : refused(reply, outcome);
  });

  api.get<{ Params: { id: string } }>(
    "/projects/:id/copies",
    read,
    async (request, reply): Promise<ProjectCopiesResponse | undefined> => {
      const { id } = request.params;
      const copies = isProjectId(id) ? await service.copies(id) : undefined;
      if (copies === undefined) return reply.code(404).send({ error: "no such project" });
      return projectCopiesResponseSchema.parse({ copies });
    },
  );

  api.get<{ Params: { id: string } }>(
    "/projects/:id/board",
    read,
    async (request, reply): Promise<ProjectBoardResponse | undefined> => {
      const { id } = request.params;
      if (!isProjectId(id) || !service.list().some((project) => project.id === id))
        return reply.code(404).send({ error: "no such project" });
      return projectBoardResponseSchema.parse(await deps.board(id));
    },
  );

  api.post<{ Params: { id: string; copy: string } }>(
    "/projects/:id/copies/:copy/delete",
    write,
    async (request, reply) => {
      const { id, copy } = request.params;
      const parsed = deleteCopyRequestSchema.safeParse(request.body ?? {});
      if (!isProjectId(id) || !isCopyId(copy) || !parsed.success) {
        return bad(request, reply, "bad request");
      }
      const outcome = await service.deleteCopy(
        id,
        copy,
        parsed.data.confirm_unsaved === true,
        contextOf(request),
      );
      return outcome.ok ? reply.send({ ok: true }) : refused(reply, outcome);
    },
  );
}
