//! Socket-level tests for the Rust relay: real WebSocket clients, real HTTP calls.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use ed25519_dalek::{Signer, SigningKey};
use futures_util::{SinkExt, StreamExt};
use remodex_relay::{
    build_trusted_session_resolve_bytes, close_reason, now_ms, Relay, RelayConfig, RelayServer,
    CLOSE_CODE_MAC_ABSENCE_BUFFER_FULL, CLOSE_CODE_MAC_REPLACED, CLOSE_CODE_PHONE_REPLACED,
    CLOSE_CODE_SESSION_UNAVAILABLE,
};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn config() -> RelayConfig {
    RelayConfig {
        mac_absence_grace: Duration::from_millis(150),
        cleanup_delay: Duration::from_millis(200),
        heartbeat_interval: Duration::from_secs(30),
        expose_detailed_health: true,
    }
}

async fn start() -> RelayServer {
    RelayServer::start(config()).await.expect("relay starts")
}

fn base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn phone_signing_key() -> SigningKey {
    SigningKey::from_bytes(&[7u8; 32])
}

fn phone_public_key() -> String {
    base64(phone_signing_key().verifying_key().as_bytes())
}

async fn connect(
    addr: SocketAddr,
    session_id: &str,
    role: &str,
    headers: &[(&str, &str)],
) -> Client {
    let mut request = format!("ws://{addr}/relay/{session_id}")
        .into_client_request()
        .expect("request builds");
    {
        let header_map = request.headers_mut();
        header_map.insert(
            "x-role",
            tokio_tungstenite::tungstenite::http::HeaderValue::from_str(role)
                .expect("role header"),
        );
        for (name, value) in headers {
            header_map.insert(
                tokio_tungstenite::tungstenite::http::HeaderName::from_bytes(name.as_bytes())
                    .expect("header name"),
                tokio_tungstenite::tungstenite::http::HeaderValue::from_str(value)
                    .expect("header value"),
            );
        }
    }
    let (socket, _) = connect_async(request).await.expect("websocket connects");
    socket
}

async fn close_code(socket: &mut Client) -> Option<u16> {
    for _ in 0..50 {
        match tokio::time::timeout(Duration::from_millis(400), socket.next()).await {
            Ok(Some(Ok(Message::Close(Some(frame))))) => return Some(frame.code.into()),
            Ok(Some(Ok(Message::Ping(_)))) => continue,
            Ok(Some(Ok(_))) => continue,
            Ok(Some(Err(_))) | Ok(None) | Err(_) => return None,
        }
    }
    None
}

async fn next_text(socket: &mut Client) -> Option<String> {
    for _ in 0..50 {
        match tokio::time::timeout(Duration::from_millis(500), socket.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => return Some(text.to_string()),
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) => return None,
            Ok(Some(Ok(_))) => continue,
            Ok(Some(Err(_))) | Err(_) => return None,
        }
    }
    None
}

async fn post_json(addr: SocketAddr, path: &str, body: Value) -> (u16, Value) {
    let payload = body.to_string();
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    let mut stream = TcpStream::connect(addr).await.expect("connects");
    stream
        .write_all(request.as_bytes())
        .await
        .expect("writes request");
    let mut response = Vec::new();
    stream.read_to_end(&mut response).await.expect("reads response");
    let text = String::from_utf8_lossy(&response).to_string();
    let status = text
        .split_whitespace()
        .nth(1)
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(0);
    let body = text
        .split("\r\n\r\n")
        .nth(1)
        .map(|value| value.trim().to_owned())
        .unwrap_or_default();
    let parsed = serde_json::from_str(&body).unwrap_or(Value::Null);
    (status, parsed)
}

async fn get_health(addr: SocketAddr) -> Value {
    let mut stream = TcpStream::connect(addr).await.expect("connects");
    let request = format!("GET /health HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(request.as_bytes())
        .await
        .expect("writes request");
    let mut response = Vec::new();
    stream.read_to_end(&mut response).await.expect("reads response");
    let text = String::from_utf8_lossy(&response).to_string();
    let body = text
        .split("\r\n\r\n")
        .nth(1)
        .map(|value| value.trim().to_owned())
        .unwrap_or_default();
    serde_json::from_str(&body).unwrap_or(Value::Null)
}

fn mac_headers(pairing_code: &str) -> Vec<(&'static str, String)> {
    vec![
        ("x-mac-device-id", "mac_test".to_owned()),
        ("x-mac-identity-public-key", "bWFjLWtleQ==".to_owned()),
        ("x-machine-name", "Studio Mac".to_owned()),
        ("x-trusted-phone-device-id", "phone_test".to_owned()),
        ("x-trusted-phone-public-key", phone_public_key()),
        ("x-pairing-code", pairing_code.to_owned()),
        ("x-pairing-version", "2".to_owned()),
        ("x-pairing-expires-at", (now_ms() + 60_000).to_string()),
        ("x-notification-secret", "secret-1".to_owned()),
    ]
}

async fn connect_mac(addr: SocketAddr, session_id: &str) -> Client {
    let headers = mac_headers("ABCD-EFGH");
    let borrowed: Vec<(&str, &str)> = headers
        .iter()
        .map(|(name, value)| (*name, value.as_str()))
        .collect();
    connect(addr, session_id, "mac", &borrowed).await
}

#[tokio::test]
async fn phone_connecting_without_a_mac_is_closed_with_4002() {
    let server = start().await;
    let mut phone = connect(server.addr, "missing_session", "iphone", &[]).await;
    assert_eq!(close_code(&mut phone).await, Some(CLOSE_CODE_SESSION_UNAVAILABLE));
    server.shutdown().await;
}

#[tokio::test]
async fn messages_are_relayed_both_ways_and_stats_count_them() {
    let server = start().await;
    let mut mac = connect_mac(server.addr, "session_a").await;
    let mut phone = connect(server.addr, "session_a", "iphone", &[]).await;

    mac.send(Message::Text("from-mac".into())).await.unwrap();
    assert_eq!(next_text(&mut phone).await.as_deref(), Some("from-mac"));

    phone.send(Message::Text("from-phone".into())).await.unwrap();
    assert_eq!(next_text(&mut mac).await.as_deref(), Some("from-phone"));

    // The registration control message must be swallowed instead of forwarded.
    mac.send(Message::Text(
        json!({
            "kind": "relayMacRegistration",
            "registration": { "displayName": "Studio Two" }
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    phone.send(Message::Text("ping-after-registration".into())).await.unwrap();
    assert_eq!(
        next_text(&mut mac).await.as_deref(),
        Some("ping-after-registration")
    );

    let health = get_health(server.addr).await;
    assert_eq!(health["ok"], json!(true));
    let relay = &health["relay"];
    assert_eq!(relay["active_sessions"], json!(1));
    assert_eq!(relay["sessions_with_mac"], json!(1));
    assert_eq!(relay["sessions_with_clients"], json!(1));
    assert_eq!(relay["mac_messages_relayed"], json!(1));
    assert_eq!(relay["mobile_messages_relayed"], json!(2));
    assert_eq!(relay["pairing_codes"], json!(1));
    assert!(server.relay.has_active_mac_session("session_a").await);
    assert!(
        server
            .relay
            .has_authenticated_mac_session("session_a", "secret-1")
            .await
    );
    assert!(
        !server
            .relay
            .has_authenticated_mac_session("session_a", "wrong")
            .await
    );
    server.shutdown().await;
}

#[tokio::test]
async fn a_second_mac_replaces_the_first_with_4001() {
    let server = start().await;
    let mut first = connect_mac(server.addr, "session_b").await;
    let _second = connect_mac(server.addr, "session_b").await;
    assert_eq!(close_code(&mut first).await, Some(CLOSE_CODE_MAC_REPLACED));
    server.shutdown().await;
}

#[tokio::test]
async fn a_second_phone_replaces_the_first_with_4003() {
    let server = start().await;
    let _mac = connect_mac(server.addr, "session_c").await;
    let mut first = connect(server.addr, "session_c", "iphone", &[]).await;
    let _second = connect(server.addr, "session_c", "android", &[]).await;
    assert_eq!(close_code(&mut first).await, Some(CLOSE_CODE_PHONE_REPLACED));
    server.shutdown().await;
}

#[tokio::test]
async fn phone_messages_during_mac_absence_close_with_4004() {
    let server = start().await;
    let mut mac = connect_mac(server.addr, "session_d").await;
    let mut phone = connect(server.addr, "session_d", "iphone", &[]).await;
    mac.send(Message::Text("hello".into())).await.unwrap();
    assert_eq!(next_text(&mut phone).await.as_deref(), Some("hello"));

    // Drop the Mac without waiting for the absence grace window to expire.
    mac.close(None).await.unwrap();
    drop(mac);
    tokio::time::sleep(Duration::from_millis(40)).await;

    phone
        .send(Message::Text("while-away".into()))
        .await
        .unwrap();
    assert_eq!(
        close_code(&mut phone).await,
        Some(CLOSE_CODE_MAC_ABSENCE_BUFFER_FULL)
    );
    let health = get_health(server.addr).await;
    assert_eq!(
        health["relay"]["mobile_messages_rejected_during_mac_absence"],
        json!(1)
    );
    server.shutdown().await;
}

#[tokio::test]
async fn phone_is_closed_with_4002_once_the_absence_grace_expires() {
    let server = start().await;
    let mut mac = connect_mac(server.addr, "session_e").await;
    let mut phone = connect(server.addr, "session_e", "iphone", &[]).await;
    mac.close(None).await.unwrap();
    drop(mac);

    assert_eq!(close_code(&mut phone).await, Some(CLOSE_CODE_SESSION_UNAVAILABLE));
    assert!(!server.relay.has_active_mac_session("session_e").await);
    server.shutdown().await;
}

#[tokio::test]
async fn trusted_resolve_returns_the_session_and_rejects_bad_requests() {
    let server = start().await;
    let _mac = connect_mac(server.addr, "session_f").await;

    let key = phone_signing_key();
    let timestamp = now_ms();
    let nonce = "nonce_1";
    let transcript = build_trusted_session_resolve_bytes(
        "mac_test",
        "phone_test",
        &phone_public_key(),
        nonce,
        timestamp,
    );
    let signature = base64(&key.sign(&transcript).to_bytes());

    let (status, body) = post_json(
        server.addr,
        "/v1/trusted/session/resolve",
        json!({
            "macDeviceId": "mac_test",
            "phoneDeviceId": "phone_test",
            "phoneIdentityPublicKey": phone_public_key(),
            "nonce": nonce,
            "timestamp": timestamp,
            "signature": signature,
        }),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["ok"], json!(true));
    assert_eq!(body["sessionId"], json!("session_f"));
    assert_eq!(body["displayName"], json!("Studio Mac"));
    assert_eq!(body["macIdentityPublicKey"], json!("bWFjLWtleQ=="));

    // Replaying the same nonce is rejected.
    let (status, body) = post_json(
        server.addr,
        "/v1/trusted/session/resolve",
        json!({
            "macDeviceId": "mac_test",
            "phoneDeviceId": "phone_test",
            "phoneIdentityPublicKey": phone_public_key(),
            "nonce": nonce,
            "timestamp": timestamp,
            "signature": signature,
        }),
    )
    .await;
    assert_eq!(status, 409);
    assert_eq!(body["code"], json!("resolve_request_replayed"));

    // A stale timestamp is rejected before the nonce is consumed.
    let (status, body) = post_json(
        server.addr,
        "/v1/trusted/session/resolve",
        json!({
            "macDeviceId": "mac_test",
            "phoneDeviceId": "phone_test",
            "phoneIdentityPublicKey": phone_public_key(),
            "nonce": "nonce_stale",
            "timestamp": timestamp - 600_000,
            "signature": signature,
        }),
    )
    .await;
    assert_eq!(status, 401);
    assert_eq!(body["code"], json!("resolve_request_expired"));

    // Missing fields.
    let (status, body) = post_json(
        server.addr,
        "/v1/trusted/session/resolve",
        json!({ "macDeviceId": "mac_test" }),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["code"], json!("invalid_request"));

    // An unknown Mac has no live session.
    let other_transcript = build_trusted_session_resolve_bytes(
        "mac_unknown",
        "phone_test",
        &phone_public_key(),
        "nonce_2",
        timestamp,
    );
    let other_signature = base64(&key.sign(&other_transcript).to_bytes());
    let (status, body) = post_json(
        server.addr,
        "/v1/trusted/session/resolve",
        json!({
            "macDeviceId": "mac_unknown",
            "phoneDeviceId": "phone_test",
            "phoneIdentityPublicKey": phone_public_key(),
            "nonce": "nonce_2",
            "timestamp": timestamp,
            "signature": other_signature,
        }),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(body["code"], json!("session_unavailable"));
    server.shutdown().await;
}

#[tokio::test]
async fn trusted_resolve_rejects_untrusted_phones_and_bad_signatures() {
    let server = start().await;
    let _mac = connect_mac(server.addr, "session_g").await;
    let key = phone_signing_key();
    let timestamp = now_ms();

    // A different phone device id is not trusted.
    let transcript = build_trusted_session_resolve_bytes(
        "mac_test",
        "phone_other",
        &phone_public_key(),
        "nonce_a",
        timestamp,
    );
    let signature = base64(&key.sign(&transcript).to_bytes());
    let (status, body) = post_json(
        server.addr,
        "/v1/trusted/session/resolve",
        json!({
            "macDeviceId": "mac_test",
            "phoneDeviceId": "phone_other",
            "phoneIdentityPublicKey": phone_public_key(),
            "nonce": "nonce_a",
            "timestamp": timestamp,
            "signature": signature,
        }),
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(body["code"], json!("phone_not_trusted"));

    // A trusted phone with a bad signature is rejected.
    let transcript = build_trusted_session_resolve_bytes(
        "mac_test",
        "phone_test",
        &phone_public_key(),
        "nonce_b",
        timestamp,
    );
    let forged = base64(&[3u8; 64]);
    let _ = transcript;
    let (status, body) = post_json(
        server.addr,
        "/v1/trusted/session/resolve",
        json!({
            "macDeviceId": "mac_test",
            "phoneDeviceId": "phone_test",
            "phoneIdentityPublicKey": phone_public_key(),
            "nonce": "nonce_b",
            "timestamp": timestamp,
            "signature": forged,
        }),
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(body["code"], json!("invalid_signature"));
    server.shutdown().await;
}

#[tokio::test]
async fn pairing_codes_resolve_to_bootstrap_metadata() {
    let server = start().await;
    let _mac = connect_mac(server.addr, "session_h").await;

    let (status, body) = post_json(
        server.addr,
        "/v1/pairing/code/resolve",
        json!({ "code": "abcd-efgh" }),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["ok"], json!(true));
    assert_eq!(body["sessionId"], json!("session_h"));
    assert_eq!(body["macDeviceId"], json!("mac_test"));
    assert_eq!(body["v"], json!(2));
    assert!(body["expiresAt"].as_i64().unwrap() > now_ms());

    let (status, body) = post_json(
        server.addr,
        "/v1/pairing/code/resolve",
        json!({ "code": "ZZZZ-ZZZZ" }),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(body["code"], json!("pairing_code_unavailable"));

    let (status, body) = post_json(
        server.addr,
        "/v1/pairing/code/resolve",
        json!({ "code": "x" }),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["code"], json!("invalid_request"));
    server.shutdown().await;
}

#[tokio::test]
async fn missing_role_or_session_is_refused_with_4000() {
    let server = start().await;
    let mut no_role = connect(server.addr, "session_i", "other", &[]).await;
    assert_eq!(close_code(&mut no_role).await, Some(4000));
    server.shutdown().await;
}

#[test]
fn close_reasons_are_stable() {
    assert_eq!(
        close_reason(CLOSE_CODE_SESSION_UNAVAILABLE).as_ref(),
        "Mac session not available"
    );
    assert_eq!(
        close_reason(CLOSE_CODE_MAC_REPLACED).as_ref(),
        "Replaced by new Mac connection"
    );
    assert_eq!(
        close_reason(CLOSE_CODE_MAC_ABSENCE_BUFFER_FULL).as_ref(),
        "Mac temporarily unavailable"
    );
}

// ---------- push registration and completions ----------

use remodex_relay::push::{ApnsNotification, ApnsSender, PushService};
use std::sync::Mutex as StdMutex;

#[derive(Default)]
struct RecordingApns {
    sent: StdMutex<Vec<ApnsNotification>>,
}

impl ApnsSender for RecordingApns {
    fn is_configured(&self) -> bool {
        true
    }

    fn send<'a>(
        &'a self,
        notification: ApnsNotification,
    ) -> futures_util::future::BoxFuture<'a, Result<(), remodex_relay::push::ApnsError>> {
        Box::pin(async move {
            self.sent.lock().unwrap().push(notification);
            Ok(())
        })
    }
}

#[test]
fn push_preview_and_token_helpers_match_the_node_service() {
    use remodex_relay::push::{
        collapse_id, fallback_body_for_result, normalize_device_token, normalize_preview_text,
    };
    assert_eq!(normalize_preview_text("  a \n\n b ", 160), "a b");
    assert_eq!(normalize_preview_text(&"x".repeat(200), 160).chars().count(), 160);
    assert_eq!(fallback_body_for_result("failed"), "Run failed");
    assert_eq!(fallback_body_for_result("completed"), "Response ready");
    assert_eq!(normalize_device_token("AB-CD ef!"), "abcdef");
    assert_eq!(collapse_id("k").len(), 64);
}

#[test]
fn push_requires_fields_secrets_and_deduplicates() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async {
        let apns = Arc::new(RecordingApns::default());
        let relay = Relay::with_push(RelayConfig::default(), apns.clone());
        let service = relay.push();

        let missing = service
            .register_device("s1", "secret", "", true, "production")
            .await
            .unwrap_err();
        assert_eq!(missing.error, "invalid_request");

        service
            .register_device("s1", "secret", "AA-BB", true, "development")
            .await
            .unwrap();
        let wrong = service
            .register_device("s1", "other", "aabb", true, "production")
            .await
            .unwrap_err();
        assert_eq!(wrong.error, "unauthorized");

        let short = service
            .notify_completion("s1", "secret", "", Some("turn1"), "completed", "", "", "k1")
            .await
            .unwrap_err();
        assert_eq!(short.error, "invalid_request");
        assert_eq!(short.status, 400);

        let first = service
            .notify_completion("s1", "secret", "t1", Some("turn1"), "completed", " Fix  it ", "", "k1")
            .await
            .unwrap();
        assert_eq!(first.ok, true);
        assert!(first.skipped.is_none());

        let replay = service
            .notify_completion("s1", "secret", "t1", Some("turn1"), "completed", "Fix it", "", "k1")
            .await
            .unwrap();
        assert_eq!(replay.deduped, Some(true));
        assert_eq!(apns.sent.lock().unwrap().len(), 1);
        let sent = apns.sent.lock().unwrap()[0].clone();
        assert_eq!(sent.title, "Fix it");
        assert_eq!(sent.body, "Response ready");
        assert_eq!(sent.device_token, "aabb");
        assert_eq!(sent.environment, "development");
        assert_eq!(sent.payload["result"], "completed");
        assert_eq!(sent.payload["threadId"], "t1");
    });
}

#[test]
fn push_is_skipped_when_alerts_are_off() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async {
        let apns = Arc::new(RecordingApns::default());
        let relay = Relay::with_push(RelayConfig::default(), apns.clone());
        relay
            .push()
            .register_device("s1", "secret", "aabb", false, "production")
            .await
            .unwrap();
        let result = relay
            .push()
            .notify_completion("s1", "secret", "t1", None, "failed", "T", "Run failed", "k2")
            .await
            .unwrap();
        assert_eq!(result.skipped, Some(true));
        assert_eq!(apns.sent.lock().unwrap().len(), 0);
        assert_eq!(
            relay.push().notify_completion("s1", "secret", "t1", None, "failed", "T", "", "k3").await.unwrap().skipped,
            Some(true)
        );
    });
}

#[test]
fn push_endpoints_reject_unknown_sessions() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async {
        let server = RelayServer::start(RelayConfig::default()).await.unwrap();
        let base = server.base_url();
        let client = reqwest::Client::new();
        let response = client
            .post(format!("{base}{}", remodex_relay::push::PUSH_REGISTER_PATH))
            .json(&serde_json::json!({
                "sessionId": "nope",
                "notificationSecret": "secret",
                "deviceToken": "aabb",
                "alertsEnabled": true
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 403);
        let body: serde_json::Value = response.json().await.unwrap();
        assert_eq!(body["error"], "session_unavailable");

        let response = client
            .post(format!("{base}{}", remodex_relay::push::PUSH_NOTIFY_COMPLETION_PATH))
            .json(&serde_json::json!({
                "sessionId": "nope",
                "notificationSecret": "secret",
                "threadId": "t1",
                "dedupeKey": "k"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 403);
        server.shutdown().await;
    });
}

#[tokio::test]
async fn trusted_resolve_prefers_the_newest_mac_session() {
    // A bridge restart can leave two sessions alive for a moment, both
    // advertising the same Mac device id. The phone must land on the newest.
    let server = start().await;
    let _first = connect_mac(server.addr, "session_old").await;
    let _second = connect_mac(server.addr, "session_new").await;

    let key = phone_signing_key();
    let timestamp = now_ms();
    let nonce = "nonce_newest";
    let transcript = build_trusted_session_resolve_bytes(
        "mac_test",
        "phone_test",
        &phone_public_key(),
        nonce,
        timestamp,
    );
    let signature = base64(&key.sign(&transcript).to_bytes());

    let (status, body) = post_json(
        server.addr,
        "/v1/trusted/session/resolve",
        json!({
            "macDeviceId": "mac_test",
            "phoneDeviceId": "phone_test",
            "phoneIdentityPublicKey": phone_public_key(),
            "nonce": nonce,
            "timestamp": timestamp,
            "signature": signature,
        }),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["sessionId"], json!("session_new"));
}
