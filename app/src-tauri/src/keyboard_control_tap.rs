#[cfg(target_os = "macos")]
mod macos {
    use crate::entries;
    use block2::RcBlock;
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags, NSEventType};
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;

    const DOUBLE_CONTROL_WINDOW_SECONDS: f64 = 0.45;
    const MAX_PRESS_SECONDS: f64 = 0.35;
    const LEFT_CONTROL_KEY_CODE: u16 = 59;
    const RIGHT_CONTROL_KEY_CODE: u16 = 62;

    #[derive(Default)]
    struct ControlTapState {
        pressed_at: Option<(u16, f64)>,
        last_event: Option<f64>,
        last_tap: Option<f64>,
    }

    impl ControlTapState {
        fn cancel(&mut self) {
            self.pressed_at = None;
            self.last_tap = None;
        }

        // Wait for release: a second press may still become Ctrl + another key.
        fn control_changed(&mut self, key: u16, down: bool, now: f64) -> bool {
            // Local and global monitors share one physical gesture across activation.
            // Ignore a replayed edge or a late event from the previous focus owner.
            if self.last_event.is_some_and(|time| now <= time) {
                return false;
            }
            self.last_event = Some(now);
            if down {
                if let Some((held, start)) = self.pressed_at {
                    if now - start <= MAX_PRESS_SECONDS {
                        if held != key {
                            self.cancel();
                        }
                        return false;
                    }
                    // A release may have been lost during a window switch.
                    self.cancel();
                }
                self.pressed_at = Some((key, now));
                return false;
            }

            let Some((held, start)) = self.pressed_at.take() else {
                return false;
            };
            if held != key || now - start > MAX_PRESS_SECONDS {
                self.cancel();
                return false;
            }
            let window = 0.0..=DOUBLE_CONTROL_WINDOW_SECONDS;
            if self
                .last_tap
                .is_some_and(|last| window.contains(&(now - last)))
            {
                self.last_tap = None;
                return true;
            }
            self.last_tap = Some(now);
            false
        }
    }

    static EVENT_MONITORS_INSTALLED: AtomicBool = AtomicBool::new(false);
    static CONTROL_TAPS: Mutex<ControlTapState> = Mutex::new(ControlTapState {
        pressed_at: None,
        last_event: None,
        last_tap: None,
    });

    // Registered global shortcuts can consume the key-down event before AppKit sees it.
    pub(crate) fn cancel_control_tap() {
        if let Ok(mut state) = CONTROL_TAPS.lock() {
            state.cancel();
        }
    }

    fn handle_control_event(event: NonNull<NSEvent>, app: &tauri::AppHandle) {
        let event = unsafe { event.as_ref() };
        // Only modifier events need a key code. Other input just breaks the gesture.
        if event.r#type() != NSEventType::FlagsChanged
            || !matches!(
                event.keyCode(),
                LEFT_CONTROL_KEY_CODE | RIGHT_CONTROL_KEY_CODE
            )
            || event.modifierFlags().intersects(
                NSEventModifierFlags::Shift
                    | NSEventModifierFlags::Option
                    | NSEventModifierFlags::Command
                    | NSEventModifierFlags::Function,
            )
        {
            cancel_control_tap();
            return;
        }

        let down = event
            .modifierFlags()
            .contains(NSEventModifierFlags::Control);
        let should_toggle = CONTROL_TAPS
            .lock()
            .is_ok_and(|mut state| state.control_changed(event.keyCode(), down, event.timestamp()));
        if should_toggle {
            let _ = entries::toggle_keyboard_window(app.clone());
        }
    }

    pub fn setup(app: &tauri::AppHandle) {
        if EVENT_MONITORS_INSTALLED.load(Ordering::Relaxed) {
            return;
        }

        let mask = NSEventMask::FlagsChanged
            | NSEventMask::KeyDown
            | NSEventMask::LeftMouseDown
            | NSEventMask::RightMouseDown
            | NSEventMask::OtherMouseDown;
        let global_app = app.clone();
        let global_block = RcBlock::new(move |event: NonNull<NSEvent>| {
            handle_control_event(event, &global_app);
        });

        let global_monitor =
            NSEvent::addGlobalMonitorForEventsMatchingMask_handler(mask, &global_block);

        let local_app = app.clone();
        let local_block = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
            handle_control_event(event, &local_app);
            event.as_ptr()
        });

        let local_monitor =
            unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &local_block) };

        if let Some(monitor) = global_monitor {
            std::mem::forget(monitor);
        }
        if let Some(monitor) = local_monitor {
            std::mem::forget(monitor);
        }
        EVENT_MONITORS_INSTALLED.store(true, Ordering::Relaxed);
    }

    #[cfg(test)]
    mod tests {
        use super::{
            ControlTapState, LEFT_CONTROL_KEY_CODE as LEFT, RIGHT_CONTROL_KEY_CODE as RIGHT,
        };

        fn tap(state: &mut ControlTapState, start: f64) -> bool {
            assert!(!state.control_changed(LEFT, true, start));
            state.control_changed(LEFT, false, start + 0.05)
        }

        #[test]
        fn toggles_once_on_second_clean_release() {
            let mut state = ControlTapState::default();
            assert!(!tap(&mut state, 0.0));
            assert!(tap(&mut state, 0.2));
            assert!(!state.control_changed(LEFT, false, 0.26));
            assert!(!tap(&mut state, 0.3));
        }

        #[test]
        fn shortcuts_and_intervening_input_break_the_gesture() {
            let mut state = ControlTapState::default();
            assert!(!tap(&mut state, 0.0));
            for start in [0.1, 0.2] {
                assert!(!state.control_changed(LEFT, true, start));
                state.cancel();
                assert!(!state.control_changed(LEFT, false, start + 0.05));
            }
            assert!(!tap(&mut state, 0.3));
            state.cancel();
            assert!(!tap(&mut state, 0.4));
            assert!(tap(&mut state, 0.5));
        }

        #[test]
        fn repeated_edges_during_activation_do_not_swallow_the_next_toggle() {
            let mut state = ControlTapState::default();
            for base in [0.0, 0.55, 1.1] {
                assert!(!tap(&mut state, base));
                assert!(!state.control_changed(LEFT, true, base + 0.38));
                assert!(!state.control_changed(LEFT, true, base + 0.38));
                assert!(!state.control_changed(LEFT, false, base + 0.05));
                assert!(state.control_changed(LEFT, false, base + 0.43));
                assert!(!state.control_changed(LEFT, false, base + 0.44));
            }
        }

        #[test]
        fn lost_release_recovers_and_overlapping_controls_do_not_toggle() {
            let mut state = ControlTapState::default();
            assert!(!state.control_changed(LEFT, true, 0.0));
            assert!(!tap(&mut state, 0.7));
            assert!(tap(&mut state, 0.9));
            assert!(!tap(&mut state, 1.1));
            assert!(!state.control_changed(LEFT, true, 1.2));
            assert!(!state.control_changed(RIGHT, true, 1.21));
            assert!(!state.control_changed(LEFT, false, 1.25));
        }

        #[test]
        fn long_holds_and_slow_pairs_do_not_toggle() {
            let mut state = ControlTapState::default();
            assert!(!state.control_changed(LEFT, true, 0.0));
            assert!(!state.control_changed(LEFT, false, 0.6));
            assert!(!tap(&mut state, 0.7));
            assert!(!tap(&mut state, 1.2));
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) use macos::cancel_control_tap;
#[cfg(target_os = "macos")]
pub use macos::setup;

#[cfg(target_os = "windows")]
mod windows {
    use crate::main_window_control::{self, MainWindowAction};
    use std::ptr::null_mut;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::System::Threading::GetCurrentProcessId;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, CallNextHookEx, GetMessageW, SetWindowsHookExW, KBDLLHOOKSTRUCT,
        LLKHF_INJECTED, MSG, WH_KEYBOARD_LL, WM_KEYDOWN, WM_KEYUP,
    };

    const DOUBLE_CONTROL_WINDOW: Duration = Duration::from_millis(550);
    const VK_CONTROL: u32 = 0x11;
    const VK_LCONTROL: u32 = 0xA2;
    const VK_RCONTROL: u32 = 0xA3;

    #[derive(Default)]
    struct ControlTapState {
        last_tap: Option<Instant>,
        control_down: bool,
        clean_control_press: bool,
    }

    impl ControlTapState {
        fn register_control_press(&mut self) {
            if self.control_down {
                return;
            }

            self.control_down = true;
            self.clean_control_press = true;
        }

        fn register_control_release(&mut self, now: Instant) -> bool {
            if !self.control_down {
                return false;
            }

            self.control_down = false;
            if !self.clean_control_press {
                return false;
            }
            self.clean_control_press = false;
            let is_double_tap = self
                .last_tap
                .map(|last| now.duration_since(last) <= DOUBLE_CONTROL_WINDOW)
                .unwrap_or(false);
            self.last_tap = if is_double_tap { None } else { Some(now) };
            is_double_tap
        }

        fn cancel_pending_tap(&mut self) {
            // Only reset the tap timestamp when Ctrl is currently held – this means
            // the user is doing a Ctrl+Key combo (e.g. Ctrl+C) and we should not
            // count it as a solo-Ctrl tap.  When Ctrl is NOT held, the WM_KEYDOWN
            // may be a spurious event generated by the system, WebView2, or IME
            // after the window gains focus; clearing last_tap in that case was
            // preventing the second double-tap from being detected (i.e. the window
            // could be opened but not closed with double-Ctrl once it was focused).
            if self.control_down {
                self.last_tap = None;
            }
            self.clean_control_press = false;
        }
    }

    static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
    static CONTROL_TAP_STATE: OnceLock<Mutex<ControlTapState>> = OnceLock::new();
    static HOOK_INSTALL_STARTED: AtomicBool = AtomicBool::new(false);
    // Timestamp of the last fired toggle.  We enforce a minimum gap between
    // consecutive toggles to suppress spurious third triggers that appear when
    // the OS re-syncs keyboard state after the window is shown/hidden.
    static LAST_TOGGLE_AT: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    const TOGGLE_COOLDOWN: Duration = Duration::from_millis(600);

    fn is_control_key(vk_code: u32) -> bool {
        vk_code == VK_CONTROL || vk_code == VK_LCONTROL || vk_code == VK_RCONTROL
    }

    unsafe extern "system" fn keyboard_hook(code: i32, w_param: usize, l_param: isize) -> isize {
        if code >= 0 {
            let event = unsafe { &*(l_param as *const KBDLLHOOKSTRUCT) };
            if event.flags & LLKHF_INJECTED != 0 {
                return unsafe { CallNextHookEx(null_mut(), code, w_param, l_param) };
            }
            let state = CONTROL_TAP_STATE.get_or_init(|| Mutex::new(ControlTapState::default()));

            let should_toggle = if let Ok(mut state) = state.lock() {
                if is_control_key(event.vkCode) {
                    if w_param as u32 == WM_KEYDOWN {
                        state.register_control_press();
                        false
                    } else if w_param as u32 == WM_KEYUP {
                        state.register_control_release(Instant::now())
                    } else {
                        false
                    }
                } else if w_param as u32 == WM_KEYDOWN {
                    eprintln!(
                        "[DBG] non-ctrl keydown vk=0x{:X} ctrl_down={}",
                        event.vkCode, state.control_down
                    );
                    state.cancel_pending_tap();
                    false
                } else {
                    false
                }
            } else {
                false
            };

            if should_toggle {
                let last_toggle = LAST_TOGGLE_AT.get_or_init(|| Mutex::new(None));
                let now = Instant::now();
                let can_fire = if let Ok(mut lt) = last_toggle.lock() {
                    let ok = lt
                        .map(|t| now.duration_since(t) > TOGGLE_COOLDOWN)
                        .unwrap_or(true);
                    if ok {
                        *lt = Some(now);
                    }
                    ok
                } else {
                    true
                };
                if can_fire {
                    // Call AllowSetForegroundWindow from the hook callback thread,
                    // which just received the last keyboard input event and therefore
                    // has permission to grant our process the right to bring a window
                    // to the foreground.  Without this, SetForegroundWindow called
                    // from the Tauri main thread 60 ms later would be silently ignored
                    // by Windows (the foreground lock would have expired), causing the
                    // window to open hidden behind other windows.
                    unsafe {
                        AllowSetForegroundWindow(GetCurrentProcessId());
                    }
                    eprintln!("[DBG] should_toggle=true => dispatching Toggle");
                    if let Some(app) = APP_HANDLE.get() {
                        let toggle_app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(60)).await;
                            let _ = main_window_control::dispatch(
                                &toggle_app,
                                MainWindowAction::Toggle,
                            );
                        });
                    }
                } else {
                    eprintln!("[DBG] should_toggle=true => COOLDOWN skipped");
                }
            }
        }

        unsafe { CallNextHookEx(null_mut(), code, w_param, l_param) }
    }

    pub fn setup(app: &tauri::AppHandle) {
        let _ = APP_HANDLE.set(app.clone());
        if HOOK_INSTALL_STARTED.swap(true, Ordering::Relaxed) {
            return;
        }

        std::thread::spawn(|| unsafe {
            let module = GetModuleHandleW(null_mut());
            let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), module, 0);
            if hook.is_null() {
                HOOK_INSTALL_STARTED.store(false, Ordering::Relaxed);
                return;
            }

            let mut message: MSG = std::mem::zeroed();
            while GetMessageW(&mut message, null_mut(), 0, 0) > 0 {}
        });
    }
}

#[cfg(target_os = "windows")]
pub use windows::setup;

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn setup(_app: &tauri::AppHandle) {}
