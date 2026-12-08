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

test("a query narrows by token or by title", () => {
  expect(slashCommandChoices("co", 9).map((command) => command.token)).toEqual(["code-review", "compact"]);
  expect(slashCommandChoices("fork", 9).map((command) => command.token)).toEqual(["fork"]);
  expect(slashCommandChoices("", 3).length).toBe(3);
  expect(slashCommandChoices("nope").length).toBe(0);
});

test("choosing a prompt keeps the surrounding text and drops the token", () => {
  const review = SLASH_COMMANDS.find((command) => command.token === "code-review")!;
  expect(draftAfterCommand("/code-review", review)).toBe(review.prompt);
  expect(draftAfterCommand("please /code-review", review)).toBe(`please ${review.prompt}`);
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
