//! GRIDA-SEC-004 — credential-free, fixed-origin HTTPS for Desktop examples.
use super::{ASSET_HOST, CATALOG};
use grida_registry::{Body, Transport, TransportError as Error, valid_registry};
use reqwest::{Client, StatusCode, Url, header};
use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};
use tokio::time::{Instant, timeout, timeout_at};

pub(super) struct Registry {
    deadline: Instant,
}

impl Registry {
    pub(super) fn new() -> Self {
        // A missing ZIP can trigger a second catalog read and download.
        // Share one network budget so Main still has time for cleanup.
        Self {
            deadline: Instant::now() + Duration::from_secs(600),
        }
    }
}

fn target(url: &str, catalog: bool) -> Result<Url, Error> {
    let parsed = Url::parse(url).map_err(|_| Error::Failed)?;
    if catalog {
        if url != CATALOG {
            return Err(Error::Failed);
        }
    } else if !valid_registry(url)
        || parsed.host_str() != Some(ASSET_HOST)
        || !parsed.path().ends_with("/project.zip")
    {
        return Err(Error::Failed);
    }
    Ok(parsed)
}

// Match the native CLI's address policy, including public DNS64 destinations.
fn public_address(address: IpAddr) -> bool {
    // RFC 6052's well-known DNS64 prefix carries an IPv4 destination. Validate
    // that destination too: admitting the prefix alone would allow private IPs.
    if let IpAddr::V6(ipv6) = address
        && ipv6.segments()[..6] == [0x64, 0xff9b, 0, 0, 0, 0]
    {
        let bytes = ipv6.octets();
        return public_address(IpAddr::V4(std::net::Ipv4Addr::new(
            bytes[12], bytes[13], bytes[14], bytes[15],
        )));
    }
    const DENIED: &[&str] = &[
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.0.0.0/24",
        "192.0.2.0/24",
        "192.88.99.0/24",
        "192.168.0.0/16",
        "198.18.0.0/15",
        "198.51.100.0/24",
        "203.0.113.0/24",
        "224.0.0.0/4",
        "240.0.0.0/4",
        "2001::/23",
        "2001:db8::/32",
        "2002::/16",
        "3fff::/20",
    ];
    (address.is_ipv4()
        || "2000::/3"
            .parse::<ipnet::IpNet>()
            .expect("constant network")
            .contains(&address))
        && !DENIED.iter().any(|net| {
            net.parse::<ipnet::IpNet>()
                .expect("constant network")
                .contains(&address)
        })
}

fn check_addresses(addresses: &[SocketAddr]) -> Result<(), Error> {
    if addresses.is_empty()
        || addresses.len() > 32
        || addresses.iter().any(|a| !public_address(a.ip()))
    {
        return Err(Error::Failed);
    }
    Ok(())
}

async fn request(url: &str, body: &mut Body<'_>) -> Result<(), Error> {
    let target = target(url, body.is_catalog())?;
    let host = target.host_str().ok_or(Error::Failed)?;
    let addresses = timeout(Duration::from_secs(5), tokio::net::lookup_host((host, 443)))
        .await
        .map_err(|_| Error::Failed)?
        .map_err(|_| Error::Failed)?
        .take(33)
        .collect::<Vec<_>>();
    check_addresses(&addresses)?;

    // A fresh client pins this answer for one request. The original DNS name
    // remains in the URL for SNI and platform certificate verification.
    let client = Client::builder()
        .tls_backend_rustls()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .resolve_to_addrs(host, &addresses)
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .build()
        .map_err(|_| Error::Failed)?;
    let mut response = client
        .get(target)
        .header(header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .map_err(|_| Error::Failed)?;
    match response.status() {
        StatusCode::OK => {}
        StatusCode::NOT_FOUND | StatusCode::GONE => return Err(Error::Missing),
        _ => return Err(Error::Failed),
    }
    if response
        .content_length()
        .is_some_and(|n| n > body.limit() as u64)
        || response
            .headers()
            .get_all(header::CONTENT_ENCODING)
            .iter()
            .any(|value| !value.as_bytes().eq_ignore_ascii_case(b"identity"))
    {
        return Err(Error::InvalidResponse);
    }
    while let Some(bytes) = response.chunk().await.map_err(|_| Error::InvalidResponse)? {
        body.write_chunk(&bytes).await?;
    }
    Ok(())
}

impl Transport for Registry {
    async fn get(&self, url: &str, body: &mut Body<'_>) -> Result<(), Error> {
        let deadline = if body.is_catalog() {
            self.deadline.min(Instant::now() + Duration::from_secs(15))
        } else {
            self.deadline
        };
        timeout_at(deadline, request(url, body))
            .await
            .unwrap_or(Err(Error::Failed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admits_only_the_catalog_and_its_distinct_asset_origin() {
        assert!(target(CATALOG, true).is_ok());
        assert!(target("https://grida.co/other", true).is_err());
        assert!(target(CATALOG, false).is_err());
        let zip = format!(
            "https://examples.grida.co/prefix/assets/{}/project.zip",
            "a".repeat(64)
        );
        assert!(target(&zip, false).is_ok());
        assert!(target(&zip, true).is_err());
        for url in [
            "http://examples.grida.co/project.zip",
            "https://examples.grida.co.example.com/project.zip",
            "https://examples.grida.co:1234/project.zip",
            "https://user@examples.grida.co/project.zip",
            "https://examples.grida.co/project.zip?token=x",
            "https://examples.grida.co/cover.webp",
        ] {
            assert!(target(url, false).is_err(), "{url}");
        }
    }

    #[test]
    fn rejects_the_entire_dns_answer_if_any_address_is_not_public() {
        let public = "1.1.1.1:443".parse().unwrap();
        assert!(check_addresses(&[public, "[2606:4700:4700::1111]:443".parse().unwrap()]).is_ok());
        assert!(check_addresses(&["[64:ff9b::101:101]:443".parse().unwrap()]).is_ok());
        assert!(check_addresses(&[]).is_err());
        assert!(check_addresses(&[public; 33]).is_err());
        for address in [
            "10.0.0.1",
            "127.0.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "192.168.1.1",
            "100.64.0.1",
            "203.0.113.1",
            "::1",
            "fd00::1",
            "fe80::1",
            "::ffff:127.0.0.1",
            "64:ff9b::192.168.1.1",
            "2001:db8::1",
        ] {
            assert!(
                check_addresses(&[public, SocketAddr::new(address.parse().unwrap(), 443)]).is_err(),
                "{address}"
            );
        }
    }
}
