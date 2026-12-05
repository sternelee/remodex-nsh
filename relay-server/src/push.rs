//! APNs completion pushes.
//!
//! The phone registers its APNs token with the relay, then the bridge asks the
//! relay to deliver one notification per finished Codex turn. Delivery is
//! deliberately narrow (`source`, `threadId`, `turnId`, `result` plus a short
//! title/body) so run content never leaves the encrypted channel.
//!
//! Ported from `relay/push-service.js` and `relay/apns-client.js`. Apple is only
//! contacted when credentials are configured; without them the endpoints still
//! accept registrations and answer `{ok:true, skipped:true}` so a self-hosted
//! relay keeps working without push.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use p256::ecdsa::{signature::Signer, Signature, SigningKey};
use p256::pkcs8::DecodePrivateKey;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Mutex;

pub const PUSH_REGISTER_PATH: &str = "/v1/push/session/register-device";
pub const PUSH_NOTIFY_COMPLETION_PATH: &str = "/v1/push/session/notify-completion";
pub const PUSH_DEDUPE_TTL_MS: u64 = 24 * 60 * 60 * 1000;
pub const PUSH_SESSION_TTL_MS: u64 = 30 * 24 * 60 * 60 * 1000;
pub const PUSH_PREVIEW_MAX_CHARS: usize = 160;
pub const APNS_TOKEN_TTL_SECONDS: u64 = 50 * 60;

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// Collapse a value into a one-line preview, truncated to 160 characters.
pub fn normalize_preview_text(value: &str, max_chars: usize) -> String {
    let collapsed = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return String::new();
    }
    if collapsed.chars().count() <= max_chars {
        return collapsed;
    }
    let mut truncated: String = collapsed.chars().take(max_chars.saturating_sub(1)).collect();
    while truncated.ends_with(' ') {
        truncated.pop();
    }
    format!("{truncated}…")
}

pub fn fallback_body_for_result(result: &str) -> &'static str {
    if result == "failed" {
        "Run failed"
    } else {
        "Response ready"
    }
}

pub fn normalize_device_token(value: &str) -> String {
    value
        .chars()
        .filter(|character| character.is_ascii_hexdigit())
        .map(|character| character.to_ascii_lowercase())
        .collect()
}

/// `apns-collapse-id`, so a retried notification replaces the previous banner.
pub fn collapse_id(dedupe_key: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(dedupe_key.as_bytes());
    hex::encode(hasher.finalize())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushSubscription {
    pub notification_secret: String,
    pub device_token: String,
    pub alerts_enabled: bool,
    pub apns_environment: String,
    pub updated_at: u64,
}

#[derive(Debug, Clone)]
pub struct ApnsConfig {
    pub key_id: String,
    pub team_id: String,
    pub private_key_pem: String,
    pub topic: String,
    pub base_url: String,
}

impl ApnsConfig {
    /// Reads `REMODEX_APNS_*` (Apple's naming: `REMODEX_APNS_KEY_ID`,
    /// `REMODEX_APNS_TEAM_ID`, `REMODEX_APNS_PRIVATE_KEY` or `_PATH`, `REMODEX_APNS_TOPIC`,
    /// optional `REMODEX_APNS_BASE_URL`).
    pub fn from_env() -> Option<Self> {
        let key_id = std::env::var("REMODEX_APNS_KEY_ID").ok()?;
        let team_id = std::env::var("REMODEX_APNS_TEAM_ID").ok()?;
        let topic = std::env::var("REMODEX_APNS_TOPIC").ok()?;
        let private_key_pem = match std::env::var("REMODEX_APNS_PRIVATE_KEY") {
            Ok(value) => value,
            Err(_) => std::fs::read_to_string(std::env::var("REMODEX_APNS_PRIVATE_KEY_PATH").ok()?).ok()?,
        };
        if key_id.trim().is_empty() || team_id.trim().is_empty() || topic.trim().is_empty() {
            return None;
        }
        Some(Self {
            key_id,
            team_id,
            private_key_pem,
            topic,
            base_url: std::env::var("REMODEX_APNS_BASE_URL")
                .unwrap_or_else(|_| "https://api.push.apple.com".to_string()),
        })
    }
}

#[derive(Debug, Clone)]
pub struct ApnsNotification {
    pub device_token: String,
    pub environment: String,
    pub title: String,
    pub body: String,
    pub collapse_id: String,
    pub payload: Value,
}

#[derive(Debug)]
pub struct ApnsError {
    pub status: u16,
    pub reason: String,
}

impl std::fmt::Display for ApnsError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "APNs rejected the notification ({}): {}", self.status, self.reason)
    }
}

/// Identifies the request the relay is about to make to Apple.
///
/// Kept injectable so the delivery path can be tested without Apple's servers,
/// and so a self-hosted relay can plug in its own provider.
pub trait ApnsSender: Send + Sync {
    fn is_configured(&self) -> bool;
    fn send<'a>(
        &'a self,
        notification: ApnsNotification,
    ) -> futures_util::future::BoxFuture<'a, Result<(), ApnsError>>;
}

/// A sender that never reaches Apple; every delivery is reported as skipped.
pub struct DisabledApns;

impl ApnsSender for DisabledApns {
    fn is_configured(&self) -> bool {
        false
    }

    fn send<'a>(
        &'a self,
        _notification: ApnsNotification,
    ) -> futures_util::future::BoxFuture<'a, Result<(), ApnsError>> {
        Box::pin(async { Ok(()) })
    }
}

/// Real APNs delivery over HTTP/2 with an ES256 provider token.
pub struct HttpApnsSender {
    config: ApnsConfig,
    client: reqwest::Client,
    token: Mutex<Option<(String, u64)>>,
}

impl HttpApnsSender {
    pub fn new(config: ApnsConfig) -> Self {
        Self {
            config,
            client: reqwest::Client::builder()
                .http2_prior_knowledge()
                .build()
                .unwrap_or_default(),
            token: Mutex::new(None),
        }
    }

    fn signing_key(&self) -> Result<SigningKey, ApnsError> {
        let pem = self.config.private_key_pem.trim();
        let body = pem
            .lines()
            .filter(|line| !line.starts_with("-----"))
            .collect::<String>();
        let der = STANDARD.decode(body.trim()).map_err(|error| ApnsError {
            status: 0,
            reason: format!("invalid APNs private key: {error}"),
        })?;
        SigningKey::from_pkcs8_der(&der).map_err(|error| ApnsError {
            status: 0,
            reason: format!("invalid APNs private key: {error}"),
        })
    }

    fn encode_token(&self) -> Result<String, ApnsError> {
        let header = json!({ "alg": "ES256", "kid": self.config.key_id });
        let claims = json!({ "iss": self.config.team_id, "iat": now_ms() / 1000 });
        let header_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header).unwrap_or_default());
        let claims_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap_or_default());
        let signing_input = format!("{header_b64}.{claims_b64}");
        let key = self.signing_key()?;
        let signature: Signature = key.sign(signing_input.as_bytes());
        Ok(format!(
            "{signing_input}.{}",
            URL_SAFE_NO_PAD.encode(signature.to_bytes())
        ))
    }

    async fn provider_token(&self) -> Result<String, ApnsError> {
        let mut guard = self.token.lock().await;
        let now_seconds = now_ms() / 1000;
        if let Some((token, issued)) = guard.as_ref() {
            if now_seconds.saturating_sub(*issued) < APNS_TOKEN_TTL_SECONDS {
                return Ok(token.clone());
            }
        }
        let token = self.encode_token()?;
        *guard = Some((token.clone(), now_seconds));
        Ok(token)
    }
}

impl ApnsSender for HttpApnsSender {
    fn is_configured(&self) -> bool {
        true
    }

    fn send<'a>(
        &'a self,
        notification: ApnsNotification,
    ) -> futures_util::future::BoxFuture<'a, Result<(), ApnsError>> {
        Box::pin(async move {
            let token = self.provider_token().await?;
            let url = format!(
                "{}/3/device/{}",
                self.config.base_url.trim_end_matches('/'),
                notification.device_token
            );
            let body = json!({
                "aps": {
                    "alert": { "title": notification.title, "body": notification.body },
                    "sound": "default",
                },
                "source": "codex.runCompletion",
                "threadId": notification.payload.get("threadId").cloned().unwrap_or(Value::Null),
                "turnId": notification.payload.get("turnId").cloned().unwrap_or(Value::Null),
                "result": notification.payload.get("result").cloned().unwrap_or(Value::Null),
            });
            let response = self
                .client
                .post(url)
                .header("authorization", format!("bearer {token}"))
                .header("apns-topic", self.config.topic.as_str())
                .header("apns-push-type", "alert")
                .header("apns-collapse-id", notification.collapse_id.as_str())
                .header("apns-expiration", (now_ms() / 1000 + 300).to_string())
                .json(&body)
                .send()
                .await
                .map_err(|error| ApnsError {
                    status: 0,
                    reason: error.to_string(),
                })?;
            if response.status().is_success() {
                return Ok(());
            }
            let status = response.status().as_u16();
            let reason = response
                .json::<Value>()
                .await
                .ok()
                .and_then(|value| value.get("reason").and_then(Value::as_str).map(str::to_string))
                .unwrap_or_else(|| "unknown".to_string());
            Err(ApnsError { status, reason })
        })
    }
}

#[derive(Debug)]
pub struct PushServiceError {
    pub status: u16,
    pub error: &'static str,
    pub message: String,
}

impl PushServiceError {
    fn invalid(message: &str) -> Self {
        Self {
            status: 400,
            error: "invalid_request",
            message: message.to_string(),
        }
    }

    fn session_unavailable(message: &str) -> Self {
        Self {
            status: 403,
            error: "session_unavailable",
            message: message.to_string(),
        }
    }

    fn unauthorized(message: &str) -> Self {
        Self {
            status: 403,
            error: "unauthorized",
            message: message.to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct RegisterDeviceResult {
    pub ok: bool,
    pub push_enabled: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct NotifyCompletionResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deduped: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<bool>,
}

struct PushInner {
    sessions: HashMap<String, PushSubscription>,
    delivered: HashMap<String, u64>,
}

/// Per-relay push registry: subscriptions, dedupe receipts, provider identity.
pub struct PushService {
    apns: Arc<dyn ApnsSender>,
    now: fn() -> u64,
    inner: Mutex<PushInner>,
}

impl PushService {
    pub fn new(apns: Arc<dyn ApnsSender>) -> Self {
        Self {
            apns,
            now: now_ms,
            inner: Mutex::new(PushInner {
                sessions: HashMap::new(),
                delivered: HashMap::new(),
            }),
        }
    }

    pub fn push_enabled(&self) -> bool {
        self.apns.is_configured()
    }

    pub async fn stats(&self) -> Value {
        let inner = self.inner.lock().await;
        json!({
            "sessions": inner.sessions.len(),
            "deliveredDedupeKeys": inner.delivered.len(),
            "apnsConfigured": self.apns.is_configured(),
        })
    }

    async fn prune(&self, inner: &mut PushInner) {
        let now = (self.now)();
        inner
            .delivered
            .retain(|_, stamp| now.saturating_sub(*stamp) < PUSH_DEDUPE_TTL_MS);
        inner
            .sessions
            .retain(|_, entry| now.saturating_sub(entry.updated_at) < PUSH_SESSION_TTL_MS);
    }

    pub async fn register_device(
        &self,
        session_id: &str,
        notification_secret: &str,
        device_token: &str,
        alerts_enabled: bool,
        apns_environment: &str,
    ) -> Result<RegisterDeviceResult, PushServiceError> {
        let normalized_token = normalize_device_token(device_token);
        if session_id.trim().is_empty() || notification_secret.trim().is_empty() || normalized_token.is_empty() {
            return Err(PushServiceError::invalid(
                "Push registration requires sessionId, notificationSecret, and deviceToken.",
            ));
        }
        let mut inner = self.inner.lock().await;
        self.prune(&mut inner).await;
        if let Some(existing) = inner.sessions.get(session_id) {
            if existing.notification_secret != notification_secret {
                return Err(PushServiceError::unauthorized(
                    "Invalid notification secret for this session.",
                ));
            }
        }
        inner.sessions.insert(
            session_id.to_string(),
            PushSubscription {
                notification_secret: notification_secret.to_string(),
                device_token: normalized_token,
                alerts_enabled,
                apns_environment: if apns_environment == "development" {
                    "development".to_string()
                } else {
                    "production".to_string()
                },
                updated_at: (self.now)(),
            },
        );
        Ok(RegisterDeviceResult {
            ok: true,
            push_enabled: self.apns.is_configured(),
        })
    }

    pub async fn notify_completion(
        &self,
        session_id: &str,
        notification_secret: &str,
        thread_id: &str,
        turn_id: Option<&str>,
        result: &str,
        title: &str,
        body: &str,
        dedupe_key: &str,
    ) -> Result<NotifyCompletionResult, PushServiceError> {
        if session_id.trim().is_empty()
            || notification_secret.trim().is_empty()
            || thread_id.trim().is_empty()
            || dedupe_key.trim().is_empty()
        {
            return Err(PushServiceError::invalid(
                "Push completion requires sessionId, notificationSecret, threadId, and dedupeKey.",
            ));
        }
        let normalized_result = if result == "failed" { "failed" } else { "completed" };
        let mut inner = self.inner.lock().await;
        self.prune(&mut inner).await;
        if inner.delivered.contains_key(dedupe_key) {
            return Ok(NotifyCompletionResult {
                ok: true,
                deduped: Some(true),
                skipped: None,
            });
        }
        let subscription = match inner.sessions.get(session_id) {
            Some(entry) => entry.clone(),
            None => {
                return Err(PushServiceError::unauthorized(
                    "Invalid notification secret for this session.",
                ))
            }
        };
        if subscription.notification_secret != notification_secret {
            return Err(PushServiceError::unauthorized(
                "Invalid notification secret for this session.",
            ));
        }
        if !subscription.alerts_enabled || subscription.device_token.is_empty() || !self.apns.is_configured() {
            return Ok(NotifyCompletionResult {
                ok: true,
                deduped: None,
                skipped: Some(true),
            });
        }

        let notification = ApnsNotification {
            device_token: subscription.device_token.clone(),
            environment: subscription.apns_environment.clone(),
            title: {
                let preview = normalize_preview_text(title, PUSH_PREVIEW_MAX_CHARS);
                if preview.is_empty() {
                    "New Thread".to_string()
                } else {
                    preview
                }
            },
            body: {
                let preview = normalize_preview_text(body, PUSH_PREVIEW_MAX_CHARS);
                if preview.is_empty() {
                    fallback_body_for_result(normalized_result).to_string()
                } else {
                    preview
                }
            },
            collapse_id: collapse_id(dedupe_key),
            payload: json!({ "threadId": thread_id, "turnId": turn_id, "result": normalized_result }),
        };
        self.apns
            .send(notification)
            .await
            .map_err(|error| PushServiceError {
                status: 502,
                error: "apns_delivery_failed",
                message: error.to_string(),
            })?;
        inner.delivered.insert(dedupe_key.to_string(), (self.now)());
        Ok(NotifyCompletionResult {
            ok: true,
            deduped: None,
            skipped: None,
        })
    }
}

#[derive(Debug, Deserialize)]
pub struct RegisterDeviceRequest {
    #[serde(rename = "sessionId")]
    pub session_id: Option<String>,
    #[serde(rename = "notificationSecret")]
    pub notification_secret: Option<String>,
    #[serde(rename = "deviceToken")]
    pub device_token: Option<String>,
    #[serde(rename = "alertsEnabled")]
    pub alerts_enabled: Option<bool>,
    #[serde(rename = "apnsEnvironment")]
    pub apns_environment: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct NotifyCompletionRequest {
    #[serde(rename = "sessionId")]
    pub session_id: Option<String>,
    #[serde(rename = "notificationSecret")]
    pub notification_secret: Option<String>,
    #[serde(rename = "threadId")]
    pub thread_id: Option<String>,
    #[serde(rename = "turnId")]
    pub turn_id: Option<String>,
    pub result: Option<String>,
    pub title: Option<String>,
    pub body: Option<String>,
    #[serde(rename = "dedupeKey")]
    pub dedupe_key: Option<String>,
}

pub fn error_body(error: &PushServiceError) -> Value {
    json!({ "error": error.error, "message": error.message })
}
