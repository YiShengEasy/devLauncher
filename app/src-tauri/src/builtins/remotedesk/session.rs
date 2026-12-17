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
type Frame = Result<Option<Vec<u8>>, String>;

pub(super) struct Workers {
    pub input: mpsc::Sender<Input>,
    pub input_error: mpsc::Receiver<String>,
    pub request: mpsc::Sender<(u32, u8)>,
    pub frames: mpsc::Receiver<Frame>,
}

impl Workers {
    pub(super) fn start(bounds: Bounds) -> Self {
        let (request, mut requests) = mpsc::channel(1);
        let (frames_tx, frames) = mpsc::channel(1);
        let (input, mut events) = mpsc::channel(64);
        let (errors, input_error) = mpsc::channel(1);
        // The native capture and input objects are thread-affine. Neither can block the socket.
        tokio::task::spawn_blocking(move || {
            let mut run = || -> Result<(), String> {
                let screen = primary_screen()?;
                let d = screen.display_info;
                if (d.x, d.y, d.width, d.height)
                    != (bounds.x, bounds.y, bounds.width, bounds.height)
                {
                    return Err("主显示器已更改，请停止并重新开启共享。".into());
                }
                let mut capture = Capture::new(screen);
                while let Some((edge, quality)) = requests.blocking_recv() {
                    if requests.is_closed() {
                        break;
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
    Ping { id: u32 },
    Quality { mode: Mode },
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Event {
    Control(Control),
    Input(Input),
}

#[derive(Default)]
struct Pacing {
    mode: Mode,
    slow: u8,
    fast: u8,
    reduced: bool,
}

impl Pacing {
    fn settings(&self) -> (u32, u8) {
        match self.mode {
            Mode::Sharp => (2240, 84),
            Mode::Smooth => (1152, 58),
            Mode::Auto if self.reduced => (1152, 62),
            Mode::Auto => (1728, 74),
        }
    }

    fn rendered(&mut self, elapsed: Duration) {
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
    request: mpsc::Sender<(u32, u8)>,
    mut frames: mpsc::Receiver<Frame>,
    interaction: &Notify,
) -> Result<(), String> {
    let mut pacing = Pacing::default();
    // Delta packets depend on their predecessor. Bound outstanding work BEFORE sampling
    // the screen, so a slow viewer receives fresh updates without dropping a prerequisite.
    let mut sent = VecDeque::<Instant>::with_capacity(2);
    let mut next = tokio::time::Instant::now();
    let mut capturing = false;
    let mut idle = 0u8;
    loop {
        let message = tokio::select! {
            _ = interaction.notified() => {
                // Wake an idle screen on input, without queuing more snapshots per mousemove.
                if idle >= 12 {
                    next = next.min(tokio::time::Instant::now() + Duration::from_millis(8));
                }
                idle = 0;
                continue;
            },
            cmd = control.recv() => match cmd {
                Some(Control::Ack) => {
                    if let Some(t) = sent.pop_front() { pacing.rendered(t.elapsed()); }
                    continue;
                }
                Some(Control::Quality { mode }) => {
                    pacing.mode = mode;
                    continue;
                }
                Some(Control::Ping { id }) => {
                    if sent.front().is_some_and(|t| t.elapsed() > Duration::from_secs(10)) { break; }
                    Message::text(format!(r#"{{"type":"pong","id":{id}}}"#))
                }
                None => break,
            },
            _ = sleep_until(next), if !capturing && sent.len() < 2 => {
                request.send(pacing.settings()).await.map_err(|_| "屏幕采集已退出")?;
                capturing = true;
                next = tokio::time::Instant::now() + Duration::from_millis(if idle >= 12 { 75 } else { 33 });
                continue;
            },
            frame = frames.recv() => {
                capturing = false;
                let Some(packet) = frame.ok_or("屏幕采集已退出")?? else {
                    idle = idle.saturating_add(1);
                    continue;
                };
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
    fn adapts_only_after_sustained_delays_and_honours_manual_quality() {
        let mut pacing = Pacing::default();
        let normal = pacing.settings();
        for _ in 0..2 {
            pacing.rendered(Duration::from_millis(180));
        }
        assert_eq!(pacing.settings(), normal);
        pacing.rendered(Duration::from_millis(180));
        assert!(pacing.settings().0 < normal.0);
        pacing.mode = Mode::Sharp;
        assert!(pacing.settings().0 > normal.0);
        pacing.mode = Mode::Auto;
        for _ in 0..30 {
            pacing.rendered(Duration::from_millis(20));
        }
        assert_eq!(pacing.settings(), normal);
    }
}
