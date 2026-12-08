// Thread history paging: the runtime pages turns newest-first and older
// runtimes cannot page at all, so both the decode and the fallback detection
// are pinned here.
import { expect, test } from "nsh/test";
import {
  chronologicalTurns,
  decodeTurnsPage,
  OLDER_TURN_PAGE_SIZE,
  threadMetadataFromRead,
  threadObjectFromTurns,
  TURN_PAGE_SIZE,
  turnPaginationUnsupported,
  turnsListCursor,
  turnsListParams,
} from "../src/ui/thread-paging";

test("a turns page decodes from data, items or turns and keeps the cursor", () => {
  const fromData = decodeTurnsPage({ data: [{ id: "t2" }, { id: "t1" }], nextCursor: "c1" });
  expect(fromData.turns.length).toBe(2);
  expect(fromData.nextCursor).toBe("c1");
  expect(fromData.provisional).toBe(false);

  const fromItems = decodeTurnsPage({ items: [{ id: "t1" }], next_cursor: "c2" });
  expect(fromItems.nextCursor).toBe("c2");

  const fromTurns = decodeTurnsPage({ turns: [{ id: "t1" }] });
  expect(fromTurns.turns.length).toBe(1);
  expect(fromTurns.nextCursor).toBe(null);
  expect(fromTurns.provisional).toBe(false);
});

test("a JSONL fallback page is marked provisional", () => {
  const page = decodeTurnsPage({ data: [], remodexJsonlFallback: true });
  expect(page.provisional).toBe(true);
  expect(page.turns.length).toBe(0);
});

test("a page without a payload or turns throws the runtime's wording", () => {
  let missingPayload = "";
  try {
    decodeTurnsPage(null);
  } catch (error) {
    missingPayload = error instanceof Error ? error.message : String(error);
  }
  expect(missingPayload).toBe("thread/turns/list response missing payload");

  let missingData = "";
  try {
    decodeTurnsPage({ nextCursor: "c1" });
  } catch (error) {
    missingData = error instanceof Error ? error.message : String(error);
  }
  expect(missingData).toBe("thread/turns/list response missing data array");
});

test("the cursor is read from flat, nested and object shapes", () => {
  expect(turnsListCursor({ nextCursor: "a" })).toBe("a");
  expect(turnsListCursor({ next_cursor: "b" })).toBe("b");
  expect(turnsListCursor({ pagination: { nextCursor: "c" } })).toBe("c");
  expect(turnsListCursor({ nextCursor: { cursor: "d" } })).toBe("d");
  expect(turnsListCursor({ nextCursor: { value: "e" } })).toBe("e");
  expect(turnsListCursor({})).toBe(null);
});

test("the request asks for newest-first full items and omits an empty cursor", () => {
  const first = turnsListParams("th_1");
  expect(first.threadId).toBe("th_1");
  expect(first.limit).toBe(TURN_PAGE_SIZE);
  expect(first.sortDirection).toBe("desc");
  expect(first.itemsView).toBe("full");
  expect("cursor" in first).toBe(false);

  const older = turnsListParams("th_1", { limit: OLDER_TURN_PAGE_SIZE, cursor: "c1" });
  expect(older.limit).toBe(OLDER_TURN_PAGE_SIZE);
  expect(older.cursor).toBe("c1");
});

test("a descending page is reversed for the timeline", () => {
  const turns = [{ id: "t3" }, { id: "t2" }, { id: "t1" }];
  expect(chronologicalTurns(turns).map((turn) => (turn as { id: string }).id)).toEqual(["t1", "t2", "t3"]);
  // The caller's array is untouched, so a retry can reuse it.
  expect(turns[0]!.id).toBe("t3");
});

test("a refusal to page turns is recognised, an unrelated failure is not", () => {
  expect(turnPaginationUnsupported({ code: -32601, message: "Method not found" })).toBe(true);
  expect(turnPaginationUnsupported(new Error("unknown method thread/turns/list"))).toBe(true);
  expect(turnPaginationUnsupported(new Error("thread/turns/list response missing data array"))).toBe(true);
  expect(turnPaginationUnsupported(new Error("unsupported pagination for turns/list"))).toBe(true);
  expect(turnPaginationUnsupported(new Error("Unknown field excludeturns in params"))).toBe(true);
  expect(turnPaginationUnsupported(new Error("Thread th_1 not found"))).toBe(false);
  expect(turnPaginationUnsupported(new Error("Codex request timed out: thread/turns/list"))).toBe(false);
});

test("metadata is read from the thread row or a flat reply", () => {
  expect(threadMetadataFromRead({ thread: { id: "th_1", title: "Task" } })).toEqual({ id: "th_1", title: "Task" });
  expect(threadMetadataFromRead({ id: "th_2", cwd: "/tmp" })).toEqual({ id: "th_2", cwd: "/tmp" });
  expect(threadMetadataFromRead({})).toBe(null);
  expect(threadMetadataFromRead(null)).toBe(null);
});

test("a turn list is wrapped in the thread shape the model reads", () => {
  const wrapped = threadObjectFromTurns("th_1", [{ id: "t1" }]);
  expect(wrapped.id).toBe("th_1");
  expect((wrapped.turns as unknown[]).length).toBe(1);
});
