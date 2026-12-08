// The folder picker's parsing and labels, exercised without a Mac: the bridge
// answers `project/*`, and these only have to survive what it actually sends.

import { expect, test } from "nsh/test";
import {
  createdFolderPath,
  folderChoiceLabel,
  folderListing,
  folderTrail,
  matchFolderEntries,
  quickFolders,
  shortFolderPath,
} from "../src/ui/phone-projects";

test("quick locations keep the Mac's labels and drop entries without a path", () => {
  const folders = quickFolders({
    locations: [
      { id: "home", label: "Home", path: "/Users/me" },
      { id: "developer", label: "Developer", path: "/Users/me/Developer" },
      { id: "broken", label: "Broken" },
    ],
  });
  expect(folders).toEqual([
    { id: "home", label: "Home", path: "/Users/me" },
    { id: "developer", label: "Developer", path: "/Users/me/Developer" },
  ]);

  // A bridge that answers with a bare array still works, and a nameless folder
  // is labelled with its last segment.
  expect(quickFolders([{ path: "/tmp/work" }])).toEqual([
    { id: "/tmp/work", label: "work", path: "/tmp/work" },
  ]);
  expect(quickFolders(null)).toEqual([]);
});

test("a listing sorts its folders and keeps the way up", () => {
  const listing = folderListing({
    path: "/Users/me/app",
    parentPath: "/Users/me",
    entries: [
      { name: "src", path: "/Users/me/app/src", isSymlink: false },
      { name: "Docs", path: "/Users/me/app/Docs", isSymlink: false },
      { path: "/Users/me/app/packages" },
      { name: "no-path" },
    ],
  });
  expect(listing).toEqual({
    path: "/Users/me/app",
    parentPath: "/Users/me",
    entries: [
      { name: "Docs", path: "/Users/me/app/Docs" },
      { name: "packages", path: "/Users/me/app/packages" },
      { name: "src", path: "/Users/me/app/src" },
    ],
  });

  // The home directory has nothing above it, and a reply without a path is unusable.
  expect(folderListing({ path: "/Users/me", entries: [] })?.parentPath).toBe(null);
  expect(folderListing({ entries: [] })).toBe(null);
});

test("paths shorten against the home directory and trail down to a folder", () => {
  expect(shortFolderPath("/Users/me/Developer/app", "/Users/me")).toBe("~/Developer/app");
  expect(shortFolderPath("/Users/me", "/Users/me")).toBe("~");
  expect(shortFolderPath("/Users/me", "/Users/me/")).toBe("~");
  expect(shortFolderPath("/opt/other", "/Users/me")).toBe("/opt/other");
  expect(shortFolderPath("  ", "/Users/me")).toBe("");

  expect(folderTrail("/Users/me/app")).toEqual([
    { label: "Users", path: "/Users" },
    { label: "me", path: "/Users/me" },
    { label: "app", path: "/Users/me/app" },
  ]);
  expect(folderTrail("")).toEqual([]);
});

test("a query narrows the folders without reordering them", () => {
  const entries = [
    { name: "Docs", path: "/a/Docs" },
    { name: "developer", path: "/a/developer" },
    { name: "src", path: "/a/src" },
  ];
  expect(matchFolderEntries(entries, "de").map((entry) => entry.name)).toEqual(["developer"]);
  expect(matchFolderEntries(entries, "  ").length).toBe(3);
  expect(matchFolderEntries(entries, "nothing").length).toBe(0);
});

test("the chosen folder reads as a short label, and a created folder reports its path", () => {
  expect(folderChoiceLabel("/Users/me/app", "/Users/me")).toBe("~/app");
  expect(folderChoiceLabel("", "/Users/me")).toBe("the Mac's default folder");
  expect(createdFolderPath({ path: "/Users/me/app/notes", parentPath: "/Users/me/app", name: "notes" })).toBe(
    "/Users/me/app/notes",
  );
  expect(createdFolderPath({ created: false })).toBe(null);
});
