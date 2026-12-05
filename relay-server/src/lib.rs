//! Remodex relay: a self-hostable Rust relay for pairing, trusted-session lookup,
//! and encrypted forwarding between a Mac bridge and its phone clients.
//!
//! The relay never sees plaintext application payloads: it only forwards the opaque
//! `encryptedEnvelope` strings produced by the two endpoints, plus the plaintext
//! handshake frames needed to bootstrap the end-to-end session.

use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{CloseCode, CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
pub mod push;

use axum::{Json, Router};
use base64::Engine as _;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, Mutex};

pub const CLEANUP_DELAY: Duration = Duration::from_millis(60_000);
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_millis(30_000);
pub const MAC_ABSENCE_GRACE: Duration = Duration::from_millis(15_000);
pub const CLOSE_CODE_MISSING_SESSION_OR_ROLE: u16 = 4000;
pub const CLOSE_CODE_MAC_REPLACED: u16 = 4001;
pub const CLOSE_CODE_SESSION_UNAVAILABLE: u16 = 4002;
pub const CLOSE_CODE_PHONE_REPLACED: u16 = 4003;
pub const CLOSE_CODE_MAC_ABSENCE_BUFFER_FULL: u16 = 4004;
pub const TRUSTED_SESSION_RESOLVE_TAG: &str = "remodex-trusted-session-resolve-v1";
pub const TRUSTED_SESSION_RESOLVE_SKEW_MS: i64 = 90_000;
pub const SHORT_PAIRING_CODE_MIN_LENGTH: usize = 8;
pub const SHORT_PAIRING_CODE_MAX_LENGTH: usize = 12;

pub const RELAY_SOCKET_PATH_PREFIX: &str = "/relay/";
pub const TRUSTED_RESOLVE_PATH: &str = "/v1/trusted/session/resolve";
pub const PAIRING_CODE_RESOLVE_PATH: &str = "/v1/pairing/code/resolve";
pub const HEALTH_PATH: &str = "/health";

/// Tunable relay behaviour. Tests use short timers; production uses the defaults.
#[derive(Clone, Debug)]
pub struct RelayConfig {
    pub mac_absence_grace: Duration,
    pub cleanup_delay: Duration,
    pub heartbeat_interval: Duration,
    pub expose_detailed_health: bool,
}

impl Default for RelayConfig {
    fn default() -> Self {
        Self {
            mac_absence_grace: MAC_ABSENCE_GRACE,
            cleanup_delay: CLEANUP_DELAY,
            heartbeat_interval: HEARTBEAT_INTERVAL,
            expose_detailed_health: true,
        }
    }
}

/// Machine-readable relay error surfaced through the HTTP JSON API.
#[derive(Debug)]
pub struct RelayError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
}

impl RelayError {
    fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for RelayError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{} ({})", self.message, self.code)
    }
}

impl std::error::Error for RelayError {}

impl IntoResponse for RelayError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({ "ok": false, "error": self.message, "code": self.code })),
        )
            .into_response()
    }
}

#[derive(Clone, Debug, Serialize, Default)]
pub struct RelayMetrics {
    pub accepted_connections: u64,
    pub closed_connections: u64,
    pub heartbeat_terminations: u64,
    pub mac_messages_relayed: u64,
    pub mobile_messages_relayed: u64,
    pub mobile_messages_rejected_during_mac_absence: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct RelayStats {
    pub active_sessions: usize,
    pub sessions_with_mac: usize,
    pub sessions_with_clients: usize,
    pub total_clients: usize,
    pub pairing_codes: usize,
    pub uptime_seconds: u64,
    pub accepted_connections: u64,
    pub closed_connections: u64,
    pub heartbeat_terminations: u64,
    pub mac_messages_relayed: u64,
    pub mobile_messages_relayed: u64,
    pub mobile_messages_rejected_during_mac_absence: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MacRegistration {
    pub mac_device_id: Option<String>,
    pub mac_identity_public_key: Option<String>,
    pub display_name: Option<String>,
    pub trusted_phone_device_id: Option<String>,
    pub trusted_phone_public_key: Option<String>,
    pub pairing_code: Option<String>,
    pub pairing_version: Option<u64>,
    pub pairing_expires_at: Option<i64>,
}

#[derive(Clone, Debug)]
struct MacSessionDescriptor {
    session_id: String,
    registration: MacRegistration,
}

#[derive(Clone, Debug)]
struct Conn {
    id: u64,
    tx: mpsc::UnboundedSender<Message>,
}

impl Conn {
    fn send(&self, message: Message) {
        let _ = self.tx.send(message);
    }

    fn close(&self, code: u16, reason: &'static str) {
        let _ = self.tx.send(close_frame(code, reason));
    }

    fn text(&self, text: String) {
        let _ = self.tx.send(Message::Text(text));
    }
}

fn close_frame(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(CloseFrame {
        code: CloseCode::from(code),
        reason: Cow::Borrowed(reason),
    }))
}

#[derive(Default)]
struct Session {
    mac: Option<Conn>,
    mac_registration: MacRegistration,
    notification_secret: Option<String>,
    clients: Vec<Conn>,
    mac_absent: bool,
    generation: u64,
    /// Monotonic stamp of the last Mac attach/registration, used to resolve a
    /// phone to the *newest* Mac advertising its device id when a restart leaves
    /// two sessions briefly alive.
    registered_at: u64,
}

impl Session {
    fn live_mac(&self) -> bool {
        self.mac.is_some()
    }
}

struct Inner {
    push: Arc<push::PushService>,
    config: RelayConfig,
    sessions: Mutex<HashMap<String, Session>>,
    nonces: Mutex<HashMap<String, i64>>,
    metrics: Mutex<RelayMetrics>,
    next_conn_id: AtomicU64,
    started_at_ms: i64,
}

/// The relay itself. Cloneable; share it between the HTTP server and tests.
#[derive(Clone)]
pub struct Relay {
    inner: Arc<Inner>,
}

impl Relay {
    pub fn new(config: RelayConfig) -> Self {
        Self {
            inner: Arc::new(Inner {
                push: Arc::new(push::PushService::new(match push::ApnsConfig::from_env() {
                    Some(config) => Arc::new(push::HttpApnsSender::new(config)),
                    None => Arc::new(push::DisabledApns),
                })),
                config,
                sessions: Mutex::new(HashMap::new()),
                nonces: Mutex::new(HashMap::new()),
                metrics: Mutex::new(RelayMetrics::default()),
                next_conn_id: AtomicU64::new(1),
                started_at_ms: now_ms(),
            }),
        }
    }

    /// Builds a relay with a caller-supplied push provider (tests, custom delivery).
    pub fn with_push(config: RelayConfig, apns: Arc<dyn push::ApnsSender>) -> Self {
        let relay = Self::new(config);
        let mut inner = Arc::try_unwrap(relay.inner).unwrap_or_else(|_| unreachable!("fresh relay"));
        inner.push = Arc::new(push::PushService::new(apns));
        Self {
            inner: Arc::new(inner),
        }
    }

    pub fn config(&self) -> RelayConfig {
        self.inner.config.clone()
    }

    /// Routes describing the whole relay surface: `/health`, the two resolve endpoints,
    /// and the `/relay/{sessionId}` WebSocket upgrade.
    pub fn router(self) -> Router {
        Router::new()
            .route(HEALTH_PATH, get(health_handler))
            .route(TRUSTED_RESOLVE_PATH, post(trusted_resolve_handler))
            .route(PAIRING_CODE_RESOLVE_PATH, post(pairing_code_resolve_handler))
            .route(push::PUSH_REGISTER_PATH, post(push_register_handler))
            .route(push::PUSH_NOTIFY_COMPLETION_PATH, post(push_notify_handler))
            .route("/relay/:session_id", get(relay_ws_handler))
            .with_state(self)
    }

    /// Boots an axum server on an ephemeral (or provided) listener.
    pub async fn start(config: RelayConfig) -> std::io::Result<RelayServer> {
        RelayServer::start(config).await
    }

    /// Push subsystem handle (registration, dedupe, APNs delivery).
    pub fn push(&self) -> Arc<push::PushService> {
        self.inner.push.clone()
    }

    pub async fn stats(&self) -> RelayStats {
        let sessions = self.inner.sessions.lock().await;
        let metrics = self.inner.metrics.lock().await.clone();
        let mut stats = RelayStats {
            active_sessions: sessions.len(),
            sessions_with_mac: 0,
            sessions_with_clients: 0,
            total_clients: 0,
            pairing_codes: 0,
            uptime_seconds: ((now_ms() - self.inner.started_at_ms).max(0) / 1000) as u64,
            accepted_connections: metrics.accepted_connections,
            closed_connections: metrics.closed_connections,
            heartbeat_terminations: metrics.heartbeat_terminations,
            mac_messages_relayed: metrics.mac_messages_relayed,
            mobile_messages_relayed: metrics.mobile_messages_relayed,
            mobile_messages_rejected_during_mac_absence: metrics
                .mobile_messages_rejected_during_mac_absence,
        };
        for session in sessions.values() {
            if session.live_mac() {
                stats.sessions_with_mac += 1;
            }
            if !session.clients.is_empty() {
                stats.sessions_with_clients += 1;
            }
            stats.total_clients += session.clients.len();
            if session.mac_registration.pairing_code.is_some() {
                stats.pairing_codes += 1;
            }
        }
        stats
    }

    pub async fn has_active_mac_session(&self, session_id: &str) -> bool {
        let sessions = self.inner.sessions.lock().await;
        sessions
            .get(session_id.trim())
            .map(|session| session.live_mac())
            .unwrap_or(false)
    }

    pub async fn has_authenticated_mac_session(
        &self,
        session_id: &str,
        notification_secret: &str,
    ) -> bool {
        let sessions = self.inner.sessions.lock().await;
        match sessions.get(session_id.trim()) {
            Some(session) => {
                session.live_mac()
                    && session.notification_secret.as_deref() == Some(notification_secret)
            }
            None => false,
        }
    }

    /// Resolves a live Mac session for a previously trusted phone without exposing
    /// the session id publicly. Mirrors `resolveTrustedMacSession` in the Node relay.
    pub async fn resolve_trusted_mac_session(
        &self,
        request: TrustedResolveRequest,
    ) -> Result<TrustedResolveResponse, RelayError> {
        let mac_device_id = normalize_non_empty(&request.mac_device_id);
        let phone_device_id = normalize_non_empty(&request.phone_device_id);
        let phone_public_key = normalize_non_empty(&request.phone_identity_public_key);
        let nonce = normalize_non_empty(&request.nonce);
        let signature = normalize_non_empty(&request.signature);
        let timestamp = request.timestamp;

        let (mac_device_id, phone_device_id, phone_public_key, nonce, signature, timestamp) = match (
            mac_device_id,
            phone_device_id,
            phone_public_key,
            nonce,
            signature,
            timestamp,
        ) {
            (Some(a), Some(b), Some(c), Some(d), Some(e), Some(f)) => (a, b, c, d, e, f),
            _ => {
                return Err(RelayError::new(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "The trusted-session resolve request is missing required fields.",
                ))
            }
        };

        let now = now_ms();
        if (now - timestamp).abs() > TRUSTED_SESSION_RESOLVE_SKEW_MS {
            return Err(RelayError::new(
                StatusCode::UNAUTHORIZED,
                "resolve_request_expired",
                "This trusted-session resolve request has expired.",
            ));
        }

        let nonce_key = format!("{mac_device_id}|{phone_device_id}|{nonce}");
        self.prune_nonce(&nonce_key, now).await?;

        let descriptor = self.find_by_mac_device_id(&mac_device_id).await.ok_or_else(|| {
            RelayError::new(
                StatusCode::NOT_FOUND,
                "session_unavailable",
                "The trusted Mac is offline right now.",
            )
        })?;

        let registration = &descriptor.registration;
        let trusted = registration.trusted_phone_device_id.as_deref() == Some(&phone_device_id)
            && registration.trusted_phone_public_key.as_deref() == Some(&phone_public_key);
        if !trusted {
            return Err(RelayError::new(
                StatusCode::FORBIDDEN,
                "phone_not_trusted",
                "This iPhone is not trusted for the requested Mac.",
            ));
        }

        let transcript = build_trusted_session_resolve_bytes(
            &mac_device_id,
            &phone_device_id,
            &phone_public_key,
            &nonce,
            timestamp,
        );
        if !verify_ed25519_signature(&phone_public_key, &transcript, &signature) {
            return Err(RelayError::new(
                StatusCode::FORBIDDEN,
                "invalid_signature",
                "The trusted-session resolve signature is invalid.",
            ));
        }

        {
            let mut nonces = self.inner.nonces.lock().await;
            nonces.insert(nonce_key, now + TRUSTED_SESSION_RESOLVE_SKEW_MS);
        }

        Ok(TrustedResolveResponse {
            ok: true,
            mac_device_id,
            mac_identity_public_key: registration.mac_identity_public_key.clone(),
            display_name: registration.display_name.clone(),
            session_id: descriptor.session_id,
        })
    }

    /// Resolves the bootstrap metadata behind a short-lived manual pairing code.
    pub async fn resolve_pairing_code(
        &self,
        code: &str,
    ) -> Result<PairingCodeResolveResponse, RelayError> {
        let normalized = normalize_short_pairing_code(code).ok_or_else(|| {
            RelayError::new(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "The pairing code is missing or malformed.",
            )
        })?;

        let now = now_ms();
        let sessions = self.inner.sessions.lock().await;
        let found = sessions.iter().find_map(|(session_id, session)| {
            let registration = &session.mac_registration;
            if registration.pairing_code.as_deref() != Some(normalized.as_str()) {
                return None;
            }
            Some((session_id.clone(), session.live_mac(), registration.clone()))
        });

        let (session_id, live, registration) = found.ok_or_else(|| {
            RelayError::new(
                StatusCode::NOT_FOUND,
                "pairing_code_unavailable",
                "This pairing code is unavailable.",
            )
        })?;

        if !live {
            return Err(RelayError::new(
                StatusCode::NOT_FOUND,
                "pairing_code_unavailable",
                "This pairing code is unavailable.",
            ));
        }

        let expires_at = registration.pairing_expires_at.ok_or_else(|| {
            RelayError::new(
                StatusCode::CONFLICT,
                "pairing_code_incomplete",
                "The bridge pairing metadata is incomplete.",
            )
        })?;
        if now > expires_at {
            return Err(RelayError::new(
                StatusCode::GONE,
                "pairing_code_expired",
                "This pairing code has expired.",
            ));
        }

        let mac_device_id = registration.mac_device_id.clone();
        let mac_identity_public_key = registration.mac_identity_public_key.clone();
        let pairing_version = registration.pairing_version;
        match (mac_device_id, mac_identity_public_key, pairing_version) {
            (Some(mac_device_id), Some(mac_identity_public_key), Some(pairing_version)) => {
                Ok(PairingCodeResolveResponse {
                    ok: true,
                    v: pairing_version,
                    session_id,
                    mac_device_id,
                    mac_identity_public_key,
                    expires_at,
                })
            }
            _ => Err(RelayError::new(
                StatusCode::CONFLICT,
                "pairing_code_incomplete",
                "The bridge pairing metadata is incomplete.",
            )),
        }
    }

    async fn find_by_mac_device_id(&self, mac_device_id: &str) -> Option<MacSessionDescriptor> {
        let sessions = self.inner.sessions.lock().await;
        sessions
            .iter()
            .filter(|(_, session)| {
                session.live_mac()
                    && session.mac_registration.mac_device_id.as_deref() == Some(mac_device_id)
            })
            .max_by_key(|(_, session)| session.registered_at)
            .map(|(session_id, session)| MacSessionDescriptor {
                session_id: session_id.clone(),
                registration: session.mac_registration.clone(),
            })
    }

    async fn prune_nonce(&self, key: &str, now: i64) -> Result<(), RelayError> {
        let mut nonces = self.inner.nonces.lock().await;
        nonces.retain(|_, expires_at| *expires_at > now);
        if nonces.contains_key(key) {
            return Err(RelayError::new(
                StatusCode::CONFLICT,
                "resolve_request_replayed",
                "This trusted-session resolve request was already used.",
            ));
        }
        Ok(())
    }

    async fn bump_metric(&self, update: impl FnOnce(&mut RelayMetrics)) {
        let mut metrics = self.inner.metrics.lock().await;
        update(&mut metrics);
    }

    async fn current_generation(&self, session_id: &str) -> Option<u64> {
        let sessions = self.inner.sessions.lock().await;
        sessions.get(session_id).map(|session| session.generation)
    }
}

/// Round-trip JSON bodies used by the HTTP resolve endpoints.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct TrustedResolveRequest {
    #[serde(default, rename = "macDeviceId")]
    pub mac_device_id: Option<String>,
    #[serde(default, rename = "phoneDeviceId")]
    pub phone_device_id: Option<String>,
    #[serde(default, rename = "phoneIdentityPublicKey")]
    pub phone_identity_public_key: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub nonce: Option<String>,
    #[serde(default)]
    pub signature: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct TrustedResolveResponse {
    pub ok: bool,
    #[serde(rename = "macDeviceId")]
    pub mac_device_id: String,
    #[serde(rename = "macIdentityPublicKey")]
    pub mac_identity_public_key: Option<String>,
    #[serde(rename = "displayName")]
    pub display_name: Option<String>,
    #[serde(rename = "sessionId")]
    pub session_id: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct PairingCodeResolveRequest {
    #[serde(default)]
    pub code: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct PairingCodeResolveResponse {
    pub ok: bool,
    pub v: u64,
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "macDeviceId")]
    pub mac_device_id: String,
    #[serde(rename = "macIdentityPublicKey")]
    pub mac_identity_public_key: String,
    #[serde(rename = "expiresAt")]
    pub expires_at: i64,
}

/// A running relay server bound to a socket address.
pub struct RelayServer {
    pub addr: SocketAddr,
    pub relay: Relay,
    shutdown: Option<oneshot::Sender<()>>,
    join: Option<tokio::task::JoinHandle<()>>,
}

impl RelayServer {
    pub async fn start(config: RelayConfig) -> std::io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        Ok(Self::serve(listener, Relay::new(config)).await)
    }

    pub async fn serve(listener: TcpListener, relay: Relay) -> Self {
        let addr = listener.local_addr().expect("listener has an address");
        let app = relay.clone().router();
        let (tx, rx) = oneshot::channel::<()>();
        let join = tokio::spawn(async move {
            let server = axum::serve(listener, app).with_graceful_shutdown(async move {
                let _ = rx.await;
            });
            let _ = server.await;
        });
        Self {
            addr,
            relay,
            shutdown: Some(tx),
            join: Some(join),
        }
    }

    pub fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    pub fn relay_url(&self) -> String {
        format!("ws://{}", self.addr)
    }

    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(join) = self.join.take() {
            let _ = join.await;
        }
    }
}

async fn health_handler(State(relay): State<Relay>) -> Response {
    let body = if relay.inner.config.expose_detailed_health {
        json!({ "ok": true, "relay": relay.stats().await })
    } else {
        json!({ "ok": true })
    };
    (StatusCode::OK, Json(body)).into_response()
}

async fn trusted_resolve_handler(
    State(relay): State<Relay>,
    Json(request): Json<TrustedResolveRequest>,
) -> Response {
    match relay.resolve_trusted_mac_session(request).await {
        Ok(response) => (StatusCode::OK, Json(response)).into_response(),
        Err(error) => error.into_response(),
    }
}

async fn pairing_code_resolve_handler(
    State(relay): State<Relay>,
    Json(request): Json<PairingCodeResolveRequest>,
) -> Response {
    let code = request.code.unwrap_or_default();
    match relay.resolve_pairing_code(&code).await {
        Ok(response) => (StatusCode::OK, Json(response)).into_response(),
        Err(error) => error.into_response(),
    }
}

async fn relay_ws_handler(
    State(relay): State<Relay>,
    axum::extract::Path(session_id): axum::extract::Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let role = read_relay_role(&headers, &query);
    upgrade.on_upgrade(move |socket| async move {
        relay.handle_socket(session_id, role, headers, socket).await;
    })
}

fn read_relay_role(headers: &HeaderMap, query: &HashMap<String, String>) -> String {
    let header_role = headers
        .get("x-role")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if !header_role.is_empty() {
        return header_role;
    }
    query
        .get("role")
        .map(|value| value.trim().to_lowercase())
        .unwrap_or_default()
}

fn is_mobile_role(role: &str) -> bool {
    role == "iphone" || role == "android"
}

fn read_header_string(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn read_mac_registration_headers(headers: &HeaderMap) -> MacRegistration {
    MacRegistration {
        mac_device_id: read_header_string(headers, "x-mac-device-id"),
        mac_identity_public_key: read_header_string(headers, "x-mac-identity-public-key"),
        display_name: read_header_string(headers, "x-machine-name"),
        trusted_phone_device_id: read_header_string(headers, "x-trusted-phone-device-id"),
        trusted_phone_public_key: read_header_string(headers, "x-trusted-phone-public-key"),
        pairing_code: normalize_short_pairing_code(
            &read_header_string(headers, "x-pairing-code").unwrap_or_default(),
        ),
        pairing_version: read_header_string(headers, "x-pairing-version")
            .and_then(|value| value.parse::<u64>().ok()),
        pairing_expires_at: read_header_string(headers, "x-pairing-expires-at")
            .and_then(|value| value.parse::<i64>().ok()),
    }
}

impl Relay {
    async fn handle_socket(
        &self,
        session_id: String,
        role: String,
        headers: HeaderMap,
        socket: WebSocket,
    ) {
        self.bump_metric(|metrics| metrics.accepted_connections += 1).await;

        let (mut sink, mut stream) = socket.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
        let writer = tokio::spawn(async move {
            while let Some(message) = rx.recv().await {
                let closing = matches!(message, Message::Close(_));
                if sink.send(message).await.is_err() {
                    break;
                }
                if closing {
                    break;
                }
            }
            let _ = sink.close().await;
        });

        let conn = Conn {
            id: self.inner.next_conn_id.fetch_add(1, Ordering::SeqCst),
            tx: tx.clone(),
        };

        let trimmed_session = session_id.trim().to_owned();
        let invalid_role = role != "mac" && !is_mobile_role(&role);
        if trimmed_session.is_empty() || invalid_role {
            conn.close(
                CLOSE_CODE_MISSING_SESSION_OR_ROLE,
                "Missing sessionId or invalid x-role header/query",
            );
            drop(tx);
            let _ = writer.await;
            self.bump_metric(|metrics| metrics.closed_connections += 1).await;
            return;
        }

        match self
            .register(conn.clone(), &trimmed_session, &role, &headers)
            .await
        {
            Registration::Rejected { code, reason } => {
                conn.close(code, reason);
                drop(tx);
                let _ = writer.await;
                self.bump_metric(|metrics| metrics.closed_connections += 1).await;
                return;
            }
            Registration::Accepted { replaced } => {
                for stale in replaced {
                    stale.close(
                        if role == "mac" {
                            CLOSE_CODE_MAC_REPLACED
                        } else {
                            CLOSE_CODE_PHONE_REPLACED
                        },
                        if role == "mac" {
                            "Replaced by new Mac connection"
                        } else {
                            "Replaced by newer mobile connection"
                        },
                    );
                }
            }
        }

        let is_mac = role == "mac";
        let heartbeat = self.inner.config.heartbeat_interval;
        let mut interval = tokio::time::interval(heartbeat);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut alive = true;

        loop {
            tokio::select! {
                _ = interval.tick() => {
                    if !alive {
                        self.bump_metric(|metrics| metrics.heartbeat_terminations += 1).await;
                        conn.close(CLOSE_CODE_SESSION_UNAVAILABLE, "Relay heartbeat stalled");
                        break;
                    }
                    alive = false;
                    conn.send(Message::Ping(Vec::new()));
                }
                incoming = stream.next() => {
                    let Some(Ok(message)) = incoming else { break };
                    alive = true;
                    match message {
                        Message::Text(text) => {
                            self.forward(&trimmed_session, &conn, is_mac, text.to_string(), tx.clone()).await;
                        }
                        Message::Binary(bytes) => {
                            if let Ok(text) = String::from_utf8(bytes.to_vec()) {
                                self.forward(&trimmed_session, &conn, is_mac, text, tx.clone()).await;
                            }
                        }
                        Message::Close(_) => break,
                        _ => {}
                    }
                }
            }
        }

        self.unregister(&trimmed_session, conn.id, is_mac).await;
        self.bump_metric(|metrics| metrics.closed_connections += 1).await;
        drop(tx);
        let _ = writer.await;
    }

    async fn register(
        &self,
        conn: Conn,
        session_id: &str,
        role: &str,
        headers: &HeaderMap,
    ) -> Registration {
        let mut sessions = self.inner.sessions.lock().await;
        let is_mac = role == "mac";
        if is_mobile_role(role) && !sessions.contains_key(session_id) {
            return Registration::Rejected {
                code: CLOSE_CODE_SESSION_UNAVAILABLE,
                reason: "Mac session not available",
            };
        }

        if is_mobile_role(role) {
            let acceptable = sessions
                .get(session_id)
                .map(|session| session.live_mac() || session.mac_absent)
                .unwrap_or(false);
            if !acceptable {
                return Registration::Rejected {
                    code: CLOSE_CODE_SESSION_UNAVAILABLE,
                    reason: "Mac session not available",
                };
            }
        }

        let session = sessions.entry(session_id.to_owned()).or_default();
        session.generation += 1;
        let generation = session.generation;

        let mut replaced = Vec::new();
        if is_mac {
            session.registered_at = self.inner.next_conn_id.fetch_add(1, Ordering::SeqCst);
            session.mac_absent = false;
            session.notification_secret = read_header_string(headers, "x-notification-secret");
            session.mac_registration = read_mac_registration_headers(headers);
            if let Some(previous) = session.mac.take() {
                replaced.push(previous);
            }
            session.mac = Some(conn);
        } else {
            replaced.append(&mut session.clients);
            session.clients.push(conn);
        }

        drop(sessions);

        let _ = generation;
        Registration::Accepted { replaced }
    }

    async fn forward(
        &self,
        session_id: &str,
        from: &Conn,
        is_mac: bool,
        text: String,
        tx: mpsc::UnboundedSender<Message>,
    ) {
        let mut sessions = self.inner.sessions.lock().await;
        let Some(session) = sessions.get_mut(session_id) else {
            return;
        };

        if is_mac && is_mac_registration_message(&text) {
            session.mac_registration = merge_registration_message(&session.mac_registration, &text);
            return;
        }

        if is_mac {
            if session.clients.is_empty() {
                return;
            }
            let recipients: Vec<Conn> = session.clients.clone();
            drop(sessions);
            self.bump_metric(|metrics| metrics.mac_messages_relayed += 1).await;
            for client in recipients {
                client.text(text.clone());
            }
            return;
        }

        match session.mac.clone() {
            Some(mac) => {
                drop(sessions);
                self.bump_metric(|metrics| metrics.mobile_messages_relayed += 1).await;
                mac.text(text);
            }
            None => {
                drop(sessions);
                self.bump_metric(|metrics| {
                    metrics.mobile_messages_rejected_during_mac_absence += 1;
                })
                .await;
                let _ = tx.send(close_frame(
                    CLOSE_CODE_MAC_ABSENCE_BUFFER_FULL,
                    "Mac temporarily unavailable",
                ));
                let _ = from.id;
            }
        }
    }

    async fn unregister(&self, session_id: &str, conn_id: u64, was_mac: bool) {
        let mut sessions = self.inner.sessions.lock().await;
        let Some(session) = sessions.get_mut(session_id) else {
            return;
        };

        if was_mac {
            if session.mac.as_ref().map(|mac| mac.id) == Some(conn_id) {
                session.mac = None;
                session.mac_absent = true;
                session.notification_secret = None;
                session.generation += 1;
            }
        } else {
            session.clients.retain(|client| client.id != conn_id);
        }

        let mac_gone = session.mac.is_none();
        let has_clients = !session.clients.is_empty();
        let generation = session.generation;
        drop(sessions);

        if mac_gone && has_clients {
            self.schedule_mac_absence(session_id.to_owned(), generation).await;
        } else if !has_clients {
            self.schedule_cleanup(session_id.to_owned(), generation).await;
        }
    }

    async fn schedule_mac_absence(&self, session_id: String, generation: u64) {
        let relay = self.clone();
        let grace = self.inner.config.mac_absence_grace;
        tokio::spawn(async move {
            tokio::time::sleep(grace).await;
            if relay.current_generation(&session_id).await != Some(generation) {
                return;
            }
            let mut sessions = relay.inner.sessions.lock().await;
            let Some(session) = sessions.get_mut(&session_id) else {
                return;
            };
            if session.mac.is_some() {
                return;
            }
            session.mac_absent = false;
            session.mac_registration = MacRegistration::default();
            session.notification_secret = None;
            let clients = std::mem::take(&mut session.clients);
            let generation = session.generation;
            drop(sessions);

            for client in clients {
                client.close(CLOSE_CODE_SESSION_UNAVAILABLE, "Mac disconnected");
            }
            relay.schedule_cleanup(session_id, generation).await;
        });
    }

    async fn schedule_cleanup(&self, session_id: String, generation: u64) {
        let relay = self.clone();
        let delay = self.inner.config.cleanup_delay;
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            if relay.current_generation(&session_id).await != Some(generation) {
                return;
            }
            let mut sessions = relay.inner.sessions.lock().await;
            if let Some(session) = sessions.get(&session_id) {
                if session.mac.is_some() || !session.clients.is_empty() {
                    return;
                }
            } else {
                return;
            }
            sessions.remove(&session_id);
        });
    }
}

enum Registration {
    Accepted { replaced: Vec<Conn> },
    Rejected { code: u16, reason: &'static str },
}

/// Applies a `{ kind: "relayMacRegistration", registration: {...} }` control message,
/// which lets bridges without custom header support register pairing metadata.
pub fn is_mac_registration_message(text: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return false;
    };
    value.get("kind").and_then(Value::as_str) == Some("relayMacRegistration")
}

pub fn merge_registration_message(current: &MacRegistration, text: &str) -> MacRegistration {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return current.clone();
    };
    let Some(registration) = value.get("registration") else {
        return current.clone();
    };
    let mut next = current.clone();
    let string_field = |name: &str| {
        registration
            .get(name)
            .and_then(Value::as_str)
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    };
    if let Some(value) = string_field("macDeviceId") {
        next.mac_device_id = Some(value);
    }
    if let Some(value) = string_field("macIdentityPublicKey") {
        next.mac_identity_public_key = Some(value);
    }
    if let Some(value) = string_field("displayName") {
        next.display_name = Some(value);
    }
    if let Some(value) = string_field("trustedPhoneDeviceId") {
        next.trusted_phone_device_id = Some(value);
    }
    if let Some(value) = string_field("trustedPhonePublicKey") {
        next.trusted_phone_public_key = Some(value);
    }
    if let Some(value) = string_field("pairingCode") {
        next.pairing_code = normalize_short_pairing_code(&value);
    }
    if let Some(value) = registration.get("pairingVersion").and_then(Value::as_u64) {
        next.pairing_version = Some(value);
    }
    if let Some(value) = registration.get("pairingExpiresAt").and_then(Value::as_i64) {
        next.pairing_expires_at = Some(value);
    }
    next
}

/// Length-prefixed (u32 big-endian) transcript used to sign trusted-session resolves.
pub fn build_trusted_session_resolve_bytes(
    mac_device_id: &str,
    phone_device_id: &str,
    phone_identity_public_key: &str,
    nonce: &str,
    timestamp: i64,
) -> Vec<u8> {
    let mut out = Vec::new();
    length_prefixed_utf8(&mut out, TRUSTED_SESSION_RESOLVE_TAG);
    length_prefixed_utf8(&mut out, mac_device_id);
    length_prefixed_utf8(&mut out, phone_device_id);
    let phone_key = base64::engine::general_purpose::STANDARD
        .decode(phone_identity_public_key.trim())
        .unwrap_or_default();
    length_prefixed_data(&mut out, &phone_key);
    length_prefixed_utf8(&mut out, nonce);
    length_prefixed_utf8(&mut out, &timestamp.to_string());
    out
}

pub fn verify_ed25519_signature(public_key_b64: &str, message: &[u8], signature_b64: &str) -> bool {
    let key_bytes = match base64::engine::general_purpose::STANDARD.decode(public_key_b64.trim()) {
        Ok(bytes) if bytes.len() == 32 => bytes,
        _ => return false,
    };
    let signature_bytes = match base64::engine::general_purpose::STANDARD.decode(signature_b64.trim())
    {
        Ok(bytes) if bytes.len() == 64 => bytes,
        _ => return false,
    };
    let Ok(key_array) = <[u8; 32]>::try_from(key_bytes.as_slice()) else {
        return false;
    };
    let Ok(verifying_key) = VerifyingKey::from_bytes(&key_array) else {
        return false;
    };
    let signature = Signature::from_slice(&signature_bytes).expect("64-byte signature");
    verifying_key.verify(message, &signature).is_ok()
}

fn length_prefixed_utf8(out: &mut Vec<u8>, value: &str) {
    length_prefixed_data(out, value.as_bytes());
}

fn length_prefixed_data(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(bytes);
}

/// `AAAA-BBBB` style short codes are compared without separators and uppercased.
pub fn normalize_short_pairing_code(code: &str) -> Option<String> {
    let cleaned: String = code
        .chars()
        .filter(|character| !character.is_whitespace() && *character != '-')
        .collect::<String>()
        .to_ascii_uppercase();
    if cleaned.len() < SHORT_PAIRING_CODE_MIN_LENGTH
        || cleaned.len() > SHORT_PAIRING_CODE_MAX_LENGTH
    {
        return None;
    }
    if !cleaned
        .chars()
        .all(|character| character.is_ascii_digit() || character.is_ascii_uppercase())
    {
        return None;
    }
    Some(cleaned)
}

/// Redacts a session id the same way the Node relay logs do.
pub fn relay_session_log_label(session_id: &str) -> String {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return "session=[redacted]".to_owned();
    }
    let digest = Sha256::digest(trimmed.as_bytes());
    format!("session#{}", hex::encode(&digest[..4]))
}

fn normalize_non_empty(value: &Option<String>) -> Option<String> {
    value
        .as_ref()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// Small helper the binary uses to open a TCP listener from the environment.
pub async fn listener_from_env() -> std::io::Result<TcpListener> {
    let bind = std::env::var("REMODEX_RELAY_BIND").unwrap_or_else(|_| "0.0.0.0:8787".to_owned());
    TcpListener::bind(&bind).await
}

/// Convenience for integration tests: wait until a port accepts connections.
pub async fn wait_for_port(addr: SocketAddr) {
    for _ in 0..100 {
        if TcpStream::connect(addr).await.is_ok() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

impl fmt::Debug for Relay {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Relay")
            .field("config", &self.inner.config)
            .finish_non_exhaustive()
    }
}

/// Re-exported so callers can name the close reason without importing `Cow`.
pub fn close_reason(code: u16) -> Cow<'static, str> {
    match code {
        CLOSE_CODE_MISSING_SESSION_OR_ROLE => "Missing sessionId or invalid x-role header/query".into(),
        CLOSE_CODE_MAC_REPLACED => "Replaced by new Mac connection".into(),
        CLOSE_CODE_SESSION_UNAVAILABLE => "Mac session not available".into(),
        CLOSE_CODE_PHONE_REPLACED => "Replaced by newer mobile connection".into(),
        CLOSE_CODE_MAC_ABSENCE_BUFFER_FULL => "Mac temporarily unavailable".into(),
        _ => "Relay closed".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_pairing_codes_are_normalized() {
        assert_eq!(
            normalize_short_pairing_code(" abcd-efgh ").as_deref(),
            Some("ABCDEFGH")
        );
        assert_eq!(
            normalize_short_pairing_code("ABCD-EFGH-IJKL").as_deref(),
            Some("ABCDEFGHIJKL")
        );
        assert!(normalize_short_pairing_code("short").is_none());
        assert!(normalize_short_pairing_code("ABCDEFGHIJKLM").is_none());
        assert!(normalize_short_pairing_code("ABCD_EFGH").is_none());
    }

    #[test]
    fn trusted_resolve_transcript_matches_the_node_layout() {
        let key = base64::engine::general_purpose::STANDARD.encode([7u8; 32]);
        let bytes = build_trusted_session_resolve_bytes("mac_1", "phone_1", &key, "nonce_1", 1_700);
        let mut expected = Vec::new();
        length_prefixed_utf8(&mut expected, TRUSTED_SESSION_RESOLVE_TAG);
        length_prefixed_utf8(&mut expected, "mac_1");
        length_prefixed_utf8(&mut expected, "phone_1");
        length_prefixed_data(&mut expected, &[7u8; 32]);
        length_prefixed_utf8(&mut expected, "nonce_1");
        length_prefixed_utf8(&mut expected, "1700");
        assert_eq!(bytes, expected);
        // the tag is 34 bytes, so "mac_1" starts at 4 + 34 and is prefixed by its length
        assert_eq!(&bytes[..4], &[0, 0, 0, 34]);
        assert_eq!(&bytes[38..42], &[0, 0, 0, 5]);
        assert_eq!(&bytes[42..47], b"mac_1");
    }

    #[test]
    fn registration_messages_merge_header_fields() {
        let base = MacRegistration::default();
        let merged = merge_registration_message(
            &base,
            r#"{"kind":"relayMacRegistration","registration":{"macDeviceId":"mac_9","displayName":"Studio","pairingCode":"abcd-efgh","pairingVersion":2,"pairingExpiresAt":1700}}"#,
        );
        assert_eq!(merged.mac_device_id.as_deref(), Some("mac_9"));
        assert_eq!(merged.display_name.as_deref(), Some("Studio"));
        assert_eq!(merged.pairing_code.as_deref(), Some("ABCDEFGH"));
        assert_eq!(merged.pairing_version, Some(2));
        assert_eq!(merged.pairing_expires_at, Some(1700));
    }

    #[test]
    fn session_log_labels_are_hashed() {
        assert_eq!(relay_session_log_label(""), "session=[redacted]");
        let label = relay_session_log_label("session_test");
        assert!(label.starts_with("session#"));
        assert_eq!(label.len(), "session#".len() + 8);
    }
}

/// `POST /v1/push/session/register-device`
async fn push_register_handler(
    State(relay): State<Relay>,
    Json(body): Json<push::RegisterDeviceRequest>,
) -> Response {
    let session_id = body.session_id.unwrap_or_default();
    let secret = body.notification_secret.unwrap_or_default();
    if !relay
        .has_authenticated_mac_session(session_id.trim(), secret.trim())
        .await
    {
        let error = push::PushServiceError {
            status: 403,
            error: "session_unavailable",
            message: "Push registration requires an active relay session.".to_string(),
        };
        return (StatusCode::FORBIDDEN, Json(push::error_body(&error))).into_response();
    }
    match relay
        .push()
        .register_device(
            &session_id,
            &secret,
            &body.device_token.unwrap_or_default(),
            body.alerts_enabled.unwrap_or(false),
            body.apns_environment.as_deref().unwrap_or("production"),
        )
        .await
    {
        Ok(result) => Json(result).into_response(),
        Err(error) => (
            StatusCode::from_u16(error.status).unwrap_or(StatusCode::BAD_REQUEST),
            Json(push::error_body(&error)),
        )
            .into_response(),
    }
}

/// `POST /v1/push/session/notify-completion`
async fn push_notify_handler(
    State(relay): State<Relay>,
    Json(body): Json<push::NotifyCompletionRequest>,
) -> Response {
    let session_id = body.session_id.unwrap_or_default();
    if !relay.has_active_mac_session(session_id.trim()).await {
        let error = push::PushServiceError {
            status: 403,
            error: "session_unavailable",
            message: "Push completion requires an active relay session.".to_string(),
        };
        return (StatusCode::FORBIDDEN, Json(push::error_body(&error))).into_response();
    }
    match relay
        .push()
        .notify_completion(
            &session_id,
            &body.notification_secret.unwrap_or_default(),
            &body.thread_id.unwrap_or_default(),
            body.turn_id.as_deref(),
            body.result.as_deref().unwrap_or("completed"),
            body.title.as_deref().unwrap_or(""),
            body.body.as_deref().unwrap_or(""),
            &body.dedupe_key.unwrap_or_default(),
        )
        .await
    {
        Ok(result) => Json(result).into_response(),
        Err(error) => (
            StatusCode::from_u16(error.status).unwrap_or(StatusCode::BAD_REQUEST),
            Json(push::error_body(&error)),
        )
            .into_response(),
    }
}
