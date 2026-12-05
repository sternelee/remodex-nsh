// Unit tests for timestamp parsing and JSON helpers.

import { test, expect } from "nsh/test";
import {
  decodeUnixTimestamp,
  parseIsoTimestamp,
  parseTimestamp,
  isTrustworthyServerDate,
  formatRelativeAge,
  TRUSTWORTHY_DATE_FLOOR_MS,
} from "../src/core/time";
import {
  parseJsonObject,
  safeParseJson,
  getPath,
  firstString,
  stableStringify,
  toPreview,
  asNumber,
} from "../src/core/json";

test("parseTimestamp handles Unix seconds", () => {
  expect(parseTimestamp(1_700_000_000)).toBe(1_700_000_000_000);
  expect(parseTimestamp("1700000000")).toBe(1_700_000_000_000);
});

test("parseTimestamp scales milliseconds, microseconds and nanoseconds", () => {
  expect(parseTimestamp(1_700_000_000_000)).toBe(1_700_000_000_000);
  expect(parseTimestamp(1_700_000_000_000_000)).toBe(1_700_000_000_000);
  expect(parseTimestamp(1_700_000_000_000_000_000)).toBe(1_700_000_000_000);
  expect(decodeUnixTimestamp(-1_700_000_000_000)).toBe(-1_700_000_000_000);
});

test("parseTimestamp handles ISO strings with fractions and offsets", () => {
  expect(parseIsoTimestamp("2023-11-14T22:13:20Z")).toBe(1_700_000_000_000);
  expect(parseIsoTimestamp("2023-11-14T22:13:20.250Z")).toBe(1_700_000_000_250);
  expect(parseIsoTimestamp("2023-11-15T00:13:20+02:00")).toBe(1_700_000_000_000);
  expect(parseIsoTimestamp("2023-11-14T17:13:20-05:00")).toBe(1_700_000_000_000);
  expect(parseIsoTimestamp("2023-11-14 22:13:20")).toBe(1_700_000_000_000);
});

test("parseTimestamp rejects blanks and junk", () => {
  expect(parseTimestamp("")).toBe(null);
  expect(parseTimestamp("   ")).toBe(null);
  expect(parseTimestamp(undefined)).toBe(null);
  expect(parseTimestamp(null)).toBe(null);
  expect(parseTimestamp("not-a-date")).toBe(null);
  expect(parseTimestamp(Number.NaN)).toBe(null);
});

test("placeholder dates are not trustworthy", () => {
  expect(isTrustworthyServerDate(TRUSTWORTHY_DATE_FLOOR_MS - 1)).toBe(false);
  expect(isTrustworthyServerDate(1_700_000_000_000)).toBe(true);
});

test("formatRelativeAge buckets", () => {
  const now = 1_700_000_000_000;
  expect(formatRelativeAge(now - 5_000, now)).toBe("now");
  expect(formatRelativeAge(now - 3 * 60_000, now)).toBe("3m");
  expect(formatRelativeAge(now - 5 * 3_600_000, now)).toBe("5h");
  expect(formatRelativeAge(now - 4 * 86_400_000, now)).toBe("4d");
  expect(formatRelativeAge(now - 21 * 86_400_000, now)).toBe("3w");
  expect(formatRelativeAge(now - 400 * 86_400_000, now)).toBe("1y");
});

test("JSON helpers tolerate malformed input", () => {
  expect(safeParseJson("{oops")).toBe(null);
  expect(safeParseJson("[1,2]")).toEqual([1, 2]);
  expect(parseJsonObject("[1]")).toBe(null);
  expect(parseJsonObject('{"a":1}')).toEqual({ a: 1 });
  expect(getPath({ a: { b: [{ c: "x" }] } }, "a", "b")).toEqual([{ c: "x" }]);
  expect(getPath({ a: 1 }, "a", "b")).toBe(undefined);
  expect(getPath(null, "a")).toBe(undefined);
  expect(asNumber("12")).toBe(12);
  expect(asNumber(" ")).toBe(null);
});

test("firstString skips blank candidates", () => {
  expect(firstString({ a: "", b: "  ", c: "hit" }, ["a", "b", "c"])).toBe("hit");
  expect(firstString({}, ["a"])).toBe("");
});

test("stableStringify sorts keys so cache keys stay stable", () => {
  expect(stableStringify({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  expect(stableStringify({ a: 1, b: { d: 4, c: 3 } })).toBe('{"a":1,"b":{"c":3,"d":4}}');
});

test("toPreview collapses whitespace and truncates", () => {
  expect(toPreview("  hello\n\nworld  ")).toBe("hello world");
  expect(toPreview("abcdef", 4)).toBe("abc…");
});
