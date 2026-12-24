//! One controller per authenticated viewer, owned by its input thread.
use enigo::{Axis, Button, Direction, Enigo, InputResult, Key, Keyboard, Mouse, Settings};
use serde::{Deserialize, Deserializer};

#[derive(Clone, Copy)]
pub(super) struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl Bounds {
    fn offset(
        self,
        origin: (i32, i32),
        dx: f64,
        dy: f64,
        remainder: &mut (f64, f64),
    ) -> (i32, i32) {
        // A slow stroke can produce less than one point per packet.
        let axis = |at: i32, delta: f64, size: u32, rest: &mut f64| {
            let points = delta.clamp(-1., 1.) * f64::from(size) + *rest;
            *rest = points - points.round();
            at.saturating_add(points.round() as i32)
        };
        (
            axis(origin.0, dx, self.width, &mut remainder.0),
            axis(origin.1, dy, self.height, &mut remainder.1),
        )
    }

    #[cfg(any(windows, test))]
    fn confine(self, (x, y): (i32, i32)) -> (i32, i32) {
        let (right, bottom) = self.point(1., 1.);
        (x.clamp(self.x, right), y.clamp(self.y, bottom))
    }

    // The browser sends positions relative to the displayed image. On Retina
    // displays these bounds are in points, independent of the JPEG resolution.
    fn point(self, x: f64, y: f64) -> (i32, i32) {
        let axis = |v: f64, size: u32| {
            (v.clamp(0., 1.) * f64::from(size.saturating_sub(1))).round() as i32
        };
        (
            self.x.saturating_add(axis(x, self.width)),
            self.y.saturating_add(axis(y, self.height)),
        )
    }
}

pub(super) fn check_access() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        #[link(name = "CoreGraphics", kind = "framework")]
        extern "C" {
            fn CGPreflightPostEventAccess() -> bool;
            fn CGRequestPostEventAccess() -> bool;
        }
        if !unsafe { CGPreflightPostEventAccess() || (!cfg!(test) && CGRequestPostEventAccess()) } {
            return Err("请在系统设置 → 隐私与安全性 → 辅助功能中允许 DevLauncher 控制电脑，然后重新开启共享。".into());
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub(super) enum Input {
    Pad {
        action: PadAction,
        dx: f64,
        dy: f64,
        #[serde(deserialize_with = "pad_button")]
        button: Button,
    },
    MouseMove {
        x: f64,
        y: f64,
    },
    MouseDown {
        x: f64,
        y: f64,
        #[serde(default, deserialize_with = "mouse_button")]
        button: Button,
    },
    MouseUp {
        x: f64,
        y: f64,
        #[serde(default, deserialize_with = "mouse_button")]
        button: Button,
    },
    Wheel {
        x: f64,
        y: f64,
        dx: i32,
        dy: i32,
    },
    KeyDown {
        key: String,
        #[serde(default)]
        code: String,
    },
    KeyUp {
        key: String,
        #[serde(default)]
        code: String,
    },
    Text {
        #[serde(deserialize_with = "short_text")]
        text: String,
    },
    #[cfg(target_os = "macos")]
    Gesture {
        name: Gesture,
    },
    Release,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum PadAction {
    Move,
    Down,
    Up,
    Wheel,
}

fn pad_button<'de, D: Deserializer<'de>>(de: D) -> Result<Button, D::Error> {
    match mouse_button(de)? {
        Button::Left => Ok(Button::Left),
        Button::Right => Ok(Button::Right),
        _ => Err(serde::de::Error::custom("触控板按键无效")),
    }
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Gesture {
    Back,
    Forward,
    ZoomIn,
    ZoomOut,
    Mission,
    Windows,
    Left,
    Right,
    Desktop,
}

#[cfg(target_os = "macos")]
impl Gesture {
    fn shortcut(self) -> (Option<Key>, Key) {
        use core_graphics::event::KeyCode;
        use Key::*;
        match self {
            Self::Back => (Some(Meta), Other(KeyCode::ANSI_LEFT_BRACKET.into())),
            Self::Forward => (Some(Meta), Other(KeyCode::ANSI_RIGHT_BRACKET.into())),
            Self::ZoomIn => (Some(Meta), Other(KeyCode::ANSI_EQUAL.into())),
            Self::ZoomOut => (Some(Meta), Other(KeyCode::ANSI_MINUS.into())),
            Self::Mission => (Some(Control), UpArrow),
            Self::Windows => (Some(Control), DownArrow),
            Self::Left => (Some(Control), LeftArrow),
            Self::Right => (Some(Control), RightArrow),
            Self::Desktop => (None, F11),
        }
    }

    fn send(self, mut emit: impl FnMut(Key, Direction) -> InputResult<()>) -> InputResult<()> {
        let (modifier, key) = self.shortcut();
        if let Some(modifier) = modifier {
            emit(modifier, Direction::Press)?;
        }
        // Release in reverse order even when posting the main key failed.
        let result = emit(key, Direction::Press).and(emit(key, Direction::Release));
        match modifier {
            Some(modifier) => result.and(emit(modifier, Direction::Release)),
            None => result,
        }
    }
}

fn mouse_button<'de, D: Deserializer<'de>>(de: D) -> Result<Button, D::Error> {
    match u8::deserialize(de)? {
        0 => Ok(Button::Left),
        1 => Ok(Button::Middle),
        2 => Ok(Button::Right),
        _ => Err(serde::de::Error::custom("鼠标按键无效")),
    }
}

fn short_text<'de, D: Deserializer<'de>>(de: D) -> Result<String, D::Error> {
    let text = String::deserialize(de)?;
    if text.len() > 4096 || text.contains('\0') {
        return Err(serde::de::Error::custom("输入文本过长或含有空字符"));
    }
    Ok(text)
}

#[cfg(target_os = "macos")]
struct Click {
    button: Button,
    position: (i32, i32),
    time: std::time::Instant,
    count: i64,
}

pub(super) struct Controller {
    bounds: Bounds,
    enigo: Enigo,
    keys: Vec<(String, Key)>,
    buttons: Vec<Button>,
    position: (i32, i32),
    pad_remainder: (f64, f64),
    pad_moved: Option<std::time::Instant>,
    #[cfg(target_os = "macos")]
    source: core_graphics::event_source::CGEventSource,
    #[cfg(target_os = "macos")]
    last_click: Option<Click>,
}

impl Controller {
    pub(super) fn new(bounds: Bounds) -> Result<Self, String> {
        let enigo = Enigo::new(&Settings {
            mac_delay: 1,
            linux_delay: 1,
            ..Settings::default()
        })
        .map_err(|_| "无法初始化键盘和鼠标，请检查桌面会话与控制权限")?;
        #[cfg(target_os = "macos")]
        let source = {
            use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
            CGEventSource::new(CGEventSourceStateID::CombinedSessionState)
                .map_err(|_| "无法初始化鼠标控制")?
        };
        Ok(Self {
            bounds,
            enigo,
            keys: Vec::new(),
            buttons: Vec::new(),
            position: (bounds.x, bounds.y),
            pad_remainder: (0., 0.),
            pad_moved: None,
            #[cfg(target_os = "macos")]
            source,
            #[cfg(target_os = "macos")]
            last_click: None,
        })
    }

    pub(super) fn apply(&mut self, input: Input) -> Result<(), String> {
        self.send(input)
            .map_err(|_| "键盘或鼠标操作失败，请检查主机控制权限".into())
    }

    fn send(&mut self, input: Input) -> InputResult<()> {
        match input {
            Input::Pad {
                action,
                dx,
                dy,
                button,
            } => {
                if matches!(action, PadAction::Wheel) {
                    #[cfg(windows)]
                    self.pointer_at(self.cursor()?, None)?;
                    return self.scroll(dx as i32, dy as i32);
                }
                // Read the system position at the start of a stroke. Recently
                // posted events may still be in the OS queue during a burst.
                let origin = if self
                    .pad_moved
                    .is_some_and(|time| time.elapsed() < std::time::Duration::from_millis(80))
                {
                    self.position
                } else {
                    self.pad_remainder = (0., 0.);
                    self.cursor()?
                };
                let (position, change) = match action {
                    PadAction::Move => (
                        self.bounds.offset(origin, dx, dy, &mut self.pad_remainder),
                        None,
                    ),
                    PadAction::Down => (origin, Some((button, true))),
                    PadAction::Up => (origin, Some((button, false))),
                    PadAction::Wheel => unreachable!(),
                };
                self.pad_moved = Some(std::time::Instant::now());
                self.pointer_at(position, change)
            }
            Input::MouseMove { x, y } => self.pointer(x, y, None),
            Input::MouseDown { x, y, button } => self.pointer(x, y, Some((button, true))),
            Input::MouseUp { x, y, button } => self.pointer(x, y, Some((button, false))),
            Input::Wheel { x, y, dx, dy } => {
                self.pointer(x, y, None)?;
                self.scroll(dx, dy)
            }
            Input::KeyDown { key, code } => self.key(key, code, true),
            Input::KeyUp { key, code } => self.key(key, code, false),
            #[cfg(target_os = "macos")]
            Input::Gesture { name } => {
                // Don't turn a gesture into another shortcut or interrupt a drag.
                if !self.keys.is_empty() || !self.buttons.is_empty() {
                    return Ok(());
                }
                name.send(|key, direction| self.enigo.key(key, direction))
            }
            Input::Text { text } => {
                // Enigo's Windows text path stops at the first tab or newline.
                for (chunk, separator) in text_parts(&text.replace("\r\n", "\n")) {
                    self.enigo.text(chunk)?;
                    if let Some(key) = separator {
                        self.enigo.key(key, Direction::Click)?;
                    }
                }
                Ok(())
            }
            Input::Release => self.release(),
        }
    }

    fn key(&mut self, key: String, code: String, down: bool) -> InputResult<()> {
        // Match keyup by the physical key even if Shift was released first.
        let id = if code.is_empty() { &key } else { &code };
        if let Some(index) = self.keys.iter().position(|(name, _)| name == id) {
            let held = self.keys[index].1;
            if down
                && matches!(
                    key.as_str(),
                    "Shift" | "Control" | "Alt" | "AltGraph" | "Meta"
                )
            {
                return Ok(());
            }
            // Balance auto-repeat presses so Enigo's held-key list stays bounded.
            self.enigo.key(held, Direction::Release)?;
            self.keys.remove(index);
        }
        if down && id.len() <= 64 && self.keys.len() < 32 {
            if let Some(mapped) = remote_key_from_event(&key, &code) {
                self.enigo.key(mapped, Direction::Press)?;
                self.keys.push((id.clone(), mapped));
            } else if key.chars().count() == 1 && !key.starts_with(char::is_control) {
                self.enigo.text(&key)?;
            }
        }
        Ok(())
    }

    fn scroll(&mut self, dx: i32, dy: i32) -> InputResult<()> {
        for (steps, axis) in [(dx, Axis::Horizontal), (dy, Axis::Vertical)] {
            if steps != 0 {
                self.enigo.scroll(steps.clamp(-12, 12), axis)?;
            }
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    fn cursor(&self) -> InputResult<(i32, i32)> {
        // Use the same global points as post_pointer, including Retina and
        // secondary displays with negative coordinates.
        let event = core_graphics::event::CGEvent::new(self.source.clone())
            .map_err(|_| enigo::InputError::Simulate("cursor location"))?;
        let point = event.location();
        Ok((point.x.round() as i32, point.y.round() as i32))
    }

    #[cfg(windows)]
    fn cursor(&self) -> InputResult<(i32, i32)> {
        use windows_sys::Win32::{
            Foundation::POINT, UI::WindowsAndMessaging::GetPhysicalCursorPos,
        };
        let mut p = POINT::default();
        if unsafe { GetPhysicalCursorPos(&mut p) } == 0 {
            return Err(enigo::InputError::Simulate("cursor location"));
        }
        Ok(self.bounds.confine((p.x, p.y)))
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    fn cursor(&self) -> InputResult<(i32, i32)> {
        self.enigo.location()
    }

    fn pointer(&mut self, x: f64, y: f64, change: Option<(Button, bool)>) -> InputResult<()> {
        self.pad_moved = None;
        self.pointer_at(self.bounds.point(x, y), change)
    }

    fn pointer_at(
        &mut self,
        position: (i32, i32),
        change: Option<(Button, bool)>,
    ) -> InputResult<()> {
        if change.is_some_and(|(button, down)| self.buttons.contains(&button) == down) {
            return Ok(());
        }
        #[cfg(windows)]
        let position = self.bounds.confine(position);
        self.position = position;
        self.post_pointer(change)?;
        if let Some((button, down)) = change {
            if down {
                self.buttons.push(button);
            } else {
                self.buttons.retain(|b| *b != button);
            }
        }
        Ok(())
    }

    #[cfg(not(target_os = "macos"))]
    fn post_pointer(&mut self, change: Option<(Button, bool)>) -> InputResult<()> {
        let (x, y) = self.position;
        #[cfg(windows)]
        if unsafe { windows_sys::Win32::UI::WindowsAndMessaging::SetPhysicalCursorPos(x, y) } == 0 {
            return Err(enigo::InputError::Simulate("cursor move"));
        }
        #[cfg(not(windows))]
        self.enigo.move_mouse(x, y, enigo::Coordinate::Abs)?;
        if let Some((button, down)) = change {
            self.enigo.button(
                button,
                if down {
                    Direction::Press
                } else {
                    Direction::Release
                },
            )?;
        }
        Ok(())
    }

    // Post the click at its exact point. Reading the cursor back after a move
    // can return stale positions and mixes pixels with points on Retina.
    #[cfg(target_os = "macos")]
    fn post_pointer(&mut self, change: Option<(Button, bool)>) -> InputResult<()> {
        use core_graphics::{
            event::{
                CGEvent, CGEventTapLocation, CGEventType as Event, CGMouseButton as Btn, EventField,
            },
            geometry::CGPoint,
        };
        let (x, y) = self.position;
        let (kind, button) = match change {
            Some((Button::Left, true)) => (Event::LeftMouseDown, Btn::Left),
            Some((Button::Left, false)) => (Event::LeftMouseUp, Btn::Left),
            Some((Button::Right, true)) => (Event::RightMouseDown, Btn::Right),
            Some((Button::Right, false)) => (Event::RightMouseUp, Btn::Right),
            Some((_, true)) => (Event::OtherMouseDown, Btn::Center),
            Some((_, false)) => (Event::OtherMouseUp, Btn::Center),
            None => match self.buttons.last() {
                Some(Button::Left) => (Event::LeftMouseDragged, Btn::Left),
                Some(Button::Right) => (Event::RightMouseDragged, Btn::Right),
                Some(_) => (Event::OtherMouseDragged, Btn::Center),
                None => (Event::MouseMoved, Btn::Left),
            },
        };
        let event = CGEvent::new_mouse_event(
            self.source.clone(),
            kind,
            CGPoint::new(x.into(), y.into()),
            button,
        )
        .map_err(|_| enigo::InputError::Simulate("mouse event"))?;
        if let Some((button, down)) = change {
            if down {
                let count = self
                    .last_click
                    .as_ref()
                    .filter(|prev| {
                        prev.button == button
                            && x.abs_diff(prev.position.0) <= 4
                            && y.abs_diff(prev.position.1) <= 4
                            && prev.time.elapsed().as_secs_f64()
                                < objc2_app_kit::NSEvent::doubleClickInterval()
                    })
                    .map_or(1, |prev| prev.count + 1);
                self.last_click = Some(Click {
                    button,
                    position: self.position,
                    time: std::time::Instant::now(),
                    count,
                });
            }
            event.set_integer_value_field(
                EventField::MOUSE_EVENT_CLICK_STATE,
                self.last_click
                    .as_ref()
                    .filter(|c| c.button == button)
                    .map_or(1, |c| c.count),
            );
        }
        event.post(CGEventTapLocation::HID);
        Ok(())
    }

    fn release(&mut self) -> InputResult<()> {
        self.pad_moved = None;
        // Attempt every release even if an earlier OS call failed.
        let mut result = Ok(());
        while let Some(button) = self.buttons.pop() {
            #[cfg(target_os = "macos")]
            let release = self.post_pointer(Some((button, false)));
            #[cfg(not(target_os = "macos"))]
            let release = self.enigo.button(button, Direction::Release);
            result = result.and(release);
        }
        #[cfg(target_os = "macos")]
        {
            self.last_click = None;
        }
        for (_, key) in self.keys.drain(..).rev() {
            result = result.and(self.enigo.key(key, Direction::Release));
        }
        result
    }
}

impl Drop for Controller {
    fn drop(&mut self) {
        let _ = self.release();
    }
}

fn text_parts(text: &str) -> impl Iterator<Item = (&str, Option<Key>)> {
    text.split_inclusive(['\n', '\r', '\t'])
        .map(|s| match s.as_bytes().last() {
            Some(b'\n' | b'\r') => (&s[..s.len() - 1], Some(Key::Return)),
            Some(b'\t') => (&s[..s.len() - 1], Some(Key::Tab)),
            _ => (s, None),
        })
}

fn remote_key_from_event(key: &str, code: &str) -> Option<Key> {
    Some(match key {
        "Enter" => Key::Return,
        "Escape" => Key::Escape,
        "Tab" => Key::Tab,
        " " | "Spacebar" => Key::Space,
        "Backspace" => Key::Backspace,
        "Delete" => Key::Delete,
        "ArrowUp" => Key::UpArrow,
        "ArrowDown" => Key::DownArrow,
        "ArrowLeft" => Key::LeftArrow,
        "ArrowRight" => Key::RightArrow,
        "Home" => Key::Home,
        "End" => Key::End,
        "PageUp" => Key::PageUp,
        "PageDown" => Key::PageDown,
        "Shift" if code == "ShiftRight" => Key::RShift,
        "Shift" => Key::Shift,
        "Control" if code == "ControlRight" => Key::RControl,
        "Control" => Key::Control,
        #[cfg(target_os = "macos")]
        "Alt" if code == "AltRight" => Key::ROption,
        #[cfg(windows)]
        "Alt" | "AltGraph" if code == "AltRight" => Key::RMenu,
        #[cfg(windows)]
        "Meta" if code == "MetaRight" => Key::RWin,
        #[cfg(windows)]
        "Insert" => Key::Insert,
        #[cfg(windows)]
        "ContextMenu" => Key::Apps,
        #[cfg(windows)]
        "CapsLock" => Key::CapsLock,
        "Alt" => Key::Alt,
        #[cfg(target_os = "macos")]
        "Meta" if code == "MetaRight" => Key::RCommand,
        "Meta" => Key::Meta,
        "F1" => Key::F1,
        "F2" => Key::F2,
        "F3" => Key::F3,
        "F4" => Key::F4,
        "F5" => Key::F5,
        "F6" => Key::F6,
        "F7" => Key::F7,
        "F8" => Key::F8,
        "F9" => Key::F9,
        "F10" => Key::F10,
        "F11" => Key::F11,
        "F12" => Key::F12,
        "Dead" | "Process" => return None,
        _ => {
            let base = match code {
                "Backquote" => '`',
                "Minus" => '-',
                "Equal" => '=',
                "BracketLeft" => '[',
                "BracketRight" => ']',
                "Backslash" => '\\',
                "Semicolon" => ';',
                "Quote" => '\'',
                "Comma" => ',',
                "Period" => '.',
                "Slash" => '/',
                _ => match code.as_bytes() {
                    [b'K', b'e', b'y', c @ b'A'..=b'Z'] => c.to_ascii_lowercase() as char,
                    [b'D', b'i', b'g', b'i', b't', c @ b'0'..=b'9'] => *c as char,
                    _ if key.len() == 1 => key.chars().next()?.to_ascii_lowercase(),
                    _ => return None,
                },
            };
            if !base.is_ascii_graphic() {
                return None;
            }
            // Avoid Enigo's layout lookup on a background thread on macOS.
            // Index is the ANSI hardware key code, with gaps at 10, 36 and 48–49.
            #[cfg(target_os = "macos")]
            {
                const ANSI: &[u8] = b"asdfhgzxcv bqweryt123465=97-80]ou[ip lj'k;\\,/nm.  `";
                Key::Other(ANSI.iter().position(|&b| b == base as u8)? as u32)
            }
            // Use virtual keys for shortcuts, independent of the active IME or
            // shifted punctuation. Composed text is sent by the Text path.
            #[cfg(windows)]
            match base {
                'a'..='z' | '0'..='9' => Key::Other(base.to_ascii_uppercase() as u32),
                ';' => Key::OEM1,
                '/' => Key::OEM2,
                '`' => Key::OEM3,
                '[' => Key::OEM4,
                '\\' => Key::OEM5,
                ']' => Key::OEM6,
                '\'' => Key::OEM7,
                ',' => Key::OEMComma,
                '.' => Key::OEMPeriod,
                '-' => Key::OEMMinus,
                '=' => Key::OEMPlus,
                _ => return None,
            }
            #[cfg(not(any(target_os = "macos", windows)))]
            Key::Unicode(base)
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pad_moves_from_cursor_in_logical_points() {
        let bounds = Bounds {
            x: 0,
            y: 0,
            width: 1000,
            height: 500,
        };
        let mut residual = (0., 0.);
        let mut p = (-600, 120);
        for _ in 0..4 {
            p = bounds.offset(p, 0.00025, -0.001, &mut residual);
        }
        assert_eq!(p, (-599, 118));
        let parse = |action: &str, button: u8| {
            serde_json::from_value::<Input>(
                serde_json::json!({"type":"pad","action":action,"dx":0,"dy":0,"button":button}),
            )
        };
        for action in ["move", "down", "up", "wheel"] {
            assert!(parse(action, 0).is_ok());
            assert!(parse(action, 2).is_ok());
            assert!(parse(action, 1).is_err());
        }
        assert!(parse("key", 0).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn trackpad_shortcuts_are_fixed() {
        let parse = |name: &str| {
            serde_json::from_value::<Input>(serde_json::json!({"type":"gesture","name":name}))
        };
        for (name, modifier, key) in [
            ("back", Some(Key::Meta), Key::Other(33)),
            ("forward", Some(Key::Meta), Key::Other(30)),
            ("zoomIn", Some(Key::Meta), Key::Other(24)),
            ("zoomOut", Some(Key::Meta), Key::Other(27)),
            ("mission", Some(Key::Control), Key::UpArrow),
            ("windows", Some(Key::Control), Key::DownArrow),
            ("left", Some(Key::Control), Key::LeftArrow),
            ("right", Some(Key::Control), Key::RightArrow),
            ("desktop", None, Key::F11),
        ] {
            let Input::Gesture { name } = parse(name).unwrap() else {
                panic!()
            };
            assert_eq!(name.shortcut(), (modifier, key));
        }
        assert!(parse("Meta+q").is_err());
        assert!(parse("zoom").is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn failed_gesture_still_releases_keys() {
        use Direction::{Press, Release};
        let mut sent = Vec::new();
        let result = Gesture::Mission.send(|key, direction| {
            sent.push((key, direction));
            if key == Key::UpArrow {
                return Err(enigo::InputError::Simulate("mock error"));
            }
            Ok(())
        });
        assert!(result.is_err());
        assert_eq!(
            sent,
            [
                (Key::Control, Press),
                (Key::UpArrow, Press),
                (Key::UpArrow, Release),
                (Key::Control, Release),
            ]
        );
    }

    #[test]
    fn pad_cannot_escape_the_captured_monitor() {
        let bounds = Bounds {
            x: 0,
            y: 0,
            width: 2560,
            height: 1440,
        };
        assert_eq!(bounds.confine((-45, 2120)), (0, 1439));
        assert_eq!(bounds.confine((4160, -20)), (2559, 0));
        assert_eq!(bounds.confine((1220, 900)), (1220, 900));
    }

    #[cfg(windows)]
    #[test]
    fn windows_shortcuts_keep_virtual_keys() {
        assert_eq!(remote_key_from_event("c", "KeyC"), Some(Key::Other(0x43)));
        assert_eq!(remote_key_from_event("?", "Slash"), Some(Key::OEM2));
        assert_eq!(remote_key_from_event("Alt", "AltRight"), Some(Key::RMenu));
        assert_eq!(remote_key_from_event("Meta", "MetaRight"), Some(Key::RWin));
    }

    #[test]
    fn pointer_clamps_to_logical_screen_and_preserves_offset() {
        let bounds = Bounds {
            x: -1440,
            y: 64,
            width: 1440,
            height: 900,
        };
        assert_eq!(bounds.point(0., 0.), (-1440, 64));
        assert_eq!(bounds.point(0.5, 0.5), (-720, 514));
        assert_eq!(bounds.point(1., 1.), (-1, 963));
        assert_eq!(bounds.point(-0.1, 2.), (-1440, 963));
    }

    #[test]
    fn pointer_messages_require_coordinates_and_known_buttons() {
        let parse = serde_json::from_str::<Input>;
        assert!(matches!(
            parse(r#"{"type":"mousedown","x":0.5,"y":1}"#),
            Ok(Input::MouseDown {
                button: Button::Left,
                ..
            })
        ));
        assert!(matches!(
            parse(r#"{"type":"mouseup","x":0.5,"y":1,"button":2}"#),
            Ok(Input::MouseUp {
                button: Button::Right,
                ..
            })
        ));
        assert!(parse(r#"{"type":"mousedown","x":1,"y":1,"button":3}"#).is_err());
        assert!(parse(r#"{"type":"mousemove","x":0.5}"#).is_err());
        assert!(parse(r#"{"type":"wheel","x":0,"y":0,"dx":0,"dy":0.1}"#).is_err());
        assert!(matches!(parse(r#"{"type":"release"}"#), Ok(Input::Release)));
    }

    #[test]
    fn text_is_bounded_and_multiline_unicode_survives() {
        let parse =
            |s: &str| serde_json::from_value::<Input>(serde_json::json!({"type":"text", "text":s}));
        assert!(parse("中文输入🙂").is_ok());
        assert!(parse("a\0b").is_err());
        assert!(parse(&"汉".repeat(1400)).is_err());
        assert_eq!(
            text_parts("中文\tA\n🙂").collect::<Vec<_>>(),
            [
                ("中文", Some(Key::Tab)),
                ("A", Some(Key::Return)),
                ("🙂", None)
            ]
        );
    }

    #[test]
    fn shortcuts_keep_the_physical_key_when_shift_changes() {
        assert_eq!(
            remote_key_from_event("Shift", "ShiftLeft"),
            Some(Key::Shift)
        );
        assert_eq!(
            remote_key_from_event("C", "KeyC"),
            remote_key_from_event("c", "KeyC")
        );
        assert_eq!(
            remote_key_from_event("!", "Digit1"),
            remote_key_from_event("1", "Digit1")
        );
        assert_eq!(remote_key_from_event("Process", "KeyC"), None);
        assert_eq!(remote_key_from_event("中", ""), None);
        #[cfg(target_os = "macos")]
        {
            use core_graphics::event::KeyCode;
            assert_eq!(
                remote_key_from_event("c", "KeyC"),
                Some(Key::Other(KeyCode::ANSI_C.into()))
            );
            assert_eq!(
                remote_key_from_event("?", "Slash"),
                Some(Key::Other(KeyCode::ANSI_SLASH.into()))
            );
        }
    }
}
