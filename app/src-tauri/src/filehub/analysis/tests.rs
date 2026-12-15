use super::*;
use std::io::Write;

#[test]
fn sensitive_files_and_disguised_credentials_are_not_indexed() {
    for path in [
        ".env.production",
        ".ssh/id_ed25519",
        "dev.PEM",
        "secrets.json",
        "appsettings.Production.json",
        "我的密码.xlsx",
    ] {
        assert!(sensitive(Path::new(path)), "{path}");
    }
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("notes.md");
    for secret in [
        r#"{"access_token":"example"}"#,
        "api-key = example",
        "-----BEGIN PRIVATE KEY-----",
        "Authorization: Bearer example",
    ] {
        std::fs::write(&path, secret).unwrap();
        assert_eq!(extract(&path, false).unwrap_err(), UNSAFE);
    }
    #[cfg(unix)]
    {
        let alias = root.path().join("example.txt");
        std::os::unix::fs::symlink(&path, &alias).unwrap();
        assert_eq!(extract(&alias, false).unwrap_err(), FAILED);
    }
}

#[test]
fn bounds_text_and_respects_ocr_switch() {
    let root = tempfile::tempdir().unwrap();
    let doc = root.path().join("report.md");
    std::fs::write(&doc, "数据".repeat(LIMIT)).unwrap();
    let indexed = extract(&doc, false).unwrap();
    assert!(indexed.starts_with("数据") && indexed.len() <= LIMIT);
    let png = root.path().join("screenshot.png");
    std::fs::write(&png, "not an image").unwrap();
    assert_eq!(extract(&png, false).unwrap(), "");
}

#[test]
fn office_only_indexes_visible_text_runs() {
    use zip::{write::SimpleFileOptions, ZipWriter};
    let root = tempfile::tempdir().unwrap();
    for (ext, name, xml, expected) in [
        (
            "docx",
            "word/document.xml",
            "<w:p><w:t>接口</w:t><w:t>测试 &amp; 交付</w:t></w:p>",
            "接口测试 & 交付",
        ),
        (
            "pptx",
            "ppt/slides/slide1.xml",
            "<a:p><a:t>汇报材料</a:t></a:p>",
            "汇报材料",
        ),
        (
            "xlsx",
            "xl/sharedStrings.xml",
            "<si><t>财务报表</t></si>",
            "财务报表",
        ),
        (
            "xlsx",
            "xl/worksheets/sheet1.xml",
            r#"<row><c t="s"><v>42</v></c><c><v>195.25</v></c></row>"#,
            "195.25",
        ),
    ] {
        let path = root.path().join(format!("sample.{ext}"));
        let mut office = ZipWriter::new(File::create(&path).unwrap());
        office
            .start_file(name, SimpleFileOptions::default())
            .unwrap();
        office.write_all(xml.as_bytes()).unwrap();
        office
            .start_file("word/embeddings/object.xml", SimpleFileOptions::default())
            .unwrap();
        office.write_all(b"<w:t>ignore</w:t>").unwrap();
        office.finish().unwrap();
        assert_eq!(extract(&path, false).unwrap(), expected);
    }
}

#[cfg(target_os = "macos")]
#[test]
fn pdfkit_reads_text_without_ocr_or_a_file_path() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("local.pdf");
    let contents = "BT /F1 18 Tf 24 40 Td (DEVLAUNCHER INVOICE) Tj ET";
    let mut pdf = "%PDF-1.4\n".to_owned();
    let mut xref = "xref\n0 6\n0000000000 65535 f \n".to_owned();
    let stream = format!(
        "<< /Length {} >>\nstream\n{contents}\nendstream",
        contents.len()
    );
    for (i,obj) in [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        stream.as_str(),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
    ].iter().enumerate(){
        xref+=&format!("{:010} 00000 n \n",pdf.len());
        pdf+=&format!("{} 0 obj\n{obj}\nendobj\n",i+1);
    }
    pdf += &format!(
        "{xref}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
        pdf.len()
    );
    std::fs::write(&path, pdf).unwrap();
    assert_eq!(extract(&path, false).unwrap(), "DEVLAUNCHER INVOICE");
}

#[test]
fn extracts_original_sentences_and_tags_in_both_languages() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("账单.md");
    let text = "请于周五之前完成。\n提交差旅发票和机票。\n财务确认金额后再付款。\n请记得开窗。";
    std::fs::write(&path, text).unwrap();
    let (summary, tags) = analyze("账单.md", &extract(&path, false).unwrap());
    assert!(summary.contains("发票") || summary.contains("财务"));
    assert!(tags.iter().any(|s| s == "财务"));
    assert!(!summary.contains("开窗"));
    let (summary, tags) = analyze("release.md", "Build and deploy Docker images.");
    assert_eq!(summary, "Build and deploy Docker images.");
    assert!(tags.iter().any(|s| s == "部署"));
    assert_eq!(analyze("", "abc"), ("abc".into(), vec![]));
}
