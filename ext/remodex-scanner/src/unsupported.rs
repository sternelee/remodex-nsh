//! Where NSH shows no camera a module can take frames from: the desktops, the
//! web, headless runs, a simulator. Decoding a picture still works.

use super::{Scan, ScanError, ScanRequest};

pub(super) async fn available() -> bool {
    false
}

pub(super) async fn scan(_: ScanRequest) -> Result<Scan, ScanError> {
    Err(ScanError::unavailable(
        "there is no camera to scan a code with here",
    ))
}
