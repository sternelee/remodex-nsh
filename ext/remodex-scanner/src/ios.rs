//! The scanner on iOS: a `AVCaptureSession` whose `AVCaptureMetadataOutput`
//! reports QR codes, with its `AVCaptureVideoPreviewLayer` filling a view over
//! the surface that asked (`nsh_platform_ios::presenting_controller`), the way
//! [Tauri's barcode-scanner](https://github.com/tauri-apps/plugins-workspace/tree/v2/plugins/barcode-scanner)
//! shows its camera.
//!
//! One scanner shows at a time, its permission prompt included: another scan
//! asked meanwhile fails. The session runs on a queue of its own, and the
//! scanner's surface changes on the main thread only. A scan ends when a code
//! is read, when the user taps the camera, when its time runs out, and on any
//! failure to start: every scan answers exactly once.
//!
//! The camera's permission is AVFoundation's (`AVCaptureDevice`): the module
//! asks for it before the camera shows, and the app's
//! `NSCameraUsageDescription` must be there (the packaged app takes it from
//! this crate's metadata). Recognition is the system's, in
//! `AVCaptureMetadataOutput`: QR codes are what the pairing payload is, and
//! asking for every kind makes recognition slower for no gain.

use std::{
    cell::RefCell,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use block2::RcBlock;
use dispatch2::DispatchQueue;
use nsh_core::prelude::*;
use nsh_platform_ios::presenting_controller;
use objc2::{
    AnyThread, DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send,
    rc::Retained,
    runtime::{AnyClass, AnyObject, Bool, ProtocolObject},
    sel,
};
use objc2_av_foundation::{
    AVAuthorizationStatus, AVCaptureConnection, AVCaptureDevice, AVCaptureDeviceInput,
    AVCaptureMetadataOutput, AVCaptureMetadataOutputObjectsDelegate,
    AVCaptureSession, AVCaptureSessionPresetHigh, AVCaptureVideoPreviewLayer,
    AVLayerVideoGravityResizeAspectFill, AVMetadataMachineReadableCodeObject, AVMetadataObject,
    AVMetadataObjectType, AVMetadataObjectTypeQRCode,
};
use objc2_foundation::{NSArray, NSBundle, NSObject, NSObjectProtocol, NSString};
use objc2_ui_kit::{
    UIColor, UIModalPresentationStyle, UITapGestureRecognizer, UIViewController,
};
use tokio::sync::oneshot;

use super::{Scan, ScanError, ScanRequest};

// The capture classes live in AVFoundation.
#[link(name = "AVFoundation", kind = "framework")]
unsafe extern "C" {}

/// `AVMediaTypeVideo`: the camera's media type.
const MEDIA_VIDEO: &str = "vide";

/// How long a scan may wait when it asked for no time of its own.
const DEFAULT_TIMEOUT_MS: u64 = 60_000;

/// What a scan answered.
type Answered = Result<Scan, ScanError>;

/// Whether the camera can be used here (see [`super::available`]).
pub(super) async fn available() -> bool {
    usable().is_ok() && !SCANNING.load(Ordering::SeqCst)
}

/// Runs a scan, answering once: the camera is on screen until then.
pub(super) async fn scan(request: ScanRequest) -> Answered {
    if let Err(error) = usable() {
        return Err(error);
    }
    if SCANNING.swap(true, Ordering::SeqCst) {
        return Err(ScanError::failed(
            "the camera is already showing for another scan",
        ));
    }
    let answer = scan_guarded(request).await;
    SCANNING.store(false, Ordering::SeqCst);
    answer
}

/// Whether the camera can be shown here: the device has one and the app's
/// `Info.plist` describes its use. Asked by [`available`] and by every scan.
fn usable() -> Result<(), ScanError> {
    let described = NSBundle::mainBundle()
        .objectForInfoDictionaryKey(&NSString::from_str("NSCameraUsageDescription"))
        .is_some();
    if !described {
        return Err(ScanError::unavailable(
            "the app's Info.plist has no NSCameraUsageDescription",
        ));
    }
    if default_camera().is_none() {
        return Err(ScanError::unavailable("this device has no camera"));
    }
    Ok(())
}

/// One scan, with the running flag already set.
async fn scan_guarded(request: ScanRequest) -> Answered {
    let status = authorization();
    if status == AVAuthorizationStatus::Authorized {
        return start(request).await;
    }
    if status == AVAuthorizationStatus::NotDetermined && ask().await {
        return start(request).await;
    }
    Err(ScanError::denied(
        "the user does not let the app use the camera",
    ))
}

/// The camera the scanner uses: the system's default for video, which on an
/// iPhone is the one pointing away from the user.
fn default_camera() -> Option<Retained<AVCaptureDevice>> {
    if AnyClass::get(c"AVCaptureDevice").is_none() {
        return None;
    }
    let media = media_type();
    unsafe { AVCaptureDevice::defaultDeviceWithMediaType(&media) }
}

/// `AVMediaTypeVideo` as the string AVFoundation wants.
fn media_type() -> Retained<NSString> {
    NSString::from_str(MEDIA_VIDEO)
}

/// The permission as it stands.
fn authorization() -> AVAuthorizationStatus {
    let media = media_type();
    unsafe { AVCaptureDevice::authorizationStatusForMediaType(&media) }
}

/// Asks the user for the camera, answering once they chose.
async fn ask() -> bool {
    let (sender, receiver) = oneshot::channel::<bool>();
    let slot = Mutex::new(Some(sender));
    {
        let handler = RcBlock::new(move |granted: Bool| {
            let sender = slot.lock().unwrap_or_else(|e| e.into_inner()).take();
            if let Some(sender) = sender {
                let _ = sender.send(granted.as_bool());
            }
        });
        let media = media_type();
        unsafe {
            AVCaptureDevice::requestAccessForMediaType_completionHandler(&media, &handler);
        }
    }
    receiver.await.unwrap_or(false)
}

/// Shows the camera and waits for a code, the user closing it, or its time.
async fn start(request: ScanRequest) -> Answered {
    let running = Arc::new(Running::default());
    let (sender, receiver) = oneshot::channel::<Answered>();
    *running.answer.lock().unwrap_or_else(|e| e.into_inner()) = Some(sender);

    let shown = {
        let running = running.clone();
        run_on_main_thread(move || show(&running)).await
    };
    match shown {
        Err(error) => {
            return Err(ScanError::failed(format!(
                "the camera cannot be shown: {error}"
            )));
        }
        Ok(Err(error)) => return Err(error),
        Ok(Ok(())) => {}
    }

    let timeout = request.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
    let reason = "the scanner closed without reading a code in time";
    match tokio::time::timeout(Duration::from_millis(timeout), receiver).await {
        Ok(Ok(answer)) => {
            running.dismiss();
            answer
        }
        Ok(Err(_)) => {
            running.dismiss();
            Err(ScanError::cancelled("the scanner closed"))
        }
        Err(_) => {
            running.answer(Err(ScanError::cancelled(reason)));
            running.dismiss();
            Err(ScanError::cancelled(reason))
        }
    }
}

/// Whether a scanner is showing (one at a time).
static SCANNING: AtomicBool = AtomicBool::new(false);

/// Retained objects that only one thread touches.
///
/// UIKit and AVFoundation objects must be used from the thread that owns
/// them: the scanner's view controller on the main thread, its session on the
/// thread that started it. This wrapper carries them to that thread and
/// nowhere else, which is what the compiler cannot see.
struct Sendable<T>(T);

/// The capture session, handed to the thread that runs it.
///
/// A method call takes the whole value, so the compiler checks this wrapper's
/// bound instead of reaching through to AVFoundation's object.
struct Camera(Retained<AVCaptureSession>);

// SAFETY: the session runs on one thread at a time: this object moves to the
// thread that starts it, and `stop` moves it to the thread that stops it.
unsafe impl Send for Camera {}

impl Camera {
    fn start(self) {
        // SAFETY: AVFoundation documents starting a session from any thread.
        unsafe { self.0.startRunning() };
    }

    fn stop(self) {
        // SAFETY: AVFoundation documents stopping a session from any thread.
        unsafe { self.0.stopRunning() };
    }
}

// SAFETY: every `Sendable` here is either handed to the thread that owns the
// object or dropped there; none of them is used from two threads at once, so
// handing one over is a move even though the compiler cannot see it.
unsafe impl<T> Send for Sendable<T> {}
unsafe impl<T> Sync for Sendable<T> {}

/// The scanner's surface, handed to the main queue that dismisses it.
struct Screen(Retained<UIViewController>);

// SAFETY: only the main queue touches the view controller; this object moves
// there and is dropped there.
unsafe impl Send for Screen {}

impl Screen {
    /// Takes the scanner down. A method call takes the whole value, so the
    /// compiler checks this wrapper's bound instead of reaching through to
    /// UIKit's object.
    fn dismiss(self) {
        self.0
            .dismissViewControllerAnimated_completion(true, None);
    }
}

/// One scan in progress: where its answer goes and how the scanner is closed.
#[derive(Default)]
struct Running {
    /// The answer, sent once.
    answer: Mutex<Option<oneshot::Sender<Answered>>>,
    /// The view the scanner covered the app with, taken down when the scan
    /// ends (main thread).
    scanner: Mutex<Option<Screen>>,
    /// The session, stopped when the scan ends (`stopRunning` blocks: never
    /// on the main thread).
    session: Mutex<Option<Camera>>,
    /// The metadata output holds its delegate weakly: the delegate lives here.
    delegate: Mutex<Option<Sendable<Retained<Delegate>>>>,
}

impl Running {
    /// Answers the scan, if nothing has yet: `true` when it did.
    fn answer(&self, answer: Answered) -> bool {
        let sender = self
            .answer
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        match sender {
            Some(sender) => {
                let _ = sender.send(answer);
                true
            }
            None => false,
        }
    }

    /// Takes the scanner down and stops the camera, from any thread.
    fn dismiss(&self) {
        let session = self
            .session
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(camera) = session {
            // `stopRunning` blocks until the camera is released, which must
            // not happen on the thread drawing the app.
            std::thread::spawn(move || camera.stop());
        }
        let scanner = self
            .scanner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(screen) = scanner {
            let _ = DispatchQueue::main().exec_async(move || screen.dismiss());
        }
        let _ = self.delegate.lock().unwrap_or_else(|e| e.into_inner()).take();
    }
}

/// Shows the scanner for `running` now, on the main thread.
fn show(running: &Arc<Running>) -> Result<(), ScanError> {
    let Some(mtm) = MainThreadMarker::new() else {
        return Err(ScanError::failed("the camera starts on the main thread"));
    };
    let Some(host) = presenting_controller(mtm) else {
        return Err(ScanError::failed(
            "there is no window to show the camera over",
        ));
    };
    let Some(device) = default_camera() else {
        return Err(ScanError::unavailable("this device has no camera"));
    };

    let session = unsafe { AVCaptureSession::new() };
    unsafe { session.setSessionPreset(AVCaptureSessionPresetHigh) };
    let input = match unsafe { AVCaptureDeviceInput::deviceInputWithDevice_error(&device) } {
        Ok(input) => input,
        Err(_) => return Err(ScanError::failed("the camera could not be opened")),
    };
    if !unsafe { session.canAddInput(&input) } {
        return Err(ScanError::failed("the camera input was refused"));
    }
    unsafe { session.addInput(&input) };

    let output = unsafe { AVCaptureMetadataOutput::new() };
    if !unsafe { session.canAddOutput(&output) } {
        return Err(ScanError::failed("the code output was refused"));
    }
    unsafe { session.addOutput(&output) };
    let qr: Retained<AVMetadataObjectType> = unsafe {
        Retained::retain(AVMetadataObjectTypeQRCode as *const AVMetadataObjectType as *mut _)
            .ok_or_else(|| ScanError::unavailable("QR codes are not available here"))?
    };
    if !unsafe { output.availableMetadataObjectTypes() }.containsObject(&qr) {
        return Err(ScanError::unavailable(
            "this device cannot recognise QR codes",
        ));
    }
    let types: Retained<NSArray<AVMetadataObjectType>> = NSArray::from_retained_slice(&[qr]);
    unsafe { output.setMetadataObjectTypes(Some(&types)) };

    let delegate = Delegate::new(running.clone());
    let queue = DispatchQueue::new("remodex.scanner", None);
    unsafe {
        output.setMetadataObjectsDelegate_queue(Some(&ProtocolObject::from_ref(&*delegate)), Some(&queue));
    }

    let scanner = Scanner::new(running.clone(), session.clone(), mtm);
    scanner.setModalPresentationStyle(UIModalPresentationStyle::FullScreen);
    host.presentViewController_animated_completion(&scanner, true, None);

    *running.scanner.lock().unwrap_or_else(|e| e.into_inner()) =
        Some(Screen(Retained::into_super(scanner)));
    *running
        .delegate
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(Sendable(delegate));

    // The camera comes up on a thread of its own: `startRunning` blocks until
    // it did, which must not happen on the main thread.
    *running.session.lock().unwrap_or_else(|e| e.into_inner()) = Some(Camera(session.clone()));
    let starter = Camera(session);
    std::thread::spawn(move || starter.start());
    Ok(())
}

// --- the delegate -----------------------------------------------------------

struct DelegateIvars {
    running: Arc<Running>,
}

define_class!(
    /// The metadata output's delegate: hands the first QR code over.
    #[unsafe(super(NSObject))]
    #[ivars = DelegateIvars]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl AVCaptureMetadataOutputObjectsDelegate for Delegate {
        #[unsafe(method(captureOutput:didOutputMetadataObjects:fromConnection:))]
        fn did_output_metadata(
            &self,
            _output: &AVCaptureMetadataOutput,
            objects: &NSArray<AVMetadataObject>,
            _connection: &AVCaptureConnection,
        ) {
            if self.running_is_answered() {
                return;
            }
            let Some(text) = first_qr_text(objects) else {
                return;
            };
            let running = self.ivars().running.clone();
            if running.answer(Ok(Scan::qr(text))) {
                running.dismiss();
            }
        }
    }
);

impl Delegate {
    fn new(running: Arc<Running>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(DelegateIvars { running });
        unsafe { msg_send![super(this), init] }
    }

    /// Whether the scan already has its answer, so a second code is ignored.
    fn running_is_answered(&self) -> bool {
        self.ivars()
            .running
            .answer
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_none()
    }
}

/// The text of the first QR code `objects` holds.
fn first_qr_text(objects: &NSArray<AVMetadataObject>) -> Option<String> {
    for object in objects.iter() {
        let Some(code) = object.downcast_ref::<AVMetadataMachineReadableCodeObject>() else {
            continue;
        };
        if let Some(text) = unsafe { code.stringValue() } {
            let text = text.to_string();
            if !text.is_empty() {
                return Some(text);
            }
        }
    }
    None
}

// --- the scanner's surface --------------------------------------------------

struct ScannerIvars {
    running: Arc<Running>,
    session: Retained<AVCaptureSession>,
    preview: RefCell<Option<Retained<AVCaptureVideoPreviewLayer>>>,
    tap: RefCell<Option<Retained<UITapGestureRecognizer>>>,
}

define_class!(
    /// The scanner's full-screen surface: the camera preview over a black
    /// backdrop. A tap on it closes the scanner.
    #[unsafe(super(UIViewController, NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = ScannerIvars]
    struct Scanner;

    unsafe impl NSObjectProtocol for Scanner {}

    impl Scanner {
        #[unsafe(method(viewDidLoad))]
        fn view_did_load(&self) {
            // SAFETY: forwarding UIKit's callback to the superclass.
            let _: () = unsafe { msg_send![super(self), viewDidLoad] };
            let Some(view) = self.view() else {
                return;
            };
            view.setBackgroundColor(Some(&UIColor::blackColor()));
            let preview =
                unsafe { AVCaptureVideoPreviewLayer::layerWithSession(&self.ivars().session) };
            if let Some(gravity) = unsafe { AVLayerVideoGravityResizeAspectFill } {
                unsafe { preview.setVideoGravity(gravity) };
            }
            preview.setFrame(view.bounds());
            view.layer().addSublayer(&preview);
            *self.ivars().preview.borrow_mut() = Some(preview);

            let mtm = MainThreadMarker::from(self);
            let target: &AnyObject = unsafe { &*(self as *const Self as *const AnyObject) };
            let tap = unsafe {
                UITapGestureRecognizer::initWithTarget_action(
                    UITapGestureRecognizer::alloc(mtm),
                    Some(target),
                    Some(sel!(cancelScan)),
                )
            };
            view.addGestureRecognizer(&tap);
            *self.ivars().tap.borrow_mut() = Some(tap);
        }

        #[unsafe(method(viewDidLayoutSubviews))]
        fn view_did_layout_subviews(&self) {
            // SAFETY: forwarding UIKit's callback to the superclass.
            let _: () = unsafe { msg_send![super(self), viewDidLayoutSubviews] };
            let Some(view) = self.view() else {
                return;
            };
            if let Some(preview) = self.ivars().preview.borrow().as_ref() {
                preview.setFrame(view.bounds());
            }
        }

        #[unsafe(method(cancelScan))]
        fn cancel_scan(&self) {
            let running = self.ivars().running.clone();
            if running.answer(Err(ScanError::cancelled("the user closed the scanner"))) {
                running.dismiss();
            }
        }
    }
);

impl Scanner {
    fn new(
        running: Arc<Running>,
        session: Retained<AVCaptureSession>,
        mtm: MainThreadMarker,
    ) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(ScannerIvars {
            running,
            session,
            preview: RefCell::new(None),
            tap: RefCell::new(None),
        });
        unsafe { msg_send![super(this), init] }
    }
}
