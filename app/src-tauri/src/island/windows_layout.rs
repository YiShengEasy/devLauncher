use super::HoverZone;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Frame {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl Frame {
    pub fn centered(self, size: (f64, f64), scale: f64) -> Self {
        let width = ((size.0 * scale).round() as i32).min(self.width);
        Self {
            x: self.x + (self.width - width) / 2,
            y: self.y,
            width,
            height: ((size.1 * scale).round() as i32).min(self.height),
        }
    }

    // Only the middle of the top edge is hot. Keep the corners available to
    // maximized windows, including their close button.
    pub fn hover(self, x: i32, y: i32, scale: f64) -> HoverZone {
        let (x, y) = (x - self.x, y - self.y);
        if !(0..self.width).contains(&x) || !(0..self.height).contains(&y) {
            return HoverZone::Outside;
        }
        if f64::from(y) < 2. * scale && f64::from((x - self.width / 2).abs()) < 48. * scale {
            HoverZone::Edge
        } else {
            HoverZone::Panel
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::island::{panel_size, COMPACT};

    #[test]
    fn anchors_to_work_area_and_rounds_once_at_fractional_dpi() {
        let work = Frame {
            x: -1920,
            y: 60,
            width: 1920,
            height: 1020,
        };
        let compact = work.centered(COMPACT, 1.25);
        assert_eq!(
            compact,
            Frame {
                x: -1030,
                y: 60,
                width: 140,
                height: 35
            }
        );
        for height in [116, 168, 220, 272, 303, 334] {
            let dock = work.centered(panel_size(true, Some(height)), 1.25);
            assert_eq!((dock.x, dock.y, dock.width), (-1360, 60, 800));
            assert_eq!((f64::from(dock.height) / 1.25).round() as u16, height);
        }
        assert_eq!(work.centered((640., 334.), 4.), work);
    }

    #[test]
    fn top_edge_is_local_to_the_capsule_and_avoids_the_taskbar() {
        let work = Frame {
            x: 0,
            y: 48,
            width: 1920,
            height: 1032,
        };
        for size in [COMPACT, panel_size(true, None)] {
            let panel = work.centered(size, 1.5);
            assert_eq!(panel.hover(960, 47, 1.5), HoverZone::Outside);
            assert_eq!(panel.hover(960, 48, 1.5), HoverZone::Edge);
            assert_eq!(panel.hover(960, 51, 1.5), HoverZone::Panel);
            assert_eq!(panel.hover(1919, 48, 1.5), HoverZone::Outside);
            assert_eq!(panel.hover(960, 48 + panel.height, 1.5), HoverZone::Outside);
        }
    }
}
