//! The scanner's own checks: codes drawn here, read back the way a camera or a
//! picture would.

use super::{decode, decode_image, Frame, Rotation, Scan};

/// A QR code of `text`, drawn as a greyscale frame: `scale` pixels a module,
/// `quiet` modules of margin.
fn drawn(text: &str, scale: usize, quiet: usize) -> Frame {
    use qrcodegen::{QrCode, QrCodeEcc};
    let code = QrCode::encode_text(text, QrCodeEcc::Medium).expect("the text fits");
    let modules = code.size() as usize;
    let side = (modules + 2 * quiet) * scale;
    let mut luma = vec![0xffu8; side * side];
    for y in 0..modules {
        for x in 0..modules {
            if !code.get_module(x as i32, y as i32) {
                continue;
            }
            for dy in 0..scale {
                let row = (quiet + y) * scale + dy;
                let from = (quiet + x) * scale;
                luma[row * side + from..row * side + from + scale].fill(0);
            }
        }
    }
    Frame::new(side, side, luma).expect("the frame is square")
}

/// What a camera whose frames need `rotation` delivers for the upright
/// picture `upright`: the picture turned the other way.
fn delivered(upright: &Frame, rotation: Rotation) -> Frame {
    let inverse = match rotation {
        Rotation::None => Rotation::None,
        Rotation::Clockwise90 => Rotation::CounterClockwise90,
        Rotation::UpsideDown => Rotation::UpsideDown,
        Rotation::CounterClockwise90 => Rotation::Clockwise90,
    };
    let (luma, width, height) = super::upright(&upright.clone().with_rotation(inverse));
    Frame::new(width, height, luma)
        .expect("the turned picture keeps its pixels")
        .with_rotation(rotation)
}

#[test]
fn a_drawn_code_reads_back() {
    let frame = drawn("remodex://pair/abc", 4, 4);
    let scan = decode(&frame).expect("the code is readable");
    assert_eq!(scan, Scan::qr("remodex://pair/abc"));
    assert_eq!(scan.format, "qr");
}

#[test]
fn a_frame_with_nothing_in_it_reads_nothing() {
    let blank = Frame::new(64, 64, vec![0xff; 64 * 64]).expect("the frame is blank");
    assert_eq!(decode(&blank), None);
}

#[test]
fn an_empty_frame_reads_nothing() {
    assert_eq!(Frame::new(0, 0, Vec::new()), None);
    assert_eq!(Frame::new(4, 4, vec![0; 15]), None);
}

#[test]
fn a_code_reads_whichever_way_the_camera_was_turned() {
    // The text a payload long enough to survive a coarse scale.
    let text = "remodex://pair/session?s=0123456789abcdef&k=Zm9vYmFyYmF6";
    let picture = drawn(text, 5, 4);
    for rotation in [
        Rotation::None,
        Rotation::Clockwise90,
        Rotation::UpsideDown,
        Rotation::CounterClockwise90,
    ] {
        // What the camera delivers for a picture turned `rotation`, then read
        // with that rotation: the same code either way.
        assert_eq!(
            decode(&delivered(&picture, rotation)),
            Some(Scan::qr(text)),
            "a code turned {rotation:?}"
        );
    }
}

#[test]
fn a_picture_reads_its_code() {
    // The bytes of a PNG of the drawn code, as `Picker.pickImages` would hand
    // a screenshot over.
    let frame = drawn("remodex://pair/png", 6, 4);
    let image = image::GrayImage::from_raw(
        frame.width as u32,
        frame.height as u32,
        frame.luma.clone(),
    )
    .expect("the frame is an image");
    let mut png = Vec::new();
    image
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .expect("the picture encodes");
    assert_eq!(decode_image(&png), Some(Scan::qr("remodex://pair/png")));
}

#[test]
fn bytes_that_are_no_picture_read_nothing() {
    assert_eq!(decode_image(b"remodex://pair/not-a-picture"), None);
}
