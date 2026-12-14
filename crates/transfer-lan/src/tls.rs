//! Stable local identities and certificate-pinned mutual TLS for native LAN peers.
//!
//! A certificate proves possession of its private key, not a person's identity or
//! permission to send files. The HTTP layer must bind the observed certificate
//! fingerprint to discovery/registration and separately obtain receiver consent.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Arc;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{self, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::{
    ClientConfig, DigitallySignedStruct, DistinguishedName, ServerConfig, SignatureScheme,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{Error, Result};

const IDENTITY_FILE: &str = "identity.json";
const MAX_IDENTITY_BYTES: u64 = 32 * 1024;
const MAX_CERTIFICATE_BYTES: usize = 16 * 1024;

/// This type deliberately has neither `Debug` nor `Serialize`: private key
/// material stays in Rust and must never enter IPC events or diagnostic output.
#[derive(Clone)]
pub struct Identity {
    certificate: CertificateDer<'static>,
    private_key: Arc<PrivatePkcs8KeyDer<'static>>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredIdentity {
    version: u8,
    certificate_der: Vec<u8>,
    private_key_pkcs8: Vec<u8>,
}

impl Identity {
    pub fn generate() -> Result<Self> {
        let key = rcgen::KeyPair::generate().map_err(|_| invalid_identity())?;
        let mut params = rcgen::CertificateParams::new(vec!["quick-transfer.local".to_owned()])
            .map_err(|_| invalid_identity())?;
        params.key_usages = vec![rcgen::KeyUsagePurpose::DigitalSignature];
        params.extended_key_usages = vec![
            rcgen::ExtendedKeyUsagePurpose::ServerAuth,
            rcgen::ExtendedKeyUsagePurpose::ClientAuth,
        ];
        let certificate = params.self_signed(&key).map_err(|_| invalid_identity())?;
        Self::from_stored(StoredIdentity {
            version: 1,
            certificate_der: certificate.der().to_vec(),
            private_key_pkcs8: key.serialize_der(),
        })
    }

    /// Creates one complete identity atomically without replacing an existing
    /// identity. Concurrent initializers load the winner's identity instead.
    pub fn load_or_create(dir: impl AsRef<Path>) -> Result<Self> {
        let dir = dir.as_ref();
        match fs::symlink_metadata(dir) {
            Ok(metadata) => require_directory(&metadata)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir_all(dir)?;
                require_directory(&fs::symlink_metadata(dir)?)?;
            }
            Err(error) => return Err(error.into()),
        }
        private_directory(dir)?;
        let path = dir.join(IDENTITY_FILE);
        match fs::symlink_metadata(&path) {
            Ok(_) => return Self::read(&path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }

        let identity = Self::generate()?;
        let stored = StoredIdentity {
            version: 1,
            certificate_der: identity.certificate.to_vec(),
            private_key_pkcs8: identity.private_key.secret_pkcs8_der().to_vec(),
        };
        let mut pending = tempfile::NamedTempFile::new_in(dir)?;
        private_file(pending.as_file())?;
        serde_json::to_writer(&mut pending, &stored).map_err(|_| invalid_identity())?;
        pending.write_all(b"\n")?;
        pending.flush()?;
        pending.as_file().sync_all()?;
        match pending.persist_noclobber(&path) {
            Ok(file) => {
                private_file(&file)?;
                file.sync_all()?;
                #[cfg(unix)]
                File::open(dir)?.sync_all()?;
                Ok(identity)
            }
            Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                Self::read(&path)
            }
            Err(error) => Err(error.error.into()),
        }
    }

    fn read(path: &Path) -> Result<Self> {
        let before = fs::symlink_metadata(path)?;
        require_identity_file(&before)?;
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // Open a reparse point itself, never the target of a replaced link.
            options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
            options.share_mode(0);
        }
        let file = options.open(path)?;
        let opened = file.metadata()?;
        require_identity_file(&opened)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if before.dev() != opened.dev() || before.ino() != opened.ino() {
                return Err(invalid_identity());
            }
        }
        private_file(&file)?;
        let mut bytes = Vec::new();
        file.take(MAX_IDENTITY_BYTES + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_IDENTITY_BYTES {
            return Err(invalid_identity());
        }
        let stored = serde_json::from_slice(&bytes).map_err(|_| invalid_identity())?;
        Self::from_stored(stored)
    }

    fn from_stored(stored: StoredIdentity) -> Result<Self> {
        if stored.version != 1
            || stored.certificate_der.is_empty()
            || stored.certificate_der.len() > MAX_CERTIFICATE_BYTES
            || stored.private_key_pkcs8.is_empty()
            || stored.private_key_pkcs8.len() > MAX_CERTIFICATE_BYTES
        {
            return Err(invalid_identity());
        }
        let identity = Self {
            certificate: CertificateDer::from(stored.certificate_der),
            private_key: Arc::new(PrivatePkcs8KeyDer::from(stored.private_key_pkcs8)),
        };
        // rustls validates DER and that the certificate and private key match.
        identity.server_config()?;
        Ok(identity)
    }

    pub fn fingerprint(&self) -> String {
        certificate_fingerprint(self.certificate.as_ref())
    }

    pub fn server_config(&self) -> Result<Arc<ServerConfig>> {
        let provider = crypto_provider();
        let verifier = Arc::new(PeerCertificateVerifier {
            algorithms: provider.signature_verification_algorithms,
        });
        let mut config = ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(tls_error)?
            .with_client_cert_verifier(verifier)
            .with_single_cert(vec![self.certificate.clone()], self.key())
            .map_err(tls_error)?;
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        // Every new connection must prove its native peer identity. No optional
        // browser/no-certificate mode and no resumption across consent state.
        config.session_storage = Arc::new(rustls::server::NoServerSessionStorage {});
        config.send_tls13_tickets = 0;
        Ok(Arc::new(config))
    }

    pub fn client_config(&self, expected_fingerprint: &str) -> Result<Arc<ClientConfig>> {
        let expected = parse_fingerprint(expected_fingerprint)?;
        let provider = crypto_provider();
        let verifier = Arc::new(PinnedServerVerifier {
            expected,
            algorithms: provider.signature_verification_algorithms,
        });
        let mut config = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(tls_error)?
            .dangerous()
            .with_custom_certificate_verifier(verifier)
            .with_client_auth_cert(vec![self.certificate.clone()], self.key())
            .map_err(tls_error)?;
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        config.resumption = rustls::client::Resumption::disabled();
        Ok(Arc::new(config))
    }

    fn key(&self) -> PrivateKeyDer<'static> {
        PrivateKeyDer::Pkcs8(self.private_key.clone_key())
    }
}

/// A public identity value, safe for device events; never includes key bytes.
pub fn certificate_fingerprint(certificate: &[u8]) -> String {
    Sha256::digest(certificate)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn parse_fingerprint(value: &str) -> Result<[u8; 32]> {
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(Error::Invalid(
            "Expected one SHA-256 certificate fingerprint".to_owned(),
        ));
    }
    let mut result = [0; 32];
    for (index, byte) in result.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&value[index * 2..index * 2 + 2], 16)
            .map_err(|_| Error::Invalid("Invalid certificate fingerprint".to_owned()))?;
    }
    Ok(result)
}

fn validate_leaf(certificate: &CertificateDer<'_>) -> std::result::Result<(), rustls::Error> {
    if certificate.is_empty() || certificate.len() > MAX_CERTIFICATE_BYTES {
        return Err(rustls::Error::InvalidCertificate(
            rustls::CertificateError::BadEncoding,
        ));
    }
    rustls::server::ParsedCertificate::try_from(certificate)?;
    Ok(())
}

#[derive(Debug)]
struct PeerCertificateVerifier {
    algorithms: WebPkiSupportedAlgorithms,
}

impl ClientCertVerifier for PeerCertificateVerifier {
    fn client_auth_mandatory(&self) -> bool {
        true
    }

    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> std::result::Result<ClientCertVerified, rustls::Error> {
        validate_leaf(end_entity)?;
        // Unknown native peers may register, but their actual certificate hash
        // is the only identity. CertificateVerify below proves key possession.
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        crypto::verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        crypto::verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

#[derive(Debug)]
struct PinnedServerVerifier {
    expected: [u8; 32],
    algorithms: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for PinnedServerVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, rustls::Error> {
        validate_leaf(end_entity)?;
        let actual: [u8; 32] = Sha256::digest(end_entity.as_ref()).into();
        if actual != self.expected {
            return Err(rustls::Error::InvalidCertificate(
                rustls::CertificateError::ApplicationVerificationFailure,
            ));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        crypto::verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        crypto::verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

fn require_directory(metadata: &fs::Metadata) -> Result<()> {
    if is_link(metadata) || !metadata.is_dir() {
        return Err(invalid_identity());
    }
    Ok(())
}

fn require_identity_file(metadata: &fs::Metadata) -> Result<()> {
    if is_link(metadata) || !metadata.is_file() || metadata.len() > MAX_IDENTITY_BYTES {
        return Err(invalid_identity());
    }
    Ok(())
}

#[cfg(windows)]
fn is_link(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_type().is_symlink() || metadata.file_attributes() & 0x400 != 0
}

#[cfg(not(windows))]
fn is_link(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

fn private_directory(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let directory = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)?;
        require_directory(&directory.metadata()?)?;
        directory.set_permissions(fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn private_file(file: &File) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    let _ = file;
    Ok(())
}

fn invalid_identity() -> Error {
    Error::Invalid("Invalid local LAN identity".to_owned())
}
fn tls_error(error: rustls::Error) -> Error {
    Error::Tls(error.to_string())
}

// Select the agreed ring provider explicitly rather than relying on a process
// global default. This native LAN protocol does not claim post-quantum security.
#[allow(deprecated)]
fn crypto_provider() -> Arc<crypto::CryptoProvider> {
    Arc::new(crypto::ring::default_provider())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn handshake(
        client: Arc<ClientConfig>,
        server: Arc<ServerConfig>,
    ) -> (std::io::Result<()>, std::io::Result<String>) {
        let (client_io, server_io) = tokio::io::duplex(16 * 1024);
        let server = tokio::spawn(async move {
            let mut stream = tokio_rustls::TlsAcceptor::from(server)
                .accept(server_io)
                .await?;
            let fingerprint = certificate_fingerprint(
                stream.get_ref().1.peer_certificates().unwrap()[0].as_ref(),
            );
            stream.write_all(b"ok").await?;
            Ok(fingerprint)
        });
        let client = async move {
            let mut stream = tokio_rustls::TlsConnector::from(client)
                .connect(
                    ServerName::try_from("quick-transfer.local").unwrap(),
                    client_io,
                )
                .await?;
            let mut received = [0; 2];
            stream.read_exact(&mut received).await?;
            assert_eq!(received, *b"ok");
            Ok(())
        };
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            let client = client.await;
            (client, server.await.unwrap())
        })
        .await
        .expect("TLS test exceeded its deadline")
    }

    #[tokio::test]
    async fn mutual_tls_proves_both_identities_and_rejects_a_wrong_server_pin() {
        let sender = Identity::generate().unwrap();
        let receiver = Identity::generate().unwrap();
        let (client, server) = handshake(
            sender.client_config(&receiver.fingerprint()).unwrap(),
            receiver.server_config().unwrap(),
        )
        .await;
        assert!(client.is_ok());
        assert_eq!(server.unwrap(), sender.fingerprint());

        let (client, server) = handshake(
            sender.client_config(&sender.fingerprint()).unwrap(),
            receiver.server_config().unwrap(),
        )
        .await;
        assert!(client.is_err());
        assert!(server.is_err());
    }

    #[tokio::test]
    async fn native_server_refuses_a_certificate_less_client() {
        let receiver = Identity::generate().unwrap();
        let provider = crypto_provider();
        let verifier = Arc::new(PinnedServerVerifier {
            expected: parse_fingerprint(&receiver.fingerprint()).unwrap(),
            algorithms: provider.signature_verification_algorithms,
        });
        let client = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .dangerous()
            .with_custom_certificate_verifier(verifier)
            .with_no_client_auth();
        let (client, server) = handshake(Arc::new(client), receiver.server_config().unwrap()).await;
        assert!(client.is_err());
        assert!(server.is_err());
    }

    #[tokio::test]
    async fn tls12_also_requires_real_peer_signatures() {
        let sender = Identity::generate().unwrap();
        let receiver = Identity::generate().unwrap();
        let provider = crypto_provider();
        let verifier = Arc::new(PinnedServerVerifier {
            expected: parse_fingerprint(&receiver.fingerprint()).unwrap(),
            algorithms: provider.signature_verification_algorithms,
        });
        let client = ClientConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS12])
            .unwrap()
            .dangerous()
            .with_custom_certificate_verifier(verifier)
            .with_client_auth_cert(vec![sender.certificate.clone()], sender.key())
            .unwrap();
        let (client, server) = handshake(Arc::new(client), receiver.server_config().unwrap()).await;
        assert!(client.is_ok());
        assert_eq!(server.unwrap(), sender.fingerprint());
    }

    #[test]
    fn identity_is_stable_private_and_rejects_invalid_storage() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("identity");
        let first = Identity::load_or_create(&dir).unwrap();
        let second = Identity::load_or_create(&dir).unwrap();
        assert_eq!(first.fingerprint(), second.fingerprint());
        assert_eq!(first.fingerprint().len(), 64);
        assert_ne!(
            first.fingerprint(),
            Identity::generate().unwrap().fingerprint()
        );
        assert!(first.client_config(&first.fingerprint()).is_ok());
        for invalid in ["", "127.0.0.1", "any", &"0".repeat(63), &"z".repeat(64)] {
            assert!(first.client_config(invalid).is_err());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
            assert_eq!(
                fs::metadata(dir.join(IDENTITY_FILE))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        fs::write(
            dir.join(IDENTITY_FILE),
            vec![b' '; MAX_IDENTITY_BYTES as usize + 1],
        )
        .unwrap();
        assert!(Identity::load_or_create(&dir).is_err());
    }

    #[test]
    fn mismatched_key_is_not_silently_replaced() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("identity");
        Identity::load_or_create(&dir).unwrap();
        let path = dir.join(IDENTITY_FILE);
        let mut stored: StoredIdentity = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        stored.private_key_pkcs8 = Identity::generate()
            .unwrap()
            .private_key
            .secret_pkcs8_der()
            .to_vec();
        let invalid = serde_json::to_vec(&stored).unwrap();
        fs::write(&path, &invalid).unwrap();
        assert!(Identity::load_or_create(&dir).is_err());
        assert_eq!(fs::read(&path).unwrap(), invalid);
    }

    #[cfg(unix)]
    #[test]
    fn identity_paths_must_not_be_symlinks() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let real = temp.path().join("real");
        Identity::load_or_create(&real).unwrap();
        let linked = temp.path().join("linked");
        symlink(&real, &linked).unwrap();
        assert!(Identity::load_or_create(&linked).is_err());
        let file = real.join(IDENTITY_FILE);
        fs::rename(&file, real.join("original.json")).unwrap();
        symlink(real.join("original.json"), &file).unwrap();
        assert!(Identity::load_or_create(&real).is_err());
    }
}
