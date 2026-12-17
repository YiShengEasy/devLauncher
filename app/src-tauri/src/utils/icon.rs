#[cfg(any(target_os = "windows", target_os = "macos"))]
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
#[cfg(target_os = "windows")]
use image::{imageops, DynamicImage, ImageFormat, RgbaImage};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::Manager;

pub struct AppIconCache {
    pub icons: Arc<Mutex<HashMap<String, String>>>, // app path → base64 PNG
}

pub fn setup(app: &mut tauri::App) {
    let icon_cache = Arc::new(Mutex::new(HashMap::<String, String>::new()));
    app.manage(AppIconCache {
        icons: Arc::clone(&icon_cache),
    });
}

#[tauri::command]
pub async fn extract_app_icons(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppIconCache>,
    targets: Vec<String>,
) -> Result<HashMap<String, String>, String> {
    let cache = Arc::clone(&state.icons);
    let (icons, changed) = tauri::async_runtime::spawn_blocking(move || {
        let mut result = HashMap::new();
        let mut changed = false;
        for target in targets {
            if let Some(cached) = cache.lock().unwrap().get(&target).cloned() {
                result.insert(target.clone(), cached);
                continue;
            }

            match extract_app_icon(target.trim()) {
                Some(icon_b64) => {
                    cache
                        .lock()
                        .unwrap()
                        .insert(target.clone(), icon_b64.clone());
                    result.insert(target, icon_b64);
                    changed = true;
                }
                None => {
                    eprintln!("[DevLauncher] icon extraction failed for: {}", target);
                }
            }
        }
        (result, changed)
    })
    .await
    .map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    if changed {
        crate::widget_sync::refresh_widget_icons(&app);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, changed);
    Ok(icons)
}

// ── Raw Win32 FFI ──

#[cfg(target_os = "windows")]
mod win32_ffi {
    #[repr(C)]
    pub struct IconInfo {
        pub f_icon: i32,
        pub x_hotspot: u32,
        pub y_hotspot: u32,
        pub hbm_mask: isize,
        pub hbm_color: isize,
    }

    #[repr(C)]
    pub struct BitmapInfoHeader {
        pub bi_size: u32,
        pub bi_width: i32,
        pub bi_height: i32,
        pub bi_planes: u16,
        pub bi_bit_count: u16,
        pub bi_compression: u32,
        pub bi_size_image: u32,
        pub bi_x_pels_per_meter: i32,
        pub bi_y_pels_per_meter: i32,
        pub bi_clr_used: u32,
        pub bi_clr_important: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        pub fn SearchPathW(
            path: *const u16,
            name: *const u16,
            extension: *const u16,
            length: u32,
            buffer: *mut u16,
            file_part: *mut *mut u16,
        ) -> u32;
    }

    #[link(name = "shell32")]
    extern "system" {
        pub fn ExtractIconExW(
            sz_file_name: *const u16,
            n_icon_index: i32,
            ph_icon_large: *mut isize,
            ph_icon_small: *mut isize,
            n_icons: u32,
        ) -> u32;
    }

    #[link(name = "user32")]
    extern "system" {
        pub fn DestroyIcon(h_icon: isize) -> i32;
        pub fn GetIconInfo(h_icon: isize, p_icon_info: *mut IconInfo) -> i32;
    }

    #[link(name = "gdi32")]
    extern "system" {
        pub fn CreateCompatibleDC(hdc: isize) -> isize;
        pub fn DeleteDC(hdc: isize) -> i32;
        pub fn DeleteObject(ho: isize) -> i32;
        pub fn GetDIBits(
            hdc: isize,
            hbm: isize,
            start: u32,
            c_lines: u32,
            lpv_bits: *mut u8,
            lp_bi: *mut BitmapInfoHeader,
            usage: u32,
        ) -> i32;
    }
}

#[cfg(target_os = "windows")]
fn extract_app_icon(exe_path: &str) -> Option<String> {
    if exe_path.is_empty() || exe_path.contains('\0') {
        return None;
    }
    unsafe {
        let mut wide: Vec<u16> = exe_path.encode_utf16().chain(std::iter::once(0)).collect();
        // Resolve a bare launch command such as "notepad" without running it.
        if !exe_path.contains(['/', '\\', ':']) {
            let mut resolved = vec![0u16; 32768];
            let ext: Vec<_> = ".exe\0".encode_utf16().collect();
            let n = win32_ffi::SearchPathW(
                std::ptr::null(),
                wide.as_ptr(),
                ext.as_ptr(),
                resolved.len() as u32,
                resolved.as_mut_ptr(),
                std::ptr::null_mut(),
            ) as usize;
            if n == 0 || n >= resolved.len() {
                return None;
            }
            wide = resolved;
        }

        let mut hicon_large: isize = 0;
        let mut hicon_small: isize = 0;

        let count =
            win32_ffi::ExtractIconExW(wide.as_ptr(), 0, &mut hicon_large, &mut hicon_small, 1);

        if count == 0 || count == u32::MAX {
            return None;
        }

        let hicon = if hicon_large != 0 {
            hicon_large
        } else {
            hicon_small
        };
        if hicon == 0 {
            return None;
        }

        let result = hicon_to_png(hicon);

        if hicon_large != 0 {
            win32_ffi::DestroyIcon(hicon_large);
        }
        if hicon_small != 0 {
            win32_ffi::DestroyIcon(hicon_small);
        }

        result
    }
}

#[cfg(target_os = "windows")]
unsafe fn hicon_to_png(hicon: isize) -> Option<String> {
    let mut icon_info: win32_ffi::IconInfo = std::mem::zeroed();
    if win32_ffi::GetIconInfo(hicon, &mut icon_info) == 0 {
        return None;
    }

    if icon_info.hbm_color == 0 {
        if icon_info.hbm_mask != 0 {
            win32_ffi::DeleteObject(icon_info.hbm_mask);
        }
        return None;
    }

    let hdc = win32_ffi::CreateCompatibleDC(0);
    if hdc == 0 {
        return None;
    }

    let mut bmi: win32_ffi::BitmapInfoHeader = std::mem::zeroed();
    bmi.bi_size = std::mem::size_of::<win32_ffi::BitmapInfoHeader>() as u32;

    win32_ffi::GetDIBits(
        hdc,
        icon_info.hbm_color,
        0,
        0,
        std::ptr::null_mut(),
        &mut bmi,
        0,
    );

    let width = bmi.bi_width.unsigned_abs() as u32;
    let height = bmi.bi_height.unsigned_abs() as u32;

    if width == 0 || height == 0 || width > 512 || height > 512 {
        win32_ffi::DeleteDC(hdc);
        win32_ffi::DeleteObject(icon_info.hbm_color);
        win32_ffi::DeleteObject(icon_info.hbm_mask);
        return None;
    }

    bmi.bi_height = -(height as i32);
    bmi.bi_bit_count = 32;
    bmi.bi_compression = 0;

    let mut pixels = vec![0u8; (width * height * 4) as usize];

    let scan_lines = win32_ffi::GetDIBits(
        hdc,
        icon_info.hbm_color,
        0,
        height,
        pixels.as_mut_ptr(),
        &mut bmi,
        0,
    );

    win32_ffi::DeleteDC(hdc);
    win32_ffi::DeleteObject(icon_info.hbm_color);
    win32_ffi::DeleteObject(icon_info.hbm_mask);

    if scan_lines == 0 {
        return None;
    }

    for chunk in pixels.chunks_exact_mut(4) {
        let b = chunk[0];
        let g = chunk[1];
        let r = chunk[2];
        let a = chunk[3];

        chunk[0] = r;
        chunk[1] = g;
        chunk[2] = b;
        chunk[3] = a;

        let a_u32 = a as u32;
        if a_u32 > 0 && a_u32 < 255 {
            chunk[0] = ((chunk[0] as u32 * 255 + a_u32 / 2) / a_u32).min(255) as u8;
            chunk[1] = ((chunk[1] as u32 * 255 + a_u32 / 2) / a_u32).min(255) as u8;
            chunk[2] = ((chunk[2] as u32 * 255 + a_u32 / 2) / a_u32).min(255) as u8;
        }

        if chunk[3] == 0 && (chunk[0] > 0 || chunk[1] > 0 || chunk[2] > 0) {
            chunk[3] = 255;
        }
    }

    if let Some(rgba_image) = RgbaImage::from_raw(width, height, pixels) {
        let resized = imageops::resize(&rgba_image, 32, 32, imageops::FilterType::Lanczos3);
        let dynamic = DynamicImage::ImageRgba8(resized);
        let mut png_buf = Vec::new();
        let mut cursor = std::io::Cursor::new(&mut png_buf);
        if dynamic.write_to(&mut cursor, ImageFormat::Png).is_ok() {
            return Some(BASE64.encode(&png_buf));
        }
    }

    None
}

#[cfg(target_os = "macos")]
fn installed_application(name: &str) -> Option<std::path::PathBuf> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSBundle, NSString};
    use std::path::{Path, PathBuf};

    let find = |name: &str| {
        let file = if name.to_ascii_lowercase().ends_with(".app") {
            name.to_owned()
        } else {
            format!("{name}.app")
        };
        [
            "/Applications",
            "/System/Applications",
            "/Applications/Utilities",
            "/System/Applications/Utilities",
        ]
        .iter()
        .map(|dir| Path::new(dir).join(&file))
        .chain(
            std::env::var_os("HOME").map(|dir| PathBuf::from(dir).join("Applications").join(&file)),
        )
        .find(|p| p.is_dir())
    };
    if let Some(path) = find(name) {
        return Some(path);
    }
    let workspace = NSWorkspace::sharedWorkspace();
    let id = NSString::from_str(name);
    if let Some(url) = workspace.URLForApplicationWithBundleIdentifier(&id) {
        return url.to_file_path();
    }
    // Launch Services can be unavailable. Verify a possible match by its actual bundle ID.
    let (_, suffix) = name.rsplit_once('.')?;
    let path = find(suffix)?;
    let bundle = NSBundle::bundleWithPath(&NSString::from_str(path.to_str()?))?;
    (bundle.bundleIdentifier()? == id).then_some(path)
}

#[cfg(target_os = "macos")]
fn application_bundle(target: &str) -> Option<std::path::PathBuf> {
    use std::path::PathBuf;

    if target.is_empty() || target.contains('\0') {
        return None;
    }
    let path = if target.contains('/') {
        PathBuf::from(target)
    } else if let Some(command) = std::env::var_os("PATH").and_then(|path| {
        std::env::split_paths(&path)
            .map(|dir| dir.join(target))
            .find(|path| path.is_file())
    }) {
        command
    } else {
        installed_application(target)?
    };
    // A launcher on PATH may be a symlink into Contents/Resources, not Contents/MacOS.
    let resolved = path.canonicalize().ok()?;
    resolved
        .ancestors()
        .find(|p| {
            p.extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
                && p.is_dir()
        })
        .map(PathBuf::from)
}

#[cfg(target_os = "macos")]
fn extract_app_icon(target: &str) -> Option<String> {
    use objc2::AnyThread;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSWorkspace};
    use objc2_foundation::{NSDictionary, NSPoint, NSRect, NSSize, NSString};

    objc2::rc::autoreleasepool(|_| {
        let bundle = application_bundle(target)?;
        let icon =
            NSWorkspace::sharedWorkspace().iconForFile(&NSString::from_str(bundle.to_str()?));
        let mut bounds = NSRect::new(NSPoint::new(0., 0.), NSSize::new(64., 64.));
        // SAFETY: bounds lives through the call, and no drawing context or hints are supplied.
        let image = unsafe { icon.CGImageForProposedRect_context_hints(&mut bounds, None, None) }?;
        let bitmap = NSBitmapImageRep::initWithCGImage(NSBitmapImageRep::alloc(), &image);
        // SAFETY: an empty dictionary contains no untyped property values.
        let png = unsafe {
            bitmap.representationUsingType_properties(
                NSBitmapImageFileType::PNG,
                &NSDictionary::new(),
            )
        }?;
        let bytes = png.to_vec();
        // A bundle may only provide a large representation, even for a small requested rect.
        if bitmap.pixelsWide().max(bitmap.pixelsHigh()) > 128 {
            let image =
                image::load_from_memory_with_format(&bytes, image::ImageFormat::Png).ok()?;
            let mut output = std::io::Cursor::new(Vec::new());
            image
                .thumbnail(64, 64)
                .write_to(&mut output, image::ImageFormat::Png)
                .ok()?;
            return Some(BASE64.encode(output.into_inner()));
        }
        Some(BASE64.encode(bytes))
    })
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn extract_app_icon(_target: &str) -> Option<String> {
    None
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn reads_macos_application_icon_as_a_small_png() {
    assert!(extract_app_icon("/System/Applications").is_none());
    let encoded = extract_app_icon("/System/Applications/Calculator.app").unwrap();
    let png = BASE64.decode(encoded).unwrap();
    let icon = image::load_from_memory_with_format(&png, image::ImageFormat::Png).unwrap();
    assert_eq!(icon.width(), icon.height());
    assert!((32..=128).contains(&icon.width()), "width {}", icon.width());
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn resolves_application_names_identifiers_and_linked_launchers() {
    let bundle = std::path::Path::new("/System/Applications/Calculator.app");
    let exe = bundle.join("Contents/MacOS/Calculator");
    let dir = tempfile::tempdir().unwrap();
    let link = dir.path().join("calculator-cli");
    std::os::unix::fs::symlink(&exe, &link).unwrap();
    for target in [
        "Calculator",
        "Calculator.app",
        "com.apple.calculator",
        exe.to_str().unwrap(),
        link.to_str().unwrap(),
    ] {
        assert_eq!(
            application_bundle(target).as_deref(),
            Some(bundle),
            "{target}"
        );
    }
    assert!(application_bundle("/does/not/exist/Calculator.app").is_none());
    assert!(application_bundle("/usr/bin/open").is_none());
    assert!(application_bundle("com.invalid.calculator").is_none());
}
