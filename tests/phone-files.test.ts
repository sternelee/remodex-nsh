// File autocomplete: reply shapes, ranking, and what a tap inserts.

import { expect, test } from "nsh/test";
import {
  decodeFileMatches,
  fileMatchDetail,
  fileMatchLabel,
  fileQueryFor,
  insertFileMention,
  normalizeRoot,
  rankFileMatches,
  relativeToRoot,
} from "../src/ui/phone-files";

test("a match trims the root off and keeps the score", () => {
  const match = decodeFileMatches(
    {
      files: [
        { root: "/repo", path: "/repo/src/ui/app.ts", fileName: "app.ts", score: 92.5, indices: [4, 5] },
        { root: "/repo", path: "/elsewhere/b.ts" },
      ],
    } as never,
    "/repo"
  );
  expect(match.length).toBe(2);
  expect(match[0]?.path).toBe("src/ui/app.ts");
  expect(match[0]?.absolutePath).toBe("/repo/src/ui/app.ts");
  expect(match[0]?.fileName).toBe("app.ts");
  expect(match[0]?.score).toBe(92.5);
  expect(match[0]?.indices).toEqual([4, 5]);
  // A match outside the root keeps its absolute path and gets its file name.
  expect(match[1]?.path).toBe("/elsewhere/b.ts");
  expect(match[1]?.fileName).toBe("b.ts");
  expect(match[1]?.score).toBe(0);
  expect(match[1]?.indices).toEqual([]);
});

test("every container shape the app-server has used decodes", () => {
  expect(decodeFileMatches({ files: [{ path: "/r/a.ts", root: "/r" }] } as never).length).toBe(1);
  expect(decodeFileMatches({ matches: [{ path: "/r/b.ts", root: "/r" }] } as never).length).toBe(1);
  expect(decodeFileMatches([{ path: "/r/c.ts", root: "/r" }] as never).length).toBe(1);
  // No container at all is "no matches", not a crash.
  expect(decodeFileMatches({} as never)).toEqual([]);
  expect(decodeFileMatches(null)).toEqual([]);
  // A malformed entry is dropped, not turned into a blank row.
  expect(decodeFileMatches({ files: [{ path: "" }, { root: "/r" }] } as never)).toEqual([]);
  // The fallback root applies when the reply omits it.
  expect(decodeFileMatches({ files: [{ path: "/r/d.ts" }] } as never, "/r")[0]?.path).toBe("d.ts");
});

test("roots normalize the way the original resolver does", () => {
  expect(normalizeRoot("/repo///")).toBe("/repo");
  expect(normalizeRoot("/")).toBe("/");
  expect(normalizeRoot("  ")).toBe("");
  expect(normalizeRoot("repo")).toBe("repo");

  expect(relativeToRoot("/repo/src/a.ts", "/repo")).toBe("src/a.ts");
  expect(relativeToRoot("/repo/src/a.ts", "/repo/")).toBe("src/a.ts");
  expect(relativeToRoot("/repo/src/a.ts", "/")).toBe("repo/src/a.ts");
  expect(relativeToRoot("/other/a.ts", "/repo")).toBe("/other/a.ts");
  expect(relativeToRoot("  /repo/a.ts  ", "/repo")).toBe("a.ts");
  // Without a root the path is already relative and left alone.
  expect(relativeToRoot("src/a.ts", "")).toBe("src/a.ts");
  expect(relativeToRoot("", "/repo")).toBe("");
});

test("ranking prefers score, then the shorter path", () => {
  const matches = [
    { root: "/r", absolutePath: "/r/a/b/c/deep.ts", path: "a/b/c/deep.ts", fileName: "deep.ts", score: 10, indices: [] },
    { root: "/r", absolutePath: "/r/z.ts", path: "z.ts", fileName: "z.ts", score: 10, indices: [] },
    { root: "/r", absolutePath: "/r/best.ts", path: "best.ts", fileName: "best.ts", score: 90, indices: [] },
    { root: "/r", absolutePath: "/r/b.ts", path: "b.ts", fileName: "b.ts", score: 10, indices: [] },
  ];
  expect(rankFileMatches(matches).map((entry) => entry.fileName)).toEqual(["best.ts", "b.ts", "z.ts", "deep.ts"]);
  expect(rankFileMatches(matches, 2).length).toBe(2);
  expect(rankFileMatches(matches, 0)).toEqual([]);
  // Ranking must not reorder the caller's array.
  expect(matches[0]?.fileName).toBe("deep.ts");
});

test("the query follows the trailing @token", () => {
  expect(fileQueryFor("@src")).toBe("src");
  expect(fileQueryFor("look at @src/ui/a")).toBe("src/ui/a");
  expect(fileQueryFor("text @")).toBe(null);
  expect(fileQueryFor("no token here")).toBe(null);
  expect(fileQueryFor("mail me @")).toBe(null);
  // A newline ends the token, so a multi-line draft does not search the last line.
  expect(fileQueryFor("line one\nplain")).toBe(null);
});

test("inserting a match replaces the token and leaves the rest alone", () => {
  expect(insertFileMention("@src/ui", "src/ui/app.ts")).toBe("@src/ui/app.ts ");
  expect(insertFileMention("look at @src", "src/app.ts")).toBe("look at @src/app.ts ");
  expect(insertFileMention("no token", "src/app.ts")).toBe("no token @src/app.ts ");
  expect(insertFileMention("", "a.ts")).toBe("@a.ts ");
  // Only the trailing token goes; earlier text is preserved verbatim.
  expect(insertFileMention("keep @me please @src", "src/b.ts")).toBe("keep @me please @src/b.ts ");
});

test("rows show the file name over its folder", () => {
  const match = {
    root: "/r",
    absolutePath: "/r/src/ui/app.ts",
    path: "src/ui/app.ts",
    fileName: "app.ts",
    score: 1,
    indices: [],
  };
  expect(fileMatchLabel(match)).toBe("app.ts");
  expect(fileMatchDetail(match)).toBe("src/ui");
  expect(fileMatchDetail({ ...match, path: "app.ts", fileName: "app.ts" })).toBe(".");
});
