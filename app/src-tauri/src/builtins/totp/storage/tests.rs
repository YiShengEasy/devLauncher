use super::*;
// A public test vector, never read a user's file or invoke the platform keyring.
const SAMPLE: &str = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const OLD: &[u8] = br#"[{"id":"a","name":"A","secret":"GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"},{"id":"b","name":"B","secret":"MZXW6YTBMZXW6YTB"}]"#;

#[test]
fn six_digit_codes_match_known_vectors_and_legacy_partial_bytes() {
    let seed = decode(SAMPLE).unwrap();
    assert_eq!(code(&seed, 1), "287082");
    assert_eq!(code(&seed, 1111111109 / 30), "081804");
    assert_eq!(code(&seed, 1234567890 / 30), "005924");
    assert_eq!(legacy_seed(&format!("{SAMPLE}A")).unwrap(), seed);
    assert!(decode("not valid!").is_err());
}

#[test]
fn regular_file_edits_and_upload_need_no_migration() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join(FILE);
    let blank = load(&file).unwrap();
    assert!(for_upload(&file).unwrap().is_none());
    fs::write(&file, OLD).unwrap();
    let initial = load(&file).unwrap();
    assert_eq!(codes(&file).unwrap().codes.len(), 2);
    assert!(change(&file, &blank.revision, Change::Delete { id: "a".into() }).is_err());
    assert_eq!(fs::read(&file).unwrap(), OLD);
    let saved = change(
        &file,
        &initial.revision,
        Change::Edit {
            id: "a".into(),
            name: "renamed".into(),
            secret: None,
        },
    )
    .unwrap();
    assert!(!serde_json::to_string(&saved).unwrap().contains(SAMPLE));
    let uploaded = for_upload(&file).unwrap().unwrap();
    assert_eq!(uploaded[0].secret, SAMPLE);
    assert_eq!(uploaded[0].label.name, "renamed");
    let next = change(&file, &saved.revision, Change::Delete { id: "a".into() }).unwrap();
    let empty = change(&file, &next.revision, Change::Delete { id: "b".into() }).unwrap();
    assert!(for_upload(&file).unwrap().unwrap().is_empty());
    let added = change(
        &file,
        &empty.revision,
        Change::Add {
            name: "new".into(),
            secret: SAMPLE.into(),
        },
    )
    .unwrap();
    assert_eq!(added.tokens.len(), 1);
    assert_eq!(for_upload(&file).unwrap().unwrap()[0].secret, SAMPLE);
}

#[test]
fn previous_index_can_be_exported_and_unavailable_secrets_are_not_skipped() {
    let input = br#"{"version":1,"tokens":[{"id":"a","name":"A","account":"0123456789abcdef0123456789abcdef"}]}"#;
    assert!(indexed_tokens(input, |_| Err("missing".into())).is_err());
    let tokens = indexed_tokens(input, |_| decode(SAMPLE)).unwrap();
    assert_eq!(tokens[0].secret, SAMPLE);
    assert!(!serde_json::to_string(&tokens).unwrap().contains("account"));
}
