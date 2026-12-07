// Thread row enrichment: fork provenance from the rollout head, and the
// checkout a Codex-managed worktree came from. Both read through an injected
// filesystem, so the tests stay offline and deterministic.

import { expect, test } from "nsh/test";
import {
  createThreadProvenanceEnricher,
  createWorktreeOriginEnricher,
  isThreadRowMethod,
  managedWorktreeRoots,
  owningCheckoutRoot,
  parseSessionMetaProvenance,
  resolveManagedWorktreeScope,
} from "../src/bridge/thread-meta";
import type { ThreadMetaFileSystem } from "../src/bridge/thread-meta";

function memoryFs(initial: {
  heads?: Record<string, string>;
  texts?: Record<string, string>;
  directories?: string[];
}): ThreadMetaFileSystem & { headReads: string[] } {
  const headReads: string[] = [];
  return {
    headReads,
    readHead: async (path: string) => {
      headReads.push(path);
      const value = initial.heads?.[path];
      if (value === undefined) throw new Error(`ENOENT: ${path}`);
      return value;
    },
    readText: async (path: string) => {
      const value = initial.texts?.[path];
      if (value === undefined) throw new Error(`ENOENT: ${path}`);
      return value;
    },
    isDirectory: async (path: string) => (initial.directories ?? []).includes(path),
  };
}

const sessionMeta = (payload: Record<string, unknown>): string =>
  `${JSON.stringify({ type: "session_meta", payload })}\n`;

test("session_meta provenance is read from the rollout head", () => {
  const head = [
    JSON.stringify({ type: "turn_context", payload: { cwd: "/work/app" } }),
    sessionMeta({ id: "th_1", forked_from_id: "th_0", thread_source: "automation" }),
    sessionMeta({ id: "th_2" }),
  ].join("\n");
  const provenance = parseSessionMetaProvenance(head);
  expect(provenance.threadId).toBe("th_1");
  expect(provenance.forkedFromId).toBe("th_0");
  expect(provenance.threadSource).toBe("automation");

  // camelCase spellings from newer builds, and no session_meta at all.
  expect(parseSessionMetaProvenance(sessionMeta({ threadId: "th_3", forkedFromId: "th_9" })))
    .toEqual({ threadId: "th_3", forkedFromId: "th_9", threadSource: "" });
  expect(parseSessionMetaProvenance(`${JSON.stringify({ type: "turn_context" })}\n`))
    .toEqual({ threadId: "", forkedFromId: "", threadSource: "" });
  // A half-written first line must not poison the read.
  expect(parseSessionMetaProvenance(`{"type":"session_me\n${sessionMeta({ id: "th_4" })}`).threadId)
    .toBe("th_4");
});

test("provenance fills only the gaps app-server left and caches successful reads", async () => {
  const fs = memoryFs({
    heads: { "/sessions/th_1.jsonl": sessionMeta({ id: "th_1", forked_from_id: "th_0", thread_source: "automation" }) },
  });
  const enricher = createThreadProvenanceEnricher({ fs });

  const envelope = {
    id: 1,
    result: {
      data: [
        { id: "th_1", path: "/sessions/th_1.jsonl", forkedFromId: null, threadSource: null },
        { id: "th_2", path: "/sessions/missing.jsonl" },
        { id: "th_3", forkedFromId: "kept", threadSource: "desktop", path: "/sessions/th_1.jsonl" },
      ],
    },
  };
  const enriched = await enricher.enrich("thread/list", envelope) as typeof envelope;
  expect(enriched.result.data[0].forkedFromId).toBe("th_0");
  expect(enriched.result.data[0].threadSource).toBe("automation");
  // An unreadable rollout leaves the row untouched and is retried next time.
  expect((enriched.result.data[1] as { forkedFromId?: string }).forkedFromId).toBe(undefined);
  // What app-server resolved always wins.
  expect(enriched.result.data[2].forkedFromId).toBe("kept");
  expect(enriched.result.data[2].threadSource).toBe("desktop");

  expect(fs.headReads.length).toBe(2);
  await enricher.enrich("thread/list", envelope);
  // th_1 is cached; the failed th_2 read is retried, so only that one re-reads.
  expect(fs.headReads.length).toBe(3);
  expect(enricher.cacheSize()).toBe(1);
});

test("thread/read and thread/resume are enriched through result.thread", async () => {
  const fs = memoryFs({
    heads: { "/s.jsonl": sessionMeta({ id: "th_5", thread_source: "cli" }) },
  });
  const enricher = createThreadProvenanceEnricher({ fs });
  const read = await enricher.enrich("thread/read", {
    id: 2,
    result: { thread: { id: "th_5", path: "/s.jsonl" } },
  }) as { result: { thread: Record<string, unknown> } };
  expect(read.result.thread.threadSource).toBe("cli");

  const untouched = { id: 3, error: { message: "nope" } };
  expect(await enricher.enrich("thread/read", untouched)).toEqual(untouched);
  expect(isThreadRowMethod("thread/start")).toBe(false);
});

test("a managed worktree resolves to the checkout it was cut from", () => {
  const roots = ["/Users/me/.codex/worktrees"];
  const scope = resolveManagedWorktreeScope("/Users/me/.codex/worktrees/tok1/remodex", roots);
  expect(scope?.worktreeRoot).toBe("/Users/me/.codex/worktrees/tok1/remodex");
  expect(scope?.relativePath).toBe("");
  // A chat scoped inside the worktree still belongs to it.
  const nested = resolveManagedWorktreeScope("/Users/me/.codex/worktrees/tok1/remodex/packages/app", roots);
  expect(nested?.relativePath).toBe("packages/app");
  // Ordinary checkouts and the root itself are not worktrees.
  expect(resolveManagedWorktreeScope("/Users/me/work/remodex", roots)).toBe(null);
  expect(resolveManagedWorktreeScope("/Users/me/.codex/worktrees/tok1", roots)).toBe(null);

  expect(owningCheckoutRoot(
    "/Users/me/.codex/worktrees/tok1/remodex",
    "gitdir: /Users/me/work/remodex/.git/worktrees/remodex\n",
  )).toBe("/Users/me/work/remodex");
  // A plain repo copied under the worktrees root has no linked-worktree gitdir.
  expect(owningCheckoutRoot("/w", "gitdir: /Users/me/work/remodex/.git\n")).toBe("");
  expect(owningCheckoutRoot("/w", "not a gitfile")).toBe("");

  expect(managedWorktreeRoots("/Users/me/.codex")).toEqual(["/Users/me/.codex/worktrees"]);
  expect(managedWorktreeRoots("/c/Codex", "/c/Codex/worktrees"))
    .toEqual(["/c/Codex/worktrees"]);
});

test("worktree rows get their origin checkout and subdirectories are mirrored", async () => {
  const fs = memoryFs({
    texts: {
      "/home/.codex/worktrees/tok1/remodex/.git": "gitdir: /work/remodex/.git/worktrees/remodex\n",
      "/home/.codex/worktrees/tok2/other/.git": "gitdir: /work/other/.git/worktrees/other\n",
    },
    directories: ["/work/remodex/packages/app"],
  });
  const enricher = createWorktreeOriginEnricher({ fs, worktreesRoots: ["/home/.codex/worktrees"] });
  const envelope = {
    id: 4,
    result: {
      items: [
        { id: "a", cwd: "/home/.codex/worktrees/tok1/remodex" },
        { id: "b", cwd: "/home/.codex/worktrees/tok1/remodex/packages/app" },
        { id: "c", cwd: "/home/.codex/worktrees/tok1/remodex/packages/missing" },
        { id: "d", cwd: "/work/plain" },
        { id: "e", cwd: "/home/.codex/worktrees/gone/repo" },
        { id: "f", cwd: "/home/.codex/worktrees/tok2/other", worktreeOriginPath: "/kept" },
      ],
    },
  };
  const enriched = await enricher.enrich("thread/list", envelope) as typeof envelope;
  expect(enriched.result.items[0].worktreeOriginPath).toBe("/work/remodex");
  // A package-scoped chat mirrors the subdirectory when it exists…
  expect(enriched.result.items[1].worktreeOriginPath).toBe("/work/remodex/packages/app");
  // …and falls back to the checkout root when it does not.
  expect(enriched.result.items[2].worktreeOriginPath).toBe("/work/remodex");
  // Threads outside the worktrees root keep no origin.
  expect((enriched.result.items[3] as { worktreeOriginPath?: string }).worktreeOriginPath).toBe(undefined);
  // A removed worktree (no `.git` file) leaves the row standalone.
  expect((enriched.result.items[4] as { worktreeOriginPath?: string }).worktreeOriginPath).toBe(undefined);
  // An origin app-server already resolved is never overwritten.
  expect(enriched.result.items[5].worktreeOriginPath).toBe("/kept");
});
