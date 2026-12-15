use super::*;

pub fn record_test_pattern() {
    use objc2_foundation::{NSPoint, NSRect, NSSize};
    use std::io::{BufRead, BufReader};
    use std::process::{Child, Command, Stdio};
    struct Pattern(Child);
    impl Drop for Pattern {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    assert!(
        unsafe { CGPreflightScreenCaptureAccess() },
        "screen capture permission unavailable"
    );
    let targets = displays().unwrap();
    let target = targets
        .iter()
        .find(|d| !d.primary)
        .or(targets.first())
        .unwrap();
    let display = selected(&target.id).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("pattern.mov");
    let pattern = tmp.path().join("pattern.swift");
    fs::write(
        &pattern,
        include_str!("../../../../../../scripts/recording-test-pattern.swift"),
    )
    .unwrap();
    let mut window = Pattern(
        Command::new("/usr/bin/swift")
            .arg(pattern)
            .arg(display.id.to_string())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut ready = String::new();
    BufReader::new(window.0.stdout.take().unwrap())
        .read_line(&mut ready)
        .unwrap();
    assert_eq!(ready.trim(), "READY");
    let bounds = display.bounds().size;
    assert!(window.0.try_wait().unwrap().is_none());
    crate::builtins::screenshot::check_test_pattern(display);
    let rect = NSRect::new(
        NSPoint::new(
            (bounds.width / 2.).floor() - 80.,
            (bounds.height / 2.).floor() - 60.,
        ),
        NSSize::new(160., 120.),
    );
    autoreleasepool(|_| {
        let (delegate, events) = delegate();
        let url = file_url(&file).unwrap();
        let capture = Capture::with_input(selected(&target.id).unwrap(), |input| unsafe {
            let _: () = msg_send![input, setCropRect: rect];
            let actual: NSRect = msg_send![input, cropRect];
            assert_eq!(actual, rect);
            let _: () = msg_send![input, setCapturesCursor: false];
        })
        .unwrap();
        assert!(window.0.try_wait().unwrap().is_none());
        capture.write(&url, &delegate);
        let start = events.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(matches!(start, Event::Started), "{start:?}");
        std::thread::sleep(Duration::from_millis(1100));
        capture.stop();
        let end = events.recv_timeout(Duration::from_secs(6)).unwrap();
        assert!(matches!(end, Event::Finished(None)), "{end:?}");
        drop(capture);
        verify_movie(&file).unwrap();
    });
    drop(window);
    let decoded = Command::new("ffmpeg")
        .args(["-nostdin", "-loglevel", "error", "-i"])
        .arg(file)
        .args([
            "-vf",
            "scale=1:1",
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "-",
        ])
        .output()
        .unwrap();
    assert!(decoded.status.success());
    let pixels: Vec<_> = decoded.stdout.chunks_exact(3).collect();
    assert!(
        pixels.iter().any(|p| p[2] > 160 && p[1] < 80 && p[0] < 80),
        "missing blue frame"
    );
    assert!(
        pixels.iter().any(|p| p[2] > 160 && p[1] > 160 && p[0] < 80),
        "missing cyan frame"
    );
    println!(
        "Decoded {} frames of the test pattern, secondary display = {}",
        pixels.len(),
        !target.primary
    );
}
