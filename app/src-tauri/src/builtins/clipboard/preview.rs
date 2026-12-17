// AppKit child windows follow the clipboard dock without activating another webview.
use objc2::{rc::Retained, AllocAnyThread, MainThreadOnly};
use objc2_app_kit::{
    NSBackingStoreType, NSImage, NSImageScaling, NSImageView, NSWindow, NSWindowAnimationBehavior,
    NSWindowOrderingMode, NSWindowStyleMask,
};
use objc2_foundation::{NSData, NSPoint, NSRect, NSSize};
use std::cell::RefCell;

thread_local! {
    static PREVIEW: RefCell<Option<Retained<NSWindow>>> = const { RefCell::new(None) };
}

fn frame(area: NSRect, image: NSSize) -> Option<NSRect> {
    if [image.width, image.height, area.size.width, area.size.height]
        .iter()
        .any(|v| !v.is_finite() || *v <= 0.)
    {
        return None;
    }
    // Both frames use screen points, including on Retina and secondary displays.
    let scale = ((area.size.width * 0.72).min(1200.) / image.width)
        .min((area.size.height * 0.68).min(900.) / image.height);
    let size = NSSize::new(image.width * scale, image.height * scale);
    Some(NSRect::new(
        NSPoint::new(
            area.origin.x + (area.size.width - size.width) / 2.,
            area.origin.y + (area.size.height - size.height) / 2.,
        ),
        size,
    ))
}

pub(super) fn dismiss() {
    if let Some(window) = PREVIEW.take() {
        if let Some(parent) = window.parentWindow() {
            parent.removeChildWindow(&window);
        }
        window.orderOut(None);
    }
}

pub(super) fn show(parent: &NSWindow, bytes: &[u8]) -> Result<(), String> {
    if !parent.isVisible() || parent.isMiniaturized() {
        return Ok(());
    }
    let area = parent
        .screen()
        .ok_or("Missing clipboard display")?
        .visibleFrame();
    let image = NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(bytes))
        .ok_or("Invalid favorite image")?;
    let rect = frame(area, image.size()).ok_or("Invalid preview size")?;
    let mtm = parent.mtm();
    let view = NSImageView::initWithFrame(
        NSImageView::alloc(mtm),
        NSRect::new(NSPoint::ZERO, rect.size),
    );
    view.setImageScaling(NSImageScaling::ScaleProportionallyUpOrDown);
    view.setImage(Some(&image));

    // SAFETY: Created on the main thread with a finite content rect. The retained
    // handle owns the window until dismiss, so AppKit must not release it on close.
    let window = unsafe {
        let window = NSWindow::initWithContentRect_styleMask_backing_defer(
            NSWindow::alloc(mtm),
            rect,
            NSWindowStyleMask::Borderless,
            NSBackingStoreType::Buffered,
            false,
        );
        window.setReleasedWhenClosed(false);
        window
    };
    window.setContentView(Some(&view));
    window.setAnimationBehavior(NSWindowAnimationBehavior::None);
    window.setIgnoresMouseEvents(true);
    window.setExcludedFromWindowsMenu(true);
    window.setHasShadow(true);
    // SAFETY: This is a fresh, unattached window. Do not make it key; the dock
    // needs to keep receiving mouse leave, click-to-copy and Escape events.
    unsafe { parent.addChildWindow_ordered(&window, NSWindowOrderingMode::Above) };
    window.orderFront(None);
    PREVIEW.set(Some(window));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn centers_and_fits_landscape_portrait_and_small_images_on_secondary_screen() {
        let area = NSRect::new(NSPoint::new(-1512., 32.), NSSize::new(1512., 920.));
        for (w, h) in [(1920., 1080.), (420., 1600.), (64., 64.)] {
            let rect = frame(area, NSSize::new(w, h)).unwrap();
            assert!((rect.origin.x + rect.size.width / 2. + 756.).abs() < 0.01);
            assert!((rect.origin.y + rect.size.height / 2. - 492.).abs() < 0.01);
            assert!((rect.size.width / rect.size.height - w / h).abs() < 0.001);
            assert!(
                rect.size.width <= 1512. * 0.72 + 0.01 && rect.size.height <= 920. * 0.68 + 0.01
            );
            assert!(rect.size.width.max(rect.size.height) > 500.);
        }
        assert!(frame(area, NSSize::new(0., 1.)).is_none());
        assert!(frame(area, NSSize::new(1., f64::NAN)).is_none());
    }
}
