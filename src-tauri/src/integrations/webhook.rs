use crate::error::{AppError, IntegrationErrorCode, NetworkErrorCode};
use crate::network::guard::NetworkGuard;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::time::Duration;
use url::{Host, Url};

type HmacSha256 = Hmac<Sha256>;

/// Longest wait for the name lookup. The connection has its own limit.
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(30);

/// Longest a delivery may take, from connecting to the end of the answer.
const DELIVERY_TIMEOUT: Duration = Duration::from_secs(30);

/// How much of an error answer is read for the error message.
const ERROR_BODY_LIMIT: usize = 4 * 1024;

/// Configuration for outgoing webhooks.
pub struct WebhookConfig {
    pub url: String,
    pub secret: Option<String>,
}

/// Decide how a delivery is signed from what the keychain answered.
///
/// `Ok(None)` means no secret is configured and the request goes unsigned. A
/// secret that may exist but cannot be used is an error, so that nothing is
/// sent without the signature the receiver expects. Where there is no keychain
/// (`keychain_available` is false) no secret can ever have been saved.
pub fn signing_secret(
    lookup: Result<Option<String>, AppError>,
    keychain_available: bool,
) -> Result<Option<String>, AppError> {
    match lookup {
        Ok(Some(secret)) if secret.is_empty() => Err(config_error(
            "The stored webhook signing secret is empty, so nothing was sent. \
             Save the secret again.",
        )),
        Ok(secret) => Ok(secret),
        Err(_) if !keychain_available => Ok(None),
        Err(e) => Err(config_error(format!(
            "The webhook signing secret could not be read, so nothing was sent. Unlock the \
             keychain or allow WhisperDesk to use it, then try again. ({e})"
        ))),
    }
}

fn config_error(message: impl Into<String>) -> AppError {
    AppError::IntegrationError {
        code: IntegrationErrorCode::ConfigurationMissing,
        message: message.into(),
    }
}

/// Compute HMAC-SHA256 hex digest of the given body using the provided secret.
fn compute_signature(secret: &str, body: &[u8]) -> Result<String, AppError> {
    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).map_err(|e| AppError::IntegrationError {
            code: IntegrationErrorCode::ConfigurationMissing,
            message: format!("Invalid HMAC key: {}", e),
        })?;
    mac.update(body);
    let result = mac.finalize();
    let bytes = result.into_bytes();
    Ok(hex::encode(bytes))
}

/// Why a webhook must not be delivered to `ip`, or `None` for an address on the
/// public internet.
fn blocked_address_class(ip: IpAddr) -> Option<&'static str> {
    match ip {
        IpAddr::V4(ip) => blocked_ipv4_class(ip),
        IpAddr::V6(ip) => blocked_ipv6_class(ip),
    }
}

fn blocked_ipv4_class(ip: Ipv4Addr) -> Option<&'static str> {
    if ip.is_loopback() {
        Some("loopback")
    } else if ip.is_private() {
        Some("private")
    } else if ip.is_link_local() {
        Some("link-local")
    } else if ip.octets()[0] == 0 {
        // 0.0.0.0/8, "this network".
        Some("unspecified")
    } else if matches!(ip.octets(), [100, 64..=127, ..]) {
        // 100.64.0.0/10, used behind carrier-grade NAT and by overlay networks.
        Some("shared address space")
    } else {
        None
    }
}

fn blocked_ipv6_class(ip: Ipv6Addr) -> Option<&'static str> {
    let segments = ip.segments();
    if ip.is_loopback() {
        Some("loopback")
    } else if ip.is_unspecified() {
        Some("unspecified")
    } else if ip.is_unique_local() {
        Some("unique-local")
    } else if ip.is_unicast_link_local() {
        Some("link-local")
    } else if segments[0] & 0xffc0 == 0xfec0 || segments[..3] == [0x64, 0xff9b, 1] {
        // The retired site-local range, and NAT64 for use inside one network.
        Some("private")
    } else {
        carried_ipv4(ip).and_then(blocked_ipv4_class)
    }
}

/// The IPv4 address that traffic for some IPv6 forms ends up at.
fn carried_ipv4(ip: Ipv6Addr) -> Option<Ipv4Addr> {
    match ip.segments() {
        // IPv4-mapped and IPv4-compatible, IPv4-translated, NAT64 and 6to4.
        [0, 0, 0, 0, 0, 0 | 0xffff, high, low]
        | [0, 0, 0, 0, 0xffff, 0, high, low]
        | [0x64, 0xff9b, 0, 0, 0, 0, high, low]
        | [0x2002, high, low, ..] => Some(Ipv4Addr::from((u32::from(high) << 16) | u32::from(low))),
        _ => None,
    }
}

/// `localhost` and every name under it mean this machine.
fn is_localhost_name(domain: &str) -> bool {
    let name = domain.trim_end_matches('.').to_ascii_lowercase();
    name == "localhost" || name.ends_with(".localhost")
}

/// Check what the URL alone can tell: the scheme, and that the host is neither a
/// name for this machine nor an internal address. The parser has already turned
/// decimal, octal, hexadecimal and shortened IPv4 forms into ordinary ones.
pub fn validate_webhook_url(raw: &str) -> Result<Url, AppError> {
    let url = Url::parse(raw).map_err(|e| config_error(format!("Invalid webhook URL: {}", e)))?;

    // Only HTTPS allowed
    if url.scheme() != "https" {
        return Err(config_error(format!(
            "Webhook URL must use https scheme, got '{}'",
            url.scheme()
        )));
    }

    let blocked = match url.host() {
        None => return Err(config_error("Webhook URL must include a host")),
        Some(Host::Domain(domain)) => is_localhost_name(domain).then_some("this machine"),
        Some(Host::Ipv4(ip)) => blocked_address_class(ip.into()),
        Some(Host::Ipv6(ip)) => blocked_address_class(ip.into()),
    };

    if let Some(class) = blocked {
        return Err(config_error(format!(
            "Webhook URL targets a blocked internal host: {} ({class})",
            url.host_str().unwrap_or_default()
        )));
    }

    Ok(url)
}

/// Fire a webhook by POSTing a JSON payload to the configured URL.
///
/// If a secret is configured, the request includes an `X-Webhook-Signature`
/// header containing `sha256={hex_digest}`. Only hosts on the public internet
/// are accepted and redirects are not followed.
pub async fn fire_webhook(
    config: &WebhookConfig,
    event: &str,
    payload: serde_json::Value,
    guard: &NetworkGuard,
) -> Result<(), AppError> {
    fire_webhook_with(config, event, payload, guard, system_resolve).await
}

/// Look a host name up with the system resolver, as the HTTP client would.
async fn system_resolve(host: String, port: u16) -> std::io::Result<Vec<SocketAddr>> {
    let lookup = tokio::task::spawn_blocking(move || {
        (host.as_str(), port)
            .to_socket_addrs()
            .map(Iterator::collect)
    });
    tokio::time::timeout(LOOKUP_TIMEOUT, lookup)
        .await
        .map_err(|_| std::io::Error::from(std::io::ErrorKind::TimedOut))?
        .map_err(std::io::Error::other)?
}

async fn fire_webhook_with<R, F>(
    config: &WebhookConfig,
    event: &str,
    payload: serde_json::Value,
    guard: &NetworkGuard,
    resolve: R,
) -> Result<(), AppError>
where
    R: FnOnce(String, u16) -> F,
    F: Future<Output = std::io::Result<Vec<SocketAddr>>>,
{
    if config.url.is_empty() {
        return Err(config_error("Webhook URL cannot be empty"));
    }

    let url = validate_webhook_url(&config.url)?;
    // Before the lookup, so that offline and local-only mode cause no traffic.
    guard.check_url(&url)?;
    let destination = check_destination(url, resolve).await?;

    let body = serde_json::json!({
        "event": event,
        "payload": payload,
        "timestamp": chrono::Utc::now().to_rfc3339(),
    });

    let body_bytes = serde_json::to_vec(&body).map_err(|e| AppError::IntegrationError {
        code: IntegrationErrorCode::ApiError,
        message: format!("Failed to serialize webhook body: {}", e),
    })?;

    let signature = match &config.secret {
        Some(secret) if !secret.is_empty() => Some(compute_signature(secret, &body_bytes)?),
        _ => None,
    };

    deliver(
        destination,
        event,
        body_bytes,
        signature,
        guard,
        DELIVERY_TIMEOUT,
    )
    .await
}

/// A webhook URL that passed every check, with the addresses its host name may
/// be connected to. An IP literal needs no lookup and has none.
struct Destination {
    url: Url,
    addresses: Vec<SocketAddr>,
}

/// Look a host name up once and refuse it if any answer is an internal address.
/// The delivery connects to these answers and nothing else.
async fn check_destination<R, F>(url: Url, resolve: R) -> Result<Destination, AppError>
where
    R: FnOnce(String, u16) -> F,
    F: Future<Output = std::io::Result<Vec<SocketAddr>>>,
{
    // `validate_webhook_url` has already judged an IP literal.
    let Some(name) = url.domain().map(str::to_string) else {
        return Ok(Destination {
            url,
            addresses: Vec::new(),
        });
    };
    let unreachable = |reason: String| AppError::NetworkError {
        code: NetworkErrorCode::ConnectionFailed,
        message: format!("Webhook host {name} {reason}, so nothing was sent."),
    };

    let port = url.port_or_known_default().unwrap_or(443);
    let addresses = resolve(name.clone(), port)
        .await
        .map_err(|e| unreachable(format!("could not be looked up ({e})")))?;
    if addresses.is_empty() {
        return Err(unreachable("has no address".into()));
    }
    for address in &addresses {
        if let Some(class) = blocked_address_class(address.ip()) {
            return Err(config_error(format!(
                "Webhook host {name} resolves to {} ({class}), so nothing was sent.",
                address.ip()
            )));
        }
    }

    Ok(Destination { url, addresses })
}

/// POST the body to a checked destination. A redirect is not followed: it would
/// take the payload and its signature to a host that was never checked.
async fn deliver(
    destination: Destination,
    event: &str,
    body: Vec<u8>,
    signature: Option<String>,
    guard: &NetworkGuard,
    timeout: Duration,
) -> Result<(), AppError> {
    let Destination { url, addresses } = destination;
    let guard = guard.without_redirects(url.domain().map(|name| (name, addresses.as_slice())))?;

    let mut req = guard
        .client()
        .post(url)
        .timeout(timeout)
        .header("Content-Type", "application/json")
        .header("X-Webhook-Event", event);

    if let Some(signature) = signature {
        req = req.header("X-Webhook-Signature", format!("sha256={}", signature));
    }

    let resp = guard.request(req.body(body)).await?;
    let status = resp.status();

    if status.is_redirection() {
        return Err(AppError::IntegrationError {
            code: IntegrationErrorCode::ApiError,
            message: format!(
                "The webhook endpoint answered {status}. Redirects are not followed, so \
                 nothing was delivered to the new location. Enter the final URL instead."
            ),
        });
    }

    if !status.is_success() {
        let error_text = start_of_body(resp).await;
        return Err(AppError::IntegrationError {
            code: IntegrationErrorCode::ApiError,
            message: format!("Webhook returned error ({}): {}", status, error_text),
        });
    }

    Ok(())
}

/// The first [`ERROR_BODY_LIMIT`] bytes of an answer. The rest is left unread,
/// so an endpoint cannot make the app take in an endless error page.
async fn start_of_body(mut response: reqwest::Response) -> String {
    let mut body = Vec::new();
    // Stops at the limit, at the end, or where the answer breaks off.
    while body.len() < ERROR_BODY_LIMIT {
        let Ok(Some(chunk)) = response.chunk().await else {
            break;
        };
        let room = ERROR_BODY_LIMIT - body.len();
        body.extend_from_slice(&chunk[..chunk.len().min(room)]);
    }
    String::from_utf8_lossy(&body).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::StorageErrorCode;
    use crate::settings::NetworkPolicy;
    use std::future::{ready, Ready};
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    type Lookup = Ready<std::io::Result<Vec<SocketAddr>>>;

    fn hook(url: &str) -> Url {
        Url::parse(url).unwrap()
    }

    /// A name lookup that answers with these addresses, on the port asked for.
    fn answers(addresses: &[&str]) -> impl FnOnce(String, u16) -> Lookup {
        let addresses: Vec<IpAddr> = addresses.iter().map(|ip| ip.parse().unwrap()).collect();
        move |_host, port| {
            ready(Ok(addresses
                .into_iter()
                .map(|ip| SocketAddr::new(ip, port))
                .collect()))
        }
    }

    /// The address must be refused both when written in the URL and when a host
    /// name turns out to have it.
    async fn assert_internal(address: &str) {
        let literal = match address.parse::<IpAddr>().unwrap() {
            IpAddr::V4(ip) => format!("https://{ip}/hook"),
            IpAddr::V6(ip) => format!("https://[{ip}]/hook"),
        };
        assert!(
            validate_webhook_url(&literal).is_err(),
            "{literal} was accepted"
        );

        let url = hook("https://internal.webhook.test/hook");
        match check_destination(url, answers(&[address])).await {
            Ok(_) => panic!("a name resolving to {address} was accepted"),
            Err(error) => assert!(error.to_string().contains("nothing was sent"), "{error}"),
        }
    }

    async fn read_request(stream: &mut TcpStream) -> String {
        let mut data = Vec::new();
        let mut buffer = [0u8; 1024];
        loop {
            let read = stream.read(&mut buffer).await.unwrap_or(0);
            data.extend_from_slice(&buffer[..read]);
            let text = String::from_utf8_lossy(&data);
            let complete = text.split_once("\r\n\r\n").is_some_and(|(head, body)| {
                let head = head.to_ascii_lowercase();
                let length = head
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length:"))
                    .and_then(|value| value.trim().parse::<usize>().ok());
                body.len() >= length.unwrap_or(0)
            });
            if complete || read == 0 {
                return text.into_owned();
            }
        }
    }

    /// A local server that records every request and answers each with `status`.
    async fn server(status: &str, headers: &str) -> (SocketAddr, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let response =
            format!("HTTP/1.1 {status}\r\n{headers}Content-Length: 0\r\nConnection: close\r\n\r\n");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&requests);
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let request = read_request(&mut stream).await;
                recorded.lock().unwrap().push(request);
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });
        (address, requests)
    }

    /// A local server that reads a request, sends `reply` and then says nothing
    /// more, leaving the connection open.
    async fn stalling_server(reply: String) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                read_request(&mut stream).await;
                let _ = stream.write_all(reply.as_bytes()).await;
                std::future::pending::<()>().await;
            }
        });
        address
    }

    /// Deliver to a local endpoint. Fails the test, instead of hanging it, when
    /// the delivery never comes back.
    async fn deliver_to(endpoint: SocketAddr, timeout: Duration) -> Result<(), AppError> {
        let guard = NetworkGuard::new(NetworkPolicy::AllowAll).unwrap();
        let destination = Destination {
            url: hook(&format!("http://{endpoint}/hook")),
            addresses: Vec::new(),
        };
        let delivery = deliver(
            destination,
            "transcript.completed",
            b"{}".to_vec(),
            None,
            &guard,
            timeout,
        );
        tokio::time::timeout(Duration::from_secs(10), delivery)
            .await
            .expect("the delivery never came back")
    }

    #[test]
    fn signature_matches_the_rfc_4231_vector() {
        assert_eq!(
            compute_signature("Jefe", b"what do ya want for nothing?").unwrap(),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[tokio::test]
    async fn rejects_loopback_destinations() {
        for address in ["127.0.0.1", "127.255.255.254", "::1"] {
            assert_internal(address).await;
        }
    }

    #[tokio::test]
    async fn rejects_private_destinations() {
        for address in [
            "10.0.0.1",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "fec0::1",
        ] {
            assert_internal(address).await;
        }
    }

    #[tokio::test]
    async fn rejects_shared_address_space_destinations() {
        for address in [
            "100.64.0.1",
            "100.100.100.100",
            "100.127.255.255",
            "::ffff:100.64.0.1",
        ] {
            assert_internal(address).await;
        }
        // Only 100.64.0.0/10: what surrounds it is public.
        for url in ["https://100.63.255.255/", "https://100.128.0.0/"] {
            assert!(validate_webhook_url(url).is_ok(), "{url} was refused");
        }
    }

    #[tokio::test]
    async fn rejects_link_local_destinations() {
        for address in ["169.254.169.254", "169.254.0.1", "fe80::1", "febf::1"] {
            assert_internal(address).await;
        }
    }

    #[tokio::test]
    async fn rejects_unique_local_destinations() {
        for address in ["fc00::1", "fd12:3456:789a::1"] {
            assert_internal(address).await;
        }
    }

    #[tokio::test]
    async fn rejects_unspecified_destinations() {
        for address in ["0.0.0.0", "0.1.2.3", "::"] {
            assert_internal(address).await;
        }
    }

    #[tokio::test]
    async fn rejects_ipv4_mapped_destinations() {
        for address in [
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "::ffff:10.0.0.1",
            "::ffff:192.168.1.1",
            "::ffff:0.0.0.0",
        ] {
            assert_internal(address).await;
        }
    }

    #[tokio::test]
    async fn rejects_ipv6_forms_that_carry_an_internal_ipv4_address() {
        for address in [
            "::127.0.0.1",        // IPv4-compatible
            "::ffff:0:127.0.0.1", // IPv4-translated
            "64:ff9b::7f00:1",    // NAT64
            "64:ff9b::a00:1",
            "64:ff9b:1::808:808", // NAT64 prefix for local use
            "2002:7f00:1::1",     // 6to4
            "2002:c0a8:101::1",
        ] {
            assert_internal(address).await;
        }
    }

    #[test]
    fn rejects_ipv4_written_in_other_notations() {
        // The URL parser turns each of these into an ordinary IPv4 address.
        for url in [
            "https://2130706433/",
            "https://0x7f000001/",
            "https://017700000001/",
            "https://0x7f.0.0.1/",
            "https://0177.0.0.1/",
            "https://127.1/",
            "https://127.0.0.1./",
            "https://%31%32%37.0.0.1/",
            "https://\u{ff11}\u{ff12}\u{ff17}.0.0.1/",
            "https://2852039166/",
            "https://0xa9fea9fe/",
            "https://0/",
        ] {
            assert!(validate_webhook_url(url).is_err(), "{url} was accepted");
        }
    }

    #[test]
    fn rejects_localhost_names() {
        for url in [
            "https://localhost/",
            "https://LOCALHOST/",
            "https://localhost./",
            "https://api.localhost/",
            "https://Api.LocalHost./",
        ] {
            assert!(validate_webhook_url(url).is_err(), "{url} was accepted");
        }
        // Only the reserved label counts.
        for url in [
            "https://localhost.example.com/",
            "https://notlocalhost.example.com/",
        ] {
            assert!(validate_webhook_url(url).is_ok(), "{url} was refused");
        }
    }

    #[tokio::test]
    async fn accepts_public_destinations() {
        for url in [
            "https://93.184.216.34/hook",
            "https://8.8.8.8:8443/hook",
            "https://[2606:4700:4700::1111]/hook",
            "https://[::ffff:8.8.8.8]/hook",
            "https://[64:ff9b::808:808]/hook",
            "https://[2002:808:808::1]/hook",
        ] {
            assert!(validate_webhook_url(url).is_ok(), "{url} was refused");
        }

        // A host name may be connected to exactly what the lookup gave.
        let destination = check_destination(
            hook("https://hooks.example.com/x"),
            answers(&["93.184.216.34", "2606:4700:4700::1111"]),
        )
        .await
        .unwrap();
        assert_eq!(
            destination.addresses,
            [
                "93.184.216.34:443".parse::<SocketAddr>().unwrap(),
                "[2606:4700:4700::1111]:443".parse().unwrap(),
            ]
        );
    }

    #[tokio::test]
    async fn one_internal_address_among_public_ones_rejects_the_name() {
        let result = check_destination(
            hook("https://hooks.example.com/"),
            answers(&["93.184.216.34", "10.0.0.5"]),
        )
        .await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn name_without_an_address_sends_nothing() {
        let failing =
            |_: String, _: u16| -> Lookup { ready(Err(std::io::Error::other("no such host"))) };
        let url = "https://hooks.example.com/";
        for result in [
            check_destination(hook(url), failing).await,
            check_destination(hook(url), answers(&[])).await,
        ] {
            match result {
                Ok(_) => panic!("accepted a host without an address"),
                Err(error) => assert!(error.to_string().contains("nothing was sent"), "{error}"),
            }
        }
    }

    #[tokio::test]
    async fn nothing_is_sent_to_a_name_that_resolves_inside() {
        let (address, requests) = server("200 OK", "").await;
        let config = WebhookConfig {
            url: format!("https://internal.webhook.test:{}/hook", address.port()),
            secret: None,
        };
        let guard = NetworkGuard::new(NetworkPolicy::AllowAll).unwrap();

        let error = fire_webhook_with(
            &config,
            "transcript.completed",
            serde_json::json!({}),
            &guard,
            answers(&["127.0.0.1"]),
        )
        .await
        .expect_err("a name that resolves to this machine");

        assert!(
            error.to_string().contains("resolves to 127.0.0.1"),
            "{error}"
        );
        assert!(requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn network_policy_is_applied_before_the_name_is_looked_up() {
        let config = WebhookConfig {
            url: "https://hooks.example.com/".into(),
            secret: None,
        };
        for policy in [NetworkPolicy::Offline, NetworkPolicy::LocalOnly] {
            let guard = NetworkGuard::new(policy).unwrap();
            let lookup = |_: String, _: u16| -> Lookup { panic!("the name was looked up") };
            let result = fire_webhook_with(
                &config,
                "transcript.completed",
                serde_json::json!({}),
                &guard,
                lookup,
            )
            .await;
            assert!(matches!(
                result,
                Err(AppError::NetworkError {
                    code: NetworkErrorCode::PolicyBlocked,
                    ..
                })
            ));
        }
    }

    #[tokio::test]
    async fn redirect_is_not_followed() {
        let (elsewhere, followed) = server("200 OK", "").await;
        let location = format!("Location: http://{elsewhere}/\r\n");
        let (endpoint, _) = server("307 Temporary Redirect", &location).await;
        let guard = NetworkGuard::new(NetworkPolicy::AllowAll).unwrap();
        // Plain http and a loopback address: `deliver` is past the URL checks.
        let destination = Destination {
            url: hook(&format!("http://{endpoint}/hook")),
            addresses: Vec::new(),
        };

        let result = deliver(
            destination,
            "transcript.completed",
            b"{}".to_vec(),
            Some("abc".into()),
            &guard,
            DELIVERY_TIMEOUT,
        )
        .await;

        assert!(
            followed.lock().unwrap().is_empty(),
            "the payload went on to the redirect target"
        );
        let error = result.expect_err("a redirect is a failed delivery");
        assert!(
            error.to_string().contains("Redirects are not followed"),
            "{error}"
        );
    }

    #[tokio::test]
    async fn delivery_gives_up_on_an_endpoint_that_does_not_answer() {
        let endpoint = stalling_server(String::new()).await;

        let result = deliver_to(endpoint, Duration::from_millis(500)).await;

        assert!(
            matches!(
                result,
                Err(AppError::NetworkError {
                    code: NetworkErrorCode::Timeout,
                    ..
                })
            ),
            "{result:?}"
        );
    }

    #[tokio::test]
    async fn only_the_start_of_an_error_answer_is_read() {
        // The answer claims ten megabytes, sends a little of it and stalls:
        // waiting for more than the limit would last until the timeout.
        let answer = format!(
            "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 10485760\r\n\r\n{}",
            "x".repeat(2 * ERROR_BODY_LIMIT)
        );
        let endpoint = stalling_server(answer).await;

        let result = deliver_to(endpoint, DELIVERY_TIMEOUT).await;

        let message = result.unwrap_err().to_string();
        assert!(
            message.contains("500 Internal Server Error"),
            "{message:.200}"
        );
        assert_eq!(message.matches('x').count(), ERROR_BODY_LIMIT);
    }

    #[tokio::test]
    async fn delivery_connects_to_the_checked_address() {
        let (address, requests) = server("200 OK", "").await;
        let guard = NetworkGuard::new(NetworkPolicy::AllowAll).unwrap();
        // ".test" never resolves, so arriving shows there was no second lookup.
        let destination = Destination {
            url: hook(&format!(
                "http://hooks.webhook.test:{}/hook",
                address.port()
            )),
            addresses: vec![address],
        };
        let body = br#"{"event":"x"}"#.to_vec();
        let signature = compute_signature("s3cret", &body).unwrap();

        deliver(
            destination,
            "transcript.completed",
            body,
            Some(signature.clone()),
            &guard,
            DELIVERY_TIMEOUT,
        )
        .await
        .unwrap();

        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        let request = requests[0].to_ascii_lowercase();
        assert!(request.starts_with("post /hook http/1.1\r\n"), "{request}");
        for header in [
            format!("host: hooks.webhook.test:{}", address.port()),
            "x-webhook-event: transcript.completed".into(),
            format!("x-webhook-signature: sha256={signature}"),
        ] {
            assert!(request.contains(&header), "{header} is missing: {request}");
        }
        assert!(requests[0].ends_with(r#"{"event":"x"}"#), "{request}");
    }

    #[test]
    fn test_compute_signature() {
        let sig = compute_signature("my_secret", b"hello world").unwrap();
        // Known HMAC-SHA256("my_secret", "hello world") hex
        assert!(!sig.is_empty());
        assert_eq!(sig.len(), 64); // SHA256 hex = 64 chars
    }

    #[test]
    fn test_compute_signature_deterministic() {
        let sig1 = compute_signature("key", b"data").unwrap();
        let sig2 = compute_signature("key", b"data").unwrap();
        assert_eq!(sig1, sig2);
    }

    fn keychain_failure() -> Result<Option<String>, AppError> {
        Err(AppError::StorageError {
            code: StorageErrorCode::IoError,
            message: "Keychain get failed: user interaction is not allowed".into(),
        })
    }

    #[test]
    fn unreadable_secret_stops_the_delivery() {
        let error = signing_secret(keychain_failure(), true)
            .expect_err("a keychain failure must not turn into an unsigned delivery");
        let message = error.to_string();
        assert!(message.contains("nothing was sent"), "{message}");
        assert!(
            message.contains("user interaction is not allowed"),
            "{message}"
        );
    }

    #[test]
    fn empty_secret_entry_stops_the_delivery() {
        let error = signing_secret(Ok(Some(String::new())), true)
            .expect_err("an entry that cannot sign must not turn into an unsigned delivery");
        assert!(error.to_string().contains("nothing was sent"), "{error}");
    }

    #[test]
    fn webhook_without_a_secret_is_delivered_unsigned() {
        assert_eq!(signing_secret(Ok(None), true).unwrap(), None);
        // Without a keychain no secret can ever have been saved.
        assert_eq!(signing_secret(keychain_failure(), false).unwrap(), None);
    }

    #[test]
    fn stored_secret_is_used_for_signing() {
        let secret = signing_secret(Ok(Some("s3cret".into())), true).unwrap();
        assert_eq!(secret.as_deref(), Some("s3cret"));
    }

    #[test]
    fn test_validate_webhook_url_https_allowed() {
        assert!(validate_webhook_url("https://hooks.example.com/webhook").is_ok());
    }

    #[test]
    fn test_validate_webhook_url_http_rejected() {
        assert!(validate_webhook_url("http://hooks.example.com/webhook").is_err());
    }

    #[test]
    fn test_validate_webhook_url_localhost_rejected() {
        assert!(validate_webhook_url("https://localhost/webhook").is_err());
        assert!(validate_webhook_url("https://127.0.0.1/webhook").is_err());
        assert!(validate_webhook_url("https://127.0.0.2/webhook").is_err());
        assert!(validate_webhook_url("https://[::1]/webhook").is_err());
        assert!(validate_webhook_url("https://0.0.0.0/webhook").is_err());
    }

    #[test]
    fn test_validate_webhook_url_internal_networks_rejected() {
        assert!(validate_webhook_url("https://10.0.0.1/webhook").is_err());
        assert!(validate_webhook_url("https://192.168.1.1/webhook").is_err());
        assert!(validate_webhook_url("https://172.16.0.1/webhook").is_err());
        assert!(validate_webhook_url("https://172.31.255.255/webhook").is_err());
        assert!(validate_webhook_url("https://169.254.169.254/latest/meta-data").is_err());
    }

    #[test]
    fn test_validate_webhook_url_172_outside_range_allowed() {
        // 172.15.x.x and 172.32.x.x are not RFC-1918
        assert!(validate_webhook_url("https://172.15.0.1/webhook").is_ok());
        assert!(validate_webhook_url("https://172.32.0.1/webhook").is_ok());
    }

    #[test]
    fn test_validate_webhook_url_link_local_ipv6_rejected() {
        assert!(validate_webhook_url("https://fe80::1/webhook").is_err());
        assert!(validate_webhook_url("https://[fe80::1]/webhook").is_err());
    }
}
