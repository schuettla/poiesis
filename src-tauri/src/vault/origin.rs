//! Which page a saved login may be used on (`VLT-7`).
//!
//! A login is saved for one origin: scheme, host and port, nothing else. It works
//! on that origin and on the `www.` / bare pair of the same name, and nowhere
//! deeper. The point is that a page which only looks like the real site never gets
//! the password: `login.example.com`, `example.com.evil.net` and `http://` are all
//! different places.

use url::{Host, Url};

/// A domain or a URL as `scheme://host[:port]`. A bare domain gets `https`; `http`
/// is kept only for this computer. Path, query and fragment are dropped, and the
/// host is lower-case ASCII (an international name comes out in its `xn--` form).
pub fn normalise(input: &str) -> Result<String, String> {
    let text = input.trim();
    if text.is_empty() {
        return Err("Enter the website this login is for.".into());
    }
    let with_scheme = if text.contains("://") { text.to_string() } else { format!("https://{text}") };
    let url = Url::parse(&with_scheme).map_err(|_| "That is not a website address.".to_string())?;
    let scheme = url.scheme();
    if scheme != "https" && scheme != "http" {
        return Err("Saved logins need an https address.".into());
    }
    let host = match url.host() {
        Some(Host::Domain(d)) => d.to_ascii_lowercase(),
        Some(Host::Ipv4(a)) => a.to_string(),
        Some(Host::Ipv6(a)) => format!("[{a}]"),
        None => return Err("That is not a website address.".into()),
    };
    if scheme == "http" && !is_loopback(&host) {
        return Err("Saved logins need https, except on this computer.".into());
    }
    if !host.contains('.') && !is_loopback(&host) && !host.starts_with('[') {
        return Err("That is not a website address.".into());
    }
    Ok(match url.port() {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    })
}

fn is_loopback(host: &str) -> bool {
    host == "localhost"
        || host.ends_with(".localhost")
        || host == "[::1]"
        || host.parse::<std::net::Ipv4Addr>().is_ok_and(|a| a.octets()[0] == 127)
}

fn is_address(host: &str) -> bool {
    host.starts_with('[') || host.parse::<std::net::Ipv4Addr>().is_ok()
}

/// Whether a login saved for `saved` may be used on the page `page` (a URL).
pub fn matches(saved: &str, page: &str) -> bool {
    let (Ok(saved), Ok(page)) = (normalise(saved), normalise(page)) else { return false };
    let (Some((s_scheme, s_host, s_port)), Some((p_scheme, p_host, p_port))) = (split(&saved), split(&page)) else {
        return false;
    };
    if s_scheme != p_scheme || s_port != p_port {
        return false;
    }
    if s_host == p_host {
        return true;
    }
    // The www pair, and only for a name. Never for an address or this computer.
    if is_address(&s_host) || is_loopback(&s_host) || is_loopback(&p_host) {
        return false;
    }
    let bare = |h: &str| h.strip_prefix("www.").map(str::to_string);
    match (bare(&s_host), bare(&p_host)) {
        (Some(b), None) => b == p_host && !b.starts_with("www."),
        (None, Some(b)) => b == s_host && !b.starts_with("www."),
        _ => false,
    }
}

fn split(origin: &str) -> Option<(String, String, Option<u16>)> {
    let url = Url::parse(origin).ok()?;
    let host = match url.host()? {
        Host::Domain(d) => d.to_string(),
        Host::Ipv4(a) => a.to_string(),
        Host::Ipv6(a) => format!("[{a}]"),
    };
    Some((url.scheme().to_string(), host, url.port()))
}

/// The host to show a person: no scheme, and the port only when it is not the usual one.
pub fn host_of(origin: &str) -> String {
    match Url::parse(origin) {
        Ok(url) => {
            let host = url.host_str().unwrap_or(origin).to_string();
            match url.port() {
                Some(port) => format!("{host}:{port}"),
                None => host,
            }
        }
        Err(_) => origin.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_domain_or_a_url_becomes_an_origin() {
        assert_eq!(normalise("Example.COM").unwrap(), "https://example.com");
        assert_eq!(normalise("https://example.com/login?next=/a#x").unwrap(), "https://example.com");
        assert_eq!(normalise(" https://example.com:8443/x ").unwrap(), "https://example.com:8443");
    }

    #[test]
    fn http_is_for_this_computer_only() {
        assert!(normalise("http://example.com").is_err());
        assert_eq!(normalise("http://localhost:3000/a").unwrap(), "http://localhost:3000");
        assert_eq!(normalise("http://127.0.0.1:8080").unwrap(), "http://127.0.0.1:8080");
        assert_eq!(normalise("http://app.localhost").unwrap(), "http://app.localhost");
        assert_eq!(normalise("http://[::1]:5000/x").unwrap(), "http://[::1]:5000");
        assert!(normalise("ftp://example.com").is_err());
    }

    #[test]
    fn nonsense_is_refused_in_words() {
        assert!(normalise("").is_err());
        assert!(normalise("not a site").is_err());
        assert!(normalise("intranet").is_err());
    }

    #[test]
    fn an_international_name_comes_out_as_ascii() {
        assert_eq!(normalise("https://bücher.example").unwrap(), "https://xn--bcher-kva.example");
    }

    /// The path is ignored, the www pair matches, another subdomain, http and another port do not.
    #[test]
    fn a_login_works_on_its_origin_and_the_www_pair_and_nowhere_else() {
        let saved = "https://example.com";
        assert!(matches(saved, "https://example.com/account/login"));
        assert!(matches(saved, "https://www.example.com/"));
        assert!(matches("https://www.example.com", "https://example.com/x"));
        assert!(!matches(saved, "https://login.example.com/"));
        assert!(!matches(saved, "http://example.com/"));
        assert!(!matches(saved, "https://example.com:8443/"));
        assert!(!matches(saved, "https://example.com.evil.net/"));
        assert!(!matches(saved, "https://evilexample.com/"));
        assert!(!matches(saved, "https://www.www.example.com/"));
        assert!(!matches("https://www.www.example.com", "https://www.example.com/"));
    }

    #[test]
    fn a_lookalike_does_not_match() {
        assert!(!matches("https://paypal.com", "https://xn--pypal-4ve.com/"));
        assert!(!matches("https://apple.com", "https://аpple.com/"));
    }

    #[test]
    fn addresses_and_this_computer_have_no_www_pair() {
        assert!(matches("http://127.0.0.1:8080", "http://127.0.0.1:8080/x"));
        assert!(!matches("http://127.0.0.1:8080", "http://127.0.0.1:9090/x"));
        assert!(!matches("http://localhost", "http://www.localhost"));
        assert!(matches("http://[::1]:5000", "http://[::1]:5000/a"));
        assert!(!matches("https://203.0.113.5", "https://www.203.0.113.5"));
    }

    #[test]
    fn a_page_that_is_not_a_website_never_matches() {
        assert!(!matches("https://example.com", "about:blank"));
        assert!(!matches("https://example.com", ""));
    }

    #[test]
    fn the_host_is_shown_without_the_scheme() {
        assert_eq!(host_of("https://billing.example.com"), "billing.example.com");
        assert_eq!(host_of("http://localhost:3000"), "localhost:3000");
    }
}
