use rcgen::{
    BasicConstraints, CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose,
    GeneralSubtree, IsCa, Issuer, KeyPair, KeyUsagePurpose, NameConstraints,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, io::Write, net::Ipv4Addr, path::Path};
use time::{Duration, OffsetDateTime};

pub(super) fn address(ip: &str) -> Result<Ipv4Addr, String> {
    ip.parse::<Ipv4Addr>()
        .ok()
        .filter(|ip| ip.is_private())
        .ok_or("请填写本机局域网 IPv4 地址，例如 192.168.1.8".into())
}

fn identity(name: &str, now: OffsetDateTime) -> CertificateParams {
    let mut params = CertificateParams::default();
    params.distinguished_name = DistinguishedName::new();
    params.distinguished_name.push(DnType::CommonName, name);
    params.not_before = now;
    params.not_after = now + Duration::days(30);
    params
}

fn issue(base: &Path, ip: Ipv4Addr) -> Result<Value, Box<dyn std::error::Error>> {
    let now = OffsetDateTime::now_utc();
    let label = format!("Codex LAN {ip} {:08x}", rand::random::<u32>());
    let mut ca = identity(&label, now);
    ca.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    ca.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    ca.name_constraints = Some(NameConstraints {
        permitted_subtrees: vec![GeneralSubtree::IpAddress(
            rcgen::CidrSubnet::from_addr_prefix(ip.into(), 32),
        )],
        excluded_subtrees: vec![],
    });
    // One ephemeral issuer per IP. Only its DER certificate is exported.
    let ca_key = KeyPair::generate()?;
    let root = ca.self_signed(&ca_key)?;
    let mut leaf = identity(&ip.to_string(), now);
    leaf.is_ca = IsCa::ExplicitNoCa;
    leaf.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    leaf.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    leaf.subject_alt_names = vec![rcgen::SanType::IpAddress(ip.into())];
    leaf.use_authority_key_identifier_extension = true;
    let server_key = KeyPair::generate()?;
    let server = leaf.signed_by(&server_key, &Issuer::new(ca, ca_key))?;

    let public = base.join("public");
    fs::create_dir_all(&public)?;
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    let private = builder.prefix("tls-").tempdir_in(base)?;
    let key = private.path().join("server.key");
    let cert = private.path().join("server.pem");
    let mut secret = tempfile::NamedTempFile::new_in(private.path())?;
    secret.write_all(zeroize::Zeroizing::new(server_key.serialize_pem()).as_bytes())?;
    secret.persist_noclobber(&key)?;
    fs::write(&cert, server.pem())?;
    let name = format!("{label}.crt");
    let fingerprint = format!("{:X}", Sha256::digest(root.der()));
    let mut export = tempfile::NamedTempFile::new_in(&public)?;
    export.write_all(root.der().as_ref())?;
    export.persist_noclobber(public.join(&name))?;
    let _ = private.keep();
    Ok(json!({
        "cert":cert,"key":key,"name":name,"fingerprint":fingerprint,
        "ip":ip.to_string(),"expiresAt":(now + Duration::days(30)).unix_timestamp() * 1000
    }))
}

pub(super) fn generate(base: &Path, ip: &str) -> Result<Value, String> {
    issue(base, address(ip)?).map_err(|e| format!("无法生成局域网证书：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::{
        client::{danger::ServerCertVerifier, WebPkiServerVerifier},
        pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer, ServerName, UnixTime},
        sign::CertifiedKey,
        RootCertStore,
    };

    #[test]
    fn only_private_ipv4_may_bind_on_lan() {
        for ip in ["0.0.0.0", "127.0.0.1", "::", "1.1.1.1", "192.168.1.1\n\n"] {
            assert!(address(ip).is_err(), "{ip}");
        }
        assert!(address("192.168.1.1").is_ok());
    }

    #[test]
    fn issues_lan_leaf_and_exports_only_the_public_certificate() {
        let base = tempfile::tempdir().unwrap();
        let files = generate(base.path(), "192.168.20.1").unwrap();
        assert_eq!(files["ip"], "192.168.20.1");
        let expires = files["expiresAt"].as_i64().unwrap() / 1000;
        let remaining = expires - OffsetDateTime::now_utc().unix_timestamp();
        assert!((29 * 86400..=30 * 86400).contains(&remaining));
        let key = Path::new(files["key"].as_str().unwrap());
        let public = base.path().join("public");
        assert!(!key.starts_with(&public));
        assert_eq!(fs::read_dir(&public).unwrap().count(), 1);
        assert_eq!(fs::read_dir(key.parent().unwrap()).unwrap().count(), 2);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(key).unwrap().permissions().mode() & 0o077, 0);
            let directory = fs::metadata(key.parent().unwrap()).unwrap();
            assert_eq!(directory.permissions().mode() & 0o077, 0);
        }
        let root = fs::read(public.join(files["name"].as_str().unwrap())).unwrap();
        assert_eq!(files["fingerprint"], format!("{:X}", Sha256::digest(&root)));
        let leaf = CertificateDer::from_pem_file(files["cert"].as_str().unwrap()).unwrap();
        let server_key = PrivateKeyDer::from_pem_file(key).unwrap();
        let provider = rustls::crypto::ring::default_provider();
        CertifiedKey::from_der(vec![leaf.clone()], server_key, &provider)
            .unwrap()
            .keys_match()
            .unwrap();
        let mut roots = RootCertStore::empty();
        roots.add(root.into()).unwrap();
        let verifier = WebPkiServerVerifier::builder_with_provider(roots.into(), provider.into())
            .build()
            .unwrap();
        let verify = |ip: &'static str, days| {
            let name = ServerName::try_from(ip).unwrap();
            let time = UnixTime::now().as_secs() + days * 86400u64;
            verifier.verify_server_cert(
                &leaf,
                &[],
                &name,
                &[],
                UnixTime::since_unix_epoch(std::time::Duration::from_secs(time)),
            )
        };
        assert!(verify("192.168.20.1", 29).is_ok());
        assert!(verify("192.168.20.2", 0).is_err());
        assert!(verify("192.168.20.1", 31).is_err());
    }
}
