// `codex exec` bridge for model-backed git drafts (commit messages, PR copy).
//
// The Node bridge spawns `codex exec --ephemeral` with a JSON schema and reads
// the structured result from a temp file. nsh exposes `spawn`/`run` the same
// way, so this module keeps the process plumbing behind a small injectable
// surface that headless tests can drive.

import { joinPath } from "../core/paths";
import type { StructuredCodexRunner, GitHubCliRunner } from "./git";

export const CODEX_EXEC_TIMEOUT_MS = 120_000;
export const GITHUB_CLI_TIMEOUT_MS = 120_000;

export interface ExecProcess {
  write(text: string): void | Promise<void>;
  end(): void | Promise<void>;
  kill(): void;
  onStdout(handler: (chunk: string) => void): void;
  onStderr(handler: (chunk: string) => void): void;
  onExit(handler: (result: { code: number | null; signal?: string | null; error?: string }) => void): void;
}

export interface ExecSpawner {
  (command: string, args: string[], options: { cwd: string; stdin: "pipe" }): ExecProcess;
}

export interface StructuredCodexOptions {
  spawn: ExecSpawner;
  mkdir(path: string): Promise<void>;
  writeFile(path: string, text: string): Promise<void>;
  readFile(path: string): Promise<string>;
  removeDirectory?(path: string): Promise<void>;
  /** Where schema/output scratch files live, usually `${dataDir}/tmp`. */
  tempRoot: string;
  commands?: string[];
  now?: () => number;
  nextId?: () => string;
  timeoutMs?: number;
}

/** Builds the runner used by `git/generateCommitMessage` and friends. */
export function createStructuredCodexRunner(options: StructuredCodexOptions): StructuredCodexRunner {
  const commands = options.commands ?? ["codex"];
  const now = options.now ?? (() => Date.now());
  const nextId = options.nextId ?? (() => String(now()));
  const timeoutMs = options.timeoutMs ?? CODEX_EXEC_TIMEOUT_MS;

  return async function runStructured(request) {
    const directory = joinPath(options.tempRoot, `draft-${nextId()}`);
    await options.mkdir(directory);
    const schemaPath = joinPath(directory, "schema.json");
    const outputPath = joinPath(directory, "output.json");
    await options.writeFile(schemaPath, JSON.stringify(request.schema));

    let lastError: Error | null = null;
    for (const command of commands) {
      try {
        await spawnCodexExec({
          spawn: options.spawn,
          command,
          cwd: request.cwd,
          model: request.model,
          prompt: request.prompt,
          schemaPath,
          outputPath,
          timeoutMs,
        });
        const text = (await options.readFile(outputPath)).trim();
        if (!text) throw new Error("Codex CLI returned an empty structured response.");
        return JSON.parse(text) as Record<string, unknown>;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        // Only a missing binary is worth retrying with the next candidate.
        if (!/ENOENT|not found/i.test(lastError.message)) throw lastError;
      }
    }
    if (options.removeDirectory) await options.removeDirectory(directory).catch(() => undefined);
    throw lastError ?? new Error("Codex CLI is not available on this Mac.");
  };
}

function spawnCodexExec(input: {
  spawn: ExecSpawner;
  command: string;
  cwd: string;
  model: string;
  prompt: string;
  schemaPath: string;
  outputPath: string;
  timeoutMs: number;
}): Promise<void> {
  const args = [
    "exec",
    "--ephemeral",
    "-C",
    input.cwd,
    "-m",
    input.model,
    "--output-schema",
    input.schemaPath,
    "-o",
    input.outputPath,
    "-",
  ];
  return new Promise((resolve, reject) => {
    let child: ExecProcess;
    try {
      child = input.spawn(input.command, args, { cwd: input.cwd, stdin: "pipe" });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      finish(new Error("Codex CLI timed out while generating the draft."));
    }, input.timeoutMs);

    child.onStdout((chunk) => {
      stdout += chunk;
    });
    child.onStderr((chunk) => {
      stderr += chunk;
    });
    child.onExit((result) => {
      clearTimeout(timer);
      if (result.error) {
        finish(new Error(result.error));
        return;
      }
      if (result.code !== 0) {
        const detail = lastLine(stderr) || lastLine(stdout);
        const suffix = detail ? ` ${detail}` : "";
        finish(new Error(result.signal
          ? `Codex CLI was interrupted while generating the draft.${suffix}`
          : `Codex CLI exited with code ${result.code} while generating the draft.${suffix}`));
        return;
      }
      finish();
    });

    Promise.resolve(child.write(input.prompt))
      .then(() => child.end())
      .catch((error: unknown) => {
        clearTimeout(timer);
        finish(error instanceof Error ? error : new Error(String(error)));
      });
  });
}

function lastLine(text: string): string {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1] : "";
}

/** Wraps the GitHub CLI for `git/createPullRequest`. */
export function createGitHubCliRunner(options: {
  run: (command: string, args: string[], options: { cwd: string; timeoutMs: number }) => Promise<{
    code?: number | null;
    stdout: string;
    stderr: string;
  }>;
  command?: string;
  timeoutMs?: number;
}): GitHubCliRunner {
  const command = options.command ?? "gh";
  const timeoutMs = options.timeoutMs ?? GITHUB_CLI_TIMEOUT_MS;
  return async (args, cwd) => {
    const result = await options.run(command, args, { cwd, timeoutMs });
    if ((result.code ?? 0) !== 0) {
      const detail = lastLine(result.stderr) || lastLine(result.stdout) || `${command} exited with code ${result.code}`;
      throw new Error(detail);
    }
    return result.stdout;
  };
}
