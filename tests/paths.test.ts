import { expect, test } from "nsh/test";
import {
  basenamePath,
  dirnamePath,
  expandHomePath,
  extnamePath,
  isAbsolutePath,
  isPathInside,
  joinPath,
  normalizePath,
  resolvePath,
} from "../src/core/paths";

test("paths normalize dot and parent segments", () => {
  expect(normalizePath("/a//b/./c/../d")).toBe("/a/b/d");
  expect(normalizePath("a/b/../..")).toBe(".");
  expect(normalizePath("../a/./b")).toBe("../a/b");
  expect(normalizePath("/")).toBe("/");
  expect(normalizePath("")).toBe(".");
});

test("absolute paths, joins and resolution", () => {
  expect(isAbsolutePath("/tmp/x")).toBe(true);
  expect(isAbsolutePath("tmp/x")).toBe(false);
  expect(joinPath("/a", "b", "c/d")).toBe("/a/b/c/d");
  expect(joinPath("", "")).toBe("");
  expect(resolvePath("/workspace", "src/index.ts")).toBe("/workspace/src/index.ts");
  expect(resolvePath("/workspace", "/etc/hosts")).toBe("/etc/hosts");
});

test("dirname, basename and extension follow POSIX rules", () => {
  expect(dirnamePath("/a/b/c.txt")).toBe("/a/b");
  expect(dirnamePath("/a")).toBe("/");
  expect(dirnamePath("a.txt")).toBe(".");
  expect(basenamePath("/a/b/c.txt")).toBe("c.txt");
  expect(extnamePath("/a/b/c.txt")).toBe(".txt");
  expect(extnamePath("/a/b/.env")).toBe("");
  expect(extnamePath("/a/b/c")).toBe("");
});

test("containment checks treat the root itself as inside", () => {
  expect(isPathInside("/a/b", "/a/b")).toBe(true);
  expect(isPathInside("/a/b", "/a/b/c")).toBe(true);
  expect(isPathInside("/a/b", "/a/bc")).toBe(false);
  expect(isPathInside("/", "/etc/hosts")).toBe(true);
});

test("tilde expansion uses the home directory", () => {
  expect(expandHomePath("~/Code", "/Users/dev")).toBe("/Users/dev/Code");
  expect(expandHomePath("~", "/Users/dev")).toBe("/Users/dev");
  expect(expandHomePath("~/Code", null)).toBe("~/Code");
  expect(expandHomePath("/tmp", "/Users/dev")).toBe("/tmp");
});
