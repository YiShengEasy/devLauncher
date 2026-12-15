//! cargo run --offline --features capture-smoke --example capture_smoke
//! The macOS capture stack calls the main thread synchronously while stopping.
//! Keep its run loop alive while the worker records only the central test patch.
#[cfg(target_os = "macos")]
fn main() {
    use core_foundation::runloop::{kCFRunLoopDefaultMode, CFRunLoop};
    use std::time::{Duration, Instant};
    let worker = std::thread::spawn(app_lib::builtins::screenrecord::record_test_pattern);
    let deadline = Instant::now() + Duration::from_secs(35);
    while !worker.is_finished() {
        assert!(Instant::now() < deadline, "capture test timed out");
        CFRunLoop::run_in_mode(
            unsafe { kCFRunLoopDefaultMode },
            Duration::from_millis(25),
            true,
        );
    }
    worker.join().unwrap();
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("This test requires macOS.");
}
