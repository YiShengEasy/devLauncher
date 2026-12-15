use super::*;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

fn fold(s: &str) -> String {
    s.nfkc().collect::<String>().to_lowercase()
}
pub fn lookup(f: &File) -> String {
    fold(
        &[
            f.name.as_str(),
            &f.project,
            &f.related_projects.join(" "),
            &f.source,
            &f.kind,
            &f.tags.join(" "),
            &f.note,
            &f.summary,
            &f.version,
        ]
        .join(" "),
    )
}
fn group(f: &File) -> String {
    static SUFFIX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:[\s_.-]*(?:\(\d+\)|v\d+(?:\.\d+)*|副本\d*|最终版\d*|修订版\d*|修改版\d*|草稿\d*|final\d*|copy\s*\d*))+$").unwrap()
    });
    let path = Path::new(&f.name);
    let name = fold(&path.file_stem().unwrap_or_default().to_string_lossy());
    let base = SUFFIX.replace(&name, "");
    if base.trim().is_empty() {
        return String::new();
    }
    format!(
        "{}{}.{}",
        if f.project.is_empty() {
            String::new()
        } else {
            format!("{} · ", f.project)
        },
        base,
        path.extension()
            .unwrap_or_default()
            .to_string_lossy()
            .to_lowercase()
    )
}
fn hits(db: &Connection, term: &str) -> Res<HashSet<i64>> {
    // FTS5 trigrams support substrings without requiring word boundaries. Short
    // CJK words cannot form a trigram, so search the local text directly.
    let (sql, value) = if term.chars().count() >= 3 {
        (
            "SELECT rowid FROM contents WHERE contents MATCH ?",
            format!("\"{}\"", term.replace('"', "\"\"")),
        )
    } else {
        (
            "SELECT rowid FROM contents WHERE instr(body,?)>0",
            term.into(),
        )
    };
    let mut stmt = db.prepare(sql)?;
    let matches = stmt
        .query_map([value], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    Ok(matches)
}

enum Scope {
    Library,
    Launcher,
    RecentlyUsed,
}

pub fn find(db: &Connection, input: &str, quick: bool) -> Res<Vec<File>> {
    lookup_files(
        db,
        input,
        if quick {
            Scope::Launcher
        } else {
            Scope::Library
        },
    )
}

pub fn recent(db: &Connection, input: &str) -> Res<Vec<File>> {
    lookup_files(db, input, Scope::RecentlyUsed)
}

fn lookup_files(db: &Connection, input: &str, scope: Scope) -> Res<Vec<File>> {
    let quick = !matches!(scope, Scope::Library);
    let recent = matches!(scope, Scope::RecentlyUsed);
    if input.len() > 2048 || input.contains('\0') {
        return Err("搜索条件过长或无效".into());
    }
    let mut query = query::parse(input);
    if recent {
        query.prefer_usage_time();
    }
    if query.terms.len() > 32 {
        return Err("请减少搜索词".into());
    }
    let terms: Vec<_> = query.terms.iter().map(|t| fold(t)).collect();
    let tx = db.unchecked_transaction()?;
    let full = terms
        .iter()
        .map(|t| hits(&tx, t))
        .collect::<Res<Vec<_>>>()?;
    let mut counts = HashMap::new();
    let mut files = vec![];
    // The launcher only needs 18 rows. Narrow the candidates inside SQLite
    // before deserializing metadata, and skip version and duplicate grouping.
    let mut sql=String::from("SELECT meta, labels,
        CASE WHEN ?1 THEN 0 ELSE hash!='' AND EXISTS(SELECT 1 FROM files d WHERE d.hash=f.hash AND d.id!=f.id) END,
        lookup FROM files f WHERE 1");
    let mut values = vec![rusqlite::types::Value::from(quick)];
    if quick {
        for (term, ids) in terms.iter().zip(&full) {
            sql.push_str(" AND (instr(lookup,?)>0 OR instr(lower(labels),?)>0 OR id IN (SELECT value FROM json_each(?)))");
            values.push(term.clone().into());
            values.push(term.clone().into());
            values.push(serde_json::to_string(ids)?.into());
        }
    }
    if recent {
        // Rank before applying the launcher limit. An old document opened today
        // must not be lost behind newer documents that were never used.
        sql.push_str(" AND json_extract(meta, '$.used')>0 ORDER BY json_extract(meta, '$.used') DESC, id DESC");
    } else {
        sql.push_str(" ORDER BY id DESC");
    }
    let mut stmt = tx.prepare(&sql)?;
    let mut rows = stmt.query(rusqlite::params_from_iter(values))?;
    'files: while let Some(r) = rows.next()? {
        let mut f: File = serde_json::from_str(r.get_ref(0)?.as_str()?)?;
        if quick && (f.missing || f.sensitive) {
            continue;
        }
        f.duplicate = r.get::<_, bool>(2)? && !f.missing;
        let labels: Vec<String> = serde_json::from_str(r.get_ref(1)?.as_str()?)?;
        for tag in labels {
            if !f.tags.contains(&tag) {
                f.tags.push(tag);
            }
        }
        let key = if quick {
            String::new()
        } else if f.version.is_empty() {
            group(&f)
        } else {
            f.version.clone()
        };
        if !quick {
            *counts.entry(key.clone()).or_insert(0) += 1;
        }
        if !query.matches(&f) {
            continue;
        }
        if !terms.is_empty() {
            let name = fold(&f.name);
            let meta = r.get_ref(3)?.as_str()?;
            let labels = fold(&f.tags.join(" "));
            for (term, set) in terms.iter().zip(&full) {
                f.score += if name == *term {
                    10.
                } else if name.contains(term) {
                    5.
                } else if meta.contains(term) || labels.contains(term) {
                    3.
                } else if set.contains(&f.id) {
                    1.
                } else {
                    continue 'files;
                };
            }
        }
        files.push((f, key));
        if recent && files.len() == 18 {
            break;
        }
    }
    let mut files: Vec<_> = files
        .into_iter()
        .map(|(mut f, key)| {
            if !quick && f.version.is_empty() && counts[&key] > 1 {
                f.version = key;
            }
            f
        })
        .collect();
    if recent {
        return Ok(files);
    }
    files.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| b.created.cmp(&a.created))
    });
    if quick {
        files.truncate(18);
    }
    Ok(files)
}
