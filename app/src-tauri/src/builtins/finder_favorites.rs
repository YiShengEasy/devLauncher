// Resolve the user's Finder Favorites through SharedFileList. Never mount an offline volume
// or prompt for credentials merely because a sidebar was displayed.
use core_foundation::{
    array::{CFArray, CFArrayRef},
    base::{CFAllocatorRef, CFType, CFTypeRef, TCFType},
    error::CFErrorRef,
    string::{CFString, CFStringRef},
    url::{CFURLRef, CFURL},
};
use serde::Serialize;
use std::ptr;

#[link(name = "CoreServices", kind = "framework")]
extern "C" {
    static kLSSharedFileListFavoriteItems: CFStringRef;
    fn LSSharedFileListCreate(
        allocator: CFAllocatorRef,
        kind: CFStringRef,
        options: CFTypeRef,
    ) -> CFTypeRef;
    fn LSSharedFileListCopySnapshot(list: CFTypeRef, seed: *mut u32) -> CFArrayRef;
    fn LSSharedFileListItemCopyResolvedURL(
        item: CFTypeRef,
        flags: u32,
        error: *mut CFErrorRef,
    ) -> CFURLRef;
    fn LSSharedFileListItemCopyDisplayName(item: CFTypeRef) -> CFStringRef;
}

#[derive(Serialize)]
pub struct Favorite {
    name: String,
    path: String,
}

fn read_favorites() -> Result<Vec<Favorite>, String> {
    // Create/Copy return owned references. The snapshot retains the items for this loop.
    unsafe {
        let raw = LSSharedFileListCreate(ptr::null(), kLSSharedFileListFavoriteItems, ptr::null());
        if raw.is_null() {
            return Err("无法读取 Finder 收藏".into());
        }
        let list = CFType::wrap_under_create_rule(raw);
        let raw = LSSharedFileListCopySnapshot(list.as_CFTypeRef(), ptr::null_mut());
        if raw.is_null() {
            return Err("Finder 收藏暂不可用".into());
        }
        let snapshot = CFArray::<CFTypeRef>::wrap_under_create_rule(raw);
        let mut favorites = Vec::new();
        for item in snapshot.iter() {
            let url = LSSharedFileListItemCopyResolvedURL(*item, 1 | 2, ptr::null_mut());
            if url.is_null() {
                continue;
            }
            let url = CFURL::wrap_under_create_rule(url);
            if !url.get_string().to_string().starts_with("file:") {
                continue;
            }
            let Some(path) = url.to_path() else {
                continue;
            };
            if !path.is_dir() {
                continue;
            }
            let Some(path_text) = path.to_str() else {
                continue;
            };
            let label = LSSharedFileListItemCopyDisplayName(*item);
            let name = if label.is_null() {
                path.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(path_text)
                    .to_owned()
            } else {
                CFString::wrap_under_create_rule(label).to_string()
            };
            favorites.push(Favorite {
                path: path_text.to_owned(),
                name,
            });
        }
        Ok(favorites)
    }
}

#[tauri::command]
pub async fn file_browser_finder_favorites() -> Result<Vec<Favorite>, String> {
    tauri::async_runtime::spawn_blocking(read_favorites)
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    #[test]
    fn resolves_finder_directories_without_disclosing_their_names() {
        let items = super::read_favorites().unwrap();
        assert!(items
            .iter()
            .all(|item| !item.name.is_empty() && std::path::Path::new(&item.path).is_absolute()));
        println!("resolved Finder directories: {}", items.len());
    }
}
