//! `Scanner` (the feature `scanner` of this nshm): finds a QR code with the
//! phone's camera.
//!
//! Remodex pairs a phone with a Mac by reading the payload the Mac shows, so
//! a scanner is part of the product rather than a nicety. The original iPhone
//! app recognised codes with `AVCaptureMetadataOutput`, whose recognition runs
//! inside Apple's closed pipeline; this module took the shape of
//! [Tauri's barcode-scanner](https://github.com/tauri-apps/plugins-workspace/tree/v2/plugins/barcode-scanner)
//! — a `AVCaptureMetadataOutput` over a `AVCaptureVideoPreviewLayer` covering
//! the surface that asked — and does the one thing the plugin leaves to
//! Google's ML Kit: it decides what counts as a code, in Rust, with `rqrr`
//! (`decode`). So
//!
//! - the pairing code is read by code this repository can test: `tests.rs`
//!   draws codes with `qrcodegen` and reads them back, rotation included;
//! - the same [`decode`] serves a picture the app already has, which is how
//!   a pairing screen accepts a screenshot when the camera is refused
//!   ([`Scanner.decode`]);
//! - a host with its own camera (a desktop, a test) answers in place of the
//!   platform with a [`ScannerBackend`] ([`set_backend`]), the way
//!   `nsh-extra`'s camera does.
//!
//! ```tsx
//! import { Scanner } from "remodex-scanner";
//!
//! if (await Scanner.available()) {
//!   const { text } = await Scanner.scan({ timeoutMs: 60_000 });
//! }
//! ```
//!
//! iOS shows the camera full screen over the surface that asked (`ios.rs`),
//! runs the session on its own queue, and posts frames to the module, which
//! decodes them off the main thread. The packaged app declares
//! `NSCameraUsageDescription` from this crate's
//! `[package.metadata.nsh.features.scanner]`. Elsewhere — the desktops, the
//! web, a simulator, a headless run — there is no camera to take frames from:
//! [`available`] is false and [`scan`] fails with [`UNAVAILABLE`];
//! [`decode`] still reads a picture there.

use std::{
    fmt,
    future::Future,
    pin::Pin,
    sync::{Arc, RwLock},
};

use nsh_core::{element::codes, prelude::*};

#[cfg(target_os = "ios")]
mod ios;
#[cfg(not(target_os = "ios"))]
mod unsupported;

pub(crate) mod fake;

#[cfg(target_os = "ios")]
use self::ios as platform;
#[cfg(not(target_os = "ios"))]
use self::unsupported as platform;

/// The code of a scan the user refused: they do not let the app use the
/// camera (Node's `EACCES`: the OS refused). Only the system's settings
/// change that ([`open_app_settings`](nsh_core::mobile::open_app_settings)
/// takes the user to the app's page there).
pub const DENIED: &str = "EACCES";

/// The code of a scan where there is no camera to scan with.
pub const UNAVAILABLE: &str = codes::UNAVAILABLE;

/// The code of a scan that ended without a code: the user closed the
/// scanner, or nothing decoded within the time it had.
pub const CANCELLED: &str = "ECANCELED";

/// The longest a scan may run: a day, so a scanner left open ends.
pub const MAX_TIMEOUT_MS: u64 = 24 * 60 * 60 * 1000;

/// How a camera frame is turned so it shows upright, clockwise.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Rotation {
    /// As captured.
    #[default]
    None,
    /// A quarter turn clockwise.
    Clockwise90,
    /// Half a turn.
    UpsideDown,
    /// A quarter turn anticlockwise.
    CounterClockwise90,
}

/// One camera frame: greyscale, one byte per pixel, row by row.
///
/// The camera hands its frames over as this and the module decodes them; a
/// picture the app already has reaches [`decode`] as bytes instead.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    /// Width in pixels.
    pub width: usize,
    /// Height in pixels.
    pub height: usize,
    /// `width * height` luma samples, from the top-left.
    pub luma: Vec<u8>,
    /// How the raster is turned so it shows upright.
    pub rotation: Rotation,
}

impl Frame {
    /// A frame of `width` by `height` luma samples, upright; `None` when the
    /// dimensions do not match the samples.
    pub fn new(width: usize, height: usize, luma: Vec<u8>) -> Option<Self> {
        (width > 0 && height > 0 && luma.len() == width * height).then(|| Self {
            width,
            height,
            luma,
            rotation: Rotation::None,
        })
    }

    /// The same frame turned as `rotation` says.
    pub fn with_rotation(mut self, rotation: Rotation) -> Self {
        self.rotation = rotation;
        self
    }
}

/// A code, read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Scan {
    /// The text the code carries.
    pub text: String,
    /// Its kind: `"qr"`, the only kind this reads.
    pub format: String,
}

impl Scan {
    /// The text of a QR code.
    pub fn qr(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            format: "qr".to_owned(),
        }
    }
}

/// Why a scan ended without a code.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct ScanError {
    /// A stable code the app can branch on ([`DENIED`], [`UNAVAILABLE`],
    /// [`CANCELLED`]); `None` for other failures.
    pub code: Option<String>,
    /// What went wrong, in words.
    pub message: String,
}

impl ScanError {
    /// A failure with `message` and no code.
    pub fn failed(message: impl Into<String>) -> Self {
        Self {
            code: None,
            message: message.into(),
        }
    }

    /// There is no camera to scan with here ([`UNAVAILABLE`]).
    pub fn unavailable(message: impl Into<String>) -> Self {
        Self {
            code: Some(UNAVAILABLE.into()),
            message: message.into(),
        }
    }

    /// The user does not let the app use the camera ([`DENIED`]).
    pub fn denied(message: impl Into<String>) -> Self {
        Self {
            code: Some(DENIED.into()),
            message: message.into(),
        }
    }

    /// The scanner closed, or nothing decoded in time ([`CANCELLED`]).
    pub fn cancelled(message: impl Into<String>) -> Self {
        Self {
            code: Some(CANCELLED.into()),
            message: message.into(),
        }
    }

    /// How JS gets it: an `Error` with its `code`.
    fn to_js(&self) -> JsError {
        match &self.code {
            Some(code) => JsError::Error(self.message.clone()).with_code(code),
            None => JsError::Error(self.message.clone()),
        }
    }
}

impl fmt::Display for ScanError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ScanError {}

/// Which camera scans.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Camera {
    /// The one pointing away from the user: the Mac's screen is in front of
    /// it.
    #[default]
    Back,
    /// The one facing the user.
    Front,
}

/// What a scan asked for, checked.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
#[non_exhaustive]
pub struct ScanRequest {
    /// Which camera to scan with.
    pub camera: Camera,
    /// How long the scanner may run, in milliseconds; `None`: until the
    /// user closes it.
    pub timeout_ms: Option<u64>,
}

/// Where a running scan answers: the code it read, or why it read none.
pub type ScanFuture = Pin<Box<dyn Future<Output = Result<Scan, ScanError>> + Send>>;

/// Finds codes in place of the platform's camera: an embedding host's own
/// camera, or a test's answers.
pub trait ScannerBackend: Send + Sync {
    /// Whether it can scan ([`available`]).
    fn available(&self) -> bool;

    /// The code the user scanned for `request`: the scanner is on screen
    /// until the future answers.
    fn scan(&self, request: ScanRequest) -> ScanFuture;
}

/// The backend answering in place of the platform ([`set_backend`]).
static BACKEND: RwLock<Option<Arc<dyn ScannerBackend>>> = RwLock::new(None);

/// Answers every scan with `backend` from now on (`None`: the platform's
/// camera again). Process-wide on purpose: there is one camera per device,
/// and the module's code is the process's, whichever surface asks.
pub fn set_backend(backend: Option<Arc<dyn ScannerBackend>>) {
    *BACKEND.write().unwrap_or_else(|e| e.into_inner()) = backend;
}

fn backend() -> Option<Arc<dyn ScannerBackend>> {
    BACKEND.read().unwrap_or_else(|e| e.into_inner()).clone()
}

/// Whether a code can be scanned here: on iOS devices with a camera whose
/// app describes its use (`NSCameraUsageDescription`), or with a
/// [`ScannerBackend`] that scans. Whether the user lets the app use the
/// camera is asked when a scan starts. In a task.
pub async fn available() -> bool {
    match backend() {
        Some(backend) => backend.available(),
        None => platform::available().await,
    }
}

/// Shows the scanner and resolves with the first code it reads, or why it
/// ended without one. One scan runs at a time: another asked meanwhile
/// fails. In a task.
pub async fn scan(request: ScanRequest) -> Result<Scan, ScanError> {
    let scan = match backend() {
        Some(backend) => backend.scan(request).await,
        None => platform::scan(request).await,
    };
    if let Err(error) = &scan {
        log::warn!("no code scanned: {error}");
    }
    scan
}

/// The code in `frame`, if it holds a readable one.
///
/// A frame with nothing readable answers `None`: a blurry moment is not an
/// error, the next frame simply gets another try.
pub fn decode(frame: &Frame) -> Option<Scan> {
    let (luma, width, height) = upright(frame);
    let mut image =
        rqrr::PreparedImage::prepare_from_greyscale(width, height, |x, y| luma[y * width + x]);
    for grid in image.detect_grids() {
        if let Ok((_meta, text)) = grid.decode() {
            return Some(Scan::qr(text));
        }
    }
    None
}

/// The luma samples of `frame` turned upright, with the size turning gave.
fn upright(frame: &Frame) -> (Vec<u8>, usize, usize) {
    let (w, h) = (frame.width, frame.height);
    match frame.rotation {
        Rotation::None => (frame.luma.clone(), w, h),
        Rotation::Clockwise90 => {
            // (x, y) of the raster lands at (h - 1 - y, x) of the picture.
            let mut turned = vec![0u8; w * h];
            for y in 0..h {
                for x in 0..w {
                    turned[x * h + (h - 1 - y)] = frame.luma[y * w + x];
                }
            }
            (turned, h, w)
        }
        Rotation::UpsideDown => {
            let mut turned = frame.luma.clone();
            turned.reverse();
            (turned, w, h)
        }
        Rotation::CounterClockwise90 => {
            // (x, y) of the raster lands at (y, w - 1 - x) of the picture.
            let mut turned = vec![0u8; w * h];
            for y in 0..h {
                for x in 0..w {
                    turned[(w - 1 - x) * h + y] = frame.luma[y * w + x];
                }
            }
            (turned, h, w)
        }
    }
}

/// The code in the bytes of a picture: a PNG, JPEG, GIF or WebP, decoded in
/// Rust.
///
/// Whatever [`decode`] reads from a camera frame, this reads from a picture
/// the app already has — `Picker.pickImages` hands a picked image's bytes
/// over — so a pairing screen accepts a screenshot of the Mac's payload, and
/// a test reads a drawn code without any camera. `None` when the bytes are
/// no picture or the picture holds no readable code.
pub fn decode_image(bytes: &[u8]) -> Option<Scan> {
    let image = image::load_from_memory(bytes).ok()?;
    let luma = image.to_luma8();
    let (width, height) = luma.dimensions();
    decode(&Frame::new(width as usize, height as usize, luma.into_raw())?)
}

// --- JS ---------------------------------------------------------------------

/// Scan the pairing QR code with the phone's camera.
#[module]
pub(crate) struct Scanner;

#[module]
impl Scanner {
    /// Shows the scanner and resolves with the first code it reads: its
    /// `text` and `format` (`"qr"`). The system asks the user for the camera
    /// the first time. Rejects with `EACCES` when the user does not let the
    /// app use the camera (only the system's settings change that),
    /// `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` where there is no camera (ask
    /// `available()` first), `ECANCELED` when the scanner closes or nothing
    /// decodes within `timeoutMs`, and a `RangeError` for options out of
    /// range.
    pub(crate) async fn scan(options: Option<ScanOptions>) -> Result<ScanResult, JsError> {
        let request = options.unwrap_or_default().request()?;
        match crate::scan(request).await {
            Ok(scan) => Ok(ScanResult {
                text: scan.text,
                format: scan.format,
            }),
            Err(error) => Err(error.to_js()),
        }
    }

    /// Resolves with whether a code can be scanned here: `true` on iOS
    /// devices with a camera whose app describes its use, `false` on the
    /// desktops, the web, a simulator, devices without one and iOS apps whose
    /// `Info.plist` has no `NSCameraUsageDescription`, where `scan` rejects
    /// with `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`. Whether the user lets the
    /// app use the camera is asked when a scan starts.
    pub(crate) async fn available() -> bool {
        crate::available().await
    }

    /// Reads a code from an image the app already has: the bytes of a PNG,
    /// JPEG, GIF or WebP (a picked image's bytes, as `Picker.pickImages` hands
    /// them over). Resolves with `null` when the picture holds no readable
    /// code. Rejects with a `TypeError` for no bytes.
    pub(crate) fn decode(image: Vec<u8>) -> Result<Option<ScanResult>, JsError> {
        if image.is_empty() {
            return Err(JsError::Type("`image` is empty".into()));
        }
        Ok(crate::decode_image(&image).map(|scan| ScanResult {
            text: scan.text,
            format: scan.format,
        }))
    }
}

/// How `scan` runs.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
#[prop(exact)]
pub(crate) struct ScanOptions {
    /// How long the scanner may run, in milliseconds (a day at most); until
    /// the user closes it when not given.
    pub(crate) timeout_ms: Option<f64>,
    /// Which camera to scan with: `"back"` (the default) or `"front"`.
    pub(crate) camera: Option<String>,
}

impl ScanOptions {
    /// The request these options make, or why they make none.
    fn request(self) -> Result<ScanRequest, JsError> {
        let mut request = ScanRequest::default();
        if let Some(timeout) = self.timeout_ms {
            if !timeout.is_finite() || timeout < 1.0 || timeout > MAX_TIMEOUT_MS as f64 {
                return Err(JsError::Range(format!(
                    "`timeoutMs` must be from 1 to {MAX_TIMEOUT_MS}"
                )));
            }
            request.timeout_ms = Some(timeout as u64);
        }
        request.camera = match self.camera.as_deref() {
            None | Some("back") => Camera::Back,
            Some("front") => Camera::Front,
            Some(other) => {
                return Err(JsError::Type(format!(
                    "`camera` must be \"back\" or \"front\", not {other:?}"
                )));
            }
        };
        Ok(request)
    }
}

/// What `scan` read.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub(crate) struct ScanResult {
    /// The text the code carries.
    pub(crate) text: String,
    /// Its kind: `"qr"`.
    pub(crate) format: String,
}

#[native_module("remodex-scanner")]
fn native(registry: &mut Registry) {
    registry
        .module::<Scanner>()
        .fake(fake::NAME, Arc::new(fake::FakeScanner::default()));
}

#[cfg(test)]
mod tests;
