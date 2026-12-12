//! endpoint_check (P5b, INF-16): one read-only HTTP, TCP or TLS check from
//! this machine, for the gateway's endpoint checks "via device" (internal
//! addresses allowed here: the gateway itself only reaches public ones).
//!
//! Result: `{ok, latencyMs, status?, error?, tlsExpiresAt?, tlsIssuer?,
//! tlsSubject?}`. Response bodies are never returned: an HTTP check reads at
//! most 1 MiB to answer `contains`, then only says whether it matched. A TLS
//! check reads the leaf certificate's notAfter, issuer and subject; an
//! untrusted chain does not hide them (error "tls_untrusted", expiry given).

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, DigitallySignedStruct, RootCertStore, SignatureScheme};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::net::TcpStream;

pub const MAX_BODY_BYTES: usize = 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
const USER_AGENT: &str = "WECOMMANDER-endpoint-check/1";

/// The HTTP options of a check, as the gateway sends them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointHttp {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    /// "2xx", "2xx-3xx" or a status code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expect_status: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contains: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follow_redirects: Option<bool>,
}

#[derive(Debug, Default, Clone, PartialEq)]
pub struct CheckResult {
    pub ok: bool,
    pub latency_ms: Option<u64>,
    pub status: Option<u16>,
    pub error: Option<String>,
    pub cert: Option<CertInfo>,
}

impl CheckResult {
    fn fail(error: &str) -> Self {
        Self {
            ok: false,
            error: Some(error.to_owned()),
            ..Self::default()
        }
    }

    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("ok".into(), json!(self.ok));
        out.insert("latencyMs".into(), json!(self.latency_ms));
        if let Some(status) = self.status {
            out.insert("status".into(), json!(status));
        }
        if let Some(error) = &self.error {
            out.insert("error".into(), json!(error));
        }
        if let Some(cert) = &self.cert {
            if let Some(v) = &cert.not_after {
                out.insert("tlsExpiresAt".into(), json!(v));
            }
            if let Some(v) = &cert.issuer {
                out.insert("tlsIssuer".into(), json!(v));
            }
            if let Some(v) = &cert.subject {
                out.insert("tlsSubject".into(), json!(v));
            }
        }
        Value::Object(out)
    }
}

pub async fn execute(
    check_kind: &str,
    target: &str,
    timeout_ms: Option<u64>,
    http: Option<&EndpointHttp>,
) -> Result<Value> {
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(10_000).clamp(1_000, 30_000));
    let result = match check_kind {
        "http" => check_http(target, http, timeout).await,
        "tcp" => match parse_host_port(target, None) {
            Some((host, port)) => check_tcp(&host, port, timeout).await,
            None => return Err(anyhow!("invalid_target: host:port expected")),
        },
        "tls" => match parse_host_port(target, Some(443)) {
            Some((host, port)) => check_tls(&host, port, timeout).await,
            None => return Err(anyhow!("invalid_target: host or host:port expected")),
        },
        other => return Err(anyhow!("invalid_target: unknown check kind {other}")),
    };
    Ok(result.to_value())
}

// --- targets ------------------------------------------------------------------------

/// "host:port", "[v6]:port", or a bare host with `default_port`.
pub fn parse_host_port(raw: &str, default_port: Option<u16>) -> Option<(String, u16)> {
    let text = raw.trim();
    let (host, port) = if let Some(rest) = text.strip_prefix('[') {
        let (host, after) = rest.split_once(']')?;
        host.parse::<std::net::Ipv6Addr>().ok()?;
        let port = match after.strip_prefix(':') {
            Some(p) => Some(p),
            None if after.is_empty() => None,
            None => return None,
        };
        (host.to_owned(), port)
    } else {
        let (host, port) = match text.rsplit_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (text, None),
        };
        let valid = !host.is_empty()
            && host.len() <= 253
            && host
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
            && !host.starts_with(['-', '.']);
        if !valid {
            return None;
        }
        (host.trim_end_matches('.').to_owned(), port)
    };
    let port = match port {
        Some(p) if !p.is_empty() && p.len() <= 5 && p.chars().all(|c| c.is_ascii_digit()) => {
            p.parse::<u16>().ok().filter(|p| *p > 0)?
        }
        Some(_) => return None,
        None => default_port?,
    };
    Some((host, port))
}

pub fn status_matches(status: u16, expect: Option<&Value>) -> bool {
    match expect {
        None => (200..300).contains(&status),
        Some(Value::String(s)) if s == "2xx" => (200..300).contains(&status),
        Some(Value::String(s)) if s == "2xx-3xx" => (200..400).contains(&status),
        Some(Value::String(s)) => s.parse::<u16>().map(|n| n == status).unwrap_or(false),
        Some(Value::Number(n)) => n.as_u64() == Some(u64::from(status)),
        Some(_) => false,
    }
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

// --- TCP ----------------------------------------------------------------------------

async fn connect(host: &str, port: u16, deadline: Instant) -> Result<TcpStream, &'static str> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    let addresses: Vec<_> =
        match tokio::time::timeout(remaining, tokio::net::lookup_host((host, port))).await {
            Err(_) => return Err("timeout"),
            Ok(Err(_)) => return Err("dns_failed"),
            Ok(Ok(list)) => list.collect(),
        };
    if addresses.is_empty() {
        return Err("dns_failed");
    }
    let mut last = "connect_failed";
    for address in addresses {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("timeout");
        }
        match tokio::time::timeout(remaining, TcpStream::connect(address)).await {
            Err(_) => return Err("timeout"),
            Ok(Ok(stream)) => return Ok(stream),
            Ok(Err(e)) => last = io_error_code(&e),
        }
    }
    Err(last)
}

fn io_error_code(e: &std::io::Error) -> &'static str {
    use std::io::ErrorKind;
    match e.kind() {
        ErrorKind::ConnectionRefused => "connection_refused",
        ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted | ErrorKind::BrokenPipe => {
            "connection_reset"
        }
        ErrorKind::TimedOut => "timeout",
        ErrorKind::HostUnreachable | ErrorKind::NetworkUnreachable => "unreachable",
        _ => "connect_failed",
    }
}

pub async fn check_tcp(host: &str, port: u16, timeout: Duration) -> CheckResult {
    let started = Instant::now();
    match connect(host, port, started + timeout).await {
        Ok(_) => CheckResult {
            ok: true,
            latency_ms: Some(elapsed_ms(started)),
            ..CheckResult::default()
        },
        Err(code) => CheckResult::fail(code),
    }
}

// --- TLS ----------------------------------------------------------------------------

/// Verifies like a browser would (webpki roots) but records the verdict and
/// the leaf certificate instead of failing the handshake, so an untrusted or
/// expired certificate still shows its dates. Handshake signatures are still
/// checked; no request is ever sent over such a connection.
#[derive(Debug)]
struct RecordingVerifier {
    inner: Arc<WebPkiServerVerifier>,
    seen: Mutex<Option<(Vec<u8>, Option<&'static str>)>>,
}

impl ServerCertVerifier for RecordingVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let verdict = self
            .inner
            .verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now)
            .err()
            .map(|e| tls_error_code(&e));
        if let Ok(mut seen) = self.seen.lock() {
            *seen = Some((end_entity.as_ref().to_vec(), verdict));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

fn tls_error_code(error: &rustls::Error) -> &'static str {
    match error {
        rustls::Error::InvalidCertificate(
            CertificateError::Expired | CertificateError::ExpiredContext { .. },
        ) => "tls_expired",
        rustls::Error::InvalidCertificate(
            CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. },
        ) => "tls_name_mismatch",
        _ => "tls_untrusted",
    }
}

pub async fn check_tls(host: &str, port: u16, timeout: Duration) -> CheckResult {
    let started = Instant::now();
    let deadline = started + timeout;
    let tcp = match connect(host, port, deadline).await {
        Ok(stream) => stream,
        Err(code) => return CheckResult::fail(code),
    };
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let roots = Arc::new(RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    });
    let inner = match WebPkiServerVerifier::builder_with_provider(roots, provider.clone()).build() {
        Ok(v) => v,
        Err(_) => return CheckResult::fail("tls_setup_failed"),
    };
    let verifier = Arc::new(RecordingVerifier {
        inner,
        seen: Mutex::new(None),
    });
    let config = match rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
    {
        Ok(builder) => builder
            .dangerous()
            .with_custom_certificate_verifier(verifier.clone())
            .with_no_client_auth(),
        Err(_) => return CheckResult::fail("tls_setup_failed"),
    };
    let server_name = match ServerName::try_from(host.to_owned()) {
        Ok(name) => name,
        Err(_) => return CheckResult::fail("invalid_target"),
    };
    let connector = tokio_rustls::TlsConnector::from(Arc::new(config));
    let remaining = deadline.saturating_duration_since(Instant::now());
    let handshake = tokio::time::timeout(remaining, connector.connect(server_name, tcp)).await;
    let latency = elapsed_ms(started);
    let seen = verifier.seen.lock().ok().and_then(|mut s| s.take());
    let cert = seen.as_ref().map(|(der, _)| parse_certificate(der));
    match handshake {
        Err(_) => CheckResult {
            cert,
            ..CheckResult::fail("timeout")
        },
        Ok(Err(_)) if seen.is_none() => CheckResult::fail("tls_handshake_failed"),
        Ok(Err(_)) => CheckResult {
            cert,
            latency_ms: Some(latency),
            ..CheckResult::fail("tls_handshake_failed")
        },
        Ok(Ok(_stream)) => {
            let verdict = seen.and_then(|(_, v)| v);
            CheckResult {
                ok: verdict.is_none(),
                latency_ms: Some(latency),
                status: None,
                error: verdict.map(str::to_owned),
                cert,
            }
        }
    }
}

// --- HTTP ---------------------------------------------------------------------------

fn error_chain_text(error: &reqwest::Error) -> String {
    let mut text = format!("{error:?}");
    let mut source = std::error::Error::source(error);
    while let Some(e) = source {
        text.push_str(&format!(" | {e:?}"));
        source = e.source();
    }
    text
}

fn io_kind_in_chain(error: &reqwest::Error) -> Option<std::io::ErrorKind> {
    let mut source = std::error::Error::source(error);
    while let Some(e) = source {
        if let Some(io) = e.downcast_ref::<std::io::Error>() {
            return Some(io.kind());
        }
        source = e.source();
    }
    None
}

pub async fn check_http(
    target: &str,
    options: Option<&EndpointHttp>,
    timeout: Duration,
) -> CheckResult {
    let url = match reqwest::Url::parse(target.trim()) {
        Ok(url) if matches!(url.scheme(), "http" | "https") && url.host_str().is_some() => url,
        _ => return CheckResult::fail("invalid_target"),
    };
    let method = match options.and_then(|o| o.method.as_deref()).unwrap_or("GET") {
        "GET" => reqwest::Method::GET,
        "HEAD" => reqwest::Method::HEAD,
        _ => return CheckResult::fail("invalid_target"),
    };
    let follow = options.and_then(|o| o.follow_redirects).unwrap_or(true);
    let contains = options
        .and_then(|o| o.contains.as_deref())
        .filter(|c| !c.is_empty() && method == reqwest::Method::GET);
    let expect = options.and_then(|o| o.expect_status.as_ref());
    let client = match reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(timeout)
        // A check measures this machine's own direct path to the target.
        .no_proxy()
        .redirect(if follow {
            reqwest::redirect::Policy::limited(MAX_REDIRECTS)
        } else {
            reqwest::redirect::Policy::none()
        })
        .tls_info(true)
        .user_agent(USER_AGENT)
        .build()
    {
        Ok(c) => c,
        Err(_) => return CheckResult::fail("http_setup_failed"),
    };
    let started = Instant::now();
    let response = client
        .request(method, url.clone())
        .header(reqwest::header::ACCEPT, "*/*")
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .send()
        .await;
    let mut response = match response {
        Ok(r) => r,
        Err(e) => {
            if e.is_timeout() {
                return CheckResult::fail("timeout");
            }
            if e.is_redirect() {
                return CheckResult::fail("too_many_redirects");
            }
            let chain = error_chain_text(&e);
            if url.scheme() == "https"
                && (chain.contains("InvalidCertificate") || chain.contains("certificate"))
            {
                // The certificate failed: read it without sending anything, for the expiry.
                let host = url.host_str().unwrap_or_default().trim_matches(['[', ']']);
                let port = url.port_or_known_default().unwrap_or(443);
                let remaining = timeout
                    .saturating_sub(started.elapsed())
                    .max(Duration::from_secs(1));
                let probe = check_tls(host, port, remaining).await;
                return CheckResult {
                    ok: false,
                    error: Some(probe.error.unwrap_or_else(|| "tls_untrusted".into())),
                    ..probe
                };
            }
            if chain.contains("dns error") || chain.contains("failed to lookup address") {
                return CheckResult::fail("dns_failed");
            }
            if let Some(kind) = io_kind_in_chain(&e) {
                return CheckResult::fail(io_error_code(&std::io::Error::from(kind)));
            }
            return CheckResult::fail(if e.is_connect() {
                "connect_failed"
            } else {
                "request_failed"
            });
        }
    };
    let latency = elapsed_ms(started);
    let status = response.status().as_u16();
    let cert = response
        .extensions()
        .get::<reqwest::tls::TlsInfo>()
        .and_then(|info| info.peer_certificate())
        .map(parse_certificate);
    let mut result = CheckResult {
        ok: true,
        latency_ms: Some(latency),
        status: Some(status),
        error: None,
        cert,
    };
    if !status_matches(status, expect) {
        result.ok = false;
        result.error = Some("unexpected_status".into());
        return result;
    }
    if let Some(needle) = contains {
        // At most 1 MiB is read; nothing of it is returned.
        let mut body: Vec<u8> = Vec::new();
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    let room = MAX_BODY_BYTES - body.len();
                    body.extend_from_slice(&chunk[..chunk.len().min(room)]);
                    if body.len() >= MAX_BODY_BYTES {
                        break;
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    result.ok = false;
                    result.error = Some(
                        if e.is_timeout() {
                            "timeout"
                        } else {
                            "connection_reset"
                        }
                        .into(),
                    );
                    return result;
                }
            }
        }
        if !String::from_utf8_lossy(&body).contains(needle) {
            result.ok = false;
            result.error = Some("content_mismatch".into());
        }
    }
    result
}

// --- certificates (a minimal DER reader: notAfter, issuer, subject) -----------------------

#[derive(Debug, Default, Clone, PartialEq)]
pub struct CertInfo {
    pub not_after: Option<String>,
    pub issuer: Option<String>,
    pub subject: Option<String>,
}

/// One DER element: (tag, content, rest).
fn der(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = input.split_first()?;
    let (&first, rest) = rest.split_first()?;
    let (len, rest) = if first < 0x80 {
        (usize::from(first), rest)
    } else {
        let n = usize::from(first & 0x7f);
        if n == 0 || n > 4 || rest.len() < n {
            return None;
        }
        let len = rest[..n]
            .iter()
            .fold(0usize, |acc, b| (acc << 8) | usize::from(*b));
        (len, &rest[n..])
    };
    if rest.len() < len {
        return None;
    }
    Some((tag, &rest[..len], &rest[len..]))
}

fn der_time(tag: u8, content: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(content).ok()?;
    let digits = text.strip_suffix('Z')?;
    if !digits.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let (year, rest) = match (tag, digits.len()) {
        (0x17, 12) => {
            let yy: u32 = digits[..2].parse().ok()?;
            (if yy >= 50 { 1900 + yy } else { 2000 + yy }, &digits[2..])
        }
        (0x18, 14) => (digits[..4].parse().ok()?, &digits[4..]),
        _ => return None,
    };
    Some(format!(
        "{year:04}-{}-{}T{}:{}:{}Z",
        &rest[0..2],
        &rest[2..4],
        &rest[4..6],
        &rest[6..8],
        &rest[8..10]
    ))
}

fn der_string(tag: u8, content: &[u8]) -> Option<String> {
    match tag {
        // UTF8String, PrintableString, IA5String, TeletexString (read as Latin-1), VisibleString
        0x0c | 0x13 | 0x16 | 0x1a => String::from_utf8(content.to_vec()).ok(),
        0x14 => Some(content.iter().map(|b| char::from(*b)).collect()),
        // BMPString: UTF-16BE
        0x1e => {
            let units: Vec<u16> = content
                .as_chunks::<2>()
                .0
                .iter()
                .map(|c| u16::from_be_bytes(*c))
                .collect();
            String::from_utf16(&units).ok()
        }
        _ => None,
    }
}

const DN_NAMES: [(&[u8], &str); 6] = [
    (&[0x55, 0x04, 0x03], "CN"),
    (&[0x55, 0x04, 0x0a], "O"),
    (&[0x55, 0x04, 0x0b], "OU"),
    (&[0x55, 0x04, 0x07], "L"),
    (&[0x55, 0x04, 0x08], "ST"),
    (&[0x55, 0x04, 0x06], "C"),
];

/// "CN=example.com, O=Example" (CN, O, OU, L, ST, C, in that order).
fn der_name(content: &[u8]) -> Option<String> {
    let mut parts: Vec<(usize, String)> = Vec::new();
    let mut rdns = content;
    while let Some((0x31, set, rest)) = der(rdns) {
        rdns = rest;
        let mut attrs = set;
        while let Some((0x30, attr, rest)) = der(attrs) {
            attrs = rest;
            let Some((0x06, oid, value)) = der(attr) else {
                continue;
            };
            let Some(rank) = DN_NAMES.iter().position(|(o, _)| *o == oid) else {
                continue;
            };
            if let Some((tag, text, _)) = der(value) {
                if let Some(text) = der_string(tag, text) {
                    let clean: String = text
                        .chars()
                        .map(|c| if c.is_control() { ' ' } else { c })
                        .collect();
                    parts.push((rank, format!("{}={}", DN_NAMES[rank].1, clean.trim())));
                }
            }
        }
    }
    parts.sort_by_key(|(rank, _)| *rank);
    let text: String = parts
        .into_iter()
        .map(|(_, p)| p)
        .collect::<Vec<_>>()
        .join(", ")
        .chars()
        .take(300)
        .collect();
    (!text.is_empty()).then_some(text)
}

pub fn parse_certificate(der_bytes: &[u8]) -> CertInfo {
    fn inner(input: &[u8]) -> Option<CertInfo> {
        let (0x30, cert, _) = der(input)? else {
            return None;
        };
        let (0x30, tbs, _) = der(cert)? else {
            return None;
        };
        let (mut tag, _, mut next) = der(tbs)?;
        if tag == 0xa0 {
            // [0] version
            (tag, _, next) = der(next)?;
        }
        if tag != 0x02 {
            return None;
        }
        // serial, signature algorithm
        let (_, _, after_alg) = der(next)?;
        let (0x30, issuer, after_issuer) = der(after_alg)? else {
            return None;
        };
        let (0x30, validity, after_validity) = der(after_issuer)? else {
            return None;
        };
        let (_, _, not_after_field) = der(validity)?;
        let (time_tag, time, _) = der(not_after_field)?;
        let subject = match der(after_validity) {
            Some((0x30, subject, _)) => der_name(subject),
            _ => None,
        };
        Some(CertInfo {
            not_after: der_time(time_tag, time),
            issuer: der_name(issuer),
            subject,
        })
    }
    inner(der_bytes).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    // A self-signed test certificate (no key): C=TR, O=WECOMMANDER Test, CN=endpoint.test, until 2036-12-09 18:44:43 UTC.
    const TEST_CERT: &str = "MIIB8DCCAZWgAwIBAgIUXspgNz6R3QY24pW+zaD5ejQP66MwCgYIKoZIzj0EAwIwQDELMAkGA1UEBhMCVFIxGTAXBgNVBAoMEFdFQ09NTUFOREVSIFRlc3QxFjAUBgNVBAMMDWVuZHBvaW50LnRlc3QwHhcNMjYxMjEyMTg0NDQzWhcNMzYxMjA5MTg0NDQzWjBAMQswCQYDVQQGEwJUUjEZMBcGA1UECgwQV0VDT01NQU5ERVIgVGVzdDEWMBQGA1UEAwwNZW5kcG9pbnQudGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABLAFYmPubbCWRwZ7XJsfYZYsw/9HWnkBhuxxWP7JfYqhJ66P5p6imaLUZCgiqIoL+sWCfFlSMr2GWJyau+uLUu6jbTBrMB0GA1UdDgQWBBT21GICUIxPC1eEekQuj5I6qbGyRjAfBgNVHSMEGDAWgBT21GICUIxPC1eEekQuj5I6qbGyRjAPBgNVHRMBAf8EBTADAQH/MBgGA1UdEQQRMA+CDWVuZHBvaW50LnRlc3QwCgYIKoZIzj0EAwIDSQAwRgIhAO2cFaketLWcnfgkixHJdA0D4susLQnOoAK89X10i5i1AiEAgaRhpNIh9Ty+yc/d4+qxVE7T7rbemhDRnNTJA2bWb70=";

    #[test]
    fn reads_not_after_issuer_and_subject_from_der() {
        let der_bytes = base64::engine::general_purpose::STANDARD
            .decode(TEST_CERT)
            .unwrap();
        let info = parse_certificate(&der_bytes);
        assert_eq!(info.not_after.as_deref(), Some("2036-12-09T18:44:43Z"));
        assert_eq!(
            info.subject.as_deref(),
            Some("CN=endpoint.test, O=WECOMMANDER Test, C=TR")
        );
        assert_eq!(info.issuer, info.subject);
        assert_eq!(parse_certificate(&der_bytes[..40]), CertInfo::default());
        assert_eq!(parse_certificate(b""), CertInfo::default());
        assert_eq!(
            der_time(0x17, b"491231235959Z").as_deref(),
            Some("2049-12-31T23:59:59Z")
        );
        assert_eq!(
            der_time(0x17, b"991231235959Z").as_deref(),
            Some("1999-12-31T23:59:59Z")
        );
    }

    #[test]
    fn parses_targets_and_expected_statuses() {
        assert_eq!(
            parse_host_port("db.internal:5432", None),
            Some(("db.internal".into(), 5432))
        );
        assert_eq!(
            parse_host_port("[fe80::1]:22", None),
            Some(("fe80::1".into(), 22))
        );
        assert_eq!(
            parse_host_port("example.com", Some(443)),
            Some(("example.com".into(), 443))
        );
        assert_eq!(parse_host_port("example.com", None), None);
        assert_eq!(parse_host_port("a b:1", None), None);
        assert_eq!(parse_host_port("a.example:0", None), None);
        assert_eq!(parse_host_port("a.example:99999", None), None);
        assert!(status_matches(204, None));
        assert!(status_matches(302, Some(&json!("2xx-3xx"))));
        assert!(!status_matches(302, Some(&json!("2xx"))));
        assert!(status_matches(404, Some(&json!(404))));
        assert!(!status_matches(200, Some(&json!(404))));
    }

    #[test]
    fn the_action_reads_the_gateway_shape() {
        let action: crate::protocol::AgentAction = serde_json::from_value(json!({
            "kind": "endpoint_check", "checkKind": "http", "target": "http://10.0.0.5/health", "timeoutMs": 5000,
            "http": {"method": "GET", "expectStatus": "2xx", "contains": "ok", "followRedirects": true}
        }))
        .unwrap();
        assert_eq!(action.kind_name(), "endpoint_check");
        assert_eq!(action.risk(), crate::protocol::Risk::Low);
        let back: crate::protocol::AgentAction =
            serde_json::from_value(serde_json::to_value(&action).unwrap()).unwrap();
        assert_eq!(back, action);
    }

    async fn serve_http(response: &'static str) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = socket.read(&mut buf).await;
                let _ = socket.write_all(response.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });
        port
    }

    #[tokio::test]
    async fn tcp_checks_time_a_connect_and_name_a_refusal() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let ok = check_tcp("127.0.0.1", port, Duration::from_secs(2)).await;
        assert!(ok.ok && ok.latency_ms.is_some() && ok.error.is_none());
        drop(listener);
        let refused = check_tcp("127.0.0.1", port, Duration::from_secs(2)).await;
        assert_eq!(refused.error.as_deref(), Some("connection_refused"));
        let value = refused.to_value();
        assert_eq!(
            value,
            json!({"ok": false, "latencyMs": null, "error": "connection_refused"})
        );
    }

    #[tokio::test]
    async fn http_checks_status_and_contains_without_returning_the_body() {
        let port = serve_http(
            "HTTP/1.1 200 OK\r\nContent-Length: 17\r\nConnection: close\r\n\r\nstatus: all is ok",
        )
        .await;
        let url = format!("http://127.0.0.1:{port}/health");
        let opts = |contains: &str, expect: Value| EndpointHttp {
            method: Some("GET".into()),
            expect_status: Some(expect),
            contains: Some(contains.into()),
            follow_redirects: Some(true),
        };
        let ok = check_http(
            &url,
            Some(&opts("all is ok", json!("2xx"))),
            Duration::from_secs(3),
        )
        .await;
        assert!(ok.ok, "{ok:?}");
        assert_eq!(ok.status, Some(200));
        let value = execute(
            "http",
            &url,
            Some(3000),
            Some(&opts("all is ok", json!("2xx"))),
        )
        .await
        .unwrap();
        assert!(
            !value.to_string().contains("status: all"),
            "no body: {value}"
        );
        let missing = check_http(
            &url,
            Some(&opts("down", json!("2xx"))),
            Duration::from_secs(3),
        )
        .await;
        assert_eq!(missing.error.as_deref(), Some("content_mismatch"));
        let wrong = check_http(&url, Some(&opts("", json!(204))), Duration::from_secs(3)).await;
        assert_eq!(
            (wrong.ok, wrong.status, wrong.error.as_deref()),
            (false, Some(200), Some("unexpected_status"))
        );
        assert!(execute("icmp", "x", None, None).await.is_err());
        assert!(execute("tcp", "no-port", None, None).await.is_err());
    }
}
