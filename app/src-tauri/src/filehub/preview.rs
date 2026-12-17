use super::*;
use base64::Engine;
use std::io::{Cursor, Read};

#[derive(Default, Serialize)]
pub struct Preview {
    pub image: String,
    pub text: String,
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Size {
    Grid,
    Detail,
}

const MAX_IMAGE: u64 = 20 * 1024 * 1024;

fn thumbnail(file: fs::File, size: Size) -> Res<String> {
    let (width, height) = match size {
        Size::Grid => (240, 160),
        Size::Detail => (720, 480),
    };
    let mut bytes = Vec::new();
    file.take(MAX_IMAGE + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_IMAGE {
        return Err("图片过大".into());
    }
    let mut reader = image::ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(96 * 1024 * 1024);
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    reader.limits(limits);
    let mut image = reader.decode()?;
    if image.width() > width || image.height() > height {
        image = image.thumbnail(width, height);
    }
    let mut png = Cursor::new(vec![]);
    image.write_to(&mut png, image::ImageFormat::Png)?;
    Ok(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(png.into_inner())
    ))
}

pub(super) fn load(h: &Hub, db: &Connection, id: i64, size: Size) -> Res<Preview> {
    let f = store::get(db, id)?;
    let is_image = f.kind == "图片";
    if f.sensitive || f.missing || (!is_image && (size == Size::Grid || !f.indexed)) {
        return Ok(Preview::default());
    }
    let (stamp, done): (String, bool) =
        db.query_row("SELECT stamp,done FROM files WHERE id=?", [id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    if !done && (!is_image || h.settings(db)?.ocr) {
        return Ok(Preview::default());
    }
    let Ok(path) = store::checked(&f) else {
        return Ok(Preview::default());
    };
    let Ok(file) = store::open_local(&path) else {
        return Ok(Preview::default());
    };
    let meta = file.metadata()?;
    if store::stamp(&meta)? != stamp {
        return Ok(Preview::default());
    }
    let image = if is_image && meta.len() <= MAX_IMAGE {
        thumbnail(file, size).unwrap_or_default()
    } else {
        String::new()
    };

    // Read consent and the original-case excerpt together after decoding. No OCR
    // runs during selection, and the indexer may have flagged the file meanwhile.
    let tx = db.unchecked_transaction()?;
    let current = store::get(&tx, id)?;
    let settings = h.settings(&tx)?;
    let (saved_stamp, done, text): (String, bool, String) = tx.query_row(
        "SELECT stamp,done,excerpt FROM files WHERE id=?",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let actual_stamp = store::checked(&current).and_then(|p| store::stamp(&fs::metadata(p)?));
    if current.sensitive
        || current.missing
        || current.path != f.path
        || (is_image && settings.ocr && !done)
        || saved_stamp != stamp
        || !actual_stamp.is_ok_and(|s| s == stamp)
    {
        return Ok(Preview::default());
    }
    let show_text = size == Size::Detail
        && settings.content
        && current.indexed
        && done
        && (!is_image || settings.ocr);
    Ok(Preview {
        image,
        text: if show_text { text } else { String::new() },
    })
}
