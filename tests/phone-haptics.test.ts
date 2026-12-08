import { expect, test } from "nsh/test";
import { impactHaptic, outcomeHaptic, selectionHaptic } from "../src/ui/phone-haptics";

// The headless host has no taptic engine and no mobile module, so the value of
// these tests is that a missing engine is swallowed instead of thrown at a call
// site that is in the middle of sending a prompt.
test("a host without haptics absorbs every call", () => {
  expect(() => selectionHaptic()).not.toThrow();
  expect(() => impactHaptic()).not.toThrow();
  expect(() => impactHaptic("heavy")).not.toThrow();
  expect(() => outcomeHaptic("turn/completed")).not.toThrow();
  expect(() => outcomeHaptic("turn/failed")).not.toThrow();
});
