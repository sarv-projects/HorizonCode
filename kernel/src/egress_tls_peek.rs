//! Read-only TLS ClientHello SNI parse (TS `egress-tls-peek.ts` parity).

const TLS_CONTENT_HANDSHAKE: u8 = 0x16;
const HANDSHAKE_CLIENT_HELLO: u8 = 0x01;
const EXT_SERVER_NAME: u16 = 0x0000;
const EXT_ENCRYPTED_CLIENT_HELLO: u16 = 0xFE0D;
const SNI_HOST_NAME: u8 = 0;

/// Enforcement verdict for a peeked ClientHello (ruling **1278**).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientHelloVerdict {
    /// SNI (when present) matches the CONNECT authority host; no ECH.
    Ok,
    /// Encrypted Client Hello present: the inner SNI is unverifiable by
    /// peeking, so a peek-enforcing proxy must refuse the tunnel.
    EchPresent,
    /// SNI present but differs from the CONNECT authority host.
    SniMismatch(String),
}

fn normalize_host_for_compare(host: &str) -> String {
    host.trim().trim_end_matches('.').to_ascii_lowercase()
}

/// Extensions of the first complete ClientHello as `(type, data_start, data_end)`
/// ranges into `bytes`; `None` until a whole hello record is buffered (or the
/// bytes are not a ClientHello at all).
fn client_hello_extensions(bytes: &[u8]) -> Option<Vec<(u16, usize, usize)>> {
    if bytes.len() < 5 || bytes[0] != TLS_CONTENT_HANDSHAKE {
        return None;
    }
    let record_len = u16::from_be_bytes([bytes[3], bytes[4]]) as usize;
    if bytes.len() < 5 + record_len {
        return None;
    }
    let handshake = &bytes[5..5 + record_len];
    if handshake.len() < 4 || handshake[0] != HANDSHAKE_CLIENT_HELLO {
        return None;
    }
    let hello_len =
        ((handshake[1] as usize) << 16) | ((handshake[2] as usize) << 8) | handshake[3] as usize;
    if handshake.len() < 4 + hello_len {
        return None;
    }
    let body_start = 5 + 4;
    let body = &bytes[body_start..body_start + hello_len];
    let mut offset = 0usize;
    if body.len() < 2 + 32 + 1 {
        return None;
    }
    offset += 2; // client_version
    offset += 32; // random
    let session_id_len = body[offset] as usize;
    offset += 1 + session_id_len;
    if body.len() < offset + 2 {
        return None;
    }
    let cipher_suites_len = u16::from_be_bytes([body[offset], body[offset + 1]]) as usize;
    offset += 2 + cipher_suites_len;
    if body.len() < offset + 1 {
        return None;
    }
    let compression_len = body[offset] as usize;
    offset += 1 + compression_len;
    if body.len() < offset + 2 {
        return None;
    }
    let extensions_len = u16::from_be_bytes([body[offset], body[offset + 1]]) as usize;
    offset += 2;
    let extensions_end = offset + extensions_len;
    if body.len() < extensions_end {
        return None;
    }
    let mut out = Vec::new();
    while offset + 4 <= extensions_end {
        let ext_type = u16::from_be_bytes([body[offset], body[offset + 1]]);
        offset += 2;
        let ext_data_len = u16::from_be_bytes([body[offset], body[offset + 1]]) as usize;
        offset += 2;
        if offset + ext_data_len > extensions_end {
            return None;
        }
        out.push((ext_type, body_start + offset, body_start + offset + ext_data_len));
        offset += ext_data_len;
    }
    Some(out)
}

/// `true` when a complete ClientHello carries an ECH extension (0xFE0D).
#[allow(dead_code)]
#[allow(dead_code)]
pub fn client_hello_has_ech(bytes: &[u8]) -> bool {
    match client_hello_extensions(bytes) {
        Some(exts) => exts.iter().any(|(ty, _, _)| *ty == EXT_ENCRYPTED_CLIENT_HELLO),
        None => false,
    }
}

/// Verdict for a peeked ClientHello against the CONNECT authority host.
/// `None` until a complete hello is buffered.
pub fn client_hello_verdict(bytes: &[u8], authority_host: &str) -> Option<ClientHelloVerdict> {
    let exts = client_hello_extensions(bytes)?;
    if exts.iter().any(|(ty, _, _)| *ty == EXT_ENCRYPTED_CLIENT_HELLO) {
        return Some(ClientHelloVerdict::EchPresent);
    }
    for (ty, start, end) in &exts {
        if *ty == EXT_SERVER_NAME {
            if let Some(host) = parse_server_name_extension(&bytes[*start..*end]) {
                if normalize_host_for_compare(&host) != normalize_host_for_compare(authority_host) {
                    return Some(ClientHelloVerdict::SniMismatch(host));
                }
                return Some(ClientHelloVerdict::Ok);
            }
        }
    }
    Some(ClientHelloVerdict::Ok)
}

pub fn tls_peek_enabled_from_env() -> bool {
    match std::env::var("HZ_EGRESS_TLS_PEEK") {
        Ok(raw) => {
            let s = raw.trim();
            s == "1" || s.eq_ignore_ascii_case("true")
        }
        Err(_) => false,
    }
}

/// Best-effort SNI hostname from a TLS record buffer (first ClientHello only).
pub fn parse_tls_client_hello_sni(bytes: &[u8]) -> Option<String> {
    for (ty, start, end) in client_hello_extensions(bytes)? {
        if ty == EXT_SERVER_NAME {
            if let Some(host) = parse_server_name_extension(&bytes[start..end]) {
                return Some(host);
            }
        }
    }
    None
}

fn parse_server_name_extension(ext_data: &[u8]) -> Option<String> {
    if ext_data.len() < 2 {
        return None;
    }
    let list_len = u16::from_be_bytes([ext_data[0], ext_data[1]]) as usize;
    if ext_data.len() < 2 + list_len {
        return None;
    }
    let mut pos = 2usize;
    let list_end = 2 + list_len;
    while pos + 3 <= list_end {
        let name_type = ext_data[pos];
        pos += 1;
        let name_len = u16::from_be_bytes([ext_data[pos], ext_data[pos + 1]]) as usize;
        pos += 2;
        if pos + name_len > list_end {
            return None;
        }
        if name_type == SNI_HOST_NAME {
            return std::str::from_utf8(&ext_data[pos..pos + name_len])
                .ok()
                .map(|s| s.to_string());
        }
        pos += name_len;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tls_client_hello_with_sni(hostname: &str) -> Vec<u8> {
        let host_bytes = hostname.as_bytes();
        let sni_entry_len = 3 + host_bytes.len();
        let sni_list_len = 2 + sni_entry_len;
        let sni_ext_len = 4 + sni_list_len;

        let mut sni_ext = vec![0u8; sni_ext_len];
        sni_ext[0..2].copy_from_slice(&EXT_SERVER_NAME.to_be_bytes());
        sni_ext[2..4].copy_from_slice(&(sni_list_len as u16).to_be_bytes());
        sni_ext[4..6].copy_from_slice(&(sni_entry_len as u16).to_be_bytes());
        sni_ext[6] = SNI_HOST_NAME;
        sni_ext[7..9].copy_from_slice(&(host_bytes.len() as u16).to_be_bytes());
        sni_ext[9..9 + host_bytes.len()].copy_from_slice(host_bytes);

        let session_id_len = 0usize;
        let cipher_suites: [u8; 2] = [0x13, 0x01];
        let compression: [u8; 1] = [0x00];
        let hello_body_len = 2
            + 32
            + 1
            + session_id_len
            + 2
            + cipher_suites.len()
            + 1
            + compression.len()
            + 2
            + sni_ext_len;
        let mut hello_body = vec![0u8; hello_body_len];
        let mut o = 0usize;
        hello_body[o..o + 2].copy_from_slice(&0x0303u16.to_be_bytes());
        o += 2;
        hello_body[o..o + 32].fill(0xab);
        o += 32;
        hello_body[o] = session_id_len as u8;
        o += 1;
        hello_body[o..o + 2].copy_from_slice(&(cipher_suites.len() as u16).to_be_bytes());
        o += 2;
        hello_body[o..o + cipher_suites.len()].copy_from_slice(&cipher_suites);
        o += cipher_suites.len();
        hello_body[o] = compression.len() as u8;
        o += 1;
        hello_body[o..o + compression.len()].copy_from_slice(&compression);
        o += compression.len();
        hello_body[o..o + 2].copy_from_slice(&(sni_ext_len as u16).to_be_bytes());
        o += 2;
        hello_body[o..o + sni_ext_len].copy_from_slice(&sni_ext);

        let handshake_len = 4 + hello_body.len();
        let mut handshake = vec![0u8; handshake_len];
        handshake[0] = HANDSHAKE_CLIENT_HELLO;
        handshake[1] = ((hello_body.len() >> 16) & 0xff) as u8;
        handshake[2] = ((hello_body.len() >> 8) & 0xff) as u8;
        handshake[3] = (hello_body.len() & 0xff) as u8;
        handshake[4..].copy_from_slice(&hello_body);

        let mut record = vec![0u8; 5 + handshake.len()];
        record[0] = TLS_CONTENT_HANDSHAKE;
        record[1] = 0x03;
        record[2] = 0x01;
        record[3..5].copy_from_slice(&(handshake.len() as u16).to_be_bytes());
        record[5..].copy_from_slice(&handshake);
        record
    }

    #[test]
    fn parse_sni_matches_fixture_shape() {
        let host = "tls-peek.hermetic.test";
        let record = tls_client_hello_with_sni(host);
        assert_eq!(parse_tls_client_hello_sni(&record).as_deref(), Some(host));
    }

    #[test]
    fn parse_returns_none_for_short_buffer() {
        assert!(parse_tls_client_hello_sni(&[0x16, 0x03, 0x01]).is_none());
    }

    fn client_hello_with_exts(exts: &[(u16, Vec<u8>)]) -> Vec<u8> {
        let mut ext_block = Vec::new();
        for (ty, data) in exts {
            ext_block.extend_from_slice(&ty.to_be_bytes());
            ext_block.extend_from_slice(&(data.len() as u16).to_be_bytes());
            ext_block.extend_from_slice(data);
        }
        let session_id_len = 0usize;
        let cipher_suites: [u8; 2] = [0x13, 0x01];
        let compression: [u8; 1] = [0x00];
        let hello_body_len =
            2 + 32 + 1 + session_id_len + 2 + cipher_suites.len() + 1 + compression.len() + 2 + ext_block.len();
        let mut hello_body = vec![0u8; hello_body_len];
        let mut o = 0usize;
        hello_body[o..o + 2].copy_from_slice(&0x0303u16.to_be_bytes());
        o += 2;
        hello_body[o..o + 32].fill(0xab);
        o += 32;
        hello_body[o] = session_id_len as u8;
        o += 1;
        hello_body[o..o + 2].copy_from_slice(&(cipher_suites.len() as u16).to_be_bytes());
        o += 2;
        hello_body[o..o + cipher_suites.len()].copy_from_slice(&cipher_suites);
        o += cipher_suites.len();
        hello_body[o] = compression.len() as u8;
        o += 1;
        hello_body[o..o + compression.len()].copy_from_slice(&compression);
        o += compression.len();
        hello_body[o..o + 2].copy_from_slice(&(ext_block.len() as u16).to_be_bytes());
        o += 2;
        hello_body[o..o + ext_block.len()].copy_from_slice(&ext_block);

        let mut handshake = vec![0u8; 4 + hello_body.len()];
        handshake[0] = HANDSHAKE_CLIENT_HELLO;
        handshake[1] = ((hello_body.len() >> 16) & 0xff) as u8;
        handshake[2] = ((hello_body.len() >> 8) & 0xff) as u8;
        handshake[3] = (hello_body.len() & 0xff) as u8;
        handshake[4..].copy_from_slice(&hello_body);

        let mut record = vec![0u8; 5 + handshake.len()];
        record[0] = TLS_CONTENT_HANDSHAKE;
        record[1] = 0x03;
        record[2] = 0x01;
        record[3..5].copy_from_slice(&(handshake.len() as u16).to_be_bytes());
        record[5..].copy_from_slice(&handshake);
        record
    }

    fn sni_ext(hostname: &str) -> Vec<u8> {
        // RFC 6066 ext data: list_len [= 3 + host], name_type, name_len, host.
        let host_bytes = hostname.as_bytes();
        let mut data = Vec::new();
        data.extend_from_slice(&((3 + host_bytes.len()) as u16).to_be_bytes());
        data.push(SNI_HOST_NAME);
        data.extend_from_slice(&(host_bytes.len() as u16).to_be_bytes());
        data.extend_from_slice(host_bytes);
        data
    }

    #[test]
    fn verdict_ok_for_matching_sni() {
        let hello = client_hello_with_exts(&[(EXT_SERVER_NAME, sni_ext("api.example.com"))]);
        assert_eq!(
            client_hello_verdict(&hello, "api.example.com"),
            Some(ClientHelloVerdict::Ok)
        );
        // case / trailing-dot insensitive
        assert_eq!(
            client_hello_verdict(&hello, "API.example.com."),
            Some(ClientHelloVerdict::Ok)
        );
    }

    #[test]
    fn verdict_ech_present_even_when_sni_matches() {
        let hello = client_hello_with_exts(&[
            (EXT_SERVER_NAME, sni_ext("api.example.com")),
            (EXT_ENCRYPTED_CLIENT_HELLO, vec![0xAA; 9]),
        ]);
        assert_eq!(
            client_hello_verdict(&hello, "api.example.com"),
            Some(ClientHelloVerdict::EchPresent)
        );
        assert!(client_hello_has_ech(&hello));
        assert!(!client_hello_has_ech(&client_hello_with_exts(&[(
            EXT_SERVER_NAME,
            sni_ext("api.example.com")
        )])));
    }

    #[test]
    fn verdict_sni_mismatch_names_the_sni() {
        let hello = client_hello_with_exts(&[(EXT_SERVER_NAME, sni_ext("evil.test"))]);
        assert_eq!(
            client_hello_verdict(&hello, "api.example.com"),
            Some(ClientHelloVerdict::SniMismatch("evil.test".to_string()))
        );
    }

    #[test]
    fn verdict_none_until_hello_complete() {
        let hello = client_hello_with_exts(&[(EXT_SERVER_NAME, sni_ext("api.example.com"))]);
        assert_eq!(client_hello_verdict(&hello[..10], "api.example.com"), None);
        assert_eq!(client_hello_verdict(&[0x16, 0x03, 0x01], "api.example.com"), None);
        assert!(!client_hello_has_ech(&hello[..10]));
    }
}
