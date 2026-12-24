use super::{
    capture::{primary_screen, Capture},
    input::{Bounds, Controller, Input},
};
use futures_util::{
    stream::{SplitSink, SplitStream},
    SinkExt, StreamExt,
};
use serde::Deserialize;
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};
use tokio::{
    net::TcpStream,
    sync::{mpsc, Notify},
    time::{sleep_until, timeout},
};
use tokio_tungstenite::{tungstenite::Message, WebSocketStream};

type Socket = WebSocketStream<TcpStream>;
pub(super) type InputLease = std::sync::Arc<tokio::sync::OwnedSemaphorePermit>;
type Frame = Result<Option<Vec<u8>>, String>;

pub(super) enum CaptureRequest {
    Frame(u32, u8, Option<Video>),
    Pause,
}

pub(super) struct Workers {
    pub input: mpsc::Sender<Input>,
    pub input_error: mpsc::Receiver<String>,
    pub request: mpsc::Sender<CaptureRequest>,
    pub frames: mpsc::Receiver<Frame>,
}

impl Workers {
    pub(super) fn start(bounds: Bounds, lease: InputLease) -> Self {
        let (request, mut requests) = mpsc::channel(1);
        let (frames_tx, frames) = mpsc::channel(1);
        let (input, mut events) = mpsc::channel(64);
        let (errors, input_error) = mpsc::channel(1);
        // The native capture and input objects are thread-affine. Neither can block the socket.
        tokio::task::spawn_blocking(move || {
            let mut run = || -> Result<(), String> {
                let mut capture: Option<Capture> = None;
                #[cfg(target_os = "macos")]
                let (mut video_active, mut video_failed) = (false, false);
                while let Some(request) = requests.blocking_recv() {
                    if requests.is_closed() {
                        break;
                    }
                    let CaptureRequest::Frame(edge, quality, _video) = request else {
                        // Release both image buffers. The next frame cannot be a delta.
                        capture = None;
                        continue;
                    };
                    let capture = match &mut capture {
                        Some(active) => active,
                        None => {
                            let screen = primary_screen()?;
                            let d = screen.display_info;
                            if (d.x, d.y, d.width, d.height)
                                != (bounds.x, bounds.y, bounds.width, bounds.height)
                            {
                                return Err("主显示器已更改，请停止并重新开启共享。".into());
                            }
                            capture.insert(Capture::new(screen))
                        }
                    };
                    #[cfg(target_os = "macos")]
                    if let Some(profile) = _video.filter(|_| !video_failed) {
                        if !video_active {
                            capture.reset();
                            video_active = true;
                        }
                        match capture.video(
                            profile.edge,
                            profile.bps,
                            profile.fps,
                            profile.force_key,
                        ) {
                            Ok(frame) => {
                                if frames_tx.blocking_send(Ok(frame)).is_err() {
                                    break;
                                }
                                continue;
                            }
                            // Avoid repeated hardware allocation attempts for this session.
                            Err(_) => video_failed = true,
                        }
                    }
                    #[cfg(target_os = "macos")]
                    if video_active {
                        capture.reset();
                        video_active = false;
                    }
                    let frame = capture.next(edge, quality)?;
                    if frames_tx.blocking_send(Ok(frame)).is_err() {
                        break;
                    }
                }
                Ok(())
            };
            if let Err(e) = run() {
                let _ = frames_tx.blocking_send(Err(e));
            }
        });
        tokio::task::spawn_blocking(move || {
            // A cancelled socket must not hand input to the next device until
            // the old Controller has dropped and released all held buttons.
            let _lease = lease;
            let mut run = || -> Result<(), String> {
                let mut controller = Controller::new(bounds)?;
                while let Some(event) = events.blocking_recv() {
                    // Discard any queued operations immediately after revocation.
                    if events.is_closed() {
                        break;
                    }
                    controller.apply(event)?;
                }
                Ok(())
            };
            if let Err(e) = run() {
                let _ = errors.blocking_send(e);
            }
        });
        Self {
            input,
            input_error,
            request,
            frames,
        }
    }
}

#[derive(Clone, Copy, Deserialize, Default, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Smooth,
    #[default]
    Auto,
    Sharp,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Control {
    Ack,
    Keyframe,
    Video {
        route: Route,
    },
    Display {
        enabled: bool,
    },
    Ping {
        id: u32,
        #[serde(default)]
        stats: bool,
    },
    Quality {
        mode: Mode,
        #[serde(default)]
        edge: u32,
        #[serde(default)]
        fps: u32,
    },
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Event {
    Control(Control),
    Input(Input),
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Route {
    #[default]
    Off,
    Lan,
    P2p,
    Turn,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct Video {
    force_key: bool,
    edge: u32,
    bps: u32,
    fps: u32,
}

// A burst of missing packets only needs one new IDR. A request during
// the cooldown stays pending in case the last IDR itself was lost.
#[derive(Default)]
struct Keyframes {
    pending: bool,
    last: Option<Instant>,
}

impl Keyframes {
    fn take(&mut self, now: Instant) -> bool {
        if !self.pending
            || self
                .last
                .is_some_and(|last| now.duration_since(last) < Duration::from_millis(300))
        {
            return false;
        }
        self.pending = false;
        self.last = Some(now);
        true
    }
}

// Track a recent floor for the full send -> paint -> ACK round trip.
// Two buckets age out old network conditions without storing every sample.
#[derive(Default)]
struct AckFloor {
    previous: Option<u64>,
    current: Option<u64>,
    samples: u8,
}

impl AckFloor {
    fn observe(&mut self, ms: u64) -> u64 {
        if self.samples == 90 {
            self.previous = self.current.take();
            self.samples = 0;
        }
        self.samples += 1;
        let current = self.current.unwrap_or(ms).min(ms);
        self.current = Some(current);
        self.previous.unwrap_or(current).min(current)
    }
}

#[derive(Default)]
struct FrameStats {
    capture: Duration,
    frames: u32,
    ack: Duration,
    acks: u32,
}

impl FrameStats {
    fn report(&mut self, id: u32, pacing: &Pacing, outstanding: usize) -> Message {
        let mean = |total: Duration, n: u32| total.checked_div(n).map(|avg| avg.as_millis() as u64);
        let report = serde_json::json!({
            "type": "pong", "id": id,
            "stats": {
                "captureMs": mean(self.capture, self.frames),
                "ackMs": mean(self.ack, self.acks),
                "outstanding": outstanding,
                "window": pacing.window(),
                "targetKbps": pacing.video().map(|v| v.bps / 1000),
            }
        });
        *self = Self::default();
        Message::text(report.to_string())
    }
}

#[derive(Default)]
struct Pacing {
    floor: AckFloor,
    edge: u32,
    fps: u32,
    route: Route,
    pressure: u8,
    healthy: u8,
    mode: Mode,
    slow: u8,
    fast: u8,
    reduced: bool,
}

impl Pacing {
    fn quality(&mut self, mode: Mode, edge: u32, fps: u32) {
        if matches!(edge, 0 | 1280 | 1920 | 2560 | 4096) && matches!(fps, 0 | 15 | 30 | 45 | 60) {
            self.mode = mode;
            self.edge = edge;
            self.fps = fps;
        }
    }

    fn settings(&self) -> (u32, u8) {
        match self.mode {
            Mode::Sharp => (2240, 84),
            Mode::Smooth => (1152, 58),
            Mode::Auto if self.reduced => (1152, 62),
            Mode::Auto => (1728, 74),
        }
    }

    fn video(&self) -> Option<Video> {
        let (mut edge, mut kbps, mut fps) = match self.route {
            Route::Off => return None,
            Route::Lan => (1920, 10000, 60),
            Route::P2p => (1920, 4600, 30),
            Route::Turn => (1280, 1000, 20),
        };
        match self.mode {
            Mode::Smooth => {
                edge = edge.min(1280);
                kbps = kbps.min(2600);
                fps = fps.min(30);
            }
            Mode::Sharp => {
                kbps = (kbps * 6 / 5).min(12000);
            }
            Mode::Auto => {}
        }
        // Manual targets are independent. Never let them override the shared
        // relay budget, and keep adapting the bitrate even for fixed targets.
        if self.edge != 0 {
            edge = self.edge;
        }
        if self.fps != 0 {
            fps = self.fps;
        }
        if self.route == Route::Turn {
            edge = edge.min(1280);
            fps = fps.min(20);
        } else if self.edge != 0 || self.fps != 0 {
            let full_rate = match edge {
                1280 => 5500,
                1920 => 10000,
                2560 => 20000,
                _ => 32000,
            };
            kbps = full_rate * (30 + fps) / 90;
            if self.route == Route::P2p {
                kbps = kbps * 4 / 5;
            }
        }
        // Keep resolution stable during brief stalls. Changing it requires a new IDR.
        let factor = [100, 75, 50, 35][self.pressure as usize];
        Some(Video {
            force_key: false,
            edge: if self.edge == 0 && self.pressure >= 2 {
                edge.min(960)
            } else {
                edge
            },
            bps: kbps * 10 * factor,
            fps: if self.fps == 0 {
                (fps * factor / 100).max(8)
            } else {
                fps
            },
        })
    }

    // Reduce work before capture. Never discard an encoded delta frame.
    fn window(&self) -> usize {
        match self.route {
            Route::Off if self.reduced && self.mode != Mode::Sharp => 1,
            Route::Off => 2,
            _ if self.pressure >= 2 => 2,
            _ => 3,
        }
    }

    fn rendered(&mut self, elapsed: Duration) {
        // ACK includes transmission, browser decode and paint. Limit oscillation
        // by requiring sustained recovery before increasing the rate again.
        let limits = match self.route {
            Route::Lan => Some((60, 25)),
            Route::P2p => Some((140, 45)),
            Route::Turn => Some((210, 70)),
            Route::Off => None,
        };
        if let Some((limit, margin)) = limits {
            let ms = elapsed.as_millis() as u64;
            let floor = self.floor.observe(ms);
            // React to sustained queue growth even below the absolute limit.
            // Allow more jitter on mobile / relay links than on the LAN.
            let high = limit.min(floor + margin);
            // A stable longer path should still recover after a brief spike.
            let low = (limit - margin / 4).min(floor + margin / 2);
            self.healthy = if ms < low { self.healthy + 1 } else { 0 };
            self.slow = if ms > high { self.slow + 1 } else { 0 };
            if self.slow >= 3 {
                self.pressure = (self.pressure + 1).min(3);
                self.slow = 0;
            } else if self.healthy >= 45 {
                self.pressure = self.pressure.saturating_sub(1);
                self.healthy = 0;
            }
            return;
        }
        // Hysteresis keeps resolution changes (which need a full frame) infrequent.
        self.slow = if elapsed.as_millis() > 120 {
            self.slow.saturating_add(1)
        } else {
            0
        };
        self.fast = if elapsed.as_millis() < 55 {
            self.fast.saturating_add(1)
        } else {
            0
        };
        if self.slow >= 3 {
            self.reduced = true;
        }
        if self.fast >= 30 {
            self.reduced = false;
        }
    }
}

pub(super) async fn stream(ws: &mut Socket, workers: Workers) -> Result<(), String> {
    let Workers {
        input,
        mut input_error,
        request,
        frames,
    } = workers;
    let (sender, receiver) = ws.split();
    let (control, updates) = mpsc::channel(16);
    let interaction = Notify::new();
    // Keep polling incoming input even while a large outgoing frame is blocked on TCP.
    tokio::select! {
        _ = receive(receiver, input, control, &interaction) => Ok(()),
        result = transmit(sender, updates, request, frames, &interaction) => result,
        error = input_error.recv() => Err(error.unwrap_or_else(|| "输入服务已退出".into())),
    }
}

async fn receive(
    mut ws: SplitStream<&mut Socket>,
    input: mpsc::Sender<Input>,
    control: mpsc::Sender<Control>,
    interaction: &Notify,
) {
    while let Ok(Some(Ok(message))) = timeout(Duration::from_secs(15), ws.next()).await {
        match message {
            Message::Text(text) => match serde_json::from_str::<Event>(&text) {
                Ok(Event::Control(event)) => {
                    if control.try_send(event).is_err() {
                        break;
                    }
                }
                Ok(Event::Input(event)) => {
                    if input.try_send(event).is_err() {
                        break;
                    }
                    interaction.notify_one();
                }
                Err(_) => continue,
            },
            Message::Ping(_) | Message::Pong(_) => {}
            _ => break,
        }
    }
}

async fn transmit(
    mut ws: SplitSink<&mut Socket, Message>,
    mut control: mpsc::Receiver<Control>,
    request: mpsc::Sender<CaptureRequest>,
    mut frames: mpsc::Receiver<Frame>,
    interaction: &Notify,
) -> Result<(), String> {
    let mut pacing = Pacing::default();
    let mut stats = FrameStats::default();
    let mut keys = Keyframes::default();
    let mut capture_start = Instant::now();
    // Delta packets depend on their predecessor. Bound outstanding work BEFORE sampling
    // the screen, so a slow viewer receives fresh updates without dropping a prerequisite.
    let mut sent = VecDeque::<Instant>::with_capacity(3);
    let mut next = tokio::time::Instant::now();
    let mut capturing = false;
    let mut requested_video = false;
    let mut encoder_failed = false;
    let mut display = true;
    let mut discard = false;
    let mut idle = 0u8;
    loop {
        let message = tokio::select! {
            _ = interaction.notified(), if display => {
                // Wake an idle screen on input, without queuing more snapshots per mousemove.
                if idle >= 12 {
                    next = next.min(tokio::time::Instant::now() + Duration::from_millis(8));
                }
                idle = 0;
                continue;
            },
            cmd = control.recv() => match cmd {
                Some(Control::Ack) => {
                    if let Some(t) = sent.pop_front() {
                        let elapsed = t.elapsed();
                        stats.ack += elapsed;
                        stats.acks += 1;
                        pacing.rendered(elapsed);
                    }
                    continue;
                }
                Some(Control::Keyframe) => {
                    if display && pacing.route != Route::Off && !keys.pending {
                        keys.pending = true;
                        idle = 0;
                        next = tokio::time::Instant::now();
                    }
                    continue;
                }
                Some(Control::Display { enabled }) => {
                    if display != enabled {
                        display = enabled;
                        stats = FrameStats::default();
                        pacing.floor = AckFloor::default();
                        idle = 0;
                        if display {
                            next = tokio::time::Instant::now();
                        } else {
                            // The viewer can stop acknowledging immediately. Drain one
                            // in-flight sample even if display resumes before it returns.
                            sent.clear();
                            keys.pending = false;
                            discard = capturing;
                            request.send(CaptureRequest::Pause).await.map_err(|_| "屏幕采集已退出")?;
                        }
                    }
                    continue;
                }
                Some(Control::Video { route }) => {
                    if !encoder_failed && pacing.route != route {
                        if route == Route::Off { keys.pending = false; }
                        pacing = Pacing { route, mode: pacing.mode, edge: pacing.edge, fps: pacing.fps, ..Default::default() };
                        // Do not discard a pending JPEG delta. The decoder drains
                        // already sent H.264 packets on fallback.
                        next = tokio::time::Instant::now();
                    }
                    continue;
                }
                Some(Control::Quality { mode, edge, fps }) => {
                    pacing.quality(mode, edge, fps);
                    idle = 0;
                    continue;
                }
                Some(Control::Ping { id, stats: requested }) => {
                    if sent.front().is_some_and(|t| t.elapsed() > Duration::from_secs(10)) { break; }
                    if requested {
                        stats.report(id, &pacing, sent.len())
                    } else {
                        stats = FrameStats::default();
                        Message::text(format!(r#"{{"type":"pong","id":{id}}}"#))
                    }
                }
                None => break,
            },
            _ = sleep_until(next), if display && !capturing && sent.len() < pacing.window() => {
                let (edge, quality) = pacing.settings();
                let mut video = pacing.video();
                if let Some(profile) = video.as_mut() {
                    profile.force_key = keys.take(Instant::now());
                }
                requested_video = video.is_some();
                capture_start = Instant::now();
                request.send(CaptureRequest::Frame(edge, quality, video)).await.map_err(|_| "屏幕采集已退出")?;
                capturing = true;
                let interval = match video {
                    Some(_) if idle >= 12 => Duration::from_millis(120),
                    Some(profile) => Duration::from_secs_f64(1.0 / profile.fps as f64),
                    None => Duration::from_millis(if idle >= 12 { 75 } else { 33 }),
                };
                // Preserve sub-millisecond phase across timer ticks without
                // trying to catch up after a stalled decoder or slow capture.
                let now = tokio::time::Instant::now();
                next = if video.is_some() && next + interval > now { next + interval } else { now + interval };
                continue;
            },
            frame = frames.recv() => {
                capturing = false;
                let frame = frame.ok_or("屏幕采集已退出")??;
                if std::mem::take(&mut discard) {
                    continue;
                }
                let Some(packet) = frame else {
                    idle = idle.saturating_add(1);
                    continue;
                };
                stats.capture += capture_start.elapsed();
                stats.frames += 1;
                if requested_video && packet.get(4..6) != Some(&[0xff, 0xff]) {
                    // A failed hardware encoder returned a complete JPEG.
                    // Restore JPEG pacing and its smaller ACK window too.
                    encoder_failed = true;
                    if !matches!(timeout(Duration::from_secs(1), ws.send(Message::text(r#"{"type":"videoUnavailable"}"#))).await, Ok(Ok(()))) {
                        break;
                    }
                    pacing = Pacing { mode: pacing.mode, ..Default::default() };
                }
                idle = 0;
                sent.push_back(Instant::now());
                Message::Binary(packet.into())
            }
        };
        if !matches!(
            timeout(Duration::from_secs(5), ws.send(message)).await,
            Ok(Ok(()))
        ) {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keyframe_recovery_is_immediate_and_coalesces_repeated_requests() {
        assert!(matches!(
            serde_json::from_str::<Event>(r#"{"type":"keyframe"}"#).unwrap(),
            Event::Control(Control::Keyframe)
        ));
        let mut keys = Keyframes::default();
        let start = Instant::now();
        assert!(!keys.take(start));
        keys.pending = true;
        assert!(keys.take(start));
        keys.pending = true;
        assert!(!keys.take(start + Duration::from_millis(299)));
        assert!(keys.take(start + Duration::from_millis(300)));
        assert!(!keys.take(start + Duration::from_secs(1)));
    }

    #[test]
    fn rising_ack_delay_reduces_queue_before_absolute_timeout() {
        let mut p = Pacing {
            route: Route::P2p,
            ..Default::default()
        };
        let initial = p.video().unwrap();
        for ms in [32, 110, 35, 110, 110] {
            p.rendered(Duration::from_millis(ms));
        }
        assert_eq!(p.video().unwrap(), initial);
        p.rendered(Duration::from_millis(110));
        assert!(p.video().unwrap().bps < initial.bps);
        assert_eq!(p.window(), 3);
        for _ in 0..3 {
            p.rendered(Duration::from_millis(110));
        }
        assert_eq!(p.window(), 2);
        for _ in 0..90 {
            p.rendered(Duration::from_millis(36));
        }
        assert_eq!(p.video().unwrap(), initial);
        assert_eq!(p.window(), 3);
    }

    #[test]
    fn sustained_base_delay_does_not_count_as_queue_growth() {
        let mut p = Pacing {
            route: Route::P2p,
            ..Default::default()
        };
        for _ in 0..200 {
            p.rendered(Duration::from_millis(100));
        }
        assert_eq!(p.pressure, 0);
        for _ in 0..3 {
            p.rendered(Duration::from_millis(180));
        }
        assert_eq!(p.pressure, 1);
        for _ in 0..45 {
            p.rendered(Duration::from_millis(100));
        }
        assert_eq!(p.pressure, 0);
        let mut floor = AckFloor::default();
        floor.observe(10);
        for _ in 0..179 {
            assert_eq!(floor.observe(80), 10);
        }
        assert_eq!(floor.observe(80), 80);
    }

    #[test]
    fn video_is_opt_in_and_respects_route_budgets() {
        assert!(Pacing::default().video().is_none());
        for (name, ceiling, fps) in [
            ("lan", 12000000, 60),
            ("p2p", 5520000, 30),
            ("turn", 1200000, 20),
        ] {
            let msg = serde_json::json!({"type":"video", "route": name});
            let Event::Control(Control::Video { route }) = serde_json::from_value(msg).unwrap()
            else {
                panic!()
            };
            let mut p = Pacing {
                route,
                mode: Mode::Sharp,
                ..Default::default()
            };
            let initial = p.video().unwrap();
            assert_eq!((initial.bps, initial.fps), (ceiling, fps));
            for _ in 0..2 {
                p.rendered(Duration::from_millis(250));
            }
            assert_eq!(initial, p.video().unwrap());
            for _ in 0..100 {
                p.rendered(Duration::from_millis(250));
            }
            let low = p.video().unwrap();
            assert!(low.bps < initial.bps && low.fps < fps && low.edge < initial.edge);
            for _ in 0..44 {
                p.rendered(Duration::from_millis(15));
            }
            assert_eq!(low, p.video().unwrap());
            for _ in 0..91 {
                p.rendered(Duration::from_millis(15));
            }
            assert_eq!(initial, p.video().unwrap());
        }
    }

    #[test]
    fn manual_video_respects_route_limits_and_keeps_dynamic_bitrate() {
        let mut p = Pacing {
            route: Route::Lan,
            ..Default::default()
        };
        for edge in [1280, 1920, 2560, 4096] {
            for fps in [15, 30, 45, 60] {
                p.quality(Mode::Auto, edge, fps);
                let v = p.video().unwrap();
                assert_eq!((v.edge, v.fps), (edge, fps));
            }
        }
        p.quality(Mode::Auto, 2560, 60);
        let initial = p.video().unwrap();
        assert_eq!(initial.bps, 20_000_000);
        p.quality(Mode::Sharp, u32::MAX, 120);
        assert_eq!(p.video(), Some(initial));
        for _ in 0..9 {
            p.rendered(Duration::from_millis(350));
        }
        let limited = p.video().unwrap();
        assert_eq!((limited.edge, limited.fps), (2560, 60));
        assert!(limited.bps < initial.bps);
        p.route = Route::Turn;
        let relay = p.video().unwrap();
        assert!(relay.edge <= 1280 && relay.fps <= 20 && relay.bps <= 1200000);
        p.route = Route::P2p;
        p.pressure = 0;
        assert_eq!(p.video().unwrap().bps, 16000000);
        p.quality(Mode::Auto, 2560, 0);
        assert_eq!(p.video().unwrap().fps, 30);
        p.quality(Mode::Auto, 0, 45);
        assert_eq!(p.video().unwrap().edge, 1920);
        let legacy = serde_json::json!({"type":"quality","mode":"smooth"});
        assert!(matches!(
            serde_json::from_value::<Control>(legacy),
            Ok(Control::Quality {
                edge: 0,
                fps: 0,
                ..
            })
        ));
    }

    #[test]
    fn adapts_only_after_sustained_delays_and_honours_manual_quality() {
        let mut pacing = Pacing::default();
        let normal = pacing.settings();
        for _ in 0..2 {
            pacing.rendered(Duration::from_millis(180));
        }
        assert_eq!(pacing.settings(), normal);
        pacing.rendered(Duration::from_millis(180));
        assert!(pacing.settings().0 < normal.0);
        assert_eq!(pacing.window(), 1);
        pacing.mode = Mode::Sharp;
        assert!(pacing.settings().0 > normal.0);
        pacing.mode = Mode::Auto;
        for _ in 0..30 {
            pacing.rendered(Duration::from_millis(20));
        }
        assert_eq!(pacing.settings(), normal);
        assert_eq!(pacing.window(), 2);
    }
}
