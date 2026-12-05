//! remodex-native: the Rust core of the Remodex bridge.
//!
//! The nsh app (`App.tsx` + `src/**`) owns the UI, the transports and the
//! protocol state machines. Everything that touches *bytes on the wire* lives
//! here so the E2EE contract is implemented once, in Rust, with real
//! dependency-checked crates:
//!
//! * `Codec` — base64/hex, length-prefixed framing, the 14-field transcript,
//!   the AES nonce layout and the HKDF info string.
//! * `Gateway` — X25519 key agreement, Ed25519 identity keys and signature
//!   verification.
//! * `SecureSession` — HKDF-SHA256 key derivation and AES-256-GCM
//!   encrypt/decrypt for both directions.
//!
//! `src/secure/rust-backend.ts` binds this module to the `SecureBackend`
//! interface, and `tests/secure-backend.test.ts` proves the Rust backend and
//! the WebCrypto backend produce byte-identical results.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey as X25519Public, StaticSecret};

use nsh_core::prelude::*;

/// The module table `App.tsx`/`src` imports from.
#[native_module("remodex-native")]
fn native(registry: &mut Registry) {
    registry
        .module::<Codec>()
        .module::<Gateway>()
        .class::<AeadKey>()
        .class::<SecureSession>()
        .class::<net::Socket>()
        .class::<net::Http>();
}

fn b64(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn unb64(text: &str) -> Vec<u8> {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD
        .decode(text.trim())
        .unwrap_or_default()
}

fn direction_key(secret: &[u8], salt: &[u8], info_prefix: &str, direction: &str) -> [u8; 32] {
    let hkdf = Hkdf::<Sha256>::new(Some(salt), secret);
    let mut okm = [0u8; 32];
    let info = format!("{info_prefix}|{direction}");
    hkdf.expand(info.as_bytes(), &mut okm)
        .expect("32 byte HKDF output is always valid");
    okm
}

/// Byte-level helpers for the Remodex wire format.
#[module]
pub struct Codec;

#[module]
impl Codec {
    /// Standard base64 of UTF-8 bytes, no line breaks.
    pub fn base64_encode(text: String) -> String {
        b64(text.as_bytes())
    }

    /// Base64 of raw bytes with the standard alphabet and padding.
    pub fn encode_bytes(bytes: Vec<u8>) -> String {
        b64(&bytes)
    }

    /// Base64 of raw bytes.
    pub fn base64_encode_bytes(bytes: Vec<u8>) -> String {
        b64(&bytes)
    }

    /// Decodes base64 into bytes (invalid input yields an empty array).
    pub fn base64_decode(text: String) -> Vec<u8> {
        unb64(&text)
    }

    /// Decodes base64 into UTF-8 text.
    pub fn base64_decode_text(text: String) -> String {
        String::from_utf8(unb64(&text)).unwrap_or_default()
    }

    /// Lowercase hex of raw bytes.
    pub fn hex_encode(bytes: Vec<u8>) -> String {
        hex::encode(bytes)
    }

    /// Decodes lowercase or uppercase hex.
    pub fn hex_decode(text: String) -> Vec<u8> {
        hex::decode(text.trim()).unwrap_or_default()
    }

    /// Lowercase hex of a UTF-8 string's bytes.
    pub fn to_hex(text: String) -> String {
        hex::encode(text.as_bytes())
    }

    /// UTF-8 bytes of a string.
    pub fn utf8(text: String) -> Vec<u8> {
        text.as_bytes().to_vec()
    }

    /// UTF-8 text of bytes.
    pub fn text(bytes: Vec<u8>) -> String {
        String::from_utf8(bytes).unwrap_or_default()
    }

    /// Appends a u32 big-endian length prefix to the payload.
    pub fn length_prefixed(bytes: Vec<u8>) -> Vec<u8> {
        let mut out = Vec::with_capacity(4 + bytes.len());
        out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
        out.extend_from_slice(&bytes);
        out
    }

    /// The u32 big-endian length prefix of a payload.
    pub fn length_prefixed_utf8(text: String) -> Vec<u8> {
        Codec::length_prefixed(text.as_bytes().to_vec())
    }

    /// Concatenates already length-prefixed fields into one transcript buffer.
    pub fn transcript(fields: Vec<Vec<u8>>) -> Vec<u8> {
        let mut out = Vec::new();
        for field in fields {
            if field.len() >= 4 {
                out.extend_from_slice(&field);
            } else {
                out.extend(Codec::length_prefixed(field));
            }
        }
        out
    }

    /// SHA-256 of raw bytes.
    pub fn sha256(bytes: Vec<u8>) -> Vec<u8> {
        Sha256::digest(bytes).to_vec()
    }

    /// SHA-256 hex of raw bytes.
    pub fn sha256_hex(bytes: Vec<u8>) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    /// HKDF info string for one direction: `"{prefix}|{direction}"`.
    pub fn hkdf_info(info_prefix: String, direction: String) -> String {
        format!("{info_prefix}|{direction}")
    }

    /// The 12-byte AES-GCM nonce: direction byte, then counter big-endian.
    pub fn aes_nonce(counter: f64, sender: String) -> Vec<u8> {
        let prefix: u8 = if sender == "mac" { 1 } else { 2 };
        let value = counter.max(0.0) as u64;
        let mut nonce = [0u8; 12];
        nonce[0] = prefix;
        for index in 0..8 {
            nonce[11 - index] = ((value >> (8 * index)) & 0xff) as u8;
        }
        nonce.to_vec()
    }

    /// The `hint` string pairs with the phone: `macDeviceId|phoneDeviceId`.
    pub fn session_hint(mac_device_id: String, phone_device_id: String) -> String {
        format!("{mac_device_id}|{phone_device_id}")
    }
}

/// X25519 and Ed25519 through vetted Rust crates.
#[module]
pub struct Gateway;

#[module]
impl Gateway {
    /// A fresh X25519 key pair; returns `[public, secret]` as raw bytes.
    pub fn x25519_generate() -> Vec<Vec<u8>> {
        let mut bytes = [0u8; 32];
        getrandom_fill(&mut bytes);
        let secret = StaticSecret::from(bytes);
        vec![
            X25519Public::from(&secret).as_bytes().to_vec(),
            secret.as_bytes().to_vec(),
        ]
    }

    /// X25519 agreement; empty when the peer key is not 32 bytes.
    pub fn x25519_secret(secret: Vec<u8>, peer_public: Vec<u8>) -> Vec<u8> {
        let Ok(secret_bytes): Result<[u8; 32], _> = secret.as_slice().try_into() else {
            return Vec::new();
        };
        let Ok(public_bytes): Result<[u8; 32], _> = peer_public.as_slice().try_into() else {
            return Vec::new();
        };
        let secret = StaticSecret::from(secret_bytes);
        let peer = X25519Public::from(public_bytes);
        secret.diffie_hellman(&peer).as_bytes().to_vec()
    }

    /// Raw public key of an Ed25519 seed.
    pub fn ed25519_public(seed: Vec<u8>) -> Vec<u8> {
        let Ok(seed_bytes): Result<[u8; 32], _> = seed.as_slice().try_into() else {
            return Vec::new();
        };
        SigningKey::from_bytes(&seed_bytes)
            .verifying_key()
            .to_bytes()
            .to_vec()
    }

    /// A fresh Ed25519 identity; returns `[public, seed]` as raw bytes.
    pub fn ed25519_generate() -> Vec<Vec<u8>> {
        let mut seed = [0u8; 32];
        getrandom_fill(&mut seed);
        let key = SigningKey::from_bytes(&seed);
        vec![key.verifying_key().to_bytes().to_vec(), seed.to_vec()]
    }

    /// Ed25519 signature over raw bytes.
    pub fn ed25519_sign(seed: Vec<u8>, message: Vec<u8>) -> Vec<u8> {
        let Ok(seed_bytes): Result<[u8; 32], _> = seed.as_slice().try_into() else {
            return Vec::new();
        };
        SigningKey::from_bytes(&seed_bytes)
            .sign(&message)
            .to_bytes()
            .to_vec()
    }

    /// Verifies an Ed25519 signature.
    pub fn ed25519_verify(public_key: Vec<u8>, message: Vec<u8>, signature: Vec<u8>) -> bool {
        let Ok(public_bytes): Result<[u8; 32], _> = public_key.as_slice().try_into() else {
            return false;
        };
        let Ok(signature_bytes): Result<[u8; 64], _> = signature.as_slice().try_into() else {
            return false;
        };
        let Ok(key) = VerifyingKey::from_bytes(&public_bytes) else {
            return false;
        };
        key.verify(&message, &Signature::from_bytes(&signature_bytes))
            .is_ok()
    }

    /// HKDF-SHA256 as hex, for cross-checking the derived session keys.
    pub fn hkdf_hex(secret: Vec<u8>, salt: Vec<u8>, info: String) -> String {
        let hkdf = Hkdf::<Sha256>::new(Some(&salt), &secret);
        let mut okm = [0u8; 32];
        hkdf.expand(info.as_bytes(), &mut okm)
            .expect("32 byte HKDF output is always valid");
        hex::encode(okm)
    }
}

/// One E2EE channel: HKDF-derived keys plus AES-256-GCM both ways.
#[class]
pub struct SecureSession {
    phone_to_mac_key: [u8; 32],
    mac_to_phone_key: [u8; 32],
}

#[class]
impl SecureSession {
    /// Derives both direction keys from the X25519 shared secret.
    pub fn new(shared_secret: Vec<u8>, salt: Vec<u8>, info_prefix: String) -> Self {
        SecureSession {
            phone_to_mac_key: direction_key(&shared_secret, &salt, &info_prefix, "phoneToMac"),
            mac_to_phone_key: direction_key(&shared_secret, &salt, &info_prefix, "macToPhone"),
        }
    }

    /// The `phoneToMac` key as hex.
    #[getter]
    pub fn phone_to_mac_key(&self) -> String {
        hex::encode(self.phone_to_mac_key)
    }

    /// The `macToPhone` key as hex.
    #[getter]
    pub fn mac_to_phone_key(&self) -> String {
        hex::encode(self.mac_to_phone_key)
    }

    /// AES-256-GCM ciphertext with the 16-byte tag appended.
    pub fn encrypt(&self, sender: String, text: String, counter: f64) -> Vec<u8> {
        let key = self.key_for(&sender);
        let cipher = Aes256Gcm::new_from_slice(key).expect("32 byte AES key");
        let nonce_bytes = Codec::aes_nonce(counter, sender);
        let nonce = Nonce::from_slice(&nonce_bytes);
        cipher
            .encrypt(nonce, text.as_bytes())
            .unwrap_or_default()
    }

    /// Decrypts `ciphertext || tag`; empty output means authentication failed.
    pub fn decrypt(&self, sender: String, sealed: Vec<u8>, counter: f64) -> String {
        let key = self.key_for(&sender);
        let cipher = Aes256Gcm::new_from_slice(key).expect("32 byte AES key");
        let nonce_bytes = Codec::aes_nonce(counter, sender);
        let nonce = Nonce::from_slice(&nonce_bytes);
        match cipher.decrypt(nonce, sealed.as_slice()) {
            Ok(plain) => String::from_utf8(plain).unwrap_or_default(),
            Err(_) => String::new(),
        }
    }

    /// Splits a sealed buffer into `[ciphertext, tag]` for the JSON envelope.
    pub fn split_sealed(sealed: Vec<u8>) -> Vec<Vec<u8>> {
        if sealed.len() < 16 {
            return vec![sealed, Vec::new()];
        }
        let split = sealed.len() - 16;
        vec![sealed[..split].to_vec(), sealed[split..].to_vec()]
    }

    /// Joins `ciphertext` and `tag` back into one sealed buffer.
    pub fn join_sealed(ciphertext: Vec<u8>, tag: Vec<u8>) -> Vec<u8> {
        let mut out = ciphertext;
        out.extend_from_slice(&tag);
        out
    }

    fn key_for(&self, sender: &str) -> &[u8; 32] {
        if sender == "mac" {
            &self.mac_to_phone_key
        } else {
            &self.phone_to_mac_key
        }
    }
}

/// One AES-256-GCM key, so the app can encrypt with keys it derived elsewhere.
#[class]
pub struct AeadKey {
    key: [u8; 32],
}

#[class]
impl AeadKey {
    /// Wraps a 32-byte AES-256 key (shorter input is zero-padded, longer is clipped).
    pub fn new(key: Vec<u8>) -> Self {
        let mut fixed = [0u8; 32];
        let length = key.len().min(32);
        fixed[..length].copy_from_slice(&key[..length]);
        AeadKey { key: fixed }
    }

    /// How many key bytes are actually used (always 32).
    #[getter]
    pub fn key_bytes(&self) -> f64 {
        self.key.len() as f64
    }

    /// Seals plaintext: returns `ciphertext || tag`.
    pub fn seal(&self, nonce: Vec<u8>, plaintext: Vec<u8>) -> Vec<u8> {
        if nonce.len() != 12 {
            return Vec::new();
        }
        let cipher = Aes256Gcm::new_from_slice(&self.key).expect("32 byte AES key");
        cipher
            .encrypt(Nonce::from_slice(&nonce), plaintext.as_slice())
            .unwrap_or_default()
    }

    /// Opens `ciphertext || tag`; empty output means authentication failed.
    pub fn open(&self, nonce: Vec<u8>, sealed: Vec<u8>) -> Vec<u8> {
        if nonce.len() != 12 {
            return Vec::new();
        }
        let cipher = Aes256Gcm::new_from_slice(&self.key).expect("32 byte AES key");
        cipher
            .decrypt(Nonce::from_slice(&nonce), sealed.as_slice())
            .unwrap_or_default()
    }
}

fn getrandom_fill(buffer: &mut [u8]) {
    getrandom::getrandom(buffer).expect("system randomness is available");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_and_hex_round_trip() {
        assert_eq!(Codec::base64_encode("remodex".to_string()), "cmVtb2RleA==");
        assert_eq!(Codec::base64_decode_text("cmVtb2RleA==".to_string()), "remodex");
        assert_eq!(Codec::hex_encode(vec![0x00, 0xab, 0xff]), "00abff");
        assert_eq!(Codec::hex_decode("00ABff".to_string()), vec![0x00, 0xab, 0xff]);
    }

    #[test]
    fn nonce_is_direction_then_counter() {
        assert_eq!(Codec::aes_nonce(1.0, "mac".to_string()), vec![1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
        assert_eq!(Codec::aes_nonce(258.0, "iphone".to_string()), vec![2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2]);
    }

    #[test]
    fn length_prefixed_matches_the_transcript_layout() {
        assert_eq!(
            Codec::length_prefixed(Codec::utf8("ab".to_string())),
            vec![0, 0, 0, 2, b'a', b'b']
        );
        let transcript = Codec::transcript(vec![Codec::length_prefixed_utf8("a".to_string()), Codec::length_prefixed_utf8("bc".to_string())]);
        assert_eq!(transcript, vec![0, 0, 0, 1, b'a', 0, 0, 0, 2, b'b', b'c']);
    }

    #[test]
    fn x25519_agreement_is_symmetric() {
        let alice = Gateway::x25519_generate();
        let bob = Gateway::x25519_generate();
        let left = Gateway::x25519_secret(alice[1].clone(), bob[0].clone());
        let right = Gateway::x25519_secret(bob[1].clone(), alice[0].clone());
        assert_eq!(left, right);
        assert_eq!(left.len(), 32);
    }

    #[test]
    fn ed25519_signs_and_verifies() {
        let identity = Gateway::ed25519_generate();
        let message = Codec::utf8("remodex-e2ee-v1".to_string());
        let signature = Gateway::ed25519_sign(identity[1].clone(), message.clone());
        assert_eq!(signature.len(), 64);
        assert!(Gateway::ed25519_verify(identity[0].clone(), message.clone(), signature.clone()));
        let mut tampered = signature;
        tampered[0] ^= 0xff;
        assert!(!Gateway::ed25519_verify(identity[0].clone(), message, tampered));
    }

    #[test]
    fn aead_round_trips_both_directions_and_rejects_tampering() {
        let secret = vec![7u8; 32];
        let salt = Codec::sha256(Codec::utf8("transcript".to_string()));
        let session = SecureSession::new(secret, salt, "remodex-e2ee-v1|s|mac|phone|1".to_string());
        let sealed = session.encrypt("mac".to_string(), "hello".to_string(), 1.0);
        assert!(!sealed.is_empty());
        assert_eq!(session.decrypt("mac".to_string(), sealed.clone(), 1.0), "hello");
        assert_eq!(session.decrypt("mac".to_string(), sealed.clone(), 2.0), "");
        let mut tampered = sealed;
        tampered[0] ^= 0xff;
        assert_eq!(session.decrypt("mac".to_string(), tampered, 1.0), "");
    }

    #[test]
    fn aead_key_seals_and_opens_raw_keys() {
        let key = AeadKey::new(vec![9u8; 32]);
        let nonce = Codec::aes_nonce(1.0, "iphone".to_string());
        let sealed = key.seal(nonce.clone(), Codec::utf8("payload".to_string()));
        assert_eq!(sealed.len(), 7 + 16);
        assert_eq!(key.open(nonce.clone(), sealed.clone()), Codec::utf8("payload".to_string()));
        assert!(key.open(vec![0u8; 11], sealed.clone()).is_empty());
        assert!(key.open(nonce, sealed[..5].to_vec()).is_empty());
    }

    #[test]
    fn hkdf_matches_known_vector_shape() {
        let secret = [0u8; 32];
        let salt = [1u8; 32];
        let hex = Gateway::hkdf_hex(secret.to_vec(), salt.to_vec(), "remodex|phoneToMac".to_string());
        assert_eq!(hex.len(), 64);
    }
}

/// Networking that works on every nsh host, including iOS and Android where the host's
/// `websocket`/`fetch` bindings are desktop-only. The relay client and the trusted-session
/// resolve both go through here, so the phone role is not a desktop-only demo.
pub mod net {
    use std::io::Error as IoError;
    use std::sync::Mutex;
    use std::time::Duration;

    use std::net::{TcpStream, ToSocketAddrs};

    use nsh_core::prelude::*;
    use tungstenite::client::IntoClientRequest;
    use tungstenite::stream::MaybeTlsStream;
    use tungstenite::{Connector, Message, WebSocket};

    /// Opens a TCP stream, runs the WebSocket handshake (plain or TLS), and returns the socket
    /// with a clone of the TCP stream so the caller can arm a read timeout afterwards.
    fn open_websocket(
        url: &str,
        headers: &[String],
        connector: Option<Connector>,
    ) -> Option<(WebSocket<MaybeTlsStream<TcpStream>>, TcpStream)> {
        let mut request = url.to_string().into_client_request().ok()?;
        for header in headers {
            if let Some((name, value)) = header.split_once(':') {
                let name = name.trim();
                let value = value.trim();
                if let (Ok(name), Ok(value)) = (
                    tungstenite::http::HeaderName::from_bytes(name.as_bytes()),
                    tungstenite::http::HeaderValue::from_str(value),
                ) {
                    request.headers_mut().insert(name, value);
                }
            }
        }
        let parsed = url::Url::parse(url).ok()?;
        let secure = match parsed.scheme() {
            "wss" => true,
            "ws" => false,
            _ => return None,
        };
        let host = parsed.host_str()?.to_string();
        let port = parsed.port_or_known_default()?;
        let mut connected = None;
        for address in (host.as_str(), port).to_socket_addrs().ok()? {
            if let Ok(candidate) = TcpStream::connect_timeout(&address, Duration::from_secs(10)) {
                connected = Some(candidate);
                break;
            }
        }
        let stream = connected?;
        let _ = stream.set_nodelay(true);
        // Generous timeout for the handshake; `connect_with` arms the 1 ms read timeout after.
        let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
        let control = stream.try_clone().ok()?;
        // `Plain` keeps `ws://` on the same `MaybeTlsStream` shape as `wss://`.
        let connector = if secure { connector } else { Some(Connector::Plain) };
        let websocket = tungstenite::client_tls_with_config(request, stream, None, connector).ok()?.0;
        Some((websocket, control))
    }

    /// One open WebSocket. `poll` is non-blocking: it returns `None` when nothing arrived yet.
    #[class]
    pub struct Socket {
        websocket: Mutex<Option<WebSocket<MaybeTlsStream<std::net::TcpStream>>>>,
        url: Mutex<String>,
    }

    #[class]
    impl Socket {
        /// A socket with no connection yet; call `connect`.
        pub fn new() -> Self {
            Self { websocket: Mutex::new(None), url: Mutex::new(String::new()) }
        }

        /// Connects with `wss://` or `ws://`. `headers` are `Name: value` pairs, like the relay's
        /// `x-role` header. Returns false when the handshake failed.
        pub fn connect(&self, url: String, headers: Vec<String>) -> bool {
            self.connect_with(url, headers, None)
        }

        /// `connect` with an optional TLS connector: the app passes `None` (webpki roots), the
        /// tests pass one that trusts a local certificate authority.
        ///
        /// The read timeout is applied to a TCP clone *after* the handshake, so the socket stays
        /// in blocking mode for writes while every `poll` can return promptly. Without this, a
        /// `wss://` socket would block forever on an idle relay, because the timeout was only
        /// set for the plain-text variant.
        fn connect_with(&self, url: String, headers: Vec<String>, connector: Option<Connector>) -> bool {
            let Some((websocket, control)) = open_websocket(&url, &headers, connector) else {
                return false;
            };
            let _ = control.set_read_timeout(Some(Duration::from_millis(1)));
            let Ok(mut guard) = self.websocket.lock() else {
                return false;
            };
            *guard = Some(websocket);
            if let Ok(mut stored) = self.url.lock() {
                *stored = url;
            }
            true
        }

        /// Test seam: the same TLS path the app uses, with a connector that trusts the test CA.
        #[cfg(test)]
        fn connect_for_test(&self, url: String, headers: Vec<String>, connector: Connector) -> bool {
            self.connect_with(url, headers, Some(connector))
        }

        /// The URL this socket was opened with.
        #[getter]
        pub fn url(&self) -> String {
            self.url.lock().map(|value| value.clone()).unwrap_or_default()
        }

        /// Reads one message. `timeout_ms` bounds the wait; `None` means "nothing yet".
        pub fn poll(&self, timeout_ms: f64) -> Option<String> {
            let mut guard = self.websocket.lock().ok()?;
            let websocket = guard.as_mut()?;
            let deadline = std::time::Instant::now()
                + Duration::from_millis(if timeout_ms > 0.0 { timeout_ms as u64 } else { 0 });
            loop {
                match websocket.read() {
                    Ok(Message::Text(text)) => return Some(text.to_string()),
                    Ok(Message::Binary(bytes)) => return Some(String::from_utf8_lossy(&bytes).to_string()),
                    Ok(Message::Close(_)) => {
                        *guard = None;
                        return None;
                    }
                    Ok(_) => {}
                    Err(tungstenite::Error::Io(error))
                        if matches!(
                            error.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) =>
                    {
                        if std::time::Instant::now() >= deadline {
                            return None;
                        }
                        std::thread::sleep(Duration::from_millis(2));
                    }
                    Err(_) => {
                        *guard = None;
                        return None;
                    }
                }
            }
        }

        /// Sends a text frame; false when the socket is gone.
        pub fn send(&self, text: String) -> bool {
            let Ok(mut guard) = self.websocket.lock() else {
                return false;
            };
            let Some(websocket) = guard.as_mut() else {
                return false;
            };
            websocket.send(Message::Text(text.into())).is_ok()
        }

        /// Closes with the relay's close code so the peer sees the same reason it would natively.
        pub fn close(&self, code: f64, reason: String) {
            let Ok(mut guard) = self.websocket.lock() else {
                return;
            };
            if let Some(websocket) = guard.as_mut() {
                let code = if (1000.0..5000.0).contains(&code) { code as u16 } else { 1000 };
                let _ = websocket.close(Some(tungstenite::protocol::CloseFrame {
                    code: tungstenite::protocol::frame::coding::CloseCode::from(code),
                    reason: reason.into(),
                }));
                let _ = websocket.flush();
            }
            *guard = None;
        }

        /// True while the socket is open.
        pub fn is_open(&self) -> bool {
            match self.websocket.lock() {
                Ok(guard) => guard.is_some(),
                Err(_) => false,
            }
        }
    }

    /// HTTPS for the trusted-session resolve and the transcription upload.
    #[class]
    pub struct Http;

    #[class]
    impl Http {
        /// A stateless HTTPS client.
        pub fn new() -> Self {
            Http
        }

        /// A blocking HTTPS POST. Returns `status` and `body` as one string: `"<status>\n<body>"`.
        pub fn post(&self, url: String, headers: Vec<String>, body: String) -> String {
            let Ok(client) = reqwest::blocking::Client::builder()
                .timeout(Duration::from_secs(30))
                .build()
            else {
                return "0\nHTTP client failed".to_string();
            };
            let mut request = client.post(&url).header("content-type", "application/json").body(body);
            for header in &headers {
                if let Some((name, value)) = header.split_once(':') {
                    request = request.header(name.trim(), value.trim());
                }
            }
            let Ok(response) = request.send() else {
                return "0\nHTTP request failed".to_string();
            };
            let status = response.status().as_u16();
            let text = response.text().unwrap_or_default();
            format!("{status}\n{text}")
        }

    }

    /// Reads `TEXT\n<body>` style replies without pulling in a JSON dependency here.
    /// Splits `"<status>\n<body>"`.
    pub fn split_status(reply: String) -> Vec<String> {
        reply.splitn(2, '\n').map(|part| part.to_string()).collect()
    }

    pub fn io_message(error: IoError) -> String {
        error.to_string()
    }

    #[cfg(test)]
    mod tls_tests {
        use super::*;
        use rcgen::generate_simple_self_signed;
        use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
        use rustls::{ClientConfig, RootCertStore, ServerConfig};
        use std::sync::{mpsc, Arc};
        use std::time::Instant;

        /// A real TLS relay: it greets, then goes idle. Before the timeout fix the client's
        /// `poll` blocked inside `websocket.read()` forever on this path.
        #[test]
        fn wss_poll_returns_while_the_relay_is_idle() {
            let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
            let certified = generate_simple_self_signed(vec!["localhost".to_string()]).expect("test certificate");
            let cert_der = CertificateDer::from(certified.cert.der().to_vec());
            let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(certified.signing_key.serialize_der()));

            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind test relay");
            let port = listener.local_addr().expect("test relay address").port();
            let server_config = ServerConfig::builder()
                .with_no_client_auth()
                .with_single_cert(vec![cert_der.clone()], key_der)
                .expect("server config");

            std::thread::spawn(move || {
                let Ok((tcp, _)) = listener.accept() else { return };
                let Ok(connection) = rustls::ServerConnection::new(Arc::new(server_config)) else { return };
                let Ok(mut websocket) = tungstenite::accept(rustls::StreamOwned::new(connection, tcp)) else { return };
                let _ = websocket.send(Message::Text("welcome".into()));
                let _ = websocket.flush();
                std::thread::sleep(Duration::from_secs(10));
            });

            let mut roots = RootCertStore::empty();
            roots.add(cert_der).expect("trust the test certificate");
            let client_config = ClientConfig::builder()
                .with_root_certificates(roots)
                .with_no_client_auth();

            let (sender, receiver) = mpsc::channel();
            std::thread::spawn(move || {
                let socket = Socket::new();
                let connected = socket.connect_for_test(
                    format!("wss://localhost:{port}"),
                    vec!["x-role: mac".to_string()],
                    Connector::Rustls(Arc::new(client_config)),
                );
                let first = if connected { socket.poll(3000.0) } else { None };
                let started = Instant::now();
                let idle = socket.poll(80.0);
                let idle_ms = started.elapsed().as_millis();
                let _ = sender.send((connected, first, idle, idle_ms));
            });

            let (connected, first, idle, idle_ms) = receiver
                .recv_timeout(Duration::from_secs(10))
                .expect("a wss poll must return; a blocking read on the TLS stream would hang here");
            assert!(connected, "the wss handshake should succeed against the test relay");
            assert_eq!(first.as_deref(), Some("welcome"));
            assert!(idle.is_none(), "an idle TLS socket must report no message");
            assert!(idle_ms < 2000, "the idle poll must not block, took {idle_ms} ms");
        }

        /// The production `Socket` must carry application frames over wss in both
        /// directions: the relay's first frame, then an echo of what the bridge sent.
        #[test]
        fn wss_socket_sends_and_receives_after_the_handshake() {
            let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
            let certified = generate_simple_self_signed(vec!["localhost".to_string()]).expect("test certificate");
            let cert_der = CertificateDer::from(certified.cert.der().to_vec());
            let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(certified.signing_key.serialize_der()));

            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind test relay");
            let port = listener.local_addr().expect("test relay address").port();
            let server_config = ServerConfig::builder()
                .with_no_client_auth()
                .with_single_cert(vec![cert_der.clone()], key_der)
                .expect("server config");

            std::thread::spawn(move || {
                let Ok((tcp, _)) = listener.accept() else { return };
                let Ok(connection) = rustls::ServerConnection::new(Arc::new(server_config)) else { return };
                let Ok(mut websocket) = tungstenite::accept(rustls::StreamOwned::new(connection, tcp)) else { return };
                let _ = websocket.send(Message::Text("serverHello".into()));
                let _ = websocket.flush();
                while let Ok(message) = websocket.read() {
                    match message {
                        Message::Text(text) => {
                            if websocket.send(Message::Text(format!("echo:{text}"))).is_err() {
                                return;
                            }
                            let _ = websocket.flush();
                        }
                        Message::Close(_) => return,
                        _ => {}
                    }
                }
            });

            let mut roots = RootCertStore::empty();
            roots.add(cert_der).expect("trust the test certificate");
            let client_config = ClientConfig::builder()
                .with_root_certificates(roots)
                .with_no_client_auth();

            let (sender, receiver) = mpsc::channel();
            std::thread::spawn(move || {
                let socket = Socket::new();
                let connected = socket.connect_for_test(
                    format!("wss://localhost:{port}"),
                    vec![],
                    Connector::Rustls(Arc::new(client_config)),
                );
                let hello = if connected { socket.poll(3000.0) } else { None };
                let sent = socket.send("ping".to_string());
                let echo = if sent { socket.poll(3000.0) } else { None };
                let _ = sender.send((connected, hello, sent, echo));
            });

            let (connected, hello, sent, echo) = receiver
                .recv_timeout(Duration::from_secs(10))
                .expect("a wss round trip must complete");
            assert!(connected, "the wss handshake should succeed against the test relay");
            assert_eq!(hello.as_deref(), Some("serverHello"));
            assert!(sent, "send must write through the TLS stream");
            assert_eq!(echo.as_deref(), Some("echo:ping"));
        }
    }
}
