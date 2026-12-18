//! Each viewer owns one capture history. Consume packets in order, and
//! construct a fresh Capture after reconnecting or dropping a packet.
#[cfg(not(target_os = "macos"))]
use screenshots::Screen;

#[cfg(target_os = "macos")]
pub(super) struct Screen {
    id: u32,
    pub(super) display_info: super::input::Bounds,
}

pub(super) fn primary_screen() -> Result<Screen, String> {
    #[cfg(target_os = "macos")]
    {
        let access = core_graphics::access::ScreenCaptureAccess;
        if !access.preflight() && (cfg!(test) || !access.request()) {
            return Err("请在系统设置 → 隐私与安全性 → 屏幕与系统录音中允许 DevLauncher 录屏，然后重启应用。".into());
        }
        use core_graphics::display::CGDisplay;
        // The controller uses logical points, independent of Retina capture resolution.
        CGDisplay::active_displays()
            .map_err(|e| format!("无法获取显示器列表：{e:?}"))?
            .into_iter()
            .map(CGDisplay::new)
            .filter_map(|display| {
                let bounds = display.bounds();
                let display_info = super::input::Bounds {
                    x: bounds.origin.x as i32,
                    y: bounds.origin.y as i32,
                    width: bounds.size.width as u32,
                    height: bounds.size.height as u32,
                };
                (display_info.width > 0 && display_info.height > 0).then(|| {
                    (
                        display.is_main(),
                        Screen {
                            id: display.id,
                            display_info,
                        },
                    )
                })
            })
            .min_by_key(|(primary, _)| !*primary)
            .map(|(_, screen)| screen)
            .ok_or_else(|| "未找到可用显示器".to_string())
    }
    #[cfg(not(target_os = "macos"))]
    Screen::all()
        .map_err(|e| format!("无法获取显示器列表：{e}"))?
        .into_iter()
        .filter(|s| s.display_info.width > 0 && s.display_info.height > 0)
        .min_by_key(|s| !s.display_info.is_primary)
        .ok_or_else(|| "未找到可用显示器".to_string())
}

pub(super) struct Capture {
    screen: Screen,
    previous: Option<Frame>,
    spare: Option<Frame>,
}

impl Capture {
    pub(super) fn new(screen: Screen) -> Self {
        Self {
            screen,
            previous: None,
            spare: None,
        }
    }

    pub(super) fn next(&mut self, max_edge: u32, quality: u8) -> Result<Option<Vec<u8>>, String> {
        #[cfg(target_os = "macos")]
        return objc2::rc::autoreleasepool(|_| self.capture(max_edge, quality));
        #[cfg(not(target_os = "macos"))]
        self.capture(max_edge, quality)
    }

    fn capture(&mut self, max_edge: u32, quality: u8) -> Result<Option<Vec<u8>>, String> {
        let mut current = Frame::capture(&self.screen, max_edge, self.spare.take())?;
        let packet = encode(&mut current, self.previous.as_mut(), quality)?;
        self.spare = self.previous.replace(current);
        Ok(packet)
    }
}

fn fit(width: usize, height: usize, max_edge: u32) -> (usize, usize) {
    let longest = width.max(height).max(1);
    let limit = longest.min(max_edge.clamp(1, u16::MAX as u32) as usize);
    let scaled = |n: usize| ((n * limit + longest / 2) / longest).max(1);
    (scaled(width), scaled(height))
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
struct Rect {
    x: usize,
    y: usize,
    w: usize,
    h: usize,
}

// Compare entire rows first so static content is a single linear scan.
// Snap to JPEG blocks so neighbouring patches use the same DCT grid.
fn changed(previous: &[u8], current: &[u8], w: usize, h: usize) -> Option<Rect> {
    const BLOCK: usize = 16;
    let (mut left, mut top, mut right, mut bottom) = (w, h, 0, 0);
    let rows = previous
        .chunks_exact(w * 4)
        .zip(current.chunks_exact(w * 4));
    for (y, (a, b)) in rows.enumerate() {
        if a == b {
            continue;
        }
        top = top.min(y / BLOCK * BLOCK);
        bottom = (y / BLOCK + 1) * BLOCK;
        let mut blocks = a.chunks(BLOCK * 4).zip(b.chunks(BLOCK * 4));
        if left > 0 {
            left = left.min(blocks.clone().position(|(x, y)| x != y)? * BLOCK);
        }
        if right < w {
            right = right.max((blocks.rposition(|(x, y)| x != y)? + 1) * BLOCK);
        }
    }
    if bottom == 0 {
        return None;
    }
    Some(Rect {
        x: left,
        y: top,
        w: right.min(w) - left,
        h: bottom.min(h) - top,
    })
}

fn encode(
    current: &mut Frame,
    previous: Option<&mut Frame>,
    quality: u8,
) -> Result<Option<Vec<u8>>, String> {
    let (w, h) = current.size();
    let area = if let Some(prev) = previous.filter(|prev| prev.size() == (w, h)) {
        let Some(area) = changed(prev.pixels(), current.pixels(), w, h) else {
            return Ok(None);
        };
        area
    } else {
        Rect { x: 0, y: 0, w, h }
    };
    // Four big-endian u16 values followed by a JPEG of the updated area.
    let mut packet = Vec::with_capacity(1024 + area.w * area.h / 8);
    for n in [w, h, area.x, area.y] {
        packet.extend_from_slice(&(n as u16).to_be_bytes());
    }
    current.jpeg(area, quality.clamp(1, 100), &mut packet)?;
    Ok(Some(packet))
}

#[cfg(not(target_os = "macos"))]
struct Frame(image::RgbaImage);

// Fixed-point bilinear downsampling writes straight into the spare buffer.
// No floating-point intermediate image or extra full-resolution copy.
#[cfg(any(not(target_os = "macos"), test))]
fn downscale(source: &image::RgbaImage, output: &mut image::RgbaImage) {
    fn sample(i: usize, from: usize, to: usize) -> (usize, usize, u16) {
        // Map destination pixel centres onto source pixel centres.
        let p = (2 * i + 1) * from * 128 / to - 128;
        let index = p >> 8;
        (index, (index + 1).min(from - 1), (p & 255) as u16)
    }
    fn blend(a: &[u8; 4], b: &[u8; 4], t: u16) -> [u8; 4] {
        std::array::from_fn(|i| {
            ((u16::from(a[i]) * (256 - t) + u16::from(b[i]) * t + 128) >> 8) as u8
        })
    }
    let (sw, sh) = (source.width() as usize, source.height() as usize);
    let (w, h) = (output.width() as usize, output.height() as usize);
    debug_assert!(sw >= w && sh >= h && w > 0 && h > 0);
    let columns: Vec<_> = (0..w).map(|i| sample(i, sw, w)).collect();
    let input = source.as_chunks::<4>().0;
    for (y, row) in output
        .as_chunks_mut::<4>()
        .0
        .chunks_exact_mut(w)
        .enumerate()
    {
        let (top, bottom, ty) = sample(y, sh, h);
        let a = &input[top * sw..][..sw];
        let b = &input[bottom * sw..][..sw];
        for (pixel, &(l, r, tx)) in row.iter_mut().zip(&columns) {
            *pixel = blend(&blend(&a[l], &a[r], tx), &blend(&b[l], &b[r], tx), ty);
        }
    }
}

#[cfg(not(target_os = "macos"))]
impl Frame {
    fn capture(screen: &Screen, max_edge: u32, spare: Option<Self>) -> Result<Self, String> {
        let raw = screen.capture().map_err(|e| format!("屏幕采集失败：{e}"))?;
        let (w, h) = raw.dimensions();
        if w == 0 || h == 0 {
            return Err("屏幕数据为空".into());
        }
        let image = image::RgbaImage::from_raw(w, h, raw.into_raw()).ok_or("屏幕数据无效")?;
        let size = fit(w as usize, h as usize, max_edge);
        if size == (w as usize, h as usize) {
            Ok(Self(image))
        } else {
            let mut frame = spare
                .filter(|f| f.size() == size)
                .unwrap_or_else(|| Self(image::RgbaImage::new(size.0 as u32, size.1 as u32)));
            downscale(&image, &mut frame.0);
            Ok(frame)
        }
    }

    fn size(&self) -> (usize, usize) {
        (self.0.width() as usize, self.0.height() as usize)
    }

    fn pixels(&mut self) -> &mut [u8] {
        &mut self.0
    }

    fn jpeg(&self, rect: Rect, quality: u8, out: &mut Vec<u8>) -> Result<(), String> {
        use image::{codecs::jpeg::JpegEncoder, GenericImageView};
        let patch = self
            .0
            .view(rect.x as u32, rect.y as u32, rect.w as u32, rect.h as u32);
        JpegEncoder::new_with_quality(out, quality)
            .encode_image(&*patch)
            .map_err(|e| format!("桌面编码失败：{e}"))
    }
}

#[cfg(target_os = "macos")]
struct Frame(core_graphics::context::CGContext);

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use core_foundation::{
        base::{CFType, CFTypeRef, TCFType},
        data::{CFData, CFDataCreateMutable, CFMutableDataRef},
        dictionary::{CFDictionary, CFDictionaryRef},
        number::CFNumber,
        string::{CFString, CFStringRef},
    };
    use core_graphics::{
        base::{kCGBitmapByteOrder32Little, kCGImageAlphaNoneSkipFirst},
        color_space::CGColorSpace,
        context::{CGContext, CGInterpolationQuality},
        display::{CGDisplay, CGPoint, CGRect, CGSize},
        window::{
            kCGNullWindowID, kCGWindowImageDefault, kCGWindowImageNominalResolution,
            kCGWindowListOptionOnScreenOnly,
        },
    };
    use std::ptr;

    #[link(name = "ImageIO", kind = "framework")]
    extern "C" {
        static kCGImageDestinationLossyCompressionQuality: CFStringRef;
        fn CGImageDestinationCreateWithData(
            data: CFMutableDataRef,
            uti: CFStringRef,
            count: usize,
            options: CFDictionaryRef,
        ) -> CFTypeRef;
        fn CGImageDestinationAddImage(
            dest: CFTypeRef,
            image: CFTypeRef,
            properties: CFDictionaryRef,
        );
        fn CGImageDestinationFinalize(dest: CFTypeRef) -> bool;
    }

    fn bounds(x: usize, y: usize, w: usize, h: usize) -> CGRect {
        CGRect::new(
            &CGPoint::new(x as f64, y as f64),
            &CGSize::new(w as f64, h as f64),
        )
    }

    impl Frame {
        pub(super) fn bitmap(w: usize, h: usize) -> Self {
            let ctx = CGContext::create_bitmap_context(
                None,
                w,
                h,
                8,
                w * 4,
                &CGColorSpace::create_device_rgb(),
                kCGBitmapByteOrder32Little | kCGImageAlphaNoneSkipFirst,
            );
            ctx.set_interpolation_quality(CGInterpolationQuality::CGInterpolationQualityLow);
            Self(ctx)
        }

        pub(super) fn capture(
            screen: &Screen,
            max_edge: u32,
            spare: Option<Self>,
        ) -> Result<Self, String> {
            let info = screen.display_info;
            let display = CGDisplay::new(screen.id);
            if !display.is_active() {
                return Err("显示器已断开，请重新开启共享".into());
            }
            // Avoid a full Retina buffer when logical pixels already suffice.
            let option = if max_edge <= info.width.max(info.height) {
                kCGWindowImageNominalResolution
            } else {
                kCGWindowImageDefault
            };
            let image = CGDisplay::screenshot(
                display.bounds(),
                kCGWindowListOptionOnScreenOnly,
                kCGNullWindowID,
                option,
            )
            .ok_or("屏幕采集失败，请检查录屏权限")?;
            let (w, h) = fit(image.width(), image.height(), max_edge);
            let frame = spare
                .filter(|f| f.size() == (w, h))
                .unwrap_or_else(|| Self::bitmap(w, h));
            frame.0.draw_image(bounds(0, 0, w, h), &image);
            Ok(frame)
        }

        pub(super) fn size(&self) -> (usize, usize) {
            (self.0.width(), self.0.height())
        }

        pub(super) fn pixels(&mut self) -> &mut [u8] {
            self.0.data()
        }

        pub(super) fn jpeg(
            &self,
            rect: Rect,
            quality: u8,
            out: &mut Vec<u8>,
        ) -> Result<(), String> {
            let image = self.0.create_image().ok_or("无法读取屏幕图像")?;
            let patch = image
                .cropped(bounds(rect.x, rect.y, rect.w, rect.h))
                .ok_or("无法裁剪屏幕图像")?;
            // The CF wrappers own both Create-rule objects. ImageIO borrows
            // the image and properties synchronously until Finalize returns.
            unsafe {
                let raw = CFDataCreateMutable(ptr::null(), 0);
                if raw.is_null() {
                    return Err("无法分配图像缓冲区".into());
                }
                let data = CFData::wrap_under_create_rule(raw);
                let uti = CFString::from_static_string("public.jpeg");
                let dest = CGImageDestinationCreateWithData(
                    raw,
                    uti.as_concrete_TypeRef(),
                    1,
                    ptr::null(),
                );
                if dest.is_null() {
                    return Err("无法创建 JPEG 编码器".into());
                }
                let dest = CFType::wrap_under_create_rule(dest);
                let key = CFString::wrap_under_get_rule(kCGImageDestinationLossyCompressionQuality);
                let props = CFDictionary::from_CFType_pairs(&[(
                    key,
                    CFNumber::from(f64::from(quality) / 100.0),
                )]);
                CGImageDestinationAddImage(
                    dest.as_CFTypeRef(),
                    ptr::from_ref(&*patch).cast(),
                    props.as_concrete_TypeRef(),
                );
                if !CGImageDestinationFinalize(dest.as_CFTypeRef()) {
                    return Err("桌面 JPEG 编码失败".into());
                }
                out.extend_from_slice(data.bytes());
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(w: usize, h: usize, level: u8) -> Frame {
        #[cfg(target_os = "macos")]
        let mut frame = Frame::bitmap(w, h);
        #[cfg(not(target_os = "macos"))]
        let mut frame = Frame(image::RgbaImage::new(w as u32, h as u32));
        frame.pixels().fill(level);
        frame
    }

    #[test]
    fn limits_both_orientations_without_upscaling() {
        assert_eq!(fit(3840, 2160, 1440), (1440, 810));
        assert_eq!(fit(1080, 1920, 1280), (720, 1280));
        assert_eq!(fit(800, 600, 1280), (800, 600));
        assert_eq!(fit(1920, 1, 320), (320, 1));
    }

    #[test]
    fn downsampling_interpolates_at_pixel_centres() {
        let source = image::RgbaImage::from_fn(4, 2, |x, y| {
            image::Rgba([x as u8 * 40, y as u8 * 100, 20, 255])
        });
        let mut output = image::RgbaImage::new(2, 1);
        downscale(&source, &mut output);
        assert_eq!(output.as_raw(), &[20, 50, 20, 255, 100, 50, 20, 255]);
    }

    #[test]
    fn first_and_resized_frames_are_complete() {
        let mut first = solid(320, 64, 0);
        let mut second = solid(64, 320, 0);
        for packet in [
            encode(&mut first, None, 75).unwrap().unwrap(),
            encode(&mut second, Some(&mut first), 75).unwrap().unwrap(),
        ] {
            let image = image::load_from_memory(&packet[8..]).unwrap();
            assert_eq!(packet[..2], (image.width() as u16).to_be_bytes());
            assert_eq!(packet[2..4], (image.height() as u16).to_be_bytes());
            assert_eq!(&packet[4..8], &[0; 4]);
            assert_eq!(image.width() * image.height(), 320 * 64);
        }
    }

    #[test]
    fn skips_idle_frames_and_encodes_only_changed_blocks() {
        let mut before = solid(99, 79, 0);
        let mut after = solid(99, 79, 0);
        assert_eq!(encode(&mut after, Some(&mut before), 80).unwrap(), None);
        for y in 16..32 {
            let row = y * 99 * 4;
            after.pixels()[row + 32 * 4..row + 48 * 4].fill(255);
        }
        let patch = encode(&mut after, Some(&mut before), 80).unwrap().unwrap();
        assert_eq!(&patch[..8], &[0, 99, 0, 79, 0, 32, 0, 16]);
        let image = image::load_from_memory(&patch[8..]).unwrap().to_luma8();
        assert_eq!(image.dimensions(), (16, 16));
        assert!(image.as_raw().iter().all(|&n| n > 240));
        after.pixels()[(79 * 99 - 1) * 4..].fill(255);
        let patch = encode(&mut after, Some(&mut before), 80).unwrap().unwrap();
        let image = image::load_from_memory(&patch[8..]).unwrap();
        assert_eq!((image.width(), image.height()), (67, 63));
    }

    #[test]
    #[ignore = "manual synthetic JPEG timings, run with --release --ignored --nocapture"]
    fn synthetic_timings() {
        use std::time::Instant;
        let mut previous = solid(1920, 1080, 0);
        let mut current = solid(1920, 1080, 0);
        for (index, pixel) in current.pixels().chunks_exact_mut(4).enumerate() {
            let (x, y) = (index % 1920, index / 1920);
            pixel.copy_from_slice(&[(x / 8) as u8, (y / 5) as u8, (x ^ y) as u8, 255]);
        }
        for workload in ["full", "patch", "idle"] {
            if workload != "full" {
                previous.pixels().copy_from_slice(current.pixels());
            }
            if workload == "patch" {
                for y in 200..232 {
                    previous.pixels()[(1920 * y + 40) * 4..(1920 * y + 360) * 4].fill(255);
                }
            }
            let mut run = || {
                encode(&mut current, Some(&mut previous), 75)
                    .unwrap()
                    .map_or(0, |p| p.len())
            };
            let size = run();
            let start = Instant::now();
            for _ in 0..30 {
                std::hint::black_box(run());
            }
            println!("{workload} {size} bytes {:?}", start.elapsed() / 30);
        }
    }
}
