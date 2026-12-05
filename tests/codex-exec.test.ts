import { expect, test } from "nsh/test";
import {
  CODEX_EXEC_TIMEOUT_MS,
  createGitHubCliRunner,
  createStructuredCodexRunner,
  type ExecProcess,
  type ExecSpawner,
} from "../src/bridge/codex-exec";

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["subject"],
  properties: { subject: { type: "string" } },
};

interface FakeChild extends ExecProcess {
  args: string[];
  written: string[];
  ended: boolean;
  killed: boolean;
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  exit: ((result: { code: number | null; signal?: string | null; error?: string }) => void) | null;
  emitExit(result: { code: number | null; signal?: string | null; error?: string }): void;
}

function fakeChild(command: string, args: string[]): FakeChild {
  const child: FakeChild = {
    args: [`${command} ${args.join(" ")}`, ...args],
    written: [],
    ended: false,
    killed: false,
    stdout: () => undefined,
    stderr: () => undefined,
    exit: null,
    write(text) {
      child.written.push(text);
    },
    end() {
      child.ended = true;
    },
    kill() {
      child.killed = true;
    },
    onStdout(handler) {
      child.stdout = handler;
    },
    onStderr(handler) {
      child.stderr = handler;
    },
    onExit(handler) {
      child.exit = handler;
    },
    emitExit(result) {
      if (child.exit) child.exit(result);
    },
  };
  return child;
}

function createSpawner(): { spawn: ExecSpawner; children: FakeChild[]; commands: string[] } {
  const children: FakeChild[] = [];
  const commands: string[] = [];
  return {
    children,
    commands,
    spawn(command, args) {
      commands.push(command);
      const child = fakeChild(command, args);
      children.push(child);
      return child;
    },
  };
}

interface Files {
  [path: string]: string;
}

function fileSystem(files: Files) {
  const written: Files = {};
  const directories: string[] = [];
  return {
    written,
    directories,
    mkdir: async (path: string) => {
      directories.push(path);
    },
    writeFile: async (path: string, text: string) => {
      written[path] = text;
    },
    readFile: async (path: string) => {
      if (files[path] !== undefined) return files[path];
      if (written[path] !== undefined) return written[path];
      throw new Error(`ENOENT: no such file or directory, open '${path}'`);
    },
  };
}

test("structured runner writes a schema, pipes the prompt and reads the result", async () => {
  const spawner = createSpawner();
  const fs = fileSystem({});
  const runner = createStructuredCodexRunner({
    spawn: spawner.spawn,
    mkdir: fs.mkdir,
    writeFile: fs.writeFile,
    readFile: fs.readFile,
    tempRoot: "/data/tmp",
    nextId: () => "abc",
  });

  const pending = runner({ cwd: "/repo", model: "gpt-5.4-mini", prompt: "write it", schema });
  await Promise.resolve();
  await Promise.resolve();

  expect(fs.directories).toEqual(["/data/tmp/draft-abc"]);
  expect(fs.written["/data/tmp/draft-abc/schema.json"]).toEqual(JSON.stringify(schema));
  const child = spawner.children[0];
  expect(spawner.commands).toEqual(["codex"]);
  expect(child.args).toEqual([
    "codex exec --ephemeral -C /repo -m gpt-5.4-mini --output-schema /data/tmp/draft-abc/schema.json -o /data/tmp/draft-abc/output.json -",
    "exec",
    "--ephemeral",
    "-C",
    "/repo",
    "-m",
    "gpt-5.4-mini",
    "--output-schema",
    "/data/tmp/draft-abc/schema.json",
    "-o",
    "/data/tmp/draft-abc/output.json",
    "-",
  ]);
  expect(child.written).toEqual(["write it"]);
  await Promise.resolve();
  await Promise.resolve();
  expect(child.ended).toBe(true);

  fs.written["/data/tmp/draft-abc/output.json"] = JSON.stringify({ subject: "Add bridge" });
  child.emitExit({ code: 0 });
  expect(await pending).toEqual({ subject: "Add bridge" });
});

test("structured runner reports empty output and CLI failures", async () => {
  const spawner = createSpawner();
  const fs = fileSystem({});
  const runner = createStructuredCodexRunner({
    spawn: spawner.spawn,
    mkdir: fs.mkdir,
    writeFile: fs.writeFile,
    readFile: fs.readFile,
    tempRoot: "/data/tmp",
    nextId: () => "abc",
  });

  const empty = runner({ cwd: "/repo", model: "m", prompt: "p", schema });
  await Promise.resolve();
  await Promise.resolve();
  fs.written["/data/tmp/draft-abc/output.json"] = "   ";
  spawner.children[0].emitExit({ code: 0 });
  let emptyMessage = "";
  try {
    await empty;
  } catch (error) {
    emptyMessage = error instanceof Error ? error.message : String(error);
  }
  expect(emptyMessage).toEqual("Codex CLI returned an empty structured response.");

  const spawner2 = createSpawner();
  const fs2 = fileSystem({});
  const runner2 = createStructuredCodexRunner({
    spawn: spawner2.spawn,
    mkdir: fs2.mkdir,
    writeFile: fs2.writeFile,
    readFile: fs2.readFile,
    tempRoot: "/data/tmp",
    nextId: () => "def",
  });
  const failed = runner2({ cwd: "/repo", model: "m", prompt: "p", schema });
  await Promise.resolve();
  await Promise.resolve();
  spawner2.children[0].stderr("warning: noisy\nfatal: model unavailable");
  spawner2.children[0].emitExit({ code: 1 });
  let message = "";
  try {
    await failed;
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toEqual("Codex CLI exited with code 1 while generating the draft. fatal: model unavailable");
});

test("structured runner retries the next candidate only for missing binaries", async () => {
  const spawner = createSpawner();
  const fs = fileSystem({});
  const runner = createStructuredCodexRunner({
    spawn: spawner.spawn,
    mkdir: fs.mkdir,
    writeFile: fs.writeFile,
    readFile: fs.readFile,
    tempRoot: "/data/tmp",
    commands: ["codex", "/Applications/Codex.app/Contents/Resources/codex"],
    nextId: () => "ghi",
  });

  const pending = runner({ cwd: "/repo", model: "m", prompt: "p", schema });
  await Promise.resolve();
  await Promise.resolve();
  spawner.children[0].stderr("spawn codex ENOENT");
  spawner.children[0].emitExit({ code: null, error: "spawn codex ENOENT" });
  await Promise.resolve();
  await Promise.resolve();
  expect(spawner.commands).toEqual(["codex", "/Applications/Codex.app/Contents/Resources/codex"]);

  fs.written["/data/tmp/draft-ghi/output.json"] = JSON.stringify({ subject: "ok" });
  spawner.children[1].emitExit({ code: 0 });
  expect(await pending).toEqual({ subject: "ok" });
});

test("structured runner surfaces a timeout", async () => {
  const spawner = createSpawner();
  const fs = fileSystem({});
  const runner = createStructuredCodexRunner({
    spawn: spawner.spawn,
    mkdir: fs.mkdir,
    writeFile: fs.writeFile,
    readFile: fs.readFile,
    tempRoot: "/data/tmp",
    nextId: () => "t",
    timeoutMs: 5,
  });

  const pending = runner({ cwd: "/repo", model: "m", prompt: "p", schema });
  let message = "";
  try {
    await pending;
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toEqual("Codex CLI timed out while generating the draft.");
  expect(spawner.children[0].killed).toBe(true);
  expect(CODEX_EXEC_TIMEOUT_MS).toBe(120_000);
});

test("github cli runner returns stdout and maps failures", async () => {
  const calls: string[] = [];
  const runner = createGitHubCliRunner({
    run: async (command, args, options) => {
      calls.push(`${command} ${args.join(" ")} @ ${options.cwd}`);
      if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: "[]", stderr: "" };
      return { code: 4, stdout: "", stderr: "gh: not logged in" };
    },
  });

  expect(await runner(["pr", "list"], "/repo")).toEqual("[]");
  expect(calls).toEqual(["gh pr list @ /repo"]);
  let message = "";
  try {
    await runner(["pr", "create"], "/repo");
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toEqual("gh: not logged in");
});
