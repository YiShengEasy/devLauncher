//! Supervise only the optional, explicitly managed frpc. A running client
//! does not imply the public endpoint is reachable.
use super::{err, executable, file, now, Options, Result};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    thread,
    time::{Duration, Instant},
};
use tokio::{
    process::{Child, Command},
    sync::{oneshot, watch},
};

pub(super) struct Tunnel {
    cancel: Option<oneshot::Sender<()>>,
    worker: Option<thread::JoinHandle<()>>,
    status: watch::Receiver<Value>,
}
fn delay(attempt: u32) -> Duration {
    Duration::from_secs((1u64 << attempt.saturating_sub(1).min(6)).min(60))
}
impl Tunnel {
    pub fn status(&self) -> Value {
        self.status.borrow().clone()
    }

    pub fn start(options: &Options) -> Result<Self> {
        let bin = if options.frpc.is_empty() {
            executable("frpc")?
        } else {
            PathBuf::from(file(&options.frpc, "frpc")?)
        };
        let config = Path::new(file(&options.frpc_config, "frpc 配置")?);
        let mut command = Command::new(bin);
        command
            .arg("-c")
            .arg(config)
            .current_dir(config.parent().ok_or("无效配置路径")?)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_io()
            .enable_time()
            .build()
            .map_err(err)?;
        let child = {
            let _enter = runtime.enter();
            command.spawn().map_err(err)?
        };
        let (cancel, stop) = oneshot::channel();
        let (publish, status) = watch::channel(json!({"state":"running","attempt":0}));
        let worker = thread::Builder::new()
            .name("phone-frpc".into())
            .spawn(move || runtime.block_on(supervise(command, child, stop, publish)))
            .map_err(err)?;
        Ok(Self {
            cancel: Some(cancel),
            worker: Some(worker),
            status,
        })
    }
}
async fn supervise(
    mut command: Command,
    mut child: Child,
    mut stop: oneshot::Receiver<()>,
    publish: watch::Sender<Value>,
) {
    let mut attempt = 0u32;
    loop {
        let started = Instant::now();
        tokio::select! {
            biased;
            _=&mut stop=>{let _=child.kill().await;return;}
            exit=child.wait()=>{if exit.is_err(){let _=child.kill().await;}}
        }
        if started.elapsed() >= Duration::from_secs(60) {
            attempt = 0;
        }
        loop {
            attempt = attempt.saturating_add(1);
            let pause = delay(attempt);
            publish.send_replace(json!({"state":"retrying","attempt":attempt,"nextRetryAt":now()+pause.as_millis() as u64}));
            tokio::select! {
                biased;
                _=&mut stop=>return,
                _=tokio::time::sleep(pause)=>{}
            }
            if let Ok(next) = command.spawn() {
                child = next;
                publish.send_replace(json!({"state":"running","attempt":attempt}));
                break;
            }
        }
    }
}
impl Drop for Tunnel {
    fn drop(&mut self) {
        if let Some(stop) = self.cancel.take() {
            let _ = stop.send(());
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn capped_backoff() {
        assert_eq!(
            [1, 2, 3, 6, 7, u32::MAX].map(|n| delay(n).as_secs()),
            [1, 2, 4, 32, 60, 60]
        );
    }
}
