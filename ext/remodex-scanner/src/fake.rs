//! The scanner of headless runs (`nsh test`): the fake
//! `"remodex-scanner/scanner"` ([`nsh_core::fake`]), which the headless driver
//! installs before the app starts. Until a test answers, there is no camera:
//! `Scanner.available()` resolves `false` and `scan` fails with
//! `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`, as on the desktops.
//!
//! A test calls it by name (TS `app.fake("remodex-scanner/scanner", method,
//! args)`, Rust `Headless::call_fake`):
//!
//! - `code` `[text]`: the camera reads `text` from now on, and every scan
//!   answers it, as the user pointed at that code.
//! - `notRecognised` `[]`: the camera is there and reads nothing, as when the
//!   phone points at something that is not a code.
//! - `hold` `[]`: the camera is on screen and the user leaves it: nothing
//!   answers until another method is called.
//! - `denied` `[]`: the user refused the camera: scans fail with `EACCES`.
//! - `missing` `[]`: the device has no camera (the initial state).
//! - `scans` `[]`: what the app scanned, in order: `[{ camera, timeoutMs }]`
//!   (`null` for what was not given).
//!
//! The module's `decoder` still works in a headless run: a test reads a
//! picture it drew without any camera (`Scanner.decode`).

use std::sync::{Arc, Mutex, MutexGuard};

use nsh_core::{JsonValue, fake::Fake};

use super::{Camera, Scan, ScanError, ScanFuture, ScanRequest, ScannerBackend};

/// The name tests call the fake by.
pub(crate) const NAME: &str = "remodex-scanner/scanner";

/// How the fake camera answers.
#[derive(Debug, Clone, Default, PartialEq)]
enum Answer {
    /// This device has no camera.
    #[default]
    Missing,
    /// The user refused the camera.
    Denied,
    /// The camera shows and reads nothing.
    NotRecognised,
    /// The camera shows and stays on screen.
    Hold,
    /// The camera reads this code.
    With(String),
}

#[derive(Default)]
struct CameraState {
    answer: Answer,
    /// What the app scanned, in order.
    scans: Vec<ScanRequest>,
}

/// The fake camera a test answers.
#[derive(Clone, Default)]
pub(crate) struct FakeScanner(Arc<Mutex<CameraState>>);

impl FakeScanner {
    fn state(&self) -> MutexGuard<'_, CameraState> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Records `request` and answers it as the test said.
    async fn scan(&self, request: ScanRequest) -> Result<Scan, ScanError> {
        let answer = {
            let mut state = self.state();
            state.scans.push(request);
            state.answer.clone()
        };
        match answer {
            Answer::Missing => Err(ScanError::unavailable(
                "there is no camera to scan a code with here",
            )),
            Answer::Denied => Err(ScanError::denied("the user does not let the app use the camera")),
            Answer::NotRecognised => Err(ScanError::cancelled("no code was recognised")),
            Answer::Hold => std::future::pending::<Result<Scan, ScanError>>().await,
            Answer::With(text) => Ok(Scan::qr(text)),
        }
    }

    fn scanned(&self) -> JsonValue {
        let scans = self
            .state()
            .scans
            .iter()
            .map(|request| {
                let camera = match request.camera {
                    Camera::Back => "back",
                    Camera::Front => "front",
                };
                JsonValue::from_iter([
                    ("camera", JsonValue::from(camera)),
                    ("timeoutMs", JsonValue::from(request.timeout_ms)),
                ])
            })
            .collect();
        JsonValue::Array(scans)
    }
}

impl ScannerBackend for FakeScanner {
    fn available(&self) -> bool {
        self.state().answer != Answer::Missing
    }

    fn scan(&self, request: ScanRequest) -> ScanFuture {
        let fake = self.clone();
        Box::pin(async move { fake.scan(request).await })
    }
}

impl Fake for FakeScanner {
    fn install(&self) {
        // A new app: what an earlier one scanned and read is gone.
        *self.state() = CameraState::default();
        super::set_backend(Some(std::sync::Arc::new(self.clone())));
    }

    fn call(&self, method: &str, args: &[JsonValue]) -> Result<JsonValue, String> {
        match method {
            "code" => {
                let text = match args.first().and_then(JsonValue::as_str) {
                    Some(text) if !text.is_empty() => text.to_owned(),
                    _ => return Err("`code` takes the text the camera reads".into()),
                };
                self.state().answer = Answer::With(text);
                Ok(JsonValue::Null)
            }
            "notRecognised" => {
                self.state().answer = Answer::NotRecognised;
                Ok(JsonValue::Null)
            }
            "hold" => {
                self.state().answer = Answer::Hold;
                Ok(JsonValue::Null)
            }
            "denied" => {
                self.state().answer = Answer::Denied;
                Ok(JsonValue::Null)
            }
            "missing" => {
                self.state().answer = Answer::Missing;
                Ok(JsonValue::Null)
            }
            "scans" => Ok(self.scanned()),
            _ => Err(format!(
                "the fake {NAME:?} has no method {method:?} \
                 (code, notRecognised, hold, denied, missing, scans)"
            )),
        }
    }
}
