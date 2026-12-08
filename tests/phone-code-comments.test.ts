import { expect, test } from "nsh/test";
import {
  findingLabel,
  findingLocation,
  parseCodeComments,
  sortFindings,
} from "../src/ui/phone-code-comments";

const REVIEW = `I looked at the change.

::code-comment{title="[P1] Unbounded read" body="This loop reads until EOF." file="src/bridge/revert.ts" start=12 end=18 confidence=0.9}
::code-comment{title="Missing test" body="No test covers the empty patch." file="tests/revert.test.ts"}

That is all.`;

test("directives become findings and leave the prose behind", () => {
  const parsed = parseCodeComments(REVIEW);
  expect(parsed.findings.length).toBe(2);
  expect(parsed.text).toBe("I looked at the change.\n\nThat is all.");
  const [first, second] = parsed.findings;
  expect(first?.title).toBe("Unbounded read");
  expect(first?.priority).toBe(1);
  expect(first?.file).toBe("src/bridge/revert.ts");
  expect(first?.startLine).toBe(12);
  expect(first?.endLine).toBe(18);
  expect(first?.confidence).toBe(0.9);
  expect(second?.priority).toBe(null);
  expect(second?.startLine).toBe(null);
});

test("an explicit priority wins over the title's prefix", () => {
  const parsed = parseCodeComments(
    '::code-comment{title="[P1] Slow path" body="It is O(n^2)." file="a.ts" priority=3 start=4}'
  );
  expect(parsed.findings[0]?.priority).toBe(3);
  expect(parsed.findings[0]?.title).toBe("Slow path");
  expect(parsed.text).toBe("");
});

test("quoted bodies may hold braces, quotes and commas", () => {
  const parsed = parseCodeComments(
    'before ::code-comment{title="T" body="map { a } then \\"b\\", c" file="x.ts"} after'
  );
  expect(parsed.findings.length).toBe(1);
  expect(parsed.findings[0]?.body).toBe('map { a } then "b", c');
  expect(parsed.text).toBe("before  after");
});

test("a directive missing a required attribute is left as prose", () => {
  const raw = 'prose ::code-comment{title="T" body="B"} more';
  const parsed = parseCodeComments(raw);
  expect(parsed.findings.length).toBe(0);
  expect(parsed.text.includes("::code-comment{")).toBe(true);
});

test("unterminated prose is never consumed", () => {
  const raw = 'text ::code-comment{title="T" body="B" file="a.ts"';
  const parsed = parseCodeComments(raw);
  expect(parsed.findings.length).toBe(0);
  expect(parsed.text).toBe(raw);
  expect(parseCodeComments("no directives here").text).toBe("no directives here");
});

test("labels and ordering put the worst finding first", () => {
  const parsed = parseCodeComments(
    [
      '::code-comment{title="[P2] Later" body="b" file="z.ts" start=9}',
      '::code-comment{title="[P1] Worse" body="b" file="a.ts" start=3 end=5}',
      '::code-comment{title="[P1] Same file, earlier" body="b" file="a.ts" start=1}',
    ].join("\n")
  );
  const sorted = sortFindings(parsed.findings);
  expect(sorted.map((finding) => finding.title)).toEqual(["Same file, earlier", "Worse", "Later"]);
  expect(findingLabel(sorted[1]!)).toBe("P1 · a.ts:3-5");
  expect(findingLabel(sorted[0]!)).toBe("P1 · a.ts:1");
  expect(findingLocation(parsed.findings[0]!)).toBe("z.ts:9");
});
