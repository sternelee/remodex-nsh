// The runtime permission picker: both approval spellings must reach the Mac,
// and a thread row's stored settings must open the picker on the right mode.

import { expect, test } from "nsh/test";
import {
  ACCESS_MODE_OPTIONS,
  accessModeFromSettings,
  accessModeLabel,
  accessModePatch,
} from "../src/ui/phone-access";

test("each access mode sends both approval spellings the original sent", () => {
  expect(accessModePatch("on-request")).toEqual({
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandboxPolicy: { type: "workspaceWrite", networkAccess: true },
  });
  // "Approve for me" keeps the policy and swaps the reviewer.
  expect(accessModePatch("auto-review")).toEqual({
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
    sandboxPolicy: { type: "workspaceWrite", networkAccess: true },
  });
  // Full access never asks, and widens the sandbox instead.
  expect(accessModePatch("full-access")).toEqual({
    approvalPolicy: "never",
    approvalsReviewer: "user",
    sandboxPolicy: { type: "dangerFullAccess" },
  });
  expect(ACCESS_MODE_OPTIONS.map((option) => option.value)).toEqual([
    "on-request",
    "auto-review",
    "full-access",
  ]);
  expect(accessModeLabel("auto-review")).toBe("Approve for me");
});

test("stored thread settings open the picker on the mode that matches", () => {
  expect(accessModeFromSettings({ sandboxPolicy: { type: "dangerFullAccess" } })).toBe("full-access");
  expect(
    accessModeFromSettings({
      sandboxPolicy: { type: "workspaceWrite", networkAccess: true },
      approvalsReviewer: "user",
    })
  ).toBe("on-request");
  expect(
    accessModeFromSettings({
      sandboxPolicy: { type: "workspaceWrite" },
      approvalsReviewer: "auto_review",
    })
  ).toBe("auto-review");
  // A thread saved before reviewers existed reads as "ask".
  expect(accessModeFromSettings({ sandboxPolicy: { type: "workspaceWrite" } })).toBe("on-request");
  // Older flat spellings, and approval-only rows.
  expect(accessModeFromSettings({ sandbox: "danger-full-access" })).toBe("full-access");
  expect(accessModeFromSettings({ approvalPolicy: "never" })).toBe("full-access");
  expect(accessModeFromSettings({ approvalPolicy: "on-request" })).toBe("on-request");
  expect(accessModeFromSettings({ approvalsReviewer: "guardian_subagent" })).toBe(null);
  expect(accessModeFromSettings(null)).toBe(null);
  expect(accessModeFromSettings({})).toBe(null);
});

test("a mode written by the picker reads back as the same mode", () => {
  for (const option of ACCESS_MODE_OPTIONS) {
    const stored = accessModePatch(option.value);
    expect(accessModeFromSettings(stored)).toBe(option.value);
  }
});
