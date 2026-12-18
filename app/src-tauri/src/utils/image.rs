use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use image::{codecs::jpeg::JpegEncoder, imageops, RgbaImage};

/// Encode an RGBA image to base64 JPEG, resizing if wider than max_width.
/// Returns (base64_string, output_width, output_height).
pub fn encode_image_jpeg(
    rgba: &RgbaImage,
    max_width: u32,
    _quality: u8,
) -> Result<(String, u32, u32), String> {
    let (w, h) = if rgba.width() > max_width {
        let ratio = max_width as f64 / rgba.width() as f64;
        (max_width, ((rgba.height() as f64 * ratio) as u32).max(1))
    } else {
        (rgba.width(), rgba.height())
    };
    let resized;
    let source = if w == rgba.width() {
        rgba
    } else {
        resized = imageops::resize(rgba, w, h, imageops::FilterType::Triangle);
        &resized
    };
    // The JPEG encoder accepts RGBA through encode_image and discards alpha.
    // Keep the previous ImageFormat::Jpeg default quality.
    let mut buf = Vec::new();
    JpegEncoder::new(&mut buf)
        .encode_image(source)
        .map_err(|e| e.to_string())?;
    Ok((BASE64.encode(buf), w, h))
}
