// Use file URLs rather than text paths so Finder and other apps can paste the files.
pub(super) fn copy(paths: Vec<String>) -> Result<(), String> {
    check_files(&paths)?;
    arboard::Clipboard::new()
        .and_then(|mut clipboard| clipboard.set().file_list(&paths))
        .map_err(|error| format!("复制文件失败，{error}"))
}

fn check_files(paths: &[String]) -> Result<(), String> {
    if paths.is_empty() {
        return Err("请先选择文件".into());
    }
    for path in paths {
        let path = std::path::Path::new(path);
        if !path.is_absolute() || !path.is_file() {
            return Err("所选文件已失效，请刷新后重试".into());
        }
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub(super) fn start(_window: &tauri::WebviewWindow, _paths: Vec<String>) -> Result<(), String> {
    Err("当前平台请使用复制文件".into())
}

#[cfg(target_os = "macos")]
pub(super) fn start(window: &tauri::WebviewWindow, paths: Vec<String>) -> Result<(), String> {
    use std::sync::mpsc;
    check_files(&paths)?;
    let (send, receive) = mpsc::channel();
    let owner = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = send.send(macos::begin(&owner, paths));
        })
        .map_err(|error| error.to_string())?;
    receive.recv().map_err(|_| "文件窗口已关闭")?
}

#[cfg(target_os = "macos")]
mod macos {
    use objc2::{
        define_class, msg_send, rc::Retained, runtime::ProtocolObject, AnyThread, MainThreadMarker,
        MainThreadOnly,
    };
    use objc2_app_kit::{
        NSDragOperation, NSDraggingContext, NSDraggingItem, NSDraggingSession, NSDraggingSource,
        NSEvent, NSEventType, NSWindow, NSWorkspace,
    };
    use objc2_foundation::{
        NSArray, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString, NSURL,
    };
    use std::cell::{Cell, OnceCell};
    use tauri::Emitter;

    define_class!(
        #[unsafe(super = NSObject)]
        #[thread_kind = MainThreadOnly]
        #[name = "DevLauncherFileDragSource"]
        struct FileSource;

        unsafe impl NSObjectProtocol for FileSource {}

        unsafe impl NSDraggingSource for FileSource {
            #[unsafe(method(draggingSession:sourceOperationMaskForDraggingContext:))]
            fn operation(
                &self,
                _session: &NSDraggingSession,
                _context: NSDraggingContext,
            ) -> NSDragOperation {
                // A transfer must never move or trash the indexed original.
                NSDragOperation::Copy
            }

            #[unsafe(method(draggingSession:endedAtPoint:operation:))]
            fn ended(
                &self,
                _session: &NSDraggingSession,
                _point: NSPoint,
                _operation: NSDragOperation,
            ) {
                if let Some(window) = OUTGOING_ISLAND.take() {
                    let _ = window.emit_to("island", "island-drag-out", false);
                }
            }
        }
    );

    thread_local! {
        // AppKit can ask the source for the operation after the command returns.
        static SOURCE: OnceCell<Retained<FileSource>> = const { OnceCell::new() };
        static OUTGOING_ISLAND: Cell<Option<tauri::WebviewWindow>> = const { Cell::new(None) };
    }

    fn drag_event(win: &NSWindow, island: bool) -> Option<Retained<NSEvent>> {
        if NSEvent::pressedMouseButtons() & 1 == 0 {
            return None;
        }
        if island {
            if let Some(event) = crate::island::take_drag_event(win) {
                return Some(event);
            }
        }
        let current = win.currentEvent();
        if let Some(event) = &current {
            if matches!(
                event.r#type(),
                NSEventType::LeftMouseDragged | NSEventType::LeftMouseDown
            ) {
                return (event.windowNumber() == win.windowNumber()).then(|| event.clone());
            }
        }
        if !win.isKeyWindow() {
            return None;
        }
        // An IPC wake-up may already have replaced currentEvent. Describe the
        // still-held gesture for this session only. Never post it to the event queue.
        NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
            NSEventType::LeftMouseDragged,
            win.mouseLocationOutsideOfEventStream(),
            NSEvent::modifierFlags_class(),
            current.map_or(0.0, |event| event.timestamp()),
            win.windowNumber(),
            None, 0, 1, 1.0,
        )
    }

    pub(super) fn begin(window: &tauri::WebviewWindow, paths: Vec<String>) -> Result<(), String> {
        let mtm = MainThreadMarker::new().ok_or("拖出文件需要在主线程执行")?;
        let handle = window.ns_window().map_err(|e| e.to_string())?;
        // Tauri owns this NSWindow. Borrow it only for this main-thread callback.
        let win = unsafe { handle.cast::<NSWindow>().as_ref() }.ok_or("找不到文件窗口")?;
        let view = win.contentView().ok_or("找不到文件视图")?;
        let island = window.label() == "island";
        let event = drag_event(win, island).ok_or("请按住文件拖动")?;
        let point = view.convertPoint_fromView(event.locationInWindow(), None);
        let workspace = NSWorkspace::sharedWorkspace();
        let mut items = Vec::with_capacity(paths.len());
        for (i, path) in paths.into_iter().enumerate() {
            let url = NSURL::from_file_path(&path).ok_or("文件路径无效")?;
            let item = NSDraggingItem::initWithPasteboardWriter(
                NSDraggingItem::alloc(),
                ProtocolObject::from_ref(&*url),
            );
            let icon = workspace.iconForFile(&NSString::from_str(&path));
            let offset = i.min(3) as f64 * 4.0;
            let frame = NSRect::new(
                NSPoint::new(point.x - 16.0 + offset, point.y - 16.0 - offset),
                NSSize::new(32.0, 32.0),
            );
            // NSDraggingItem accepts an NSImage as its frame contents.
            unsafe { item.setDraggingFrame_contents(frame, Some(&icon)) };
            items.push(item);
        }
        if NSEvent::pressedMouseButtons() & 1 == 0 {
            return Err("已取消拖动".into());
        }
        SOURCE.with(|source| {
            let source = source.get_or_init(|| {
                // FileSource has no ivars and inherits NSObject's default initializer.
                unsafe { msg_send![FileSource::alloc(mtm), init] }
            });
            if island {
                // Wry reports our own session as a file entering the island.
                // Suppress only this session, including a drop back on its source.
                OUTGOING_ISLAND.set(Some(window.clone()));
                let _ = window.emit_to("island", "island-drag-out", true);
            }
            view.beginDraggingSessionWithItems_event_source(
                &NSArray::from_retained_slice(&items),
                &event,
                ProtocolObject::from_ref(&**source),
            );
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_the_whole_selection_before_touching_the_clipboard() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("交付 ' #01.pdf");
        std::fs::write(&file, b"test").unwrap();
        let good = file.to_string_lossy().into_owned();
        assert!(check_files(std::slice::from_ref(&good)).is_ok());
        assert!(check_files(&[]).is_err());
        assert!(check_files(&["relative.pdf".into()]).is_err());
        assert!(check_files(&[good.clone(), root.path().display().to_string()]).is_err());
        assert!(check_files(&[good, root.path().join("gone").display().to_string()]).is_err());
    }
}
