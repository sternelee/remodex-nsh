// Slash commands in the composer: the picker the phone shows while a draft
// starts with "/".
//
// The original app exposes the same seven commands, and the split matters: some
// of them perform an action immediately (compact, fork), some only place text in
// the composer for the user to finish, and some open a surface that already
// exists on this screen. Anything that claims to be an action but really needs
// the user to keep typing would be a lie in a picker, so each command says which
// of the three it is.

export type SlashCommandKind = "action" | "prompt" | "notice";

export interface SlashCommand {
  /** Without the leading slash, as typed. */
  token: string;
  title: string;
  subtitle: string;
  kind: SlashCommandKind;
  /** For `action`: the app-server method the phone calls. */
  method?: string;
  /** For `prompt`: the text placed in the composer. */
  prompt?: string;
  /** For `notice`: what the user should do on this screen instead. */
  hint?: string;
  /** Other spellings that should find this command in the panel. */
  aliases?: string[];
}

export const SLASH_COMMANDS: SlashCommand[] = [
  {
    token: "review",
    // The original app spells it `/review`; the longer name stays reachable so a
    // habit formed here does not dead-end.
    aliases: ["code-review"],
    title: "Code Review",
    subtitle: "Run the reviewer on your local changes",
    kind: "action",
    method: "review/start",
  },
  {
    token: "compact",
    title: "Compact",
    subtitle: "Summarize older context to keep this thread lean",
    kind: "action",
    method: "thread/compact/start",
  },
  {
    token: "fork",
    title: "Fork",
    subtitle: "Fork this thread into a new task",
    kind: "action",
    method: "thread/fork",
  },
  {
    token: "goal",
    title: "Goal",
    subtitle: "Set a persistent goal Codex keeps working toward",
    kind: "notice",
    hint: "Type the goal in this task's goal field below, then press Set goal.",
  },
  {
    token: "status",
    title: "Status",
    subtitle: "Show context usage and rate limits",
    kind: "action",
    method: "thread/contextWindow/read",
  },
  {
    token: "subagents",
    title: "Subagents",
    subtitle: "Insert a canned prompt that asks Codex to delegate work",
    kind: "prompt",
    prompt:
      "Break this task into independent pieces and delegate them to subagents, then report what each one found.",
  },
  {
    token: "feedback",
    title: "Feedback",
    subtitle: "Share feedback on Remodex with the developer",
    kind: "notice",
    hint: "Feedback is sent from the Mac bridge's About card, which has the developer's address.",
  },
];

/** The command token being typed, or null when the caret is not in one. */
export function slashCommandQuery(draft: string): string | null {
  if (!draft) return null;
  // Only the token under the caret counts: "/a b/c" is a slash command, the
  // bare word "and/or" is not.
  const match = /(^|\s)\/([A-Za-z0-9_-]*)$/.exec(draft);
  if (!match) return null;
  return match[2] ?? "";
}

/** Commands for the typed query, in panel order, capped to what fits on screen. */
export function slashCommandChoices(query: string, limit = 4): SlashCommand[] {
  const needle = query.trim().toLowerCase();
  const matches = needle
    ? SLASH_COMMANDS.filter(
        (command) =>
          command.token.startsWith(needle) ||
          command.title.toLowerCase().startsWith(needle) ||
          (command.aliases ?? []).some((alias) => alias.startsWith(needle)),
      )
    : SLASH_COMMANDS;
  return matches.slice(0, Math.max(1, limit));
}

/**
 * The draft after a command is chosen. An action or notice clears the typed
 * token, because the command has been taken; a prompt replaces it with the text
 * the user still has to send.
 */
export function draftAfterCommand(draft: string, command: SlashCommand): string {
  const stripped = draft.replace(/(^|\s)\/[A-Za-z0-9_-]*$/, "$1").replace(/\s+$/, "");
  if (command.kind === "prompt") {
    const prompt = command.prompt ?? "";
    return stripped ? `${stripped} ${prompt}` : prompt;
  }
  return stripped;
}

/** What the phone tells the user after a command that needs no request. */
export function slashCommandHint(command: SlashCommand): string | null {
  return command.kind === "notice" ? (command.hint ?? null) : null;
}

/** The one-line label a picker row shows. */
export function slashCommandLabel(command: SlashCommand): string {
  return `/${command.token}  ${command.title}`;
}

/**
 * One line for `thread/contextWindow/read`, whatever shape the runtime answers
 * with: the numbers matter, the field names have moved before.
 */
export function contextStatusLine(reply: unknown): string {
  const record = (reply ?? {}) as Record<string, unknown>;
  const inner = typeof record.result === "object" && record.result !== null ? (record.result as Record<string, unknown>) : record;
  const used = firstNumber(inner, ["tokensUsed", "usedTokens", "contextTokensUsed", "totalTokens"]);
  const window = firstNumber(inner, ["contextWindow", "maxTokens", "contextWindowTokens", "limit"]);
  if (used !== null && window !== null) {
    const percent = window > 0 ? Math.round((used / window) * 100) : 0;
    return `Context: ${used} of ${window} tokens (${percent}%).`;
  }
  if (used !== null) return `Context: ${used} tokens used.`;
  if (window !== null) return `Context window: ${window} tokens.`;
  return "The runtime did not report context usage.";
}

function firstNumber(record: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}
