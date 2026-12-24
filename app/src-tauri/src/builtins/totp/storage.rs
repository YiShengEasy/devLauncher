use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
use zeroize::{Zeroize, Zeroizing};

pub(crate) const FILE: &str = "totp_tokens.json";
const INVALID: &str = "令牌文件不完整或版本不兼容，已保留原文件";
const STALE: &str = "令牌已发生变化，请重新加载后再试";
const STORAGE: &str = "无法保存令牌，请检查存储目录权限";
const BASE32: &str = "请输入有效的 Base32 密钥";
type Result<T> = std::result::Result<T, String>;
type Seed = Zeroizing<Vec<u8>>;

#[derive(Serialize, Deserialize, Clone)]
struct Label {
    id: String,
    name: String,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Token {
    #[serde(flatten)]
    label: Label,
    secret: String,
}

impl Drop for Token {
    fn drop(&mut self) {
        self.secret.zeroize();
    }
}

struct Document {
    tokens: Vec<Token>,
    revision: String,
}

impl Document {
    fn snapshot(&self) -> Snapshot {
        Snapshot {
            revision: self.revision.clone(),
            tokens: self.tokens.iter().map(|t| t.label.clone()).collect(),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    tokens: Vec<Label>,
    revision: String,
}

#[derive(Serialize)]
pub struct Codes {
    step: u64,
    codes: HashMap<String, String>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Change {
    Add {
        name: String,
        secret: String,
    },
    Edit {
        id: String,
        name: String,
        secret: Option<String>,
    },
    Delete {
        id: String,
    },
}

#[derive(Deserialize)]
struct Record {
    #[serde(flatten)]
    label: Label,
    account: String,
}

fn indexed_records(bytes: &[u8]) -> Result<Vec<Record>> {
    #[derive(Deserialize)]
    struct Index {
        version: u8,
        tokens: Vec<Record>,
    }
    let index: Index = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    let mut ids = HashSet::new();
    if index.version != 1
        || index.tokens.iter().any(|r| {
            r.account.len() != 32
                || !r.account.bytes().all(|b| b.is_ascii_hexdigit())
                || r.label.id.is_empty()
                || !ids.insert(&r.label.id)
        })
    {
        return Err(INVALID.into());
    }
    Ok(index.tokens)
}

fn keychain_seed(account: &str) -> Result<Seed> {
    keyring::Entry::new("com.yisheng.devlauncher.totp", account)
        .and_then(|entry| entry.get_secret())
        .map(Zeroizing::new)
        .map_err(|_| "无法读取旧版令牌，请在原设备上检查访问权限".into())
}

// Compatibility for the short-lived indexed format. Never write to the keychain.
// Resolve the entire list before allowing edits or including it in a snapshot.
fn indexed_tokens(bytes: &[u8], get: impl Fn(&str) -> Result<Seed>) -> Result<Vec<Token>> {
    indexed_records(bytes)?
        .into_iter()
        .map(|record| {
            let seed = get(&record.account)?;
            if seed.is_empty() {
                return Err(INVALID.into());
            }
            Ok(Token {
                label: record.label,
                secret: data_encoding::BASE32_NOPAD.encode(&seed),
            })
        })
        .collect()
}

fn validate(tokens: &[Token]) -> Result<()> {
    let mut ids = HashSet::new();
    if tokens
        .iter()
        .any(|t| t.label.id.is_empty() || !ids.insert(&t.label.id) || t.secret.trim().is_empty())
    {
        return Err(INVALID.into());
    }
    Ok(())
}

fn read_bytes(path: &Path) -> Result<Option<Zeroizing<Vec<u8>>>> {
    crate::config::recover_if_pending(&path.with_file_name("keyboard.yaml"))?;
    match fs::read(path) {
        Ok(bytes) => Ok(Some(Zeroizing::new(bytes))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("无法读取令牌文件".into()),
    }
}

fn revision(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn indexed(bytes: &[u8]) -> bool {
    bytes.iter().find(|c| !c.is_ascii_whitespace()) == Some(&b'{')
}

// Hover must never prompt for access to the legacy keychain or deserialize
// secrets. Use the same bytes for labels and the revision check.
pub(super) fn island_snapshot(path: &Path) -> Result<Snapshot> {
    let Some(bytes) = read_bytes(path)? else {
        return Ok(Snapshot {
            tokens: vec![],
            revision: String::new(),
        });
    };
    let tokens: Vec<Label> = if indexed(&bytes) {
        indexed_records(&bytes)?
            .into_iter()
            .map(|r| r.label)
            .collect()
    } else {
        let labels: Vec<Label> = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        let mut ids = HashSet::new();
        if labels.iter().any(|t| t.id.is_empty() || !ids.insert(&t.id)) {
            return Err(INVALID.into());
        }
        labels
    };
    Ok(Snapshot {
        tokens,
        revision: revision(&bytes),
    })
}

fn read(path: &Path) -> Result<Option<Document>> {
    let Some(bytes) = read_bytes(path)? else {
        return Ok(None);
    };
    let revision = revision(&bytes);
    let tokens = if indexed(&bytes) {
        indexed_tokens(&bytes, keychain_seed)?
    } else {
        serde_json::from_slice(&bytes).map_err(|_| INVALID)?
    };
    validate(&tokens)?;
    Ok(Some(Document { tokens, revision }))
}

fn current(path: &Path) -> Result<Document> {
    Ok(read(path)?.unwrap_or_else(|| Document {
        tokens: vec![],
        revision: String::new(),
    }))
}

pub(super) fn load(path: &Path) -> Result<Snapshot> {
    Ok(current(path)?.snapshot())
}

// Missing on a fresh device means "leave remote tokens alone". Only an
// explicitly saved empty array means the user deleted the last token.
pub(crate) fn for_upload(path: &Path) -> Result<Option<Vec<Token>>> {
    Ok(read(path)?.map(|doc| doc.tokens))
}

pub(crate) fn write_tokens(path: &Path, tokens: &[Token]) -> Result<()> {
    validate(tokens)?;
    let bytes = Zeroizing::new(serde_json::to_vec_pretty(tokens).map_err(|_| STORAGE)?);
    crate::config::atomic_write(path, &bytes).map_err(|_| STORAGE.into())
}

fn decode(secret: &str) -> Result<Seed> {
    let mut cleaned = Zeroizing::new(secret.split_whitespace().collect::<String>());
    cleaned.make_ascii_uppercase();
    let raw = cleaned.trim_end_matches('=');
    if raw.len() < 8 {
        return Err(BASE32.into());
    }
    data_encoding::BASE32_NOPAD
        .decode(raw.as_bytes())
        .map(Zeroizing::new)
        .map_err(|_| BASE32.into())
}

// The previous web decoder accepted incomplete final groups and discarded
// partial bytes. Preserve the exact old byte sequence for existing files.
fn legacy_seed(secret: &str) -> Result<Seed> {
    let mut bits: u16 = 0;
    let mut count = 0;
    let mut seed = Zeroizing::new(Vec::new());
    for byte in secret.bytes().map(|b| b.to_ascii_uppercase()) {
        let digit = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'2'..=b'7' => byte - b'2' + 26,
            b'=' | b' ' | b'\t' | b'\r' | b'\n' => continue,
            _ => return Err(BASE32.into()),
        };
        bits = bits << 5 | digit as u16;
        count += 5;
        if count >= 8 {
            count -= 8;
            seed.push((bits >> count) as u8);
        }
    }
    if seed.is_empty() {
        return Err(BASE32.into());
    }
    Ok(seed)
}

fn code(seed: &[u8], step: u64) -> String {
    let mut mac = Hmac::<Sha1>::new_from_slice(seed).expect("HMAC accepts arbitrary key lengths");
    mac.update(&step.to_be_bytes());
    let hash = mac.finalize().into_bytes();
    let offset = (hash[19] & 15) as usize;
    let number = u32::from_be_bytes(hash[offset..offset + 4].try_into().unwrap()) & 0x7fff_ffff;
    format!("{:06}", number % 1_000_000)
}

fn current_step() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "请检查系统时间")?
        .as_secs()
        / 30)
}

fn indexed_seed(bytes: &[u8], id: &str, get: impl FnOnce(&str) -> Result<Seed>) -> Result<Seed> {
    let record = indexed_records(bytes)?
        .into_iter()
        .find(|r| r.label.id == id)
        .ok_or(STALE)?;
    let seed = get(&record.account)?;
    if seed.is_empty() {
        return Err(INVALID.into());
    }
    Ok(seed)
}

#[test]
fn island_only_requests_the_selected_keychain_record() {
    let input = br#"{"version":1,"tokens":[
        {"id":"a","name":"A","account":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
        {"id":"b","name":"B","account":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}
    ]}"#;
    let seed = indexed_seed(input, "b", |account| {
        assert_eq!(account, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
        Ok(Zeroizing::new(vec![1]))
    })
    .unwrap();
    assert_eq!(&**seed, &[1]);
    assert!(indexed_seed(input, "unknown", |_| panic!("unexpected lookup")).is_err());
}

pub(super) fn selected_seed(path: &Path, id: &str, expected: &str) -> Result<Seed> {
    let bytes = read_bytes(path)?.ok_or(STALE)?;
    if revision(&bytes) != expected {
        return Err(STALE.into());
    }
    if indexed(&bytes) {
        return indexed_seed(&bytes, id, keychain_seed);
    }
    let tokens: Vec<Token> = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    validate(&tokens)?;
    let token = tokens.iter().find(|t| t.label.id == id).ok_or(STALE)?;
    legacy_seed(&token.secret)
}

pub(super) fn current_code(seed: &[u8]) -> Result<(u64, String)> {
    let step = current_step()?;
    Ok((step, code(seed, step)))
}

pub(super) fn codes(path: &Path) -> Result<Codes> {
    let doc = current(path)?;
    let step = current_step()?;
    let mut codes = HashMap::new();
    for token in &doc.tokens {
        if let Ok(seed) = legacy_seed(&token.secret) {
            codes.insert(token.label.id.clone(), code(&seed, step));
        }
    }
    Ok(Codes { step, codes })
}

fn name(value: String) -> Result<String> {
    if value.trim().is_empty() {
        return Err("请输入令牌名称".into());
    }
    Ok(value.trim().to_owned())
}

pub(super) fn change(path: &Path, revision: &str, change: Change) -> Result<Snapshot> {
    // Restore and edits share one writer lock. The revision catches e.g. a
    // restore performed while the user had an edit form open.
    let _lock = crate::config::lock_config(&path.with_file_name("keyboard.yaml"))?;
    let mut doc = current(path)?;
    if doc.revision != revision {
        return Err(STALE.into());
    }
    match change {
        Change::Add {
            name: label,
            secret,
        } => {
            decode(&secret)?;
            doc.tokens.push(Token {
                label: Label {
                    id: crate::types::generate_id(),
                    name: name(label)?,
                },
                secret,
            });
        }
        Change::Edit {
            id,
            name: label,
            secret,
        } => {
            let token = doc
                .tokens
                .iter_mut()
                .find(|t| t.label.id == id)
                .ok_or(STALE)?;
            token.label.name = name(label)?;
            if let Some(secret) = secret {
                decode(&secret)?;
                token.secret.zeroize();
                token.secret = secret;
            }
        }
        Change::Delete { id } => {
            let index = doc
                .tokens
                .iter()
                .position(|t| t.label.id == id)
                .ok_or(STALE)?;
            doc.tokens.remove(index);
        }
    }
    write_tokens(path, &doc.tokens)?;
    load(path)
}

#[cfg(test)]
mod tests;
