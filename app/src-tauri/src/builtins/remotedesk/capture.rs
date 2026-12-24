//! Each viewer owns one capture history. Consume packets in order, and
//! construct a fresh Capture after reconnecting or dropping a packet.
#[cfg(not(target_os = "macos"))]
use screenshots::Screen;

#[cfg(target_os = "macos")]
pub(super) struct Screen {
    id: u32,
    pub(super) display_info: super::input::Bounds,
}

#[cfg(target_os = "macos")]
pub(super) fn check_screen_access() -> Result<(), String> {
    let access = core_graphics::access::ScreenCaptureAccess;
    if !access.preflight() && (cfg!(test) || !access.request()) {
        return Err(
            "请在系统设置 → 隐私与安全性 → 屏幕与系统录音中允许 DevLauncher 录屏，然后重启应用。"
                .into(),
        );
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(super) fn phone_bounds() -> Result<super::input::Bounds, String> {
    // A sleeping Mac may report zero active displays. Wake only after login.
    if core_graphics::display::CGDisplay::active_displays().is_ok_and(|ids| ids.is_empty()) {
        let _ = std::process::Command::new("/usr/bin/caffeinate")
            .args(["-u", "-t", "1"])
            .status();
    }
    Ok(primary_screen()?.display_info)
}

#[cfg(not(target_os = "macos"))]
pub(super) fn phone_bounds() -> Result<super::input::Bounds, String> {
    let d = primary_screen()?.display_info;
    Ok(super::input::Bounds {
        x: d.x,
        y: d.y,
        width: d.width,
        height: d.height,
    })
}

// screenshots scales Win32 monitor bounds when capturing. Normalize once so
// frame dimensions, handshake and physical cursor APIs use the same grid.
#[cfg(any(windows, test))]
fn windows_pixels(width: u32, height: u32, scale: f32) -> Option<(u32, u32)> {
    let w = (width as f32 * scale) as u32;
    let h = (height as f32 * scale) as u32;
    (w > 0 && h > 0 && w.checked_mul(h)? <= i32::MAX as u32).then_some((w, h))
}

pub(super) fn primary_screen() -> Result<Screen, String> {
    #[cfg(target_os = "macos")]
    {
        check_screen_access()?;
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
    #[cfg(windows)]
    {
        // (0,0) belongs to the Windows primary monitor. Never substitute a
        // secondary display during docking, unlock or an RDP mode change.
        let mut screen =
            Screen::from_point(0, 0).map_err(|e| format!("无法获取显示器列表：{e}"))?;
        let d = &mut screen.display_info;
        if !d.is_primary || d.x != 0 || d.y != 0 {
            return Err("未找到可用显示器".into());
        }
        (d.width, d.height) =
            windows_pixels(d.width, d.height, d.scale_factor).ok_or("屏幕数据无效")?;
        d.scale_factor = 1.;
        Ok(screen)
    }
    #[cfg(not(any(target_os = "macos", windows)))]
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
    #[cfg(target_os = "macos")]
    encoder: macos::Encoder,
}

impl Capture {
    pub(super) fn new(screen: Screen) -> Self {
        Self {
            screen,
            previous: None,
            spare: None,
            #[cfg(target_os = "macos")]
            encoder: macos::Encoder::default(),
        }
    }

    #[cfg(target_os = "macos")]
    pub(super) fn reset(&mut self) {
        self.previous = None;
        self.encoder = macos::Encoder::default();
    }

    #[cfg(target_os = "macos")]
    pub(super) fn video(
        &mut self,
        max_edge: u32,
        bps: u32,
        fps: u32,
        force_key: bool,
    ) -> Result<Option<Vec<u8>>, String> {
        let info = self.screen.display_info;
        let max_edge = video_edge(info.width, info.height, max_edge);
        objc2::rc::autoreleasepool(|_| {
            if let Some(frame) = self
                .encoder
                .screen(self.screen.id, max_edge, bps, fps, force_key)
            {
                return Ok((!frame.is_empty()).then_some(frame));
            }
            let mut current = Frame::capture(&self.screen, max_edge, self.spare.take())?;
            if !force_key
                && self.previous.as_mut().is_some_and(|last| {
                    last.size() == current.size() && last.pixels() == current.pixels()
                })
            {
                self.spare = Some(current);
                return Ok(None);
            }
            let packet = self.encoder.encode(&mut current, bps, fps, force_key)?;
            self.spare = self.previous.replace(current);
            Ok(Some(packet))
        })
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

// H.264 Level 5.2 supports up to 36,864 macroblocks including padding.
// Bound native mode on high-density displays without stretching the image.
#[cfg(any(target_os = "macos", test))]
fn video_edge(w: u32, h: u32, limit: u32) -> u32 {
    let mut edge = limit.min(4096);
    while edge > 16 {
        let short = (edge as u64 * w.min(h) as u64).div_ceil(w.max(h).max(1) as u64);
        if edge.div_ceil(16) as u64 * short.div_ceil(16) <= 36864 {
            break;
        }
        edge -= 16;
    }
    edge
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
        #[cfg(windows)]
        {
            let d = primary_screen()?.display_info;
            let previous = screen.display_info;
            if (d.id, d.width, d.height) != (previous.id, previous.width, previous.height) {
                return Err("主显示器已更改，请停止并重新开启共享。".into());
            }
        }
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

    use core_foundation::data::CFDataRef;
    use std::ffi::c_void;

    extern "C" {
        fn dl_screen_destroy(reader: *const c_void);
        fn dl_screen_encode(
            reader: *mut *const c_void,
            slot: *mut *mut c_void,
            display: u32,
            width: usize,
            height: usize,
            bps: u32,
            fps: u32,
            force_key: u8,
        ) -> CFDataRef;
        fn dl_video_destroy(encoder: *mut c_void);
        fn dl_video_encode(
            slot: *mut *mut c_void,
            pixels: *const u8,
            stride: usize,
            width: usize,
            height: usize,
            bps: u32,
            fps: u32,
            force_key: u8,
        ) -> CFDataRef;
    }

    #[derive(Default)]
    pub(super) struct Encoder {
        session: *mut c_void,
        reader: *const c_void,
        native: Option<(usize, usize)>,
        legacy: bool,
    }

    impl Drop for Encoder {
        fn drop(&mut self) {
            // The capture worker exclusively owns this nullable session.
            objc2::rc::autoreleasepool(|_| unsafe {
                dl_screen_destroy(self.reader);
                dl_video_destroy(self.session);
            })
        }
    }

    impl Encoder {
        // Some(empty) is an idle stream. None selects CoreGraphics for the
        // rest of this session, including on older macOS or an encoder error.
        pub(super) fn screen(
            &mut self,
            display: u32,
            edge: u32,
            bps: u32,
            fps: u32,
            force_key: bool,
        ) -> Option<Vec<u8>> {
            if self.legacy {
                return None;
            }
            if self.native.is_none() {
                let mode = CGDisplay::new(display).display_mode()?;
                self.native = Some((mode.pixel_width() as usize, mode.pixel_height() as usize));
            }
            let (w, h) = self.native?;
            let (w, h) = fit(w, h, video_edge(w as u32, h as u32, edge));
            let (w, h) = (w & !1, h & !1);
            if w == 0 || h == 0 {
                return None;
            }
            // The owned reader keeps only the newest IOSurface. VT consumes
            // that pixel buffer directly, without a Rust pixel copy.
            unsafe {
                let data = dl_screen_encode(
                    &mut self.reader,
                    &mut self.session,
                    display,
                    w,
                    h,
                    bps,
                    fps,
                    force_key.into(),
                );
                if data.is_null() {
                    *self = Self::default();
                    self.legacy = true;
                    return None;
                }
                let data = CFData::wrap_under_create_rule(data);
                Some(if data.len() == 0 {
                    Vec::new()
                } else {
                    data.bytes().to_vec()
                })
            }
        }

        pub(super) fn encode(
            &mut self,
            frame: &mut Frame,
            bps: u32,
            fps: u32,
            force_key: bool,
        ) -> Result<Vec<u8>, String> {
            let (w, h) = frame.size();
            let pixels = frame.pixels();
            assert_eq!(pixels.len(), w * h * 4);
            // The native side copies BGRA before returning. It returns a retained
            // immutable CFData or null if hardware compression is unavailable.
            unsafe {
                let raw = dl_video_encode(
                    &mut self.session,
                    pixels.as_ptr(),
                    w * 4,
                    w,
                    h,
                    bps,
                    fps,
                    force_key.into(),
                );
                if raw.is_null() {
                    *self = Self::default();
                    return Err("VideoToolbox H.264 unavailable".into());
                }
                Ok(CFData::wrap_under_create_rule(raw).bytes().to_vec())
            }
        }
    }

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
    fn level_52_budget_respects_mac_aspect_ratio() {
        assert_eq!(video_edge(3840, 2160, 1920), 1920);
        assert_eq!(video_edge(1080, 1920, 1280), 1280);
        assert_eq!(video_edge(1512, 982, 2560), 2560);
        assert_eq!(video_edge(3840, 2160, 4096), 4096);
        assert_eq!(video_edge(4096, 4096, 4096), 3072);
        assert_eq!(fit(1920, 1080, 2560), (1920, 1080));
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "requires a Mac with hardware video encoder access"]
    fn hardware_annex_b_reconfigures_and_resizes() {
        objc2::rc::autoreleasepool(|_| {
            let mut encoder = macos::Encoder::default();
            for (w, h, bps, fps, first) in [
                (1920, 1080, 10_000_000, 60, true),
                (1920, 1080, 4_600_000, 30, false),
                (1281, 721, 1_000_000, 20, true),
                (2560, 1440, 20_000_000, 60, true),
                (2560, 1664, 15_000_000, 30, true),
                (3840, 2160, 25_000_000, 60, true),
            ] {
                let packet = encoder
                    .encode(&mut solid(w, h, 20), bps, fps, false)
                    .unwrap();
                assert_eq!(packet[..2], ((w & !1) as u16).to_be_bytes());
                assert_eq!(packet[2..4], ((h & !1) as u16).to_be_bytes());
                assert_eq!(&packet[4..7], &[255, 255, 0]);
                let types: Vec<_> = packet[8..]
                    .windows(5)
                    .filter(|p| p[..4] == [0, 0, 0, 1])
                    .map(|p| p[4] & 31)
                    .collect();
                assert_eq!(packet[7] == 1, types.contains(&5));
                if first {
                    assert_eq!(packet[7], 1);
                    assert!(types.starts_with(&[7, 8]));
                }
                if !first {
                    // Same pixels and settings. Recovery must include SPS/PPS and an IDR.
                    let idr = encoder
                        .encode(&mut solid(w, h, 20), bps, fps, true)
                        .unwrap();
                    assert_eq!(idr[7], 1);
                    let units: Vec<_> = idr[8..]
                        .windows(5)
                        .filter(|p| p[..4] == [0, 0, 0, 1])
                        .map(|p| p[4] & 31)
                        .collect();
                    assert!(units.starts_with(&[7, 8]) && units.contains(&5));
                }
            }
        });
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
    fn physical_grid_matches_windows_capture_at_fractional_dpi() {
        assert_eq!(windows_pixels(1536, 864, 1.25), Some((1920, 1080)));
        assert_eq!(windows_pixels(2560, 1440, 1.5), Some((3840, 2160)));
        assert_eq!(windows_pixels(2560, 1440, 1.), Some((2560, 1440)));
        assert_eq!(windows_pixels(0, 1440, 1.), None);
        assert_eq!(windows_pixels(1920, 1080, f32::NAN), None);
        assert_eq!(windows_pixels(1920, 1080, f32::INFINITY), None);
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
