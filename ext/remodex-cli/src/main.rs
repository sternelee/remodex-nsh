//! Binary entry point: the thin, process-spawning half of `remodex`.
//!
//! Everything testable lives in `lib.rs`. This file only talks to launchd, the
//! `open` tool and the terminal, mirroring `bin/remodex.js`.

use remodex_cli::{
    self as cli, CliArgs, PairingState, USAGE, VERSION, pairing_human, pairing_json, pairing_state,
    read_status, resume_human, resume_json, resume_target, status_human, status_json,
};
use std::io::Write;
use std::process::Command;
use std::thread::sleep;
use std::time::{Duration, Instant};

fn main() {
    let args = cli::parse_args(std::env::args().skip(1));
    let home = match std::env::var("HOME") {
        Ok(home) if !home.trim().is_empty() => home,
        _ => {
            eprintln!("[remodex] HOME is not set, so the bridge files cannot be found.");
            std::process::exit(1);
        }
    };
    let paths = cli::Paths::new(home);
    let code = dispatch(&paths, &args);
    if code != 0 {
        std::process::exit(code);
    }
}

fn dispatch(paths: &cli::Paths, args: &CliArgs) -> i32 {
    let command = args.command.as_str();
    if command == "--version" || command == "-v" || command == "version" {
        if args.json {
            println!("{}", serde_json::json!({ "currentVersion": VERSION }));
        } else {
            println!("{VERSION}");
        }
        return 0;
    }
    if command == "help" || command == "--help" || command == "-h" {
        println!("{USAGE}");
        return 0;
    }

    match command {
        "up" | "qr" | "pair" => up(paths, args),
        "start" => start(paths, args),
        "restart" => restart(paths, args),
        "stop" => stop(paths, args),
        "uninstall-service" => uninstall(paths, args),
        "status" => status(paths, args),
        "reset-pairing" => reset_pairing(paths, args),
        "resume" => resume(paths, args),
        "watch" => watch(paths, args),
        "run" | "run-service" => {
            eprintln!(
                "[remodex] The bridge runs inside the Remodex app, not in this process. Start the app, or use `remodex start` to load the background agent."
            );
            1
        }
        other => {
            eprintln!("Unknown command: {other}");
            eprintln!("{USAGE}");
            1
        }
    }
}

// ─── launchd helpers ─────────────────────────────────────────

fn run(command: &str, args: &[&str]) -> (Option<i32>, String, String) {
    match Command::new(command).args(args).output() {
        Ok(output) => (
            output.status.code(),
            String::from_utf8_lossy(&output.stdout).trim().to_string(),
            String::from_utf8_lossy(&output.stderr).trim().to_string(),
        ),
        Err(error) => (None, String::new(), error.to_string()),
    }
}

fn user_domain() -> String {
    let (_, uid, _) = run("id", &["-u"]);
    let uid = if uid.is_empty() { "501".to_string() } else { uid };
    format!("gui/{uid}")
}

fn job_loaded() -> bool {
    let domain = user_domain();
    let target = format!("{domain}/{}", cli::LAUNCH_AGENT_LABEL);
    let (code, stdout, _) = run("launchctl", &["print", &target]);
    matches!(code, Some(0)) && !stdout.is_empty()
}

fn bootstrap(paths: &cli::Paths) -> Result<(), String> {
    let plist = paths.plist_path();
    if !plist.exists() {
        return Err(format!(
            "No background agent installed at {}. Open the Remodex app once and install it from the bridge panel.",
            plist.display()
        ));
    }
    let domain = user_domain();
    let plist_text = plist.to_string_lossy().to_string();
    let (code, _, stderr) = run("launchctl", &["bootstrap", &domain, &plist_text]);
    if matches!(code, Some(0)) {
        return Ok(());
    }
    // Already bootstrapped is a success for `start`; anything else is not.
    if stderr.contains("already") || stderr.contains("service already loaded") {
        return Ok(());
    }
    // Older launchd wants `load -w`.
    let (fallback, _, fallback_err) = run("launchctl", &["load", "-w", &plist_text]);
    if matches!(fallback, Some(0)) {
        return Ok(());
    }
    Err(if fallback_err.is_empty() { stderr } else { fallback_err })
}

fn bootout(paths: &cli::Paths) -> Result<(), String> {
    let plist = paths.plist_path();
    let domain = user_domain();
    let plist_text = plist.to_string_lossy().to_string();
    let (code, _, stderr) = run("launchctl", &["bootout", &domain, &plist_text]);
    if matches!(code, Some(0)) {
        return Ok(());
    }
    let (fallback, _, fallback_err) = run("launchctl", &["unload", "-w", &plist_text]);
    if matches!(fallback, Some(0)) {
        return Ok(());
    }
    if stderr.contains("Could not find") || fallback_err.contains("Could not find") {
        return Ok(());
    }
    Err(if fallback_err.is_empty() { stderr } else { fallback_err })
}

/// Waits for the bridge to publish a pairing window newer than `after_ms`.
fn wait_for_pairing(paths: &cli::Paths, after_ms: i64, timeout: Duration) -> Option<PairingState> {
    let started = Instant::now();
    while started.elapsed() < timeout {
        if let Some(state) = pairing_state(paths) {
            if state.expires_at.map(|expires| expires > after_ms).unwrap_or(true) {
                return Some(state);
            }
        }
        sleep(Duration::from_millis(250));
    }
    None
}

fn print_pairing(state: &PairingState, json: bool) {
    if json {
        println!("{}", pairing_json(state));
    } else {
        println!("{}", pairing_human(state));
    }
}

// ─── commands ────────────────────────────────────────────────

fn up(paths: &cli::Paths, args: &CliArgs) -> i32 {
    let is_qr = args.command == "qr" || args.command == "pair";
    println!("[remodex] Starting bridge{}.", if is_qr { "" } else { " and pairing window" });
    // A QR refresh needs the bridge to mint a fresh window, so it restarts first.
    if is_qr {
        if let Err(error) = bootout(paths) {
            eprintln!("[remodex] {error}");
        }
    }
    if let Err(error) = bootstrap(paths) {
        eprintln!("[remodex] {error}");
        return 1;
    }
    let before = cli::now_ms();
    match wait_for_pairing(paths, if is_qr { before } else { 0 }, Duration::from_secs(20)) {
        Some(state) => {
            print_pairing(&state, args.json);
            0
        }
        None => {
            eprintln!(
                "[remodex] The bridge started but has not published a pairing window yet. Open the Remodex app to see it."
            );
            1
        }
    }
}

fn start(paths: &cli::Paths, args: &CliArgs) -> i32 {
    match bootstrap(paths) {
        Ok(()) => {
            if args.json {
                println!("{}", serde_json::json!({ "ok": true, "currentVersion": VERSION, "service": "loaded", "label": cli::LAUNCH_AGENT_LABEL }));
            } else {
                println!("[remodex] Background bridge loaded ({}).", cli::LAUNCH_AGENT_LABEL);
            }
            0
        }
        Err(error) => {
            eprintln!("[remodex] {error}");
            1
        }
    }
}

fn restart(paths: &cli::Paths, args: &CliArgs) -> i32 {
    if let Err(error) = bootout(paths) {
        eprintln!("[remodex] stop failed: {error}");
    }
    start(paths, args)
}

fn stop(paths: &cli::Paths, args: &CliArgs) -> i32 {
    match bootout(paths) {
        Ok(()) => {
            if args.json {
                println!("{}", serde_json::json!({ "ok": true, "currentVersion": VERSION, "service": "stopped" }));
            } else {
                println!("[remodex] Background bridge stopped.");
            }
            0
        }
        Err(error) => {
            eprintln!("[remodex] {error}");
            1
        }
    }
}

fn uninstall(paths: &cli::Paths, args: &CliArgs) -> i32 {
    if let Err(error) = bootout(paths) {
        eprintln!("[remodex] {error}");
    }
    let plist = paths.plist_path();
    let removed = std::fs::remove_file(&plist).is_ok();
    if args.json {
        println!(
            "{}",
            serde_json::json!({ "ok": true, "currentVersion": VERSION, "plistRemoved": removed })
        );
    } else if removed {
        println!("[remodex] Removed {}.", plist.display());
    } else {
        println!("[remodex] No background agent was installed.");
    }
    0
}

fn status(paths: &cli::Paths, args: &CliArgs) -> i32 {
    let installed = paths.plist_path().exists();
    let loaded = if installed { Some(job_loaded()) } else { None };
    let report = read_status(paths, loaded);
    if args.json {
        println!("{}", status_json(&report));
    } else {
        println!("{}", status_human(&report));
    }
    0
}

fn reset_pairing(paths: &cli::Paths, args: &CliArgs) -> i32 {
    if let Err(error) = bootout(paths) {
        eprintln!("[remodex] {error}");
    }
    let removed = cli::reset_pairing(paths);
    if args.json {
        println!(
            "{}",
            serde_json::json!({
                "ok": true,
                "currentVersion": VERSION,
                "platform": std::env::consts::OS,
                "removedFiles": removed.iter().map(|path| path.display().to_string()).collect::<Vec<_>>(),
            })
        );
    } else {
        println!(
            "[remodex] Stopped the bridge and cleared the saved pairing state. Run `remodex up` to pair again."
        );
    }
    0
}

fn resume(paths: &cli::Paths, args: &CliArgs) -> i32 {
    match resume_target(paths) {
        Ok((thread_id, url)) => {
            let (code, _, stderr) = run("open", &["-b", cli::CODEX_BUNDLE_ID, &url]);
            if !matches!(code, Some(0)) {
                eprintln!(
                    "[remodex] Could not open Codex for {thread_id}: {}",
                    if stderr.is_empty() { "open failed".to_string() } else { stderr }
                );
                return 1;
            }
            if args.json {
                println!("{}", resume_json(&thread_id, Some("mac")));
            } else {
                println!("{}", resume_human(&thread_id, Some("mac")));
            }
            0
        }
        Err(error) => {
            eprintln!("[remodex] {error}");
            1
        }
    }
}

fn watch(paths: &cli::Paths, args: &CliArgs) -> i32 {
    let codex_home = paths.codex_home();
    let Some(rollout) = cli::find_rollout(&codex_home, args.thread_id.as_deref()) else {
        eprintln!(
            "[remodex] No rollout file for that task under {}.",
            codex_home.join("sessions").display()
        );
        return 1;
    };
    println!("[remodex] Watching {}", rollout.display());
    let mut printed = match cli::tail_lines(&rollout, 20) {
        Ok(lines) => {
            for line in &lines {
                println!("{line}");
            }
            lines.len()
        }
        Err(_) => 0,
    };
    let stdout = std::io::stdout();
    loop {
        sleep(Duration::from_millis(500));
        if !rollout.exists() {
            eprintln!("[remodex] The rollout file went away.");
            return 1;
        }
        if let Ok(all) = cli::tail_lines(&rollout, usize::MAX) {
            if all.len() > printed {
                let mut handle = stdout.lock();
                for line in &all[printed..] {
                    let _ = writeln!(handle, "{line}");
                }
                let _ = handle.flush();
                printed = all.len();
            }
        }
    }
}
