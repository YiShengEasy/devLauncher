//! Keep device grants and directory secrets scoped to a validated server profile.
use super::server;
use data_encoding::HEXLOWER;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
};
use zeroize::Zeroizing;

#[cfg(target_os = "macos")]
use {
    ring::aead,
    std::sync::{Arc, Mutex},
};

const DEVICE_LIMIT: usize = 4 * 1024 * 1024;
const CONNECT_LIMIT: usize = 1024 * 1024;
const BAD_FILE: &str = "设备授权目录或文件权限不安全";
const BAD_DATA: &str = "无法确认原有设备授权存储，请检查本机配置";
const BAD_GROUP: &str = "无法读取或保存设备组，请检查当前用户的系统凭据";

#[derive(Clone)]
pub(crate) struct OfficeStore {
    dir: PathBuf,
    origin: String,
    account: String,
    #[cfg(target_os = "macos")]
    key: Arc<Mutex<Option<aead::LessSafeKey>>>,
}

fn private(path: &Path, directory: bool) -> Result<Option<File>, String> {
    let info = match fs::symlink_metadata(path) {
        Ok(st) => st,
        Err(e) if !directory && e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(BAD_FILE.into()),
    };
    if !(if directory {
        info.is_dir()
    } else {
        info.is_file()
    }) {
        return Err(BAD_FILE.into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(BAD_FILE.into());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if directory && (info.mode() & 0o777 != 0o700 || info.uid() != unsafe { libc::getuid() }) {
            return Err(BAD_FILE.into());
        }
    }
    if directory {
        return Ok(None);
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).map_err(|_| BAD_FILE)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let st = file.metadata().map_err(|_| BAD_FILE)?;
        if !st.is_file()
            || st.nlink() != 1
            || st.uid() != unsafe { libc::getuid() }
            || st.mode() & 0o077 != 0
            || (path.ends_with("devices.json") && st.mode() & 0o777 != 0o600)
        {
            return Err(BAD_FILE.into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::*;
        let mut st = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: file owns this handle throughout the call, st is writable.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut st) } == 0
            || st.nNumberOfLinks != 1
            || st.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
        {
            return Err(BAD_FILE.into());
        }
    }
    Ok(Some(file))
}

fn read(path: &Path, limit: usize) -> Result<Option<Vec<u8>>, String> {
    private(path.parent().ok_or(BAD_FILE)?, true)?;
    let Some(file) = private(path, false)? else {
        return Ok(None);
    };
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| BAD_FILE)?;
    if bytes.len() > limit {
        return Err(BAD_DATA.into());
    }
    Ok(Some(bytes))
}

fn replace(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = path.parent().ok_or(BAD_FILE)?;
    private(dir, true)?;
    private(path, false)?;
    let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(|_| BAD_FILE)?;
    temp.write_all(bytes).map_err(|_| BAD_FILE)?;
    temp.as_file().sync_all().map_err(|_| BAD_FILE)?;
    temp.persist(path).map_err(|_| BAD_FILE)?;
    Ok(())
}

pub(super) fn uuid() -> String {
    let mut bytes = rand::random::<[u8; 16]>();
    bytes[6] = bytes[6] & 15 | 64;
    bytes[8] = bytes[8] & 63 | 128;
    let s = HEXLOWER.encode(&bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &s[..8],
        &s[8..12],
        &s[12..16],
        &s[16..20],
        &s[20..]
    )
}

pub(super) fn valid_grant(device: &Value, files: &Value) -> bool {
    device["guest"] != true
        && (device["desktopOnly"] != true
            || device["groupFiles"] == true && device["groupBinding"].is_string())
        && device["projects"].as_array().is_some_and(Vec::is_empty)
        && files["library"].is_boolean()
        && files["upload"].is_boolean()
        && !(device["readOnly"] == true && files["upload"] == true)
        && files["folders"].as_array().is_some_and(|paths| {
            paths.len() <= 8
                && paths.iter().all(|p| {
                    p.as_str().is_some_and(|s| {
                        let path = Path::new(s);
                        path.is_absolute()
                            && path.parent().is_some()
                            && Some(path) != std::env::home_dir().as_deref()
                            && s.encode_utf16().count() <= 4096
                            && !s.chars().any(|c| c < ' ')
                            && !s.contains("//")
                            && !s.split('/').any(|part| {
                                part.starts_with('.') || part.eq_ignore_ascii_case("Library")
                            })
                    })
                })
        })
}

fn snapshot(data: &Value, origin: &str, loading: bool) -> Result<Value, String> {
    static ID: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
            .unwrap()
    });
    static BINDING: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$").unwrap());
    if data["version"] != 1 || data["origin"] != origin || !data["devices"].is_array() {
        return Err(BAD_DATA.into());
    }
    let mut result = json!({"version":1,"origin":origin,"devices":[],"guests":[]});
    let mut ids = HashSet::new();
    let mut hashes = HashSet::new();
    let now = chrono::Utc::now().timestamp_millis();
    for key in ["devices", "guests"] {
        let guest = key == "guests";
        for row in data[key].as_array().into_iter().flatten() {
            let hash = row["hash"].as_str().unwrap_or_default();
            let id = row["id"].as_str().unwrap_or_default();
            let Some(projects) = row["projects"].as_array() else {
                continue;
            };
            if hash.len() != 64
                || !hash
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                || !ID.is_match(id)
                || !matches!(row["name"].as_str(), Some("Android" | "iOS" | "浏览器"))
                || !row["readOnly"].is_boolean()
                || !row["createdAt"]
                    .as_i64()
                    .is_some_and(|ms| ms <= now && ms > now - 7 * 86_400_000)
                || !projects.iter().all(|v| {
                    v.as_str()
                        .is_some_and(|s| !s.contains('\0') && Path::new(s).is_absolute())
                })
                || (guest
                    && (row["guest"] != true || !projects.is_empty() || row["readOnly"] != false))
                || (!guest && row.get("guest").is_some())
            {
                continue;
            }
            if !ids.insert(id) || !hashes.insert(hash) {
                return Err(BAD_DATA.into());
            }
            let binding = !guest
                && row["readOnly"] == false
                && projects.is_empty()
                && row["groupBinding"]
                    .as_str()
                    .is_some_and(|v| BINDING.is_match(v));
            if row.get("desktopOnly").is_some() && (!binding || row["desktopOnly"] != true) {
                continue;
            }
            let mut entry = json!({"id":id,"hash":hash,"name":row["name"],"projects":projects,
                "createdAt":row["createdAt"],"readOnly":row["readOnly"]});
            if guest {
                entry["guest"] = json!(true);
            }
            if binding {
                entry["groupBinding"] = row["groupBinding"].clone();
                for field in ["desktopOnly", "desktopTrusted", "groupCodex", "groupFiles"] {
                    if row[field] == true {
                        entry[field] = json!(true);
                    }
                }
            }
            let files = &row["files"];
            if valid_grant(row, files) {
                entry["files"] = json!({"library":files["library"],"upload":files["upload"],"folders":files["folders"]});
                if loading {
                    entry["files"]["version"] = json!(uuid());
                }
            }
            result[key].as_array_mut().unwrap().push(entry);
        }
    }
    Ok(result)
}

impl OfficeStore {
    pub(crate) fn open(dir: &Path) -> Result<Self, String> {
        if !dir.is_absolute()
            || dir
                .components()
                .any(|c| c == std::path::Component::ParentDir)
        {
            return Err(BAD_FILE.into());
        }
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.recursive(true).create(dir).map_err(|_| BAD_FILE)?;
        private(dir, true)?;
        let cfg = server::current().ok_or(server::UNCONFIGURED)?;
        let dir = dir.join(&cfg.profile);
        builder.create(&dir).map_err(|_| BAD_FILE)?;
        private(&dir, true)?;
        Ok(Self {
            dir,
            account: cfg.profile.clone(),
            origin: cfg.remote.clone(),
            #[cfg(target_os = "macos")]
            key: Default::default(),
        })
    }

    pub(crate) fn origin(&self) -> &str {
        &self.origin
    }

    pub(crate) fn load_devices(&self) -> Result<Value, String> {
        let Some(bytes) = read(
            &self.dir.join("devices.json"),
            DEVICE_LIMIT + if cfg!(windows) { 4096 } else { 0 },
        )?
        else {
            return Ok(json!({"version":1,"origin":self.origin,"devices":[],"guests":[]}));
        };
        #[cfg(windows)]
        let bytes = dpapi(&bytes, false)?;
        let data = serde_json::from_slice(&bytes).map_err(|_| BAD_DATA)?;
        snapshot(&data, &self.origin, true)
    }

    pub(crate) fn save_devices(&self, data: &Value) -> Result<(), String> {
        let bytes =
            serde_json::to_vec(&snapshot(data, &self.origin, false)?).map_err(|_| BAD_DATA)?;
        if bytes.len() > DEVICE_LIMIT {
            return Err("设备授权记录过多".into());
        }
        #[cfg(windows)]
        let bytes = dpapi(&bytes, true)?;
        replace(&self.dir.join("devices.json"), &bytes)
    }

    fn connect_path(&self) -> PathBuf {
        self.dir.join(format!("connect-{}.bin", self.account))
    }

    pub(crate) fn prepare_connect(&self) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        drop(self.wrapping_key(true)?);
        Ok(())
    }

    pub(crate) fn load_connect(&self) -> Result<Value, String> {
        let Some(bytes) = read(&self.connect_path(), CONNECT_LIMIT)? else {
            return Ok(Value::Null);
        };
        #[cfg(windows)]
        {
            let mut saved: Value =
                serde_json::from_slice(&dpapi(&bytes, false)?).map_err(|_| BAD_GROUP)?;
            if saved["account"] != self.account || saved.get("state").is_none() {
                return Err(BAD_GROUP.into());
            }
            Ok(saved["state"].take())
        }
        #[cfg(target_os = "macos")]
        {
            let key = self.wrapping_key(false)?;
            let mut data = Zeroizing::new(bytes);
            if data.len() < 28 {
                return Err(BAD_GROUP.into());
            }
            // Legacy layout is nonce || tag || ciphertext. ring expects the tag last.
            let (nonce, body) = data.split_at_mut(12);
            body.rotate_left(16);
            let plain = key
                .as_ref()
                .ok_or(BAD_GROUP)?
                .open_in_place(
                    aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| BAD_GROUP)?,
                    aead::Aad::from(self.origin.as_bytes()),
                    body,
                )
                .map_err(|_| BAD_GROUP)?;
            serde_json::from_slice(plain).map_err(|_| BAD_GROUP.into())
        }
    }

    pub(crate) fn save_connect(&self, state: &Value) -> Result<(), String> {
        let path = self.connect_path();
        if state.is_null() {
            private(&self.dir, true)?;
            if private(&path, false)?.is_some() {
                fs::remove_file(path).map_err(|_| BAD_FILE)?;
            }
            return Ok(());
        }
        #[cfg(windows)]
        let bytes = {
            let data = Zeroizing::new(
                serde_json::to_vec(&json!({"account":self.account,"state":state}))
                    .map_err(|_| BAD_GROUP)?,
            );
            dpapi(&data, true)?
        };
        #[cfg(target_os = "macos")]
        let bytes = {
            let key = self.wrapping_key(true)?;
            let mut bytes = rand::random::<[u8; 12]>().to_vec();
            let nonce = aead::Nonce::try_assume_unique_for_key(&bytes).map_err(|_| BAD_GROUP)?;
            let mut body = Zeroizing::new(serde_json::to_vec(state).map_err(|_| BAD_GROUP)?);
            let tag = key
                .as_ref()
                .ok_or(BAD_GROUP)?
                .seal_in_place_separate_tag(
                    nonce,
                    aead::Aad::from(self.origin.as_bytes()),
                    &mut body,
                )
                .map_err(|_| BAD_GROUP)?;
            bytes.extend_from_slice(tag.as_ref());
            bytes.extend_from_slice(&body);
            bytes
        };
        if bytes.len() > CONNECT_LIMIT {
            return Err(BAD_GROUP.into());
        }
        replace(&path, &bytes)
    }

    #[cfg(target_os = "macos")]
    fn wrapping_key(
        &self,
        create: bool,
    ) -> Result<std::sync::MutexGuard<'_, Option<aead::LessSafeKey>>, String> {
        let mut key = self.key.lock().map_err(|_| BAD_GROUP)?;
        if key.is_none() {
            let item = keyring::Entry::new("com.yisheng.devlauncher.connect.v1", &self.account)
                .map_err(|_| BAD_GROUP)?;
            let value = match item.get_password() {
                Ok(value) => value,
                Err(keyring::Error::NoEntry)
                    if create && private(&self.connect_path(), false)?.is_none() =>
                {
                    let random = Zeroizing::new(rand::random::<[u8; 32]>());
                    let hex = Zeroizing::new(HEXLOWER.encode(&random[..]));
                    item.set_password(&hex).map_err(|_| BAD_GROUP)?;
                    item.get_password().map_err(|_| BAD_GROUP)?
                }
                _ => return Err(BAD_GROUP.into()),
            };
            let value = Zeroizing::new(value);
            let bytes = Zeroizing::new(
                HEXLOWER
                    .decode(value.trim().as_bytes())
                    .map_err(|_| BAD_GROUP)?,
            );
            *key = Some(aead::LessSafeKey::new(
                aead::UnboundKey::new(&aead::AES_256_GCM, &bytes).map_err(|_| BAD_GROUP)?,
            ));
        }
        Ok(key)
    }
}

#[cfg(windows)]
fn dpapi(bytes: &[u8], protect: bool) -> Result<Zeroizing<Vec<u8>>, String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};
    use zeroize::Zeroize;
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len().try_into().map_err(|_| BAD_GROUP)?,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: DPAPI treats input as read-only, with no optional entropy and
    // current-user scope. Its output buffer is owned by us until LocalFree.
    unsafe {
        let ok = if protect {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pbData.is_null() {
            return Err(BAD_GROUP.into());
        }
        let buf = std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let result = Zeroizing::new(buf.to_vec());
        buf.zeroize();
        LocalFree(output.pbData.cast());
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn isolated_store() -> (tempfile::TempDir, OfficeStore) {
        let dir = tempfile::tempdir().unwrap();
        let store = OfficeStore::open(&dir.path().join("private")).unwrap();
        #[cfg(target_os = "macos")]
        {
            *store.key.lock().unwrap() = Some(aead::LessSafeKey::new(
                aead::UnboundKey::new(&aead::AES_256_GCM, &[7; 32]).unwrap(),
            ));
        }
        (dir, store)
    }

    #[test]
    fn legacy_pairings_and_permissions() {
        let (_temp, store) = isolated_store();
        let mut data = store.load_devices().unwrap();
        let binding = format!("{}.{}", "A".repeat(22), "_".repeat(22));
        let now = chrono::Utc::now().timestamp_millis();
        let row = |hash: char| {
            json!({"hash":hash.to_string().repeat(64),"id":uuid(),"projects":[],
            "name":"浏览器","readOnly":false,"createdAt":now,"groupBinding":binding,"desktopTrusted":true,
            "files":{"library":true,"folders":[],"upload":true,"version":"old"},"transient":"never persist"})
        };
        data["devices"] = json!([row('a'), row('b'), row('c'), row('d'), row('e')]);
        data["devices"][1]["desktopOnly"] = json!(true);
        data["devices"][2]["readOnly"] = json!(true);
        data["devices"][3]["createdAt"] = json!(now - 7 * 86_400_000);
        data["devices"][4]["guest"] = json!(true);
        data["guests"] = json!([row('f')]);
        data["guests"][0]["guest"] = json!(true);
        store.save_devices(&data).unwrap();
        let loaded = store.load_devices().unwrap();
        let rows = loaded["devices"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        assert!(rows[0]["files"]["version"].is_string());
        assert_ne!(rows[0]["files"]["version"], "old");
        assert!(rows[0]["transient"].is_null());
        assert_eq!(rows[1]["desktopTrusted"], true);
        assert_eq!(rows[1]["desktopOnly"], true);
        assert_eq!(rows[1]["groupBinding"], binding);
        assert!(rows[1]["files"].is_null());
        assert!(rows[2]["files"].is_null() && rows[2]["desktopTrusted"].is_null());
        assert_eq!(loaded["guests"][0]["guest"], true);
        assert!(
            loaded["guests"][0]["groupBinding"].is_null() && loaded["guests"][0]["files"].is_null()
        );
        data["devices"][1]["id"] = data["devices"][0]["id"].clone();
        assert!(store.save_devices(&data).is_err());
        assert_eq!(store.load_devices().unwrap()["devices"][1], rows[1]);
    }

    #[test]
    fn encrypted_group_roundtrip() {
        let (_temp, store) = isolated_store();
        assert!(store.load_connect().unwrap().is_null());
        store.prepare_connect().unwrap();
        let data = json!({"host":"mock","phones":[{"id":uuid()}]});
        store.save_connect(&data).unwrap();
        assert_eq!(store.load_connect().unwrap(), data);
        let mut wire = fs::read(store.connect_path()).unwrap();
        *wire.last_mut().unwrap() ^= 1;
        replace(&store.connect_path(), &wire).unwrap();
        assert!(store.load_connect().is_err());
        store.save_connect(&Value::Null).unwrap();
        assert!(store.load_connect().unwrap().is_null());
    }

    #[cfg(unix)]
    #[test]
    fn profiles_isolate_devices_and_reject_hard_links() {
        let (_temp, store) = isolated_store();
        let root = store.dir.parent().unwrap();
        let prior = root.join("devices.json");
        replace(&prior, b"other deployment").unwrap();
        assert_eq!(
            OfficeStore::open(root).unwrap().load_devices().unwrap()["devices"],
            json!([])
        );
        assert_eq!(store.dir.file_name().unwrap(), store.account.as_str());
        fs::hard_link(&prior, store.dir.join("devices.json")).unwrap();
        assert!(store.load_devices().is_err());
    }
}
