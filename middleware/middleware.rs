//! Middleware. Rust. The HTTP edge calls the Zig backend over HTTP.

use std::env;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};

pub struct Middleware {
    pub backend_host: String,
    pub backend_port: u16,
}

impl Middleware {
    pub fn new(backend_host: impl Into<String>, backend_port: u16) -> Self {
        Self {
            backend_host: backend_host.into(),
            backend_port,
        }
    }

    pub fn list_tasks(&self) -> Result<Vec<u8>, String> {
        let (status, body) = self.call("GET", "/tasks", &[])?;
        if status != 200 {
            return Err(format!("backend returned {status}"));
        }
        Ok(body)
    }

    pub fn run_task(&self, task_id: &str, body: &[u8]) -> Result<Vec<u8>, String> {
        if !valid_id(task_id) {
            return Err("invalid task id".into());
        }
        let path = format!("/tasks/{task_id}");
        let (status, response) = self.call("POST", &path, body)?;
        if status != 200 {
            return Err(format!(
                "backend returned {status}: {}",
                String::from_utf8_lossy(&response)
            ));
        }
        Ok(response)
    }

    fn call(&self, method: &str, path: &str, body: &[u8]) -> Result<(u16, Vec<u8>), String> {
        let mut stream = TcpStream::connect((self.backend_host.as_str(), self.backend_port))
            .map_err(|err| format!("backend is not reachable: {err}"))?;
        let request = format!(
            "{method} {path} HTTP/1.1\r\nHost: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            self.backend_host,
            body.len()
        );
        stream
            .write_all(request.as_bytes())
            .and_then(|_| stream.write_all(body))
            .map_err(|err| format!("backend write failed: {err}"))?;

        read_response(&mut stream)
    }
}

fn json_string(value: &str) -> String {
    let mut out = String::from("\"");
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn wants_stream(body: &[u8]) -> bool {
    let text = String::from_utf8_lossy(body);
    text.contains("SendStreamingMessage")
        || text.contains("\"stream\":true")
        || text.contains("\"stream\": true")
}

fn proxy_stream(middleware: &Middleware, path: &str, body: &[u8], client: &mut TcpStream) {
    let mut backend = match TcpStream::connect((middleware.backend_host.as_str(), middleware.backend_port)) {
        Ok(stream) => stream,
        Err(err) => {
            write_response(client, 502, "text/plain", format!("backend is not reachable: {err}").as_bytes());
            return;
        }
    };
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        middleware.backend_host,
        body.len()
    );
    if backend.write_all(request.as_bytes()).and_then(|_| backend.write_all(body)).is_err() {
        write_response(client, 502, "text/plain", b"backend write failed\n");
        return;
    }
    if let Err(message) = forward_backend_stream(&mut backend, client) {
        let _ = client.write_all(format!("{{\"error\":{}}}\n", json_string(&message)).as_bytes());
        let _ = client.flush();
    }
}

fn forward_backend_stream(backend: &mut TcpStream, client: &mut TcpStream) -> Result<(), String> {
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    let header_end = loop {
        let n = backend.read(&mut buf).map_err(|err| format!("backend read failed: {err}"))?;
        if n == 0 {
            return Err("backend closed before the response headers".into());
        }
        raw.extend_from_slice(&buf[..n]);
        if let Some(at) = raw.windows(4).position(|window| window == b"\r\n\r\n") {
            break at;
        }
        if raw.len() > 64 * 1024 {
            return Err("backend response headers too large".into());
        }
    };
    let header = std::str::from_utf8(&raw[..header_end]).map_err(|_| "backend headers were not text")?;
    let status: u16 = header
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse().ok())
        .ok_or_else(|| "backend status was missing".to_string())?;
    let mut chunked = false;
    let mut length = None;
    let mut content_type = "application/x-ndjson";
    for line in header.split("\r\n").skip(1) {
        let Some((name, value)) = line.split_once(':') else { continue };
        if name.eq_ignore_ascii_case("transfer-encoding") && value.to_ascii_lowercase().contains("chunked") {
            chunked = true;
        }
        if name.eq_ignore_ascii_case("content-length") {
            length = Some(value.trim().parse::<usize>().map_err(|_| "backend content-length was not a number")?);
        }
        if name.eq_ignore_ascii_case("content-type") {
            content_type = "application/x-ndjson";
            let _ = value;
        }
    }
    let mut pending = raw[header_end + 4..].to_vec();
    if status != 200 {
        let body = read_remaining(backend, &mut pending, chunked, length)?;
        write_response(client, status, "text/plain", &body);
        return Ok(());
    }
    let headers = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nConnection: close\r\n\r\n"
    );
    client.write_all(headers.as_bytes()).map_err(|err| err.to_string())?;
    client.flush().map_err(|err| err.to_string())?;
    if chunked {
        forward_chunked(backend, client, pending)
    } else {
        forward_plain(backend, client, pending, length)
    }
}

fn read_remaining(backend: &mut TcpStream, pending: &mut Vec<u8>, chunked: bool, length: Option<usize>) -> Result<Vec<u8>, String> {
    if chunked {
        let mut body = Vec::new();
        decode_chunked(backend, pending, |chunk| {
            body.extend_from_slice(chunk);
            Ok(())
        })?;
        return Ok(body);
    }
    let mut body = pending.clone();
    let mut buf = [0u8; 4096];
    if let Some(length) = length {
        while body.len() < length {
            let n = backend.read(&mut buf).map_err(|err| err.to_string())?;
            if n == 0 { break; }
            body.extend_from_slice(&buf[..n]);
        }
        body.truncate(length);
    } else {
        loop {
            let n = backend.read(&mut buf).map_err(|err| err.to_string())?;
            if n == 0 { break; }
            body.extend_from_slice(&buf[..n]);
        }
    }
    Ok(body)
}

fn forward_plain(backend: &mut TcpStream, client: &mut TcpStream, pending: Vec<u8>, length: Option<usize>) -> Result<(), String> {
    let mut sent = 0usize;
    if !pending.is_empty() {
        let slice = if let Some(length) = length { &pending[..pending.len().min(length)] } else { &pending[..] };
        client.write_all(slice).map_err(|err| err.to_string())?;
        client.flush().map_err(|err| err.to_string())?;
        sent += slice.len();
    }
    let mut buf = [0u8; 4096];
    loop {
        if let Some(length) = length {
            if sent >= length { break; }
        }
        let n = backend.read(&mut buf).map_err(|err| err.to_string())?;
        if n == 0 { break; }
        let take = if let Some(length) = length { n.min(length - sent) } else { n };
        client.write_all(&buf[..take]).map_err(|err| err.to_string())?;
        client.flush().map_err(|err| err.to_string())?;
        sent += take;
    }
    Ok(())
}

fn forward_chunked(backend: &mut TcpStream, client: &mut TcpStream, pending: Vec<u8>) -> Result<(), String> {
    let mut pending = pending;
    decode_chunked(backend, &mut pending, |chunk| {
        client.write_all(chunk).map_err(|err| err.to_string())?;
        client.flush().map_err(|err| err.to_string())?;
        Ok(())
    })
}

fn decode_chunked<F>(backend: &mut TcpStream, pending: &mut Vec<u8>, mut on_chunk: F) -> Result<(), String>
where
    F: FnMut(&[u8]) -> Result<(), String>,
{
    loop {
        let line = read_line(backend, pending)?;
        let size_text = line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16).map_err(|_| "backend chunk size was not hex".to_string())?;
        if size == 0 {
            return Ok(());
        }
        if size > 160 * 1024 * 1024 {
            return Err("backend response too large".into());
        }
        let chunk = read_exact(backend, pending, size)?;
        on_chunk(&chunk)?;
        let crlf = read_exact(backend, pending, 2)?;
        if crlf != b"\r\n" {
            return Err("backend chunk was missing its trailer".into());
        }
    }
}

fn read_line(backend: &mut TcpStream, pending: &mut Vec<u8>) -> Result<String, String> {
    loop {
        if let Some(at) = pending.windows(2).position(|window| window == b"\r\n") {
            let line = String::from_utf8(pending[..at].to_vec()).map_err(|_| "backend chunk header was not text".to_string())?;
            pending.drain(..at + 2);
            return Ok(line);
        }
        let mut buf = [0u8; 1024];
        let n = backend.read(&mut buf).map_err(|err| err.to_string())?;
        if n == 0 {
            return Err("backend closed during a chunk header".into());
        }
        pending.extend_from_slice(&buf[..n]);
        if pending.len() > 64 * 1024 {
            return Err("backend chunk header too large".into());
        }
    }
}

fn read_exact(backend: &mut TcpStream, pending: &mut Vec<u8>, size: usize) -> Result<Vec<u8>, String> {
    while pending.len() < size {
        let mut buf = [0u8; 4096];
        let n = backend.read(&mut buf).map_err(|err| err.to_string())?;
        if n == 0 {
            return Err("backend closed during a chunk".into());
        }
        pending.extend_from_slice(&buf[..n]);
    }
    let chunk = pending[..size].to_vec();
    pending.drain(..size);
    Ok(chunk)
}

fn read_response(stream: &mut TcpStream) -> Result<(u16, Vec<u8>), String> {
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    let header_end = loop {
        let n = stream
            .read(&mut buf)
            .map_err(|err| format!("backend read failed: {err}"))?;
        if n == 0 {
            return Err("backend closed before the response headers".into());
        }
        raw.extend_from_slice(&buf[..n]);
        if let Some(at) = raw.windows(4).position(|window| window == b"\r\n\r\n") {
            break at;
        }
        if raw.len() > 64 * 1024 {
            return Err("backend response headers too large".into());
        }
    };

    let header = std::str::from_utf8(&raw[..header_end]).map_err(|_| "backend headers were not text")?;
    let status = header
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse().ok())
        .ok_or_else(|| "backend status was missing".to_string())?;

    let mut length = None;
    for line in header.split("\r\n").skip(1) {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if name.eq_ignore_ascii_case("content-length") {
            length = Some(
                value
                    .trim()
                    .parse::<usize>()
                    .map_err(|_| "backend content-length was not a number")?,
            );
        }
    }

    let mut body = raw[header_end + 4..].to_vec();
    if let Some(length) = length {
        if length > 160 * 1024 * 1024 {
            return Err("backend response too large".into());
        }
        while body.len() < length {
            let n = stream
                .read(&mut buf)
                .map_err(|err| format!("backend read failed: {err}"))?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&buf[..n]);
        }
        if body.len() < length {
            return Err("backend response body was short".into());
        }
        body.truncate(length);
    } else {
        loop {
            let n = stream
                .read(&mut buf)
                .map_err(|err| format!("backend read failed: {err}"))?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&buf[..n]);
            if body.len() > 160 * 1024 * 1024 {
                return Err("backend response too large".into());
            }
        }
    }
    Ok((status, body))
}

fn read_request(stream: &mut TcpStream) -> Result<(String, String, Vec<u8>, String), String> {
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut buf).map_err(|err| err.to_string())?;
        if n == 0 {
            return Err("empty request".into());
        }
        raw.extend_from_slice(&buf[..n]);
        if let Some(at) = raw.windows(4).position(|window| window == b"\r\n\r\n") {
            break at;
        }
        if raw.len() > 64 * 1024 {
            return Err("request headers too large".into());
        }
    };

    let header = std::str::from_utf8(&raw[..header_end]).map_err(|_| "request headers were not text")?;
    let mut lines = header.split("\r\n");
    let request_line = lines.next().ok_or("missing request line")?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().ok_or("missing method")?.to_string();
    let path = parts.next().ok_or("missing path")?.to_string();
    let mut length = 0usize;
    let mut a2a_version = String::new();
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if name.eq_ignore_ascii_case("content-length") {
            length = value.trim().parse().map_err(|_| "bad content-length")?;
        }
        if name.eq_ignore_ascii_case("a2a-version") {
            a2a_version = value.trim().to_string();
        }
    }
    if length > 160 * 1024 * 1024 {
        return Err("request body too large".into());
    }

    let mut body = raw[header_end + 4..].to_vec();
    while body.len() < length {
        let n = stream.read(&mut buf).map_err(|err| err.to_string())?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&buf[..n]);
    }
    body.truncate(length);
    Ok((method, path, body, a2a_version))
}

fn write_json(stream: &mut TcpStream, status: u16, body: &[u8], extra: &str) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        502 => "Bad Gateway",
        _ => "Error",
    };
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{extra}\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
}

fn write_response(stream: &mut TcpStream, status: u16, content_type: &str, body: &[u8]) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        502 => "Bad Gateway",
        _ => "Error",
    };
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
}

fn handle(middleware: &Middleware, stream: &mut TcpStream) {
    let (method, path, body, a2a_version) = match read_request(stream) {
        Ok(request) => request,
        Err(message) => {
            write_response(stream, 400, "text/plain", message.as_bytes());
            return;
        }
    };

    if method == "GET" && path == "/health" {
        write_response(stream, 200, "text/plain", b"ok\n");
        return;
    }
    if method == "GET" && path == "/.well-known/agent-card.json" {
        match middleware.run_task("a2a", br#"{"action":"card"}"#) {
            Ok(card) => write_json(
                stream,
                200,
                &card,
                "Cache-Control: public, max-age=60\r\nETag: \"desk-a2a-0.1.0\"\r\n",
            ),
            Err(message) => write_response(stream, 502, "text/plain", message.as_bytes()),
        }
        return;
    }
    if method == "POST" && path == "/a2a" {
        let version = if a2a_version.is_empty() { "1.0" } else { a2a_version.as_str() };
        let rpc = String::from_utf8_lossy(&body);
        let envelope = format!(
            "{{\"action\":\"rpc\",\"version\":{},\"rpc\":{}}}",
            json_string(version),
            if rpc.trim().is_empty() { "null" } else { rpc.trim() }
        );
        if wants_stream(envelope.as_bytes()) {
            proxy_stream(middleware, "/tasks/a2a", envelope.as_bytes(), stream);
            return;
        }
        match middleware.run_task("a2a", envelope.as_bytes()) {
            Ok(output) => write_json(stream, 200, &output, ""),
            Err(message) => write_response(stream, 502, "text/plain", message.as_bytes()),
        }
        return;
    }
    if method == "GET" && path == "/tasks" {
        match middleware.list_tasks() {
            Ok(body) => write_response(stream, 200, "application/json", &body),
            Err(message) => write_response(stream, 502, "text/plain", message.as_bytes()),
        }
        return;
    }
    if method == "POST" && path.starts_with("/tasks/") {
        let task_id = &path["/tasks/".len()..];
        if wants_stream(&body) {
            if !valid_id(task_id) {
                write_response(stream, 400, "text/plain", b"invalid task id\n");
                return;
            }
            proxy_stream(middleware, path.as_str(), &body, stream);
            return;
        }
        match middleware.run_task(task_id, &body) {
            Ok(output) => write_response(stream, 200, "application/octet-stream", &output),
            Err(message) => write_response(stream, 502, "text/plain", message.as_bytes()),
        }
        return;
    }
    write_response(stream, 404, "text/plain", b"not found\n");
}

fn main() {
    let host = env::var("DESK_BACKEND_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let backend_port = env::var("DESK_BACKEND_PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(8787);
    let port = env::var("DESK_MIDDLEWARE_PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(8788);

    let middleware = Middleware::new(host, backend_port);
    let bind_host = env::var("DESK_MIDDLEWARE_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let listener = TcpListener::bind((bind_host.as_str(), port)).expect("middleware could not bind");
    println!("middleware listening on {bind_host}:{port}");
    for stream in listener.incoming() {
        match stream {
            Ok(mut stream) => handle(&middleware, &mut stream),
            Err(err) => eprintln!("accept failed: {err}"),
        }
    }
}
