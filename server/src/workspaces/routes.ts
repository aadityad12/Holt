import { workspacesResponseSchema, type WorkspacesResponse } from "@holt/shared";
import type { FastifyInstance } from "fastify";
import { refuseForeignOrigin } from "../auth/rules.js";
import type { WorkspaceManager } from "./manager.js";

export interface WorkspaceServices {
  manager: Pick<WorkspaceManager, "listWorkspaces">;
}

export interface WorkspaceApiDependencies extends WorkspaceServices {
  /** `public_origin` from the config. Without it, every `Origin` is foreign. */
  publicOrigin?: string;
}

/** The workspace routes, under /api. The plugin's hooks require sign-in. */
export function registerWorkspaceApi(api: FastifyInstance, deps: WorkspaceApiDependencies): void {
  api.get(
    "/workspaces",
    { onRequest: refuseForeignOrigin(deps.publicOrigin) },
    async (_request, reply): Promise<WorkspacesResponse> => {
      reply.header("cache-control", "no-store");
      return workspacesResponseSchema.parse({ workspaces: await deps.manager.listWorkspaces() });
    },
  );
}
