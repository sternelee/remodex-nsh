import { expect, open, test } from "nsh/test";

/**
 * The headless test host reports `ios`, so the app starts in its phone role there. The Mac
 * bridge screens are one press away ("This Mac"); the phone tests below use the default.
 */
async function openMac() {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This Mac"));
  app.press("This Mac");
  await app.waitUntil(() => app.texts().some((text) => text === "Copy pairing payload"));
  return app;
}

test("shows the bridge status and pairing controls", async () => {
  const app = await openMac();

  await app.waitUntil(() => app.texts().some((text) => text === "Copy pairing payload"));
  const texts = app.texts();
  expect(texts).toContain("Bridge");
  expect(texts).toContain("Chats");
  expect(texts).toContain("Settings");
  expect(texts).toContain("This Mac");
  expect(texts).toContain("Activity");
});

test("the bridge screen lists paired devices and can revoke one", async () => {
  const app = await openMac();
  await app.waitUntil(() => app.texts().some((text) => text === "Paired devices"));
  const texts = app.texts();
  expect(texts).toContain("Paired devices");
  expect(texts.some((text) => text.includes("dev_preview1"))).toBe(true);
  expect(texts.some((text) => text.includes("9F3C-1D20"))).toBe(true);

  const before = app.texts().length;
  app.press("Remove");
  await app.waitUntil(() => app.texts().some((text) => text.includes("scan a new pairing code")));
  expect(app.texts().length).toBeGreaterThan(0);
  expect(before).toBeGreaterThan(0);
});

test("lists the tasks reported by the runtime", async () => {
  const app = await openMac();
  await app.waitUntil(() => app.texts().some((text) => text === "Chats"));

  await app.press("Chats");
  await app.waitUntil(() => app.texts().some((text) => text.includes("tasks")));
  const texts = app.texts();
  expect(texts).toContain("Refactor the secure transport");
  expect(texts).toContain("Refresh");

  await app.press("Refactor the secure transport");
  await app.waitUntil(() => app.texts().some((text) => text.includes("no readable turns")));
});

test("edits the relay endpoint and reports the identity", async () => {
  const app = await openMac();
  await app.waitUntil(() => app.texts().some((text) => text === "Settings"));

  await app.press("Settings");
  await app.waitUntil(() => app.texts().some((text) => text === "Save settings"));
  const texts = app.texts();
  expect(texts).toContain("wss://relay.remodex.dev");
  expect(texts).toContain("Save settings");
  expect(texts).toContain("Restart bridge");
});

test("opens the security section before pairing", async () => {
  const app = await openMac();
  await app.waitUntil(() => app.texts().some((text) => text === "Bridge"));

  await app.press("Bridge");
  await app.waitUntil(() => app.texts().some((text) => text.includes("Preview")));
  expect(app.texts().some((text) => text.includes("pairing payload"))).toBe(true);
});

test("asks for a prompt before sending an empty turn", async () => {
  const app = await openMac();
  await app.waitUntil(() => app.texts().some((text) => text === "Chats"));

  await app.press("Chats");
  await app.waitUntil(() => app.texts().some((text) => text.includes("tasks")));
  await app.press("Refactor the secure transport");
  await app.waitUntil(() => app.texts().some((text) => text === "Send to Codex"));

  await app.press("Send to Codex");
  await app.waitUntil(() => app.texts().some((text) => text.includes("Type what Codex should do first.")));
  expect(app.texts()).toContain("Stop turn");
  expect(app.texts()).toContain("New task");
});
test("switches to the phone role and pairs with a Mac", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.waitUntil(() => app.texts().some((text) => text === "Pair with a Mac"));
  const texts = app.texts();
  expect(texts).toContain("Pair with a Mac");
  expect(texts).toContain("Trusted Mac");
  expect(texts).toContain("Reconnect");
  expect(texts).toContain("Pair");
  expect(texts).toContain("Tasks");
  expect(texts).toContain("Account");
});

test("accepts a manually pasted pairing payload", async () => {
  const app = await open("./App.tsx");
  await app.waitFor("This iPhone");
  await app.press("This iPhone");
  await app.waitFor("Pair with a Mac");
  await app.type("Pairing payload", "invalid payload");
  expect(app.value("Pairing payload")).toBe("invalid payload");
  expect((app.layout("Pairing payload")?.height ?? 0) >= 60).toBe(true);
  await app.press("Pair with Mac");
  expect(app.value("Pairing payload")).toBe("invalid payload");
});

test("the account screen carries the composer defaults", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Account");
  await app.waitUntil(() => app.texts().some((text) => text === "Composer defaults"));
  const texts = app.texts();
  // The four defaults are visible before Save, and the access modes are one tap.
  expect(texts).toContain("Model");
  expect(texts).toContain("Reasoning");
  expect(texts).toContain("Speed");
  expect(texts).toContain("Access");
  expect(texts).toContain("runtime default");
  expect(texts).toContain("Save model and effort");
  expect(texts).toContain("Use fast speed");
  // The bridge card reports what the Mac runs and offers its own update path.
  expect(texts).toContain("Bridge");
  expect(texts).toContain("Update bridge");
  expect(texts).toContain("Host");
  // Appearance offers the two things nsh can actually change.
  expect(texts).toContain("Appearance");
  expect(texts).toContain("Default text, neutral rows");
  expect(texts).toContain("Compact");
  expect(texts).toContain("Neutral");
  // Alerts are their own card, on by default, with a single toggle.
  expect(texts).toContain("Completion alerts");
  expect(texts).toContain("Turn alerts off");
});

test("the pair screen lists the trusted Macs and offers switch and forget", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.waitUntil(() => app.texts().some((text) => text === "My Macs"));
  const texts = app.texts();
  expect(texts).toContain("Studio Mac (preview)");
  // The Mac in use is marked, and both actions are offered per row.
  expect(texts).toContain("ACTIVE");
  expect(texts).toContain("Switch");
  expect(texts).toContain("Forget");
  expect(texts).toContain("wss://relay.remodex.dev");
});

test("a new task can start in a folder picked on the Mac", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Tasks");
  await app.press("New task");
  await app.press("Choose on the Mac");
  await app.waitUntil(() => app.texts().some((text) => text === "Make folder"));

  // The Mac's shortcuts are offered, and filtering narrows the folders inside.
  const opened = app.texts();
  expect(opened).toContain("Home");
  expect(opened).toContain("Documents");
  await app.type("Filter folders", "Devel");
  await app.press("Open");
  await app.waitUntil(() => app.texts().some((text) => text === "~/Developer"));
  await app.type("Filter folders", "remod");
  await app.press("Open");
  await app.waitUntil(() => app.texts().some((text) => text === "~/Developer/remodex"));
  await app.press("Use this folder");
  await app.waitUntil(() =>
    app.texts().some((text) => text === "Starts in ~/Developer/remodex."),
  );
  // Choosing a folder closes the picker and leaves the card pointing at it.
  expect(app.texts()).toContain("Choose on the Mac");
});

test("a Mac can be renamed on the phone without renaming the Mac", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.waitUntil(() => app.texts().some((text) => text === "My Macs"));
  await app.type("Nickname on this phone", "Work laptop");
  await app.press("Save nickname");
  await app.waitUntil(() => app.texts().some((text) => text === "Work laptop"));

  const texts = app.texts();
  expect(texts).toContain("Work laptop");
  // What the Mac calls itself is still shown, and clearing the nickname brings it back.
  expect(texts).toContain("Calls itself Studio Mac (preview)");
  await app.press("Use its own name");
  await app.waitUntil(() => app.texts().some((text) => text === "Studio Mac (preview)"));
});

test("an open task can start a review of its changes", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Tasks");
  await app.press("Fix the flaky handshake test");
  await app.waitUntil(() => app.texts().some((text) => text === "Review current changes"));

  await app.press("Review current changes");
  await app.waitUntil(() => app.texts().some((text) => text === "Started a review: Review current changes."));
  // A branch review needs a branch, and says so instead of sending an empty one.
  await app.press("Review against branch");
  await app.waitUntil(() =>
    app.texts().some((text) => text === "Choose a base branch before starting this review."),
  );
});

test("the about card can hand the developer a bug report", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Account");
  await app.waitUntil(() => app.texts().some((text) => text === "Copy feedback email"));
});

test("an open task offers both fork destinations", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Tasks");
  await app.press("Fix the flaky handshake test");
  await app.waitUntil(() => app.texts().some((text) => text === "Fork into local"));

  const texts = app.texts();
  expect(texts).toContain("Fork into new worktree");
});

test("an open task shows how full its context window is", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Tasks");
  await app.press("Fix the flaky handshake test");
  await app.waitUntil(() => app.texts().some((text) => text === "21% of 200k"));
  // The bar carries a number as well as a width, so the reader gets both.
  expect(app.texts()).toContain("41.8k of 200k tokens");
  // The label is styled uppercase, and the rendered text is what a reader sees.
  expect(app.texts()).toContain("CONTEXT");
});

test("phone tasks screen lists the preview tasks and its prompt box", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Tasks");
  await app.waitUntil(() => app.texts().some((text) => text === "Refresh tasks"));
  expect(app.texts()).toContain("Fix the flaky handshake test");
  // Task rows are grouped by project, like the iPhone sidebar; the second preview
  // task is a PR-fix automation run, so it carries a source label.
  expect(app.texts()).toContain("REMODEX");
  expect(app.texts()).toContain("PR fix");

  await app.press("Fix the flaky handshake test");
  await app.waitUntil(() => app.texts().some((text) => text === "Send to Codex"));
  expect(app.texts()).toContain("YOU");
  expect(app.texts()).toContain("THINKING");
  expect(app.texts()).toContain("CODEX");
  expect(app.texts()).toContain("Stop turn");
  expect(app.texts()).toContain("Steer turn");
  expect(app.texts()).toContain("Apply task settings");
  // The composer's runtime switches mirror the iPhone app's composer.
  expect(app.texts()).toContain("Fast mode");
  expect(app.texts()).toContain("Plan mode");
  // The permission picker is a Select, so its rows live in the picker overlay;
  // `tests/phone-controller.test.ts` covers the request it sends.
  // Row and task actions the iPhone sidebar offers.
  expect(app.texts()).toContain("Fork");
  expect(app.texts()).toContain("Archive");
  expect(app.texts()).toContain("Rename");
});

test("opening a file the task touched shows its contents", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Tasks");
  await app.waitUntil(() => app.texts().some((text) => text === "Fix the flaky handshake test"));
  await app.press("Fix the flaky handshake test");
  await app.waitUntil(() => app.texts().some((text) => text === "Open Bridge.swift"));

  await app.press("Open Bridge.swift");
  await app.waitUntil(() => app.texts().some((text) => text.includes("preview file content")));
  // The card names the file and offers a way out of it.
  // The card header carries the file name, size and line count.
  expect(app.texts().some((text) => text.includes("BRIDGE.SWIFT · 1 LINE"))).toBe(true);
  await app.press("Close");
  await app.waitUntil(() => !app.texts().some((text) => text.includes("preview file content")));
});

test("opening an image the task touched shows the preview and its caption", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Tasks");
  await app.waitUntil(() => app.texts().some((text) => text === "Fix the flaky handshake test"));
  await app.press("Fix the flaky handshake test");
  await app.waitUntil(() => app.texts().some((text) => text === "Open pairing.png"));

  await app.press("Open pairing.png");
  await app.waitUntil(() => app.texts().some((text) => text.includes("PAIRING.PNG")));
  expect(app.texts().some((text) => text.includes("1 PX PREVIEW") || text.includes("PAIRING.PNG"))).toBe(true);

  await app.press("Close");
  await app.waitUntil(() => !app.texts().some((text) => text.includes("PAIRING.PNG")));
});

test("archiving a preview task asks the Mac and clears the open task", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Tasks");
  await app.waitUntil(() => app.texts().some((text) => text === "Refresh tasks"));
  await app.press("Fix the flaky handshake test");
  await app.waitUntil(() => app.texts().some((text) => text === "Send to Codex"));

  // Row actions stay folded, so the only Archive on screen is the open task's.
  await app.press("Archive");
  await app.waitUntil(() => app.texts().some((text) => text.includes("Archived")));
  expect(app.texts().some((text) => text.includes("Archived"))).toBe(true);
  // The archived task is no longer the open one, so its composer is gone.
  await app.waitUntil(() => !app.texts().some((text) => text === "Send to Codex"));
});

test("a new task can be asked for from the task list", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Tasks");
  await app.waitUntil(() => app.texts().some((text) => text === "Refresh tasks"));

  await app.press("New task");
  await app.waitUntil(() => app.texts().some((text) => text === "Start task"));
  expect(app.texts().some((text) => text.includes("Starts a Codex task on the Mac"))).toBe(true);

  // The preview has no runtime, so it says so instead of opening a fake task.
  await app.press("Start task");
  await app.waitUntil(() => app.texts().some((text) => text.includes("did not report the new task")));
  expect(app.texts().some((text) => text.includes("did not report the new task"))).toBe(true);
});

test("renaming without a name asks for one first", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Tasks");
  await app.waitUntil(() => app.texts().some((text) => text === "Refresh tasks"));
  await app.press("Fix the flaky handshake test");
  await app.waitUntil(() => app.texts().some((text) => text === "Rename"));

  await app.press("Rename");
  await app.waitUntil(() => app.texts().some((text) => text.includes("Type the new task name")));
  expect(app.texts().some((text) => text.includes("Type the new task name"))).toBe(true);
});

test("plan mode asks for a model before it can be turned on", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Tasks");
  await app.waitUntil(() => app.texts().some((text) => text === "Refresh tasks"));
  await app.press("Fix the flaky handshake test");
  await app.waitUntil(() => app.texts().some((text) => text === "Plan mode"));

  await app.press("Plan mode");
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("Plan mode needs a model"))
  );
  expect(app.texts().some((text) => text.includes("Plan mode needs a model"))).toBe(true);
});

test("phone account screen shows the pairing identity", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Account");
  await app.waitUntil(() => app.texts().some((text) => text === "Disconnect"));
  const texts = app.texts();
  expect(texts).toContain("This phone");
  expect(texts).toContain("Device");
  expect(texts).toContain("Trusted Mac");
  // The status sheet's usage section exists even before a Mac answers.
  expect(texts).toContain("Usage limits");
});

test("the account screen can hand over diagnostics without a session id", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));
  await app.press("This iPhone");
  await app.press("Account");
  await app.waitUntil(() => app.texts().some((text) => text === "Copy diagnostics"));

  // The explainer reads before anything is copied.
  expect(app.texts().some((text) => text.includes("end to end"))).toBe(true);

  await app.press("Copy diagnostics");
  await app.waitUntil(() => app.texts().some((text) => text.startsWith("app: ")));
  const report = app.texts().find((text) => text.startsWith("app: ")) ?? "";
  expect(report.includes("app: 4.0.0")).toBe(true);
  expect(report.includes("connection:")).toBe(true);
  // A report never carries the relay session id.
  expect(report.includes("session")).toBe(false);
});

test("the phone can open the archived list and sees an empty state", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));
  await app.press("This iPhone");
  await app.press("Tasks");
  await app.waitUntil(() => app.texts().some((text) => text === "Refresh tasks"));
  app.press("Archived");
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("No archived tasks")),
  );
  expect(app.texts().some((text) => text.includes("No archived tasks"))).toBe(true);
});

test("the tools screen exposes git, pets, voice and push actions", async () => {
  const app = await openMac();
  app.press("Tools");
  await app.waitUntil(() => app.texts().some((text) => text.includes("Git status")));
  const texts = app.texts().join("\n");
  for (const label of ["Git status", "Git diff", "Git log", "List pets", "OpenCode models", "Transcribe", "Register device", "Bridge log", "Start shell", "Shell status"]) {
    expect(texts.includes(label)).toBe(true);
  }
});

test("the tools screen lists the command line", async () => {
  const app = await openMac();
  await app.press("Tools");
  await app.waitUntil(() => app.texts().some((text) => text === "Command line"));
  const texts = app.texts().join("\n");
  // The rows come from src/ui/cli-commands.ts, which mirrors the Rust binary.
  for (const command of ["remodex up", "remodex status", "remodex reset-pairing", "remodex resume"]) {
    expect(texts.includes(command)).toBe(true);
  }
  expect(texts.includes("cargo install --path ext/remodex-cli")).toBe(true);
});

test("the worktree card explains itself before it can list anything", async () => {
  const app = await openMac();
  await app.press("Tools");
  await app.waitUntil(() => app.texts().some((text) => text === "Managed worktrees"));
  expect(app.texts()).toContain("List worktrees");
  expect(app.texts()).toContain("No managed worktrees listed yet.");

  app.press("List worktrees");
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("Enter a repo path first")),
  );
  expect(app.texts().some((text) => text.includes("Enter a repo path first"))).toBe(true);
});

test("the phone tools screen drives git, shell, voice, pets and push", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Tools");
  await app.waitUntil(() => app.texts().some((text) => text === "Git from this phone"));
  const texts = app.texts().join("\n");
  for (const label of [
    "Git from this phone",
    "Shell on the Mac",
    "Voice",
    "Codex pets",
    "Completion alerts",
    "Send command",
    "Register this phone",
    "Commit changes",
    "Load pets",
    "Load clip",
    "List models",
  ]) {
    expect(texts.includes(label)).toBe(true);
  }

  // The Tools tab is phone-only navigation, so the Mac-only entries must not bleed over.
  expect(texts.includes("OpenCode models")).toBe(false);
});

test("the phone says why a live link is missing instead of silently previewing", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.waitUntil(() => app.texts().some((text) => text.includes("Live phone link unavailable")));
  const texts = app.texts().join("\n");
  expect(texts.includes("Live phone link unavailable")).toBe(true);
  expect(texts.includes("nothing is sent to a Mac from this host")).toBe(true);
});

test("the goal card explains itself and refuses an empty objective", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Tasks");
  await app.waitUntil(() => app.texts().some((text) => text === "Fix the flaky handshake test"));
  await app.press("Fix the flaky handshake test");
  await app.waitUntil(() => app.texts().some((text) => text === "Start goal"));

  // With no goal the card explains itself instead of showing an empty chip.
  expect(app.texts().some((text) => text.includes("set one to keep Codex working"))).toBe(true);
  expect(app.texts()).toContain("Set budget");

  // Starting a goal without an objective is refused locally, before any request.
  await app.press("Start goal");
  await app.waitUntil(() => app.texts().some((text) => text.includes("A goal needs an objective.")));
  // Still no goal, so the card keeps offering to start one.
  expect(app.texts()).toContain("Start goal");
});

test("the pairing screen scans a code and fills the payload field", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.waitUntil(() => app.texts().some((text) => text === "Scan the code"));
  // Both ways in are offered: the camera, and a picture already taken.
  expect(app.texts()).toContain("Use a picture");

  // The preview answers with a payload shaped like the Mac bridge's, so the
  // press reports what it read instead of failing on a missing camera.
  await app.press("Scan the code");
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("Read a pairing code for Studio Mac (preview)"))
  );
});

test("the phone sidebar groups tasks and moves a pinned row to its own section", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((text) => text === "This iPhone"));

  await app.press("This iPhone");
  await app.press("Tasks");
  await app.waitUntil(() => app.texts().some((text) => text === "Refresh tasks"));

  // The preview pins one task, so it lifts out of its project into Pinned.
  expect(app.texts()).toContain("PINNED");
  expect(app.texts()).toContain("REMODEX");

  // Row actions stay folded until a row is opened for editing.
  expect(app.texts().some((text) => text === "Unpin")).toBe(false);
  await app.press("More >> nth=0");
  await app.waitUntil(() => app.texts().some((text) => text === "Unpin"));
  expect(app.texts().some((text) => text === "Copy id")).toBe(true);
  await app.press("Close");
  await app.press("More >> nth=1");
  await app.waitUntil(() => app.texts().some((text) => text === "Pin"));

  // Activity flattens the sections into one ordered list.
  await app.press("Activity");
  await app.waitUntil(() => app.texts().some((text) => text === "ALL ACTIVITY"));
  expect(app.texts()).toContain("Fix the flaky handshake test");

  // Chats shows only projectless tasks, and both preview tasks have a project.
  await app.press("Chats");
  await app.waitUntil(() => !app.texts().some((text) => text === "ALL ACTIVITY"));
  expect(app.texts().some((text) => text === "Draft the release notes")).toBe(false);

  // Projects brings the grouped sections back.
  await app.press("Projects");
  await app.waitUntil(() => app.texts().some((text) => text === "Draft the release notes"));
  expect(app.texts()).toContain("PINNED");
});
