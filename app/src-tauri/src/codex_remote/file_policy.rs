//! Shared file exclusion policy for the mobile and paired office endpoints.
use regex::Regex;
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;
use std::{path::Path, sync::LazyLock};
use unicode_normalization::UnicodeNormalization;
type Result<T> = std::result::Result<T, String>;
const GONE: &str = "文件不存在、已变化或未授权，请刷新列表";
const INDEX: &str = "暂时无法读取文件库，请检查目标电脑";
pub(in crate::codex_remote) fn fold(s: &str) -> String {
    s.nfkc().collect::<String>().to_lowercase()
}

// Both native sharing and Remote Office check excluded parent directories
// of files shared through an explicit folder grant.
pub(in crate::codex_remote) fn sensitive(s: &str) -> bool {
    excluded(s, false)
}

// Build output can only be served from a separate, allowed location.
#[cfg(target_os = "macos")]
pub(crate) fn needs_archive_copy(path: &str) -> bool {
    excluded(path, false) && !excluded(path, true)
}

fn excluded(s: &str, archived_source: bool) -> bool {
    static SKIPPED_DIRECTORY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?:^|/)(?:node_modules|target|__pycache__|caches|deriveddata|vendor|library)(?:/|$)",
        )
        .unwrap()
    });
    static FILTER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?x)
        [\x00-\x1f\x7f\\\u{202a}-\u{202e}\u{2066}-\u{2069}]
        |(?:^|[/._-])(?:env|ssh|aws|gnupg|kube|netrc|npmrc|pypirc|secrets?|credentials?|
          passwords?|passwd|tokens?|auth|keystore|keychains?|config|settings|appsettings|application|
          id_rsa|id_ed25519|id_ecdsa|id_dsa|private[_-]?key|api[_-]?key)(?:[/._-]|$)
        |密码|私钥|密钥|令牌|登录凭证|证书|验证码
        |(?:^|/)(?:\.|~\$)
        |\.(?:pem|p12|pfx|key|keychain-db|kdbx|jks|crt|cer|der|csr|gpg|asc|ovpn|conf|ini|env|toml|
          ya?ml|properties|plist|mobileprovision|config|part|download|crdownload|tmp|app|photoslibrary|
          sqlite(?:3)?(?:-wal|-shm)?|db)(?:/|$)").unwrap()
    });
    #[cfg(windows)]
    let path = fold(&s.replace('\\', "/"));
    #[cfg(not(windows))]
    let path = fold(s);
    // Only the archived copy is opened. Keep privacy checks on both names.
    path.is_empty()
        || FILTER.is_match(&path)
        || (!archived_source && SKIPPED_DIRECTORY.is_match(&path))
}

// None = excluded; Some(None) = absent from the index, visible by folder grant only.
pub(in crate::codex_remote) fn lookup(
    db: Option<&Connection>,
    path: &Path,
) -> Result<Option<Option<i64>>> {
    let Some(db) = db else { return Ok(Some(None)) };
    let text = path.to_str().ok_or(GONE)?;
    let row = db
        .prepare_cached("SELECT id,meta FROM files WHERE path=?1")
        .map_err(|_| INDEX)?
        .query_row([text], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })
        .optional()
        .map_err(|_| INDEX)?;
    let Some((id, data)) = row else {
        return Ok(Some(None));
    };
    let Ok(meta) = serde_json::from_str::<Value>(&data) else {
        return Ok(None);
    };
    if id < 1
        || meta["id"] != id
        || meta["path"] != text
        || meta["missing"] == true
        || meta["sensitive"] != false
        || meta["original"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && excluded(s, meta["archived"] == true))
    {
        return Ok(None);
    }
    Ok(Some(Some(id)))
}
