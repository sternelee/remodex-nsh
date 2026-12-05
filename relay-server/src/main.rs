//! Entry point for the self-hostable Remodex relay.
//!
//! Environment:
//!   REMODEX_RELAY_BIND  bind address (default 0.0.0.0:8787)
//!   REMODEX_RELAY_GRACE_MS  Mac absence grace window (default 15000)
//!   REMODEX_RELAY_DETAILED_HEALTH  "0" to hide counters from /health

use std::time::Duration;

use remodex_relay::{listener_from_env, Relay, RelayConfig};

#[tokio::main]
async fn main() {
    let listener = match listener_from_env().await {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("[relay] failed to bind: {error}");
            std::process::exit(1);
        }
    };

    let addr = listener.local_addr().expect("listener has an address");
    let mut config = RelayConfig::default();
    if let Ok(value) = std::env::var("REMODEX_RELAY_GRACE_MS") {
        if let Ok(millis) = value.parse::<u64>() {
            config.mac_absence_grace = Duration::from_millis(millis);
        }
    }
    if let Ok(value) = std::env::var("REMODEX_RELAY_DETAILED_HEALTH") {
        config.expose_detailed_health = value != "0";
    }

    let relay = Relay::new(config);
    println!("[relay] listening on http://{addr}");
    println!("[relay] websocket sessions: ws://{addr}/relay/<sessionId>?role=mac|iphone|android");
    println!("[relay] trusted resolve: POST http://{addr}/v1/trusted/session/resolve");
    println!("[relay] pairing code:   POST http://{addr}/v1/pairing/code/resolve");

    let app = relay.router();
    if let Err(error) = axum::serve(listener, app).await {
        eprintln!("[relay] server stopped: {error}");
    }
}
