use serde::Deserialize;
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};

pub(super) enum ProbeResult {
    Compatible { pid: Option<u32> },
    Conflict(String),
    Free,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServiceStatus {
    service: String,
    protocol_version: u32,
    pid: Option<u32>,
}

fn request(port: u16, request_line: &str) -> io::Result<Vec<u8>> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(350))
        .map_err(|_| io::ErrorKind::NotConnected)?;
    let timeout = Duration::from_millis(500);
    stream.set_write_timeout(Some(timeout))?;
    let request =
        format!("{request_line} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes())?;

    let deadline = Instant::now() + timeout;
    let mut response = Vec::new();
    let mut buffer = [0; 4096];
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or(io::ErrorKind::TimedOut)?;
        stream.set_read_timeout(Some(remaining))?;
        let count = stream.read(&mut buffer)?;
        if count == 0 {
            return Ok(response);
        }
        if response.len() + count > 1024 * 1024 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        response.extend_from_slice(&buffer[..count]);
    }
}

fn read_line<'a>(bytes: &mut &'a [u8]) -> Option<&'a str> {
    let end = bytes.windows(2).position(|pair| pair == b"\r\n")?;
    let line = std::str::from_utf8(&bytes[..end]).ok()?;
    *bytes = &bytes[end + 2..];
    Some(line)
}

fn decode_chunked(mut bytes: &[u8]) -> Option<Vec<u8>> {
    // Chunk sizes count bytes, and a boundary may split a UTF-8 code point.
    let mut body = Vec::new();
    loop {
        let size = read_line(&mut bytes)?.split(';').next()?.trim();
        if !size.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        let size = usize::from_str_radix(size, 16).ok()?;
        if size == 0 {
            loop {
                let trailer = read_line(&mut bytes)?;
                if trailer.is_empty() {
                    return bytes.is_empty().then_some(body);
                }
                trailer.split_once(':')?;
            }
        }
        body.extend_from_slice(bytes.get(..size)?);
        bytes = bytes[size..].strip_prefix(b"\r\n")?;
    }
}

fn parse_http_status_json(mut response: &[u8]) -> Option<ServiceStatus> {
    let mut status = read_line(&mut response)?.split_ascii_whitespace();
    if !matches!(status.next()?, "HTTP/1.0" | "HTTP/1.1") || status.next()? != "200" {
        return None;
    }
    let mut chunked = false;
    let mut length = None;
    loop {
        let line = read_line(&mut response)?;
        if line.is_empty() {
            break;
        }
        let (name, value) = line.split_once(':')?;
        if name.eq_ignore_ascii_case("transfer-encoding") {
            if chunked || !value.trim().eq_ignore_ascii_case("chunked") {
                return None;
            }
            chunked = true;
        } else if name.eq_ignore_ascii_case("content-length") {
            length = Some(value.trim().parse::<usize>().ok()?);
        }
    }
    let decoded;
    let body = if chunked {
        decoded = decode_chunked(response)?;
        decoded.as_slice()
    } else {
        if length.is_some_and(|size| size != response.len()) {
            return None;
        }
        response
    };
    let status: ServiceStatus = serde_json::from_slice(body).ok()?;
    (status.service == "rhythm-reader" && status.protocol_version == 1 && status.pid != Some(0))
        .then_some(status)
}

pub(super) fn probe_service(port: u16) -> ProbeResult {
    match request(port, "GET /api/v1/status") {
        Ok(response) => {
            if let Some(status) = parse_http_status_json(&response) {
                return ProbeResult::Compatible { pid: status.pid };
            }
        }
        // Windows may time out before reporting ECONNREFUSED on an unused local port.
        Err(error) if error.kind() == io::ErrorKind::NotConnected => return ProbeResult::Free,
        Err(_) => {}
    }
    ProbeResult::Conflict(format!(
        "端口 {port} 已占用，无法确认 Rhythm Reader v1 服务，请用 --port 更换端口"
    ))
}

pub(super) fn stop_capture(port: u16) {
    let _ = request(port, "POST /api/v1/stop");
}

#[cfg(test)]
mod tests {
    use super::*;

    const JSON: &str =
        r#"{"service":"rhythm-reader","protocolVersion":1,"pid":456,"source":"投屏"}"#;

    #[test]
    fn http_status_with_and_without_content_length() {
        let headers = [
            "HTTP/1.0 200 OK\r\n".to_string(),
            format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n", JSON.len()),
        ];
        for header in headers {
            let response = format!("{header}\r\n{JSON}");
            assert_eq!(
                parse_http_status_json(response.as_bytes()).unwrap().pid,
                Some(456)
            );
        }
    }

    #[test]
    fn http_chunked_status_with_extensions_trailers_and_split_utf8() {
        let mut response = b"HTTP/1.1 200 OK\r\ntransfer-encoding: Chunked\r\n\r\n".to_vec();
        let (first, last) = JSON.as_bytes().split_at(JSON.find('投').unwrap() + 1);
        for bytes in [first, last] {
            write!(response, "{:X};ext=1\r\n", bytes.len()).unwrap();
            response.extend_from_slice(bytes);
            response.extend_from_slice(b"\r\n");
        }
        response.extend_from_slice(b"0\r\nX-End: 1\r\n\r\n");
        assert_eq!(parse_http_status_json(&response).unwrap().pid, Some(456));
        response.pop();
        assert!(parse_http_status_json(&response).is_none());
    }

    #[test]
    fn rejects_invalid_http_or_incompatible_service() {
        for response in [
            format!("HTTP/1.1 409 Conflict\r\n\r\n{JSON}"),
            format!("HTTP/1.1 2000 OK\r\n\r\n{JSON}"),
            format!("HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\n{JSON}"),
            format!(
                "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nFFFFFFFFFFFFFFFF\r\n{JSON}"
            ),
            format!(
                "HTTP/1.0 200 OK\r\n\r\n{}",
                JSON.replace("rhythm-reader", "other")
            ),
            format!("HTTP/1.0 200 OK\r\n\r\n{}", JSON.replace(":1,", ":2,")),
            format!(
                "HTTP/1.0 200 OK\r\n\r\n{}",
                JSON.replace("456", "4294967297")
            ),
            "HTTP/1.0 200 OK\r\n\r\n{bad json".into(),
        ] {
            assert!(
                parse_http_status_json(response.as_bytes()).is_none(),
                "{response}"
            );
        }
    }
}
