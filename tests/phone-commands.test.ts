import { expect, test } from "nsh/test";
import {
  SLASH_COMMANDS,
  draftAfterCommand,
  slashCommandChoices,
  slashCommandHint,
  slashCommandLabel,
  slashCommandQuery,
  contextStatusLine,
} from "../src/ui/phone-commands";

test("a slash at the start of the draft opens the picker", () => {
  expect(slashCommandQuery("/")).toBe("");
  expect(slashCommandQuery("/co")).toBe("co");
  expect(slashCommandQuery("review this /fo")).toBe("fo");
});

test("ordinary text is not a command", () => {
  expect(slashCommandQuery("")).toBe(null);
  expect(slashCommandQuery("and/or")).toBe(null);
  expect(slashCommandQuery("/compact now")).toBe(null);
  expect(slashCommandQuery("ships 20/30 units")).toBe(null);
});

test("a query narrows by token, by title, or by an older spelling", () => {
  expect(slashCommandChoices("rev", 9).map((command) => command.token)).toEqual(["review"]);
  // The old `/code-review` spelling still finds the command it grew out of.
  expect(slashCommandChoices("code", 9).map((command) => command.token)).toEqual(["review"]);
  expect(slashCommandChoices("co", 9).map((command) => command.token)).toEqual(["review", "compact"]);
  expect(slashCommandChoices("fork", 9).map((command) => command.token)).toEqual(["fork"]);
  expect(slashCommandChoices("", 3).length).toBe(3);
  expect(slashCommandChoices("nope").length).toBe(0);
});

test("choosing a prompt keeps the surrounding text and drops the token", () => {
  const subagents = SLASH_COMMANDS.find((command) => command.token === "subagents")!;
  expect(draftAfterCommand("/subagents", subagents)).toBe(subagents.prompt);
  expect(draftAfterCommand("please /subagents", subagents)).toBe(`please ${subagents.prompt}`);
});

test("a review is an action the runtime starts, like the original", () => {
  const review = SLASH_COMMANDS.find((command) => command.token === "review")!;
  expect(review.kind).toBe("action");
  expect(review.method).toBe("review/start");
  expect(review.aliases).toEqual(["code-review"]);
});

test("choosing an action clears the token without hiding the user's text", () => {
  const compact = SLASH_COMMANDS.find((command) => command.token === "compact")!;
  expect(draftAfterCommand("/compact", compact)).toBe("");
  expect(draftAfterCommand("look /compact", compact)).toBe("look");
  expect(compact.kind).toBe("action");
  expect(compact.method).toBe("thread/compact/start");
});

test("each command says what it will do", () => {
  for (const command of SLASH_COMMANDS) {
    if (command.kind === "action") expect(typeof command.method).toBe("string");
    if (command.kind === "prompt") expect(typeof command.prompt).toBe("string");
    if (command.kind === "notice") expect(typeof slashCommandHint(command)).toBe("string");
  }
  expect(slashCommandHint(SLASH_COMMANDS[0]!)).toBe(null);
  expect(slashCommandLabel(SLASH_COMMANDS.find((command) => command.token === "goal")!)).toBe("/goal  Goal");
});

test("the status command reads the numbers out of whatever shape arrives", () => {
  expect(contextStatusLine({ result: { tokensUsed: 12_000, contextWindow: 48_000 } })).toBe(
    "Context: 12000 of 48000 tokens (25%)."
  );
  expect(contextStatusLine({ usedTokens: 900 })).toBe("Context: 900 tokens used.");
  expect(contextStatusLine({ maxTokens: 200_000 })).toBe("Context window: 200000 tokens.");
  expect(contextStatusLine({})).toBe("The runtime did not report context usage.");
});
