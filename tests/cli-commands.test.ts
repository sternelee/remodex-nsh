import { expect, test } from "nsh/test";
import { CLI_COMMANDS, CLI_INSTALL_HINT } from "../src/ui/cli-commands";

test("the command reference covers what the Rust binary implements", () => {
  const names = CLI_COMMANDS.map((entry) => entry.command.split(" ")[1]);
  for (const name of ["up", "start", "restart", "qr", "status", "stop", "reset-pairing", "resume", "watch", "--version"]) {
    expect(names.some((value) => value?.startsWith(name))).toBe(true);
  }
  // Every row explains itself, and the install hint names the crate path.
  expect(CLI_COMMANDS.every((entry) => entry.detail.trim().length > 20)).toBe(true);
  expect(CLI_INSTALL_HINT).toContain("ext/remodex-cli");
});
