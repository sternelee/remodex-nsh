// Bridge-owned local handlers (git + workspace) wired into the router chain.
// Each returns a JSON-RPC result/error the phone already understands.

import type { BridgeHandler, BridgeHandlerContext, BridgeRpcRequest } from "./router";
import { buildErrorResponse, isRecord, normalizeNonEmptyString } from "./router";
import type { GitOperations } from "./git";
import { GIT_LOCAL_METHODS } from "./git";
import type { WorkspaceOperations } from "./workspace";
import { WORKSPACE_READ_METHODS } from "./workspace";

export interface LocalHandlerError {
  errorCode?: string;
  userMessage?: string;
  message?: string;
}

export function describeLocalError(error: unknown, fallbackCode: string): {
  errorCode: string;
  message: string;
} {
  const source = isRecord(error) ? error : {};
  return {
    errorCode: normalizeNonEmptyString(source.errorCode) || fallbackCode,
    message: normalizeNonEmptyString(source.userMessage)
      || normalizeNonEmptyString(source.message)
      || (typeof error === "string" ? error : "")
      || "Unknown error",
  };
}

/** Replies with `{id, result}` or `{id, error}`, matching the Node bridge. */
function respond(
  request: BridgeRpcRequest,
  context: BridgeHandlerContext,
  work: Promise<unknown>,
  fallbackCode: string,
): void {
  const reply = work
    .then((result) => context.send(JSON.stringify({ id: request.id, result: result ?? null })))
    .catch((error) => {
      const described = describeLocalError(error, fallbackCode);
      return context.send(buildErrorResponse(request.id, {
        code: -32000,
        message: described.message,
        data: { errorCode: described.errorCode },
      }));
    });
  context.track?.(reply);
}

export function createGitHandler(git: GitOperations): BridgeHandler {
  const methods = new Set<string>(GIT_LOCAL_METHODS as readonly string[]);
  return (request, context) => {
    if (!request.method || !methods.has(request.method)) return false;
    const params = isRecord(request.params) ? request.params : {};
    const method = request.method;

    // Notifications carry no id; a git action always expects a reply.
    if (request.id === undefined) return true;

    // Resolving the cwd can await a host stat, so it lives inside the work
    // promise; the routing decision stays synchronous.
    const work = (async () => {
      const cwd = await git.resolveCwd(params);
      switch (method) {
        case "git/status":
          return await git.status(cwd);
        case "git/init":
          return await git.init(cwd);
        case "git/diff":
          return await git.diff(cwd);
        case "git/commit":
          return await git.commit(cwd, params);
        case "git/push":
          return await git.push(cwd);
        case "git/pull":
          return await git.pull(cwd);
        case "git/branches":
          return await git.branches(cwd);
        case "git/checkout":
          return await git.checkout(cwd, params);
        case "git/createBranch":
          return await git.createBranch(cwd, params);
        case "git/remoteUrl":
          return await git.remoteUrl(cwd);
        default:
          throw new Error(`Unsupported git method: ${method}`);
      }
    })();

    respond(request, context, work, "git_error");
    return true;
  };
}

export function createWorkspaceHandler(workspace: WorkspaceOperations): BridgeHandler {
  const methods = new Set<string>(WORKSPACE_READ_METHODS as readonly string[]);
  return (request, context) => {
    if (!request.method || !methods.has(request.method)) return false;
    if (request.id === undefined) return true;
    const params = isRecord(request.params) ? request.params : {};
    const work = request.method === "workspace/readImage"
      ? workspace.readImage(params)
      : workspace.readFile(params);
    respond(request, context, work, "workspace_error");
    return true;
  };
}
