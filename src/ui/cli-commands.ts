// The `remodex` command surface, shown in the app so a user never has to read the
// README to find it. Kept in sync with ext/remodex-cli by hand: the Rust binary is
// the source of truth, this is the cheat sheet.

export interface CliCommand {
  command: string;
  detail: string;
}

export const CLI_COMMANDS: CliCommand[] = [
  { command: "remodex up", detail: "Starts the bridge and prints a pairing payload (and QR) for first-time setup." },
  { command: "remodex start", detail: "Loads the background bridge without printing a pairing code." },
  { command: "remodex restart", detail: "Restarts the bridge when the app cannot reconnect cleanly." },
  { command: "remodex qr / pair", detail: "Restarts the bridge and prints a fresh pairing payload." },
  { command: "remodex status", detail: "Shows whether the bridge is loaded, its relay, and the phones it trusts." },
  { command: "remodex stop", detail: "Stops the background bridge on this Mac." },
  { command: "remodex reset-pairing", detail: "Stops the bridge and clears saved trust, so the next connection needs a new code." },
  { command: "remodex resume", detail: "Reopens the last task a human opened in Codex." },
  { command: "remodex watch [threadId]", detail: "Tails a task's rollout log as it runs." },
  { command: "remodex --version", detail: "Prints the installed command version." },
];

export const CLI_INSTALL_HINT =
  "Install with `cargo install --path ext/remodex-cli`; append --json to status, reset-pairing, resume, qr or pair for machine-readable output.";
