// Bridge-owned local handlers (git + workspace) wired into the router chain.
// Each returns a JSON-RPC result/error the phone already understands.

import type { BridgeHandler, BridgeHandlerContext, BridgeRpcRequest } from "./router";
import { buildErrorResponse, isRecord, normalizeNonEmptyString } from "./router";
import type { GitOperations } from "./git";
import { GIT_LOCAL_METHODS } from "./git";
import type { WorkspaceOperations } from "./workspace";
import {
  WORKSPACE_CHECKPOINT_METHODS,
  WORKSPACE_READ_METHODS,
  WORKSPACE_REVERT_METHODS,
} from "./workspace";
import type { CheckpointOperations } from "./checkpoints";
import type { RevertOperations } from "./revert";
import type { ProjectOperations } from "./project";
import { PROJECT_LOCAL_METHODS } from "./project";
import type { ContextUsageResult } from "./rollout";
import type { JsonValue } from "../core/json";
import type { PetOperations } from "./pet";
import { PET_METHODS } from "./pet";
import type { VoiceOperations } from "./voice";
import { VOICE_METHODS } from "./voice";
import type { PushServiceClient } from "./push";
import { createNotificationsHandler } from "./push";
import type { OpencodeRuntime } from "./opencode";
import { OPENCODE_METHODS, OPENCODE_MODELS_METHOD } from "./opencode";
import type { HandoffOperations } from "./handoff";
import { HANDOFF_METHOD } from "./handoff";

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
        case "git/log":
          return await git.log(cwd);
        case "git/stash":
          return await git.stash(cwd);
        case "git/stashPop":
          return await git.stashPop(cwd);
        case "git/resetToRemote":
          return await git.resetToRemote(cwd, params);
        case "git/branchesWithStatus":
          return await git.branchesWithStatus(cwd);
        case "git/generateCommitMessage":
          return await git.generateCommitMessage(cwd, params);
        case "git/generatePullRequestDraft":
          return await git.generatePullRequestDraft(cwd, params);
        case "git/createPullRequest":
          return await git.createPullRequest(cwd, params);
        case "git/createWorktree":
          return await git.createWorktree(cwd, params);
        case "git/createManagedWorktree":
          return await git.createManagedWorktree(cwd, params);
        case "git/removeWorktree":
          return await git.removeWorktree(cwd, params);
        case "git/removeWorktreeSafely":
          return await git.removeWorktreeSafely(cwd, params);
        case "git/listManagedWorktrees":
          return await git.listManagedWorktrees(cwd);
        case "git/runStackedAction":
          return await git.runStackedAction(cwd, params, {
            sendNotification: (method, notificationParams) => {
              context.track?.(
                Promise.resolve(context.send(JSON.stringify({ jsonrpc: "2.0", method, params: notificationParams }))),
              );
            },
          });
        default:
          throw new Error(`Unsupported git method: ${method}`);
      }
    })();

    respond(request, context, work, "git_error");
    return true;
  };
}

export interface WorkspaceHandlerExtras {
  checkpoints?: CheckpointOperations;
  revert?: RevertOperations;
  /** Resolves the canonical repo root for checkpoint and revert mutations. */
  resolveRepoRoot?: (cwd: string) => Promise<string>;
}

export function createWorkspaceHandler(
  workspace: WorkspaceOperations,
  extras: WorkspaceHandlerExtras = {},
): BridgeHandler {
  const readMethods = new Set<string>(WORKSPACE_READ_METHODS as readonly string[]);
  const checkpointMethods = new Set<string>(WORKSPACE_CHECKPOINT_METHODS as readonly string[]);
  const revertMethods = new Set<string>(WORKSPACE_REVERT_METHODS as readonly string[]);
  return (request, context) => {
    const method = request.method;
    if (!method) return false;
    const isRead = readMethods.has(method);
    const isCheckpoint = checkpointMethods.has(method) && extras.checkpoints;
    const isRevert = revertMethods.has(method) && extras.revert;
    if (!isRead && !isCheckpoint && !isRevert) return false;
    if (request.id === undefined) return true;
    const params = isRecord(request.params) ? request.params : {};

    if (isRead) {
      const work = method === "workspace/readImage"
        ? workspace.readImage(params)
        : workspace.readFile(params);
      respond(request, context, work, "workspace_error");
      return true;
    }

    const resolveRepoRoot = extras.resolveRepoRoot;
    const jsonParams = params as Record<string, JsonValue>;
    const work = (async () => {
      const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : "";
      if (!cwd) {
        throw { errorCode: "missing_working_directory", userMessage: "Workspace actions require a bound local working directory." };
      }
      const repoRoot = resolveRepoRoot ? await resolveRepoRoot(cwd) : cwd;
      if (isCheckpoint && extras.checkpoints) {
        const checkpoints = extras.checkpoints;
        if (method === "workspace/checkpointCapture") return await checkpoints.capture(repoRoot, jsonParams);
        if (method === "workspace/checkpointCopy") return await checkpoints.copy(repoRoot, jsonParams);
        if (method === "workspace/checkpointDiff") return await checkpoints.diff(repoRoot, jsonParams);
        if (method === "workspace/checkpointRestorePreview") return await checkpoints.restorePreview(repoRoot, jsonParams);
        return await checkpoints.restoreApply(repoRoot, jsonParams);
      }
      const revert = extras.revert as RevertOperations;
      if (method === "workspace/revertPatchPreview") return await revert.revertPatchPreview(repoRoot, jsonParams);
      if (method === "workspace/revertPatchApply") return await revert.revertPatchApply(repoRoot, jsonParams);
      if (method === "workspace/revertPatchBatchPreview") return await revert.revertPatchBatchPreview(repoRoot, jsonParams);
      return await revert.revertPatchBatchApply(repoRoot, jsonParams);
    })();
    respond(request, context, work, isCheckpoint ? "checkpoint_error" : "revert_error");
    return true;
  };
}

/** Serves the phone's folder picker from the local filesystem. */
export function createProjectHandler(project: ProjectOperations): BridgeHandler {
  const methods = new Set<string>(PROJECT_LOCAL_METHODS as readonly string[]);
  return (request, context) => {
    if (!request.method || !methods.has(request.method)) return false;
    if (request.id === undefined) return true;
    const params = isRecord(request.params) ? request.params : {};
    const work = (async () => {
      switch (request.method) {
        case "project/quickLocations":
          return await project.quickLocations();
        case "project/projectlessRoots":
          return await project.projectlessRoots();
        case "project/listDirectory":
          return await project.listDirectory(params);
        case "project/searchDirectories":
          return await project.searchDirectories(params);
        case "project/validatePath":
          return await project.validatePath(params);
        case "project/createDirectory":
          return await project.createDirectory(params);
        case "project/createRootlessChatRoot":
          return await project.createRootlessChatRoot(params);
        default:
          throw new Error(`Unsupported project method: ${request.method}`);
      }
    })();
    respond(request, context, work, "project_error");
    return true;
  };
}

/** Answers `thread/contextWindow/read` from the local Codex rollout files. */
export function createThreadContextHandler(options: {
  read(params: { threadId: string; turnId?: string | null }): Promise<ContextUsageResult | null>;
}): BridgeHandler {
  return (request, context) => {
    if (request.method !== "thread/contextWindow/read") return false;
    if (request.id === undefined) return true;
    const params = isRecord(request.params) ? request.params : {};
    const threadId = normalizeNonEmptyString(params.threadId) ?? normalizeNonEmptyString(params.thread_id);
    const work = (async () => {
      if (!threadId) {
        throw {
          errorCode: "missing_thread_id",
          userMessage: "thread/contextWindow/read requires a threadId.",
        };
      }
      const turnId = normalizeNonEmptyString(params.turnId) ?? normalizeNonEmptyString(params.turn_id);
      const result = await options.read({ threadId, turnId: turnId ?? null });
      return {
        threadId,
        usage: result ? result.usage : null,
        rolloutPath: result ? result.rolloutPath : null,
      };
    })();
    respond(request, context, work, "thread_context_error");
    return true;
  };
}

export interface SubsystemHandlers {
  pet?: PetOperations;
  voice?: VoiceOperations;
  push?: PushServiceClient;
  opencode?: OpencodeRuntime;
  handoff?: HandoffOperations;
}

function readParams(request: BridgeRpcRequest): Record<string, JsonValue> {
  return isRecord(request.params) ? (request.params as Record<string, JsonValue>) : {};
}

export function createPetHandler(pet: PetOperations): BridgeHandler {
  return (request, context) => {
    const method = request.method ?? "";
    if (!PET_METHODS.includes(method)) return false;
    const params = readParams(request);
    const work = (async () => {
      if (method === "pet/list" || method === "custom-avatars") {
        return await pet.list(params);
      }
      return await pet.read(params);
    })();
    respond(request, context, work, "pet_error");
    return true;
  };
}

export function createVoiceHandler(voice: VoiceOperations): BridgeHandler {
  return (request, context) => {
    const method = request.method ?? "";
    if (!VOICE_METHODS.includes(method)) return false;
    const work = (async () => {
      if (method === "voice/prewarm") return await voice.prewarm();
      if (method === "voice/resolveAuth") return await voice.resolveAuth();
      return await voice.transcribe(readParams(request));
    })();
    respond(request, context, work, "voice_error");
    return true;
  };
}

export function createPushRegistrationHandler(push: PushServiceClient): BridgeHandler {
  const handler = createNotificationsHandler({ pushServiceClient: push });
  return (request, context) => {
    if (request.method !== "notifications/push/register") return false;
    respond(request, context, handler({ id: request.id, params: request.params }), "notifications_error");
    return true;
  };
}

export function createOpencodeHandler(runtime: OpencodeRuntime): BridgeHandler {
  return (request, context) => {
    const method = request.method ?? "";
    if (!OPENCODE_METHODS.includes(method)) return false;
    const work = (async () => {
      if (method === "opencode/models" || method === OPENCODE_MODELS_METHOD) {
        return { models: await runtime.listModels() };
      }
      return await runtime.health();
    })();
    respond(request, context, work, "opencode_error");
    return true;
  };
}

export function createHandoffHandler(handoff: HandoffOperations): BridgeHandler {
  return (request, context) => {
    if (request.method !== HANDOFF_METHOD) return false;
    respond(request, context, handoff.transfer(readParams(request)), "handoff_error");
    return true;
  };
}

/** Builds every optional subsystem handler the caller has configured. */
export function createSubsystemHandlers(handlers: SubsystemHandlers): BridgeHandler[] {
  const list: BridgeHandler[] = [];
  if (handlers.pet) list.push(createPetHandler(handlers.pet));
  if (handlers.voice) list.push(createVoiceHandler(handlers.voice));
  if (handlers.push) list.push(createPushRegistrationHandler(handlers.push));
  if (handlers.opencode) list.push(createOpencodeHandler(handlers.opencode));
  if (handlers.handoff) list.push(createHandoffHandler(handlers.handoff));
  return list;
}
