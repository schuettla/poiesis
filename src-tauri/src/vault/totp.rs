//! Authenticator codes, worked out by the app (`VLT-8`, RFC 6238).
//!
//! A login may carry the key a site gave for its authenticator app: an
//! `otpauth://totp/...` link or the plain setup key. The key is sealed like the
//! password. The code is computed when a sign-in asks for one; the model never sees
//! the key or the code.

use data_encoding::BASE32_NOPAD;
use hmac::{Hmac, Mac};
use sha1::Sha1;
use sha2::{Sha256, Sha512};

macro_rules! mac_of {
    ($digest:ty, $key:expr, $data:expr) => {{
        let mut mac = <Hmac<$digest> as Mac>::new_from_slice($key).expect("HMAC takes a key of any length");
        mac.update($data);
        mac.finalize().into_bytes().to_vec()
    }};
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Algo {
    Sha1,
    Sha256,
    Sha512,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Totp {
    secret: Vec<u8>,
    algo: Algo,
    digits: u32,
    period: u64,
}

const BAD_KEY: &str = "That authenticator key is not one I can use. Paste the setup key or the otpauth:// link the site showed.";

impl Totp {
    /// Read an `otpauth://totp/...` link or a plain setup key. A plain key is
    /// base32; spaces and dashes are dropped and the case does not matter.
    pub fn parse(text: &str) -> Result<Totp, String> {
        let text = text.trim();
        if text.is_empty() {
            return Err(BAD_KEY.into());
        }
        if text.to_ascii_lowercase().starts_with("otpauth://") {
            return Self::from_uri(text);
        }
        Self::build(text, Algo::Sha1, 6, 30)
    }

    fn from_uri(text: &str) -> Result<Totp, String> {
        let url = url::Url::parse(text).map_err(|_| BAD_KEY.to_string())?;
        if url.host_str().map(str::to_ascii_lowercase).as_deref() != Some("totp") {
            return Err("Only authenticator links of the totp kind work here.".into());
        }
        let (mut secret, mut algo, mut digits, mut period) = (None, Algo::Sha1, 6u32, 30u64);
        for (k, v) in url.query_pairs() {
            match k.to_ascii_lowercase().as_str() {
                "secret" => secret = Some(v.to_string()),
                "algorithm" => {
                    algo = match v.to_ascii_uppercase().as_str() {
                        "SHA1" => Algo::Sha1,
                        "SHA256" => Algo::Sha256,
                        "SHA512" => Algo::Sha512,
                        _ => return Err(BAD_KEY.into()),
                    }
                }
                "digits" => digits = v.parse().map_err(|_| BAD_KEY.to_string())?,
                "period" => period = v.parse().map_err(|_| BAD_KEY.to_string())?,
                _ => {}
            }
        }
        Self::build(&secret.ok_or_else(|| BAD_KEY.to_string())?, algo, digits, period)
    }

    fn build(key: &str, algo: Algo, digits: u32, period: u64) -> Result<Totp, String> {
        if !(6..=8).contains(&digits) || !(10..=300).contains(&period) {
            return Err(BAD_KEY.into());
        }
        let clean: String = key
            .chars()
            .filter(|c| !c.is_whitespace() && *c != '-')
            .collect::<String>()
            .trim_end_matches('=')
            .to_ascii_uppercase();
        let secret = BASE32_NOPAD.decode(clean.as_bytes()).map_err(|_| BAD_KEY.to_string())?;
        if secret.is_empty() {
            return Err(BAD_KEY.into());
        }
        Ok(Totp { secret, algo, digits, period })
    }

    /// The code at `unix_seconds`.
    pub fn code(&self, unix_seconds: u64) -> String {
        let counter = (unix_seconds / self.period).to_be_bytes();
        let mac = match self.algo {
            Algo::Sha1 => mac_of!(Sha1, &self.secret, &counter),
            Algo::Sha256 => mac_of!(Sha256, &self.secret, &counter),
            Algo::Sha512 => mac_of!(Sha512, &self.secret, &counter),
        };
        let offset = (mac[mac.len() - 1] & 0x0f) as usize;
        let bin = u32::from_be_bytes([mac[offset] & 0x7f, mac[offset + 1], mac[offset + 2], mac[offset + 3]]);
        let code = bin % 10u32.pow(self.digits);
        format!("{code:0width$}", width = self.digits as usize)
    }

    /// The code now.
    pub fn now(&self) -> String {
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        self.code(secs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// RFC 6238 Appendix B: the seed is the ASCII key repeated to the hash's block length.
    fn rfc(algo: Algo, seed: &[u8], t: u64) -> String {
        let key = BASE32_NOPAD.encode(seed);
        Totp::build(&key, algo, 8, 30).unwrap().code(t)
    }

    #[test]
    fn the_rfc_6238_vectors_hold() {
        let s1 = b"12345678901234567890";
        let s256 = b"12345678901234567890123456789012";
        let s512 = b"1234567890123456789012345678901234567890123456789012345678901234";
        let cases: [(u64, &str, &str, &str); 6] = [
            (59, "94287082", "46119246", "90693936"),
            (1111111109, "07081804", "68084774", "25091201"),
            (1111111111, "14050471", "67062674", "99943326"),
            (1234567890, "89005924", "91819424", "93441116"),
            (2000000000, "69279037", "90698825", "38618901"),
            (20000000000, "65353130", "77737706", "47863826"),
        ];
        for (t, a, b, c) in cases {
            assert_eq!(rfc(Algo::Sha1, s1, t), a, "sha1 at {t}");
            assert_eq!(rfc(Algo::Sha256, s256, t), b, "sha256 at {t}");
            assert_eq!(rfc(Algo::Sha512, s512, t), c, "sha512 at {t}");
        }
    }

    #[test]
    fn a_plain_setup_key_is_read_with_spaces_dashes_and_any_case() {
        let a = Totp::parse("jbsw y3dp-ehpk 3pxp").unwrap();
        let b = Totp::parse("JBSWY3DPEHPK3PXP").unwrap();
        assert_eq!(a, b);
        assert_eq!(a.code(59).len(), 6);
    }

    #[test]
    fn an_otpauth_link_carries_its_own_settings() {
        let t = Totp::parse(
            "otpauth://totp/Example:me@example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Example&algorithm=SHA1&digits=8&period=30",
        )
        .unwrap();
        assert_eq!(t.code(59), "94287082");
    }

    #[test]
    fn a_bad_key_is_refused_in_words() {
        assert!(Totp::parse("").is_err());
        assert!(Totp::parse("not base32 !!").is_err());
        assert!(Totp::parse("otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP").is_err());
        assert!(Totp::parse("otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=9").is_err());
        assert!(Totp::parse("otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=5").is_err());
        assert!(Totp::parse("otpauth://totp/x?issuer=Example").is_err());
        assert!(Totp::parse("otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&algorithm=MD5").is_err());
    }

    #[test]
    fn a_code_keeps_its_leading_zeros() {
        // 8 digits at T = 1111111109 starts with a zero.
        assert_eq!(rfc(Algo::Sha1, b"12345678901234567890", 1111111109), "07081804");
    }
}
