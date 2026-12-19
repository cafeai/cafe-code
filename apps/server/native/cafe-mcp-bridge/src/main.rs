//! Lightweight single-threaded loopback stdio-to-HTTP relay for Cafe Code
//! MCP endpoints (`/mcp`, `/mcp/scheduling`, `/mcp/visualizations`).
//!
//! Preserves every security and protocol invariant of
//! `apps/server/src/mcp/localBridge.ts` and `privateFiles.ts` without spawning
//! an Electron/Node runtime:
//! - Strictly validates private `connection.json` on EVERY request (regular
//!   single-link file, `O_NOFOLLOW`, same `dev`/`ino`, owner `euid`, mode
//!   `& 0o077 == 0`, `<= 16 KiB`, exact size read, strict UTF-8, `zeroize`
//!   bearer token scrubbing).
//! - Loopback-only target: exact `http://127.0.0.1:<port><exact-path>` with no
//!   DNS, proxies, TLS, userinfo, query, fragment, leading-zero port, or
//!   redirects. Enforces exact `audience` for scheduling and visualization
//!   bridges.
//! - Line-delimited JSON-RPC 2.0 on stdin/stdout with 16 MiB message ceiling,
//!   max 4 concurrent in-flight requests, duplicate in-flight ID refusal,
//!   `notifications/cancelled` socket abort, stdin EOF/half-close abort of all
//!   in-flight requests (including while stdout is backpressured), zero
//!   mutation retries, and fixed sanitized error responses.

use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};
use std::env;
use std::io::{self, Write};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::path::Path;
use std::pin::Pin;
use std::process::ExitCode;
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::{Buf, Bytes};
use http::header::{ACCEPT, AUTHORIZATION, CONNECTION, CONTENT_LENGTH, CONTENT_TYPE, HOST};
use http::{HeaderName, HeaderValue, Method, Request, Version};
use http_body_util::{BodyExt, Full};
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use url::Url;
use zeroize::Zeroizing;

const MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
const MAX_CONNECTION_BYTES: usize = 16 * 1024;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_IN_FLIGHT: usize = 4;
const MAX_STDOUT_BACKPRESSURE: usize = 16 * 1024 * 1024;
const MAX_STDOUT_QUEUE_BYTES: usize = 33 * 1024 * 1024;
const SLOT_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const SLOT_IDLE_TIMEOUT: Duration = Duration::from_secs(300);
const DEFAULT_PROTOCOL_VERSION: &str = "2025-03-26";
const PROBE_REPLY: &[u8] = b"cafe-mcp-bridge-v1\n";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BridgeTarget {
    CafeCode,
    Scheduling,
    Visualizations,
}

impl BridgeTarget {
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "cafe-code" => Some(Self::CafeCode),
            "cafe-scheduling" => Some(Self::Scheduling),
            "cafe-visualizations" => Some(Self::Visualizations),
            _ => None,
        }
    }

    fn expected_path(self) -> &'static str {
        match self {
            Self::CafeCode => "/mcp",
            Self::Scheduling => "/mcp/scheduling",
            Self::Visualizations => "/mcp/visualizations",
        }
    }

    fn audience_name(self) -> &'static str {
        match self {
            Self::CafeCode => "cafe-code",
            Self::Scheduling => "cafe-scheduling",
            Self::Visualizations => "cafe-visualizations",
        }
    }

    fn fatal_message(self) -> &'static str {
        match self {
            Self::CafeCode => {
                "Cafe MCP bridge stopped. Check Settings \u{2192} MCP in Cafe Code.\n"
            }
            Self::Scheduling => {
                "The Cafe scheduling session disconnected. Resume the chat to reconnect.\n"
            }
            Self::Visualizations => {
                "The Cafe visualization session disconnected. Resume the chat to reconnect.\n"
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum RpcIdKey {
    String(String),
    Number(u64),
}

#[derive(Clone, Debug)]
struct RpcId {
    key: RpcIdKey,
    json_value: Value,
}

impl RpcId {
    fn from_value(value: &Value) -> Option<Self> {
        match value {
            Value::String(s) => Some(Self {
                key: RpcIdKey::String(s.clone()),
                json_value: Value::String(s.clone()),
            }),
            Value::Number(n) => {
                let f = n.as_f64()?;
                if !f.is_finite() {
                    return None;
                }
                let normalized = if f == 0.0 { 0.0_f64 } else { f };
                Some(Self {
                    key: RpcIdKey::Number(normalized.to_bits()),
                    json_value: Value::Number(n.clone()),
                })
            }
            _ => None,
        }
    }
}

struct BridgeConnection {
    port: u16,
    path: &'static str,
    token: Zeroizing<String>,
}

#[derive(Deserialize)]
struct RawConnectionFile {
    url: Value,
    token: Value,
    #[serde(default)]
    audience: Option<Value>,
}

fn is_valid_header_token(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

fn parse_loopback_url(raw: &str, expected_path: &str) -> Option<u16> {
    if raw.len() > 2048 {
        return None;
    }
    let parsed = Url::parse(raw).ok()?;
    if parsed.scheme() != "http"
        || parsed.host_str() != Some("127.0.0.1")
        || parsed.path() != expected_path
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let port = parsed.port()?;
    if port == 0 {
        return None;
    }
    // Reject leading-zero ports, embedded NULs, non-canonical host aliases, etc.
    if raw != format!("http://127.0.0.1:{port}{expected_path}") {
        return None;
    }
    Some(port)
}

#[cfg(unix)]
fn read_private_connection_bytes(connection_path: &Path) -> Option<Zeroizing<Vec<u8>>> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let c_path = CString::new(connection_path.as_os_str().as_bytes()).ok()?;
    let mut lst: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::lstat(c_path.as_ptr(), &mut lst) } != 0 {
        return None;
    }
    if (lst.st_mode & libc::S_IFMT) != libc::S_IFREG || lst.st_nlink != 1 {
        return None;
    }

    let fd = unsafe {
        libc::open(
            c_path.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return None;
    }

    struct FdGuard(libc::c_int);
    impl Drop for FdGuard {
        fn drop(&mut self) {
            unsafe {
                libc::close(self.0);
            }
        }
    }
    let _guard = FdGuard(fd);

    let mut fst: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut fst) } != 0 {
        return None;
    }
    let euid = unsafe { libc::geteuid() };
    if (fst.st_mode & libc::S_IFMT) != libc::S_IFREG
        || fst.st_dev != lst.st_dev
        || fst.st_ino != lst.st_ino
        || fst.st_nlink != 1
        || fst.st_size < 0
        || (fst.st_size as u64) > (MAX_CONNECTION_BYTES as u64)
        || fst.st_uid != euid
        || (fst.st_mode & 0o077) != 0
    {
        return None;
    }

    let expected = fst.st_size as usize;
    let mut raw = Zeroizing::new(vec![0u8; expected + 1]);
    let mut total = 0usize;
    while total < expected + 1 {
        let n = unsafe {
            libc::read(
                fd,
                raw[total..].as_mut_ptr().cast::<libc::c_void>(),
                (expected + 1) - total,
            )
        };
        if n < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return None;
        }
        if n == 0 {
            break;
        }
        total += n as usize;
    }
    if total != expected {
        return None;
    }
    raw.truncate(total);
    Some(raw)
}

#[cfg(not(unix))]
fn read_private_connection_bytes(connection_path: &Path) -> Option<Zeroizing<Vec<u8>>> {
    let meta = std::fs::symlink_metadata(connection_path).ok()?;
    if !meta.file_type().is_file() || meta.len() > MAX_CONNECTION_BYTES as u64 {
        return None;
    }
    let data = std::fs::read(connection_path).ok()?;
    if data.len() > MAX_CONNECTION_BYTES {
        return None;
    }
    Some(Zeroizing::new(data))
}

fn read_bridge_connection(
    connection_path: &Path,
    target: BridgeTarget,
) -> Option<BridgeConnection> {
    let raw = read_private_connection_bytes(connection_path)?;
    let raw_str = std::str::from_utf8(&raw).ok()?;
    let parsed: RawConnectionFile = serde_json::from_str(raw_str).ok()?;

    let url_str = parsed.url.as_str()?;
    let token_str = parsed.token.as_str()?;
    if token_str.len() < 32
        || token_str.len() > MAX_CONNECTION_BYTES
        || !is_valid_header_token(token_str)
    {
        return None;
    }
    let expected_path = target.expected_path();
    let port = parse_loopback_url(url_str, expected_path)?;

    if target != BridgeTarget::CafeCode {
        let audience = parsed.audience.as_ref()?.as_str()?;
        if audience != target.audience_name() {
            return None;
        }
    }

    Some(BridgeConnection {
        port,
        path: expected_path,
        token: Zeroizing::new(token_str.to_owned()),
    })
}

/// Replaces unpaired UTF-16 surrogate escapes (`\uD800`..`\uDFFF`) inside JSON
/// string literals with `\uFFFD` so `serde_json` can validate and inspect
/// RFC 8259 JSON payloads that carry lone surrogates, while the bridge forwards
/// the exact original wire bytes unmodified.
fn sanitize_lone_surrogates_for_serde(input: &str) -> Cow<'_, str> {
    if !input.contains("\\u") {
        return Cow::Borrowed(input);
    }

    let bytes = input.as_bytes();
    let mut out: Option<String> = None;
    let mut copy_from = 0usize;
    let mut in_string = false;
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if !in_string {
            if b == b'"' {
                in_string = true;
            }
            i += 1;
            continue;
        }

        if b == b'"' {
            in_string = false;
            i += 1;
            continue;
        }
        if b != b'\\' {
            i += 1;
            continue;
        }
        if i + 1 >= bytes.len() {
            break;
        }
        if bytes[i + 1] != b'u' {
            i += 2;
            continue;
        }
        if i + 6 > bytes.len() {
            i += 2;
            continue;
        }
        let Some(code_unit) = parse_hex4(&bytes[i + 2..i + 6]) else {
            i += 2;
            continue;
        };

        if (0xD800..=0xDBFF).contains(&code_unit) {
            if i + 12 <= bytes.len() && bytes[i + 6] == b'\\' && bytes[i + 7] == b'u' {
                if let Some(low) = parse_hex4(&bytes[i + 8..i + 12]) {
                    if (0xDC00..=0xDFFF).contains(&low) {
                        i += 12;
                        continue;
                    }
                }
            }
            let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
            buf.push_str(&input[copy_from..i]);
            buf.push_str("\\uFFFD");
            copy_from = i + 6;
            i += 6;
            continue;
        }

        if (0xDC00..=0xDFFF).contains(&code_unit) {
            let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
            buf.push_str(&input[copy_from..i]);
            buf.push_str("\\uFFFD");
            copy_from = i + 6;
            i += 6;
            continue;
        }

        i += 6;
    }

    match out {
        Some(mut buf) => {
            buf.push_str(&input[copy_from..]);
            Cow::Owned(buf)
        }
        None => Cow::Borrowed(input),
    }
}

fn parse_hex4(hex: &[u8]) -> Option<u16> {
    if hex.len() != 4 {
        return None;
    }
    let mut val = 0u16;
    for &b in hex {
        let digit = match b {
            b'0'..=b'9' => (b - b'0') as u16,
            b'a'..=b'f' => (b - b'a' + 10) as u16,
            b'A'..=b'F' => (b - b'A' + 10) as u16,
            _ => return None,
        };
        val = (val << 4) | digit;
    }
    Some(val)
}

/// Normalize validated JSON text into a single NDJSON line (replacing raw CR/LF
/// whitespace outside strings with spaces) while preserving exact JSON escapes.
fn normalize_single_line_json(input: &str) -> Bytes {
    let trimmed = input.trim();
    if !trimmed.as_bytes().iter().any(|&b| b == b'\n' || b == b'\r') {
        let mut out = Vec::with_capacity(trimmed.len() + 1);
        out.extend_from_slice(trimmed.as_bytes());
        out.push(b'\n');
        return Bytes::from(out);
    }

    let bytes = trimmed.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() + 1);
    let mut in_string = false;
    let mut escaped = false;
    for &b in bytes {
        if in_string {
            out.push(b);
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
        } else if b == b'"' {
            in_string = true;
            out.push(b);
        } else if b == b'\n' || b == b'\r' {
            out.push(b' ');
        } else {
            out.push(b);
        }
    }
    out.push(b'\n');
    Bytes::from(out)
}

fn parse_json_rfc8259(input: &str) -> Option<Value> {
    match serde_json::from_str::<Value>(input) {
        Ok(val) => Some(val),
        Err(_) => {
            let sanitized = sanitize_lone_surrogates_for_serde(input);
            if matches!(sanitized, Cow::Borrowed(_)) {
                return None;
            }
            serde_json::from_str::<Value>(&sanitized).ok()
        }
    }
}

struct ParsedRpcRequest {
    id: Option<RpcId>,
    is_tools_call: bool,
    is_initialize: bool,
    cancelled_request_id: Option<RpcIdKey>,
    is_cancelled_notification: bool,
}

fn parse_rpc_request(line: &str) -> Option<ParsedRpcRequest> {
    let val = parse_json_rfc8259(line)?;
    let obj = val.as_object()?;
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return None;
    }
    let method = obj.get("method").and_then(Value::as_str)?;
    let id = match obj.get("id") {
        None => None,
        Some(raw_id) => Some(RpcId::from_value(raw_id)?),
    };

    let is_cancelled_notification = method == "notifications/cancelled";
    let cancelled_request_id = if is_cancelled_notification {
        obj.get("params")
            .and_then(Value::as_object)
            .and_then(|p| p.get("requestId"))
            .and_then(RpcId::from_value)
            .map(|rid| rid.key)
    } else {
        None
    };

    Some(ParsedRpcRequest {
        id,
        is_tools_call: method == "tools/call",
        is_initialize: method == "initialize",
        cancelled_request_id,
        is_cancelled_notification,
    })
}

fn build_error_reply(id: Option<&RpcId>, message: &str) -> Bytes {
    let id_val = id.map_or(Value::Null, |rid| rid.json_value.clone());
    let payload = serde_json::json!({
        "jsonrpc": "2.0",
        "id": id_val,
        "error": {
            "code": -32000,
            "message": message,
        }
    });
    let mut encoded = serde_json::to_vec(&payload).unwrap_or_else(|_| {
        b"{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32000,\"message\":\"Invalid MCP request.\"}}".to_vec()
    });
    encoded.push(b'\n');
    Bytes::from(encoded)
}

enum HttpOutcome {
    Response {
        status: u16,
        body: String,
    },
    /// Malformed framing, redirect, socket failure, or timeout after request start.
    TransportFailed,
}

/// Inspects raw HTTP/1.1 response header bytes (and chunked trailer/extension
/// boundaries) as they flow from `TcpStream` into `hyper`, enforcing strict
/// RFC 9112 invariants that HTTP clients otherwise normalize away (e.g.
/// rejecting responses that send both `Content-Length` and `Transfer-Encoding`,
/// duplicate or non-`chunked` `Transfer-Encoding`, bare LF/CR inside headers or
/// chunk trailers, and >64 KiB header/extension/trailer blocks).
struct StrictHttp1Stream {
    inner: TcpStream,
    phase: InspectPhase,
    buf: Vec<u8>,
}

enum InspectPhase {
    Headers,
    Chunked(ChunkInspectState),
    PassThrough,
    Failed,
}

enum ChunkInspectState {
    SizeLine {
        len: usize,
        saw_cr: bool,
    },
    Data {
        remaining: usize,
    },
    DataCr,
    DataLf,
    TrailerLine {
        total_len: usize,
        line_len: usize,
        saw_cr: bool,
    },
    Done,
}

impl StrictHttp1Stream {
    fn new(inner: TcpStream) -> Self {
        Self {
            inner,
            phase: InspectPhase::Headers,
            buf: Vec::with_capacity(4096),
        }
    }

    fn into_inner(self) -> TcpStream {
        self.inner
    }

    fn inspect_bytes(&mut self, incoming: &[u8]) -> Result<(), ()> {
        let mut slice = incoming;
        while !slice.is_empty() {
            match &mut self.phase {
                InspectPhase::Failed => return Err(()),
                InspectPhase::PassThrough => return Ok(()),
                InspectPhase::Headers => {
                    let prev_len = self.buf.len();
                    let take = slice
                        .len()
                        .min(MAX_HEADER_BYTES.saturating_sub(prev_len) + 4);
                    self.buf.extend_from_slice(&slice[..take]);
                    let search_start = prev_len.saturating_sub(3);
                    if let Some(rel) = find_crlf_crlf(&self.buf[search_start..]) {
                        let header_end = search_start + rel + 4;
                        if header_end > MAX_HEADER_BYTES {
                            self.phase = InspectPhase::Failed;
                            return Err(());
                        }
                        let is_chunked = validate_raw_http_headers(&self.buf[..header_end])?;
                        let consumed_from_slice = header_end - prev_len;
                        slice = &slice[consumed_from_slice..];
                        self.buf.clear();
                        self.buf.shrink_to(0);
                        self.phase = if is_chunked {
                            InspectPhase::Chunked(ChunkInspectState::SizeLine {
                                len: 0,
                                saw_cr: false,
                            })
                        } else {
                            InspectPhase::PassThrough
                        };
                    } else {
                        if self.buf.len() > MAX_HEADER_BYTES {
                            self.phase = InspectPhase::Failed;
                            return Err(());
                        }
                        // Reject bare LF/CR inside the header block even before \r\n\r\n arrives.
                        slice = &slice[take..];
                    }
                }
                InspectPhase::Chunked(state) => {
                    for &b in slice {
                        match state {
                            ChunkInspectState::SizeLine { len, saw_cr } => {
                                if *saw_cr {
                                    if b != b'\n' {
                                        self.phase = InspectPhase::Failed;
                                        return Err(());
                                    }
                                    let chunk_size = parse_chunk_size_line(&self.buf)?;
                                    self.buf.clear();
                                    if chunk_size == 0 {
                                        *state = ChunkInspectState::TrailerLine {
                                            total_len: 0,
                                            line_len: 0,
                                            saw_cr: false,
                                        };
                                    } else {
                                        *state = ChunkInspectState::Data {
                                            remaining: chunk_size,
                                        };
                                    }
                                } else if b == b'\r' {
                                    *saw_cr = true;
                                } else if b == b'\n' {
                                    self.phase = InspectPhase::Failed;
                                    return Err(());
                                } else {
                                    *len += 1;
                                    if *len > MAX_HEADER_BYTES {
                                        self.phase = InspectPhase::Failed;
                                        return Err(());
                                    }
                                    self.buf.push(b);
                                }
                            }
                            ChunkInspectState::Data { remaining } => {
                                *remaining -= 1;
                                if *remaining == 0 {
                                    *state = ChunkInspectState::DataCr;
                                }
                            }
                            ChunkInspectState::DataCr => {
                                if b != b'\r' {
                                    self.phase = InspectPhase::Failed;
                                    return Err(());
                                }
                                *state = ChunkInspectState::DataLf;
                            }
                            ChunkInspectState::DataLf => {
                                if b != b'\n' {
                                    self.phase = InspectPhase::Failed;
                                    return Err(());
                                }
                                *state = ChunkInspectState::SizeLine {
                                    len: 0,
                                    saw_cr: false,
                                };
                            }
                            ChunkInspectState::TrailerLine {
                                total_len,
                                line_len,
                                saw_cr,
                            } => {
                                if *saw_cr {
                                    if b != b'\n' {
                                        self.phase = InspectPhase::Failed;
                                        return Err(());
                                    }
                                    if *line_len == 0 {
                                        *state = ChunkInspectState::Done;
                                    } else {
                                        *line_len = 0;
                                        *saw_cr = false;
                                    }
                                } else if b == b'\r' {
                                    *saw_cr = true;
                                } else if b == b'\n' {
                                    self.phase = InspectPhase::Failed;
                                    return Err(());
                                } else {
                                    *total_len += 1;
                                    *line_len += 1;
                                    if *total_len > MAX_HEADER_BYTES {
                                        self.phase = InspectPhase::Failed;
                                        return Err(());
                                    }
                                }
                            }
                            ChunkInspectState::Done => {
                                // Trailing bytes after chunked 0\r\n...\r\n terminator!
                                self.phase = InspectPhase::Failed;
                                return Err(());
                            }
                        }
                    }
                    return Ok(());
                }
            }
        }
        Ok(())
    }
}

fn find_crlf_crlf(haystack: &[u8]) -> Option<usize> {
    haystack.windows(4).position(|w| w == b"\r\n\r\n")
}

fn parse_chunk_size_line(line: &[u8]) -> Result<usize, ()> {
    let hex_part = match line.iter().position(|&b| b == b';') {
        Some(idx) => &line[..idx],
        None => line,
    };
    let trimmed = hex_part
        .iter()
        .copied()
        .skip_while(|&b| b == b' ' || b == b'\t')
        .collect::<Vec<_>>();
    let hex_end = trimmed
        .iter()
        .rposition(|&b| b != b' ' && b != b'\t')
        .map_or(0, |i| i + 1);
    let hex_slice = &trimmed[..hex_end];
    if hex_slice.is_empty() || hex_slice.len() > 16 {
        return Err(());
    }
    let hex_str = std::str::from_utf8(hex_slice).map_err(|_| ())?;
    usize::from_str_radix(hex_str, 16).map_err(|_| ())
}

fn validate_raw_http_headers(raw: &[u8]) -> Result<bool, ()> {
    // Require strict CRLF line endings with zero bare CR or bare LF anywhere in the header block.
    let mut i = 0;
    while i < raw.len() {
        match raw[i] {
            b'\r' => {
                if i + 1 >= raw.len() || raw[i + 1] != b'\n' {
                    return Err(());
                }
                i += 2;
            }
            b'\n' => return Err(()),
            b'\x7f' => return Err(()),
            b if b < 0x20 && b != b'\t' => return Err(()),
            _ => i += 1,
        }
    }

    let mut headers_storage = [httparse::EMPTY_HEADER; 128];
    let mut resp = httparse::Response::new(&mut headers_storage);
    match resp.parse(raw) {
        Ok(httparse::Status::Complete(parsed_len)) if parsed_len == raw.len() => {}
        _ => return Err(()),
    }

    let mut has_cl = false;
    let mut has_te = false;
    for header in resp.headers.iter() {
        if header.name.eq_ignore_ascii_case("transfer-encoding") {
            if has_te {
                return Err(());
            }
            has_te = true;
            let val = std::str::from_utf8(header.value).map_err(|_| ())?;
            if !val.trim().eq_ignore_ascii_case("chunked") {
                return Err(());
            }
        } else if header.name.eq_ignore_ascii_case("content-length") {
            if has_cl {
                return Err(());
            }
            has_cl = true;
            let val = std::str::from_utf8(header.value).map_err(|_| ())?.trim();
            if val.is_empty() || !val.bytes().all(|b| b.is_ascii_digit()) {
                return Err(());
            }
            let n = val.parse::<usize>().map_err(|_| ())?;
            if n > MAX_MESSAGE_BYTES {
                return Err(());
            }
        }
    }
    if has_cl && has_te {
        return Err(());
    }
    Ok(has_te)
}

impl AsyncRead for StrictHttp1Stream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        let res = Pin::new(&mut self.inner).poll_read(cx, buf);
        if let Poll::Ready(Ok(())) = &res {
            let newly_read = &buf.filled()[before..];
            if !newly_read.is_empty() && self.inspect_bytes(newly_read).is_err() {
                return Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid HTTP framing",
                )));
            }
        }
        res
    }
}

impl AsyncWrite for StrictHttp1Stream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

async fn execute_loopback_http(
    connection: BridgeConnection,
    protocol_version: String,
    body_bytes: Bytes,
) -> HttpOutcome {
    let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, connection.port));
    let stream = match tokio::time::timeout(SLOT_CONNECT_TIMEOUT, TcpStream::connect(addr)).await {
        Ok(Ok(stream)) => stream,
        _ => return HttpOutcome::TransportFailed,
    };
    let _ = stream.set_nodelay(true);

    let io = TokioIo::new(StrictHttp1Stream::new(stream));
    let mut builder = http1::Builder::new();
    builder
        .max_buf_size(MAX_HEADER_BYTES)
        .allow_obsolete_multiline_headers_in_responses(false)
        .ignore_invalid_headers_in_responses(false);

    let (mut sender, mut conn) = match builder.handshake(io).await {
        Ok(pair) => pair,
        Err(_) => return HttpOutcome::TransportFailed,
    };

    let auth_value = Zeroizing::new(format!("Bearer {}", *connection.token));
    let Ok(auth_header) = HeaderValue::from_str(&auth_value) else {
        return HttpOutcome::TransportFailed;
    };
    let Ok(host_header) = HeaderValue::from_str(&format!("127.0.0.1:{}", connection.port)) else {
        return HttpOutcome::TransportFailed;
    };
    let Ok(version_header) = HeaderValue::from_str(&protocol_version) else {
        return HttpOutcome::TransportFailed;
    };

    let req = match Request::builder()
        .method(Method::POST)
        .version(Version::HTTP_11)
        .uri(connection.path)
        .header(HOST, host_header)
        .header(CONTENT_TYPE, HeaderValue::from_static("application/json"))
        .header(
            ACCEPT,
            HeaderValue::from_static("application/json, text/event-stream"),
        )
        .header(AUTHORIZATION, auth_header)
        .header(
            HeaderName::from_static("mcp-protocol-version"),
            version_header,
        )
        .header(CONTENT_LENGTH, body_bytes.len().to_string())
        .header(CONNECTION, HeaderValue::from_static("close"))
        .body(Full::new(body_bytes))
    {
        Ok(r) => r,
        Err(_) => return HttpOutcome::TransportFailed,
    };

    // Drive `conn` concurrently with `send_request` and body collection so
    // early HTTP error responses (401/403/503) during large request body writes
    // are received cleanly instead of being masked by EPIPE/ECONNRESET.
    let mut send_fut = std::pin::pin!(sender.send_request(req));
    let mut conn_done = false;
    let mut conn_failed = false;

    let response = loop {
        tokio::select! {
            biased;
            res = &mut send_fut => {
                match res {
                    Ok(resp) => break resp,
                    Err(_) => return HttpOutcome::TransportFailed,
                }
            }
            conn_res = &mut conn, if !conn_done => {
                conn_done = true;
                if conn_res.is_err() {
                    conn_failed = true;
                }
            }
            _ = tokio::time::sleep(SLOT_IDLE_TIMEOUT) => {
                return HttpOutcome::TransportFailed;
            }
        }
    };

    let status = response.status().as_u16();
    if (300..=399).contains(&status) {
        return HttpOutcome::TransportFailed;
    }
    if !(200..=299).contains(&status) {
        return HttpOutcome::Response {
            status,
            body: String::new(),
        };
    }

    let mut body = response.into_body();
    let mut collected = Vec::new();
    let mut trailer_bytes = 0usize;

    loop {
        let frame_result = loop {
            tokio::select! {
                biased;
                frame = body.frame() => break frame,
                conn_res = &mut conn, if !conn_done => {
                    conn_done = true;
                    if conn_res.is_err() {
                        conn_failed = true;
                    }
                }
                _ = tokio::time::sleep(SLOT_IDLE_TIMEOUT) => {
                    return HttpOutcome::TransportFailed;
                }
            }
        };

        match frame_result {
            Some(Ok(frame)) => {
                if let Some(data) = frame.data_ref() {
                    if collected.len().saturating_add(data.len()) > MAX_MESSAGE_BYTES {
                        return HttpOutcome::TransportFailed;
                    }
                    collected.extend_from_slice(data);
                } else if let Some(trailers) = frame.trailers_ref() {
                    for (name, value) in trailers.iter() {
                        trailer_bytes = trailer_bytes
                            .saturating_add(name.as_str().len())
                            .saturating_add(value.len())
                            .saturating_add(4);
                        if trailer_bytes > MAX_HEADER_BYTES {
                            return HttpOutcome::TransportFailed;
                        }
                    }
                }
            }
            Some(Err(_)) => return HttpOutcome::TransportFailed,
            None => break,
        }
    }

    // Drop sender & body so `conn` can finish cleanly if not already finished.
    drop(body);
    drop(sender);
    if !conn_done {
        match tokio::time::timeout(Duration::from_secs(2), &mut conn).await {
            Ok(Ok(())) => {}
            _ => return HttpOutcome::TransportFailed,
        }
    } else if conn_failed {
        return HttpOutcome::TransportFailed;
    }

    // Reject any smuggled trailing bytes after Content-Length or chunked EOF.
    let parts = conn.into_parts();
    if !parts.read_buf.is_empty() {
        return HttpOutcome::TransportFailed;
    }
    let mut stream = parts.io.into_inner().into_inner();
    let mut extra = [0u8; 1];
    match stream.try_read(&mut extra) {
        Ok(0) => {}                                   // Clean EOF
        Ok(_) => return HttpOutcome::TransportFailed, // Smuggled trailing bytes!
        Err(ref e) if e.kind() == io::ErrorKind::WouldBlock => {
            // Brief non-blocking check if the server already has trailing bytes in flight
            // on a `Connection: close` socket.
            if let Ok(Ok(n)) =
                tokio::time::timeout(Duration::from_millis(5), stream.read(&mut extra)).await
            {
                if n > 0 {
                    return HttpOutcome::TransportFailed;
                }
            }
        }
        Err(_) => {}
    }

    let Ok(body_str) = String::from_utf8(collected) else {
        return HttpOutcome::TransportFailed;
    };
    HttpOutcome::Response {
        status,
        body: body_str,
    }
}

struct TaskResult {
    slot_id: u64,
    rpc_id: Option<RpcIdKey>,
    reply: Option<Bytes>,
    negotiated_protocol_version: Option<String>,
}

struct ActiveTask {
    rpc_id: Option<RpcIdKey>,
    cancel_tx: Option<oneshot::Sender<()>>,
}

struct WriteQueue {
    chunks: VecDeque<Bytes>,
    queued_bytes: usize,
    failed: bool,
}

impl WriteQueue {
    fn new() -> Self {
        Self {
            chunks: VecDeque::new(),
            queued_bytes: 0,
            failed: false,
        }
    }

    fn is_pressured(&self) -> bool {
        self.queued_bytes >= MAX_STDOUT_BACKPRESSURE
    }

    fn is_empty(&self) -> bool {
        self.queued_bytes == 0
    }

    fn push(&mut self, bytes: Bytes) {
        if bytes.is_empty() {
            return;
        }
        if self.queued_bytes.saturating_add(bytes.len()) > MAX_STDOUT_QUEUE_BYTES {
            self.failed = true;
            return;
        }
        self.queued_bytes += bytes.len();
        self.chunks.push_back(bytes);
    }
}

struct BridgeState {
    connection_path: std::path::PathBuf,
    target: BridgeTarget,
    protocol_version: String,
    next_slot_id: u64,
    active_tasks: HashMap<u64, ActiveTask>,
    result_tx: mpsc::UnboundedSender<TaskResult>,
    wq: WriteQueue,
}

impl BridgeState {
    fn process_line(&mut self, line: &str) {
        if line
            .bytes()
            .all(|b| matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
        {
            return;
        }

        let Some(req) = parse_rpc_request(line) else {
            self.wq
                .push(build_error_reply(None, "Invalid MCP request."));
            return;
        };

        if req.is_cancelled_notification {
            if let Some(target_id) = req.cancelled_request_id {
                let mut matched_slot = None;
                for (&slot_id, task) in &self.active_tasks {
                    if task.rpc_id.as_ref() == Some(&target_id) {
                        matched_slot = Some(slot_id);
                        break;
                    }
                }
                if let Some(slot_id) = matched_slot {
                    if let Some(mut task) = self.active_tasks.remove(&slot_id) {
                        if let Some(tx) = task.cancel_tx.take() {
                            let _ = tx.send(());
                        }
                    }
                }
            }
            return;
        }

        let duplicate = req.id.as_ref().is_some_and(|id| {
            self.active_tasks
                .values()
                .any(|t| t.rpc_id.as_ref() == Some(&id.key))
        });
        if self.active_tasks.len() >= MAX_IN_FLIGHT || duplicate {
            if let Some(ref id) = req.id {
                self.wq.push(build_error_reply(
                    Some(id),
                    "Cafe MCP is busy. Wait for the pending requests.",
                ));
            }
            return;
        }

        // No HTTP operation has started. Keep this distinct from a lost reply,
        // where a mutation may already have completed. Never expose the path.
        let Some(connection) = read_bridge_connection(&self.connection_path, self.target) else {
            if let Some(ref id) = req.id {
                self.wq.push(build_error_reply(
                    Some(id),
                    "Cafe Code MCP is unavailable. This session's connection could not be read. No request was sent. Start a new provider session to reconnect.",
                ));
            }
            return;
        };

        let slot_id = self.next_slot_id;
        self.next_slot_id += 1;

        let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
        let rpc_id_key = req.id.as_ref().map(|id| id.key.clone());
        self.active_tasks.insert(
            slot_id,
            ActiveTask {
                rpc_id: rpc_id_key.clone(),
                cancel_tx: Some(cancel_tx),
            },
        );

        let result_tx = self.result_tx.clone();
        let protocol_version = self.protocol_version.clone();
        let body_bytes = Bytes::copy_from_slice(line.as_bytes());
        let rpc_id = req.id;
        let is_tools_call = req.is_tools_call;
        let is_initialize = req.is_initialize;

        tokio::spawn(async move {
            let http_fut = execute_loopback_http(connection, protocol_version, body_bytes);
            let outcome = tokio::select! {
                biased;
                _ = cancel_rx => {
                    let reply = rpc_id.as_ref().map(|id| {
                        build_error_reply(
                            Some(id),
                            "Cafe MCP request was cancelled; already-started work may still finish.",
                        )
                    });
                    let _ = result_tx.send(TaskResult {
                        slot_id,
                        rpc_id: rpc_id_key,
                        reply,
                        negotiated_protocol_version: None,
                    });
                    return;
                }
                res = http_fut => res,
            };

            let (reply, negotiated) = match outcome {
                HttpOutcome::TransportFailed => {
                    let msg = if is_tools_call {
                        "The Cafe MCP connection was lost. The tool may have completed; check its result before repeating the action."
                    } else {
                        "Cafe Code MCP is unavailable. Check the Cafe server connection."
                    };
                    (
                        rpc_id.as_ref().map(|id| build_error_reply(Some(id), msg)),
                        None,
                    )
                }
                HttpOutcome::Response { status, body } => {
                    if !(200..=299).contains(&status) {
                        let msg = if status == 403 {
                            "Cafe Code MCP is off or this connection is not authorized."
                        } else {
                            "Cafe Code MCP is unavailable. Check the Cafe server connection."
                        };
                        (
                            rpc_id.as_ref().map(|id| build_error_reply(Some(id), msg)),
                            None,
                        )
                    } else if let Some(ref expected_id) = rpc_id {
                        match validate_rpc_response(&body, expected_id, is_initialize) {
                            Some(negotiated_ver) => {
                                (Some(normalize_single_line_json(&body)), negotiated_ver)
                            }
                            None => {
                                let msg = if is_tools_call {
                                    "The Cafe MCP connection was lost. The tool may have completed; check its result before repeating the action."
                                } else {
                                    "Cafe Code MCP is unavailable. Check the Cafe server connection."
                                };
                                (Some(build_error_reply(Some(expected_id), msg)), None)
                            }
                        }
                    } else {
                        (None, None)
                    }
                }
            };

            let _ = result_tx.send(TaskResult {
                slot_id,
                rpc_id: rpc_id_key,
                reply,
                negotiated_protocol_version: negotiated,
            });
        });
    }

    fn apply_task_result(&mut self, res: TaskResult) {
        self.active_tasks.remove(&res.slot_id);
        let _ = res.rpc_id;
        if let Some(ver) = res.negotiated_protocol_version {
            self.protocol_version = ver;
        }
        if let Some(reply) = res.reply {
            self.wq.push(reply);
        }
    }

    fn cancel_all(&mut self) {
        for (_, mut task) in self.active_tasks.drain() {
            if let Some(tx) = task.cancel_tx.take() {
                let _ = tx.send(());
            }
        }
    }
}

fn validate_rpc_response(
    body: &str,
    expected_id: &RpcId,
    is_initialize: bool,
) -> Option<Option<String>> {
    let val = parse_json_rfc8259(body)?;
    let obj = val.as_object()?;
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return None;
    }
    let resp_id = RpcId::from_value(obj.get("id")?)?;
    if resp_id.key != expected_id.key {
        return None;
    }

    let negotiated = if is_initialize {
        obj.get("result")
            .and_then(Value::as_object)
            .and_then(|r| r.get("protocolVersion"))
            .and_then(Value::as_str)
            .filter(|v| v.len() <= 64 && is_valid_header_token(v))
            .map(ToOwned::to_owned)
    } else {
        None
    };

    Some(negotiated)
}

#[cfg(unix)]
mod stdio_unix {
    use super::*;
    use std::os::fd::{BorrowedFd, RawFd};
    use tokio::io::unix::AsyncFd;

    pub fn ignore_sigpipe() {
        unsafe {
            libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        }
    }

    pub fn probe_socket() -> bool {
        let fd = unsafe { libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0) };
        if fd < 0 {
            return false;
        }
        let ok = set_nonblocking_cloexec(fd);
        unsafe {
            libc::close(fd);
        }
        ok
    }

    fn set_nonblocking_cloexec(fd: RawFd) -> bool {
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL, 0) };
        if flags < 0 {
            return false;
        }
        if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            return false;
        }
        let fd_flags = unsafe { libc::fcntl(fd, libc::F_GETFD, 0) };
        if fd_flags < 0 {
            return false;
        }
        unsafe { libc::fcntl(fd, libc::F_SETFD, fd_flags | libc::FD_CLOEXEC) >= 0 }
    }

    fn check_stdin_hup() -> bool {
        #[cfg(target_os = "linux")]
        const HUP_EVENTS: libc::c_short = libc::POLLRDHUP;
        #[cfg(target_os = "linux")]
        const EOF_REVENTS: libc::c_short = libc::POLLHUP | libc::POLLRDHUP;

        #[cfg(target_os = "macos")]
        const HUP_EVENTS: libc::c_short = libc::POLLHUP;
        #[cfg(target_os = "macos")]
        const EOF_REVENTS: libc::c_short = libc::POLLHUP;

        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        const HUP_EVENTS: libc::c_short = 0;
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        const EOF_REVENTS: libc::c_short = libc::POLLHUP;

        let mut pfd = libc::pollfd {
            fd: libc::STDIN_FILENO,
            events: HUP_EVENTS,
            revents: 0,
        };
        let r = unsafe { libc::poll(&mut pfd, 1, 0) };
        r > 0 && (pfd.revents & (EOF_REVENTS | libc::POLLERR | libc::POLLNVAL)) != 0
    }

    fn flush_stdout_nonblocking(wq: &mut WriteQueue, stdout_broken: &mut bool) {
        while let Some(front) = wq.chunks.front_mut() {
            let n = unsafe {
                libc::write(
                    libc::STDOUT_FILENO,
                    front.as_ptr().cast::<libc::c_void>(),
                    front.len(),
                )
            };
            if n > 0 {
                let written = n as usize;
                front.advance(written);
                wq.queued_bytes -= written;
                if front.is_empty() {
                    wq.chunks.pop_front();
                }
            } else if n < 0 {
                let err = io::Error::last_os_error();
                match err.kind() {
                    io::ErrorKind::Interrupted => continue,
                    io::ErrorKind::WouldBlock => break,
                    _ => {
                        *stdout_broken = true;
                        break;
                    }
                }
            } else {
                break;
            }
        }
    }

    fn try_register_async_fd(fd: RawFd) -> Result<Option<AsyncFd<BorrowedFd<'static>>>, ()> {
        // SAFETY: STDIN_FILENO and STDOUT_FILENO remain open for the process lifetime
        // and every `AsyncFd` is dropped before `main` returns.
        match unsafe { AsyncFd::register(BorrowedFd::borrow_raw(fd)) } {
            Ok(async_fd) => Ok(Some(async_fd)),
            Err(err) => {
                let (_, cause) = err.into_parts();
                if matches!(
                    cause.raw_os_error(),
                    Some(libc::EPERM) | Some(libc::EINVAL) | Some(libc::ENODEV)
                ) {
                    // Regular files and /dev/null reject epoll/kqueue registration
                    // and are immediately ready for non-blocking reads/writes.
                    Ok(None)
                } else {
                    Err(())
                }
            }
        }
    }

    pub async fn run_event_loop(
        state: &mut BridgeState,
        result_rx: &mut mpsc::UnboundedReceiver<TaskResult>,
    ) -> Result<(), ()> {
        if !set_nonblocking_cloexec(libc::STDIN_FILENO)
            || !set_nonblocking_cloexec(libc::STDOUT_FILENO)
        {
            return Err(());
        }

        let stdin_fd = try_register_async_fd(libc::STDIN_FILENO)?;
        let stdout_fd = try_register_async_fd(libc::STDOUT_FILENO)?;

        let mut read_buf = [0u8; 16 * 1024];
        let mut read_pos = 0usize;
        let mut read_len = 0usize;
        let mut line_buf: Vec<u8> = Vec::with_capacity(8192);

        let mut stdin_eof = false;
        let mut stdout_broken = false;
        let mut fatal_error = false;

        while !stdin_eof && !stdout_broken && !fatal_error {
            // First, drain any leftover bytes already read from stdin while not pressured.
            while read_pos < read_len && !state.wq.is_pressured() && !fatal_error {
                let slice = &read_buf[read_pos..read_len];
                match slice.iter().position(|&b| b == b'\n') {
                    Some(nl_idx) => {
                        if line_buf.len().saturating_add(nl_idx) > MAX_MESSAGE_BYTES {
                            fatal_error = true;
                            break;
                        }
                        line_buf.extend_from_slice(&slice[..nl_idx]);
                        read_pos += nl_idx + 1;

                        match std::str::from_utf8(&line_buf) {
                            Ok(line) => state.process_line(line),
                            Err(_) => {
                                state
                                    .wq
                                    .push(build_error_reply(None, "Invalid MCP request."));
                            }
                        }
                        line_buf.clear();
                        if line_buf.capacity() > 64 * 1024 {
                            line_buf.shrink_to(8192);
                        }
                        if state.wq.failed {
                            fatal_error = true;
                            break;
                        }
                    }
                    None => {
                        if line_buf.len().saturating_add(slice.len()) > MAX_MESSAGE_BYTES {
                            fatal_error = true;
                            break;
                        }
                        line_buf.extend_from_slice(slice);
                        read_pos = read_len;
                    }
                }
            }

            if !stdout_broken && !fatal_error && !state.wq.is_empty() {
                flush_stdout_nonblocking(&mut state.wq, &mut stdout_broken);
            }
            if stdin_eof || stdout_broken || fatal_error {
                break;
            }

            let pressured = state.wq.is_pressured();
            if pressured && check_stdin_hup() {
                break;
            }

            // Regular-file / /dev/null stdin without epoll/kqueue registration:
            // read one chunk immediately when not pressured.
            if stdin_fd.is_none() && !pressured && read_pos == read_len {
                let n = unsafe {
                    libc::read(
                        libc::STDIN_FILENO,
                        read_buf.as_mut_ptr().cast::<libc::c_void>(),
                        read_buf.len(),
                    )
                };
                if n > 0 {
                    read_pos = 0;
                    read_len = n as usize;
                    continue;
                } else if n == 0 {
                    break;
                } else {
                    let err = io::Error::last_os_error();
                    match err.kind() {
                        io::ErrorKind::Interrupted => continue,
                        io::ErrorKind::WouldBlock => {}
                        _ => {
                            fatal_error = true;
                            break;
                        }
                    }
                }
            }

            tokio::select! {
                biased;

                // 1. Drain stdout whenever queued bytes exist.
                guard = async {
                    match stdout_fd.as_ref() {
                        Some(fd) => fd.writable().await,
                        None => std::future::pending().await,
                    }
                }, if !state.wq.is_empty() && stdout_fd.is_some() => {
                    match guard {
                        Ok(mut g) => {
                            flush_stdout_nonblocking(&mut state.wq, &mut stdout_broken);
                            if !state.wq.is_empty() && !stdout_broken {
                                g.clear_ready();
                            }
                        }
                        Err(_) => {
                            stdout_broken = true;
                        }
                    }
                }

                // 2. Receive completed HTTP replies whenever below backpressure ceiling.
                maybe_res = result_rx.recv(), if !pressured => {
                    if let Some(res) = maybe_res {
                        state.apply_task_result(res);
                        if state.wq.failed {
                            fatal_error = true;
                        }
                    }
                }

                // 3. Read stdin when not pressured and our read chunk is empty.
                guard = async {
                    match stdin_fd.as_ref() {
                        Some(fd) => fd.readable().await,
                        None => std::future::pending().await,
                    }
                }, if !pressured && read_pos == read_len && stdin_fd.is_some() => {
                    match guard {
                        Ok(mut g) => {
                            let n = unsafe {
                                libc::read(
                                    libc::STDIN_FILENO,
                                    read_buf.as_mut_ptr().cast::<libc::c_void>(),
                                    read_buf.len(),
                                )
                            };
                            if n > 0 {
                                read_pos = 0;
                                read_len = n as usize;
                            } else if n == 0 {
                                stdin_eof = true;
                            } else {
                                let err = io::Error::last_os_error();
                                match err.kind() {
                                    io::ErrorKind::Interrupted => {}
                                    io::ErrorKind::WouldBlock => {
                                        g.clear_ready();
                                    }
                                    _ => {
                                        fatal_error = true;
                                    }
                                }
                            }
                        }
                        Err(_) => {
                            fatal_error = true;
                        }
                    }
                }

                // 4. While output-pressured (or when stdout lacks epoll/kqueue support),
                // poll stdin for EOF/POLLHUP/SHUT_WR without consuming bytes and retry writes.
                _ = tokio::time::sleep(Duration::from_millis(50)), if pressured || (!state.wq.is_empty() && stdout_fd.is_none()) => {
                    if pressured && check_stdin_hup() {
                        stdin_eof = true;
                    }
                }
            }
        }

        // Immediately abort all in-flight HTTP sockets on EOF, broken stdout, or fatal error.
        state.cancel_all();

        // Drain already-queued stdout replies when exiting cleanly on EOF.
        if !stdout_broken && !fatal_error && !state.wq.failed && !state.wq.is_empty() {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            while !stdout_broken && !state.wq.is_empty() {
                flush_stdout_nonblocking(&mut state.wq, &mut stdout_broken);
                if state.wq.is_empty() || stdout_broken {
                    break;
                }
                match stdout_fd.as_ref() {
                    Some(fd) => match tokio::time::timeout_at(deadline, fd.writable()).await {
                        Ok(Ok(mut g)) => {
                            flush_stdout_nonblocking(&mut state.wq, &mut stdout_broken);
                            if !state.wq.is_empty() {
                                g.clear_ready();
                            }
                        }
                        _ => break,
                    },
                    None => {
                        if tokio::time::Instant::now() >= deadline {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                }
            }
        }

        if fatal_error {
            Err(())
        } else {
            Ok(())
        }
    }
}

#[cfg(any(not(unix), test))]
mod generic_io {
    use super::*;
    use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt};

    const LINE_BUF_INITIAL_CAP: usize = 8192;
    pub(super) const LINE_BUF_SHRINK_THRESHOLD: usize = 64 * 1024;

    #[derive(Debug, PartialEq, Eq)]
    pub(super) enum ReadLineOutcome {
        Line,
        Eof,
        Oversize,
        IoError,
    }

    /// Cancel-safe, size-bounded `\n`-delimited line reader for non-Unix stdio.
    ///
    /// Partial line bytes stay inside `line_buf` across `tokio::select!`
    /// cancellations, and incoming chunks are checked against `max_line_bytes`
    /// incrementally before appending so an unterminated line cannot grow
    /// unboundedly.
    pub(super) struct BoundedLineReader<R> {
        reader: R,
        line_buf: Vec<u8>,
        initial_cap: usize,
        max_line_bytes: usize,
    }

    impl<R: AsyncBufRead + Unpin> BoundedLineReader<R> {
        pub(super) fn new(reader: R, max_line_bytes: usize) -> Self {
            let initial_cap = max_line_bytes.min(LINE_BUF_INITIAL_CAP);
            Self {
                reader,
                line_buf: Vec::with_capacity(initial_cap),
                initial_cap,
                max_line_bytes,
            }
        }

        #[cfg(test)]
        pub(super) fn buffered_len(&self) -> usize {
            self.line_buf.len()
        }

        #[cfg(test)]
        pub(super) fn buffer_capacity(&self) -> usize {
            self.line_buf.capacity()
        }

        /// Reads the next `\n`-delimited line into `out` (without the trailing
        /// `\n`). Cancel-safe: if dropped while awaiting `fill_buf`, all
        /// already-consumed partial bytes remain in `self.line_buf` and `out`
        /// is untouched.
        pub(super) async fn next_line_into(&mut self, out: &mut Vec<u8>) -> ReadLineOutcome {
            loop {
                let available = match self.reader.fill_buf().await {
                    Ok(buf) => buf,
                    Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => {
                        clear_and_shrink(&mut self.line_buf, self.initial_cap);
                        clear_and_shrink(out, self.initial_cap);
                        return ReadLineOutcome::IoError;
                    }
                };

                if available.is_empty() {
                    // Match `stdio_unix` and `localBridge.ts` strict `\n`-delimited
                    // framing: discard any unterminated trailing fragment on EOF.
                    clear_and_shrink(&mut self.line_buf, self.initial_cap);
                    clear_and_shrink(out, self.initial_cap);
                    return ReadLineOutcome::Eof;
                }

                let remaining = self.max_line_bytes.saturating_sub(self.line_buf.len());
                if let Some(nl_idx) = available.iter().position(|&b| b == b'\n') {
                    if nl_idx > remaining {
                        self.reader.consume(nl_idx + 1);
                        clear_and_shrink(&mut self.line_buf, self.initial_cap);
                        clear_and_shrink(out, self.initial_cap);
                        return ReadLineOutcome::Oversize;
                    }
                    append_bounded(
                        &mut self.line_buf,
                        &available[..nl_idx],
                        self.max_line_bytes,
                    );
                    self.reader.consume(nl_idx + 1);
                    clear_and_shrink(out, self.initial_cap);
                    std::mem::swap(&mut self.line_buf, out);
                    return ReadLineOutcome::Line;
                }

                let chunk_len = available.len();
                if chunk_len > remaining {
                    self.reader.consume(chunk_len);
                    clear_and_shrink(&mut self.line_buf, self.initial_cap);
                    clear_and_shrink(out, self.initial_cap);
                    return ReadLineOutcome::Oversize;
                }
                append_bounded(&mut self.line_buf, available, self.max_line_bytes);
                self.reader.consume(chunk_len);
            }
        }
    }

    fn append_bounded(buf: &mut Vec<u8>, slice: &[u8], max_line_bytes: usize) {
        let new_len = buf.len() + slice.len();
        if new_len > buf.capacity() {
            let target_cap = buf
                .capacity()
                .saturating_mul(2)
                .max(new_len)
                .min(max_line_bytes);
            buf.reserve_exact(target_cap - buf.len());
        }
        buf.extend_from_slice(slice);
    }

    fn clear_and_shrink(buf: &mut Vec<u8>, initial_cap: usize) {
        buf.clear();
        if buf.capacity() > LINE_BUF_SHRINK_THRESHOLD {
            buf.shrink_to(initial_cap);
        }
    }

    pub(super) async fn run_event_loop_with_io<R, W>(
        state: &mut BridgeState,
        result_rx: &mut mpsc::UnboundedReceiver<TaskResult>,
        stdin: R,
        mut stdout: W,
        max_line_bytes: usize,
    ) -> Result<(), ()>
    where
        R: AsyncBufRead + Unpin,
        W: AsyncWrite + Unpin,
    {
        let mut line_reader = BoundedLineReader::new(stdin, max_line_bytes);
        let initial_cap = max_line_bytes.min(LINE_BUF_INITIAL_CAP);
        let mut raw_line = Vec::with_capacity(initial_cap);
        let mut result_rx_open = true;
        let mut fatal_error = false;

        loop {
            let mut wrote_any = false;
            while let Some(chunk) = state.wq.chunks.pop_front() {
                state.wq.queued_bytes -= chunk.len();
                wrote_any = true;
                if stdout.write_all(&chunk).await.is_err() {
                    state.cancel_all();
                    return Ok(());
                }
            }
            if wrote_any && stdout.flush().await.is_err() {
                state.cancel_all();
                return Ok(());
            }

            tokio::select! {
                biased;
                maybe_res = result_rx.recv(), if result_rx_open => {
                    match maybe_res {
                        Some(res) => {
                            state.apply_task_result(res);
                            if state.wq.failed {
                                fatal_error = true;
                                break;
                            }
                        }
                        None => {
                            result_rx_open = false;
                        }
                    }
                }
                outcome = line_reader.next_line_into(&mut raw_line) => {
                    match outcome {
                        ReadLineOutcome::Eof => break,
                        ReadLineOutcome::Line => {
                            match std::str::from_utf8(&raw_line) {
                                Ok(line) => state.process_line(line),
                                Err(_) => {
                                    state
                                        .wq
                                        .push(build_error_reply(None, "Invalid MCP request."));
                                }
                            }
                            clear_and_shrink(&mut raw_line, initial_cap);
                            if state.wq.failed {
                                fatal_error = true;
                                break;
                            }
                        }
                        ReadLineOutcome::Oversize | ReadLineOutcome::IoError => {
                            fatal_error = true;
                            break;
                        }
                    }
                }
            }
        }

        state.cancel_all();
        if fatal_error {
            Err(())
        } else {
            Ok(())
        }
    }
}

#[cfg(not(unix))]
mod stdio_generic {
    use super::*;
    use tokio::io::BufReader;

    pub fn ignore_sigpipe() {}

    pub fn probe_socket() -> bool {
        true
    }

    pub async fn run_event_loop(
        state: &mut BridgeState,
        result_rx: &mut mpsc::UnboundedReceiver<TaskResult>,
    ) -> Result<(), ()> {
        generic_io::run_event_loop_with_io(
            state,
            result_rx,
            BufReader::new(tokio::io::stdin()),
            tokio::io::stdout(),
            MAX_MESSAGE_BYTES,
        )
        .await
    }
}

#[cfg(test)]
mod generic_io_tests;

#[cfg(not(unix))]
use stdio_generic as stdio;
#[cfg(unix)]
use stdio_unix as stdio;

fn main() -> ExitCode {
    stdio::ignore_sigpipe();

    let args: Vec<String> = env::args().collect();
    if args.len() == 2 && args[1] == "--probe" {
        if !stdio::probe_socket() {
            return ExitCode::FAILURE;
        }
        if io::stdout().write_all(PROBE_REPLY).is_err() || io::stdout().flush().is_err() {
            return ExitCode::FAILURE;
        }
        return ExitCode::SUCCESS;
    }

    if args.len() != 3 || args[2].is_empty() {
        let _ =
            io::stderr().write_all(b"Usage: cafe-mcp-bridge <target> <private-connection-file>\n");
        return ExitCode::FAILURE;
    }

    let Some(target) = BridgeTarget::parse(&args[1]) else {
        let _ =
            io::stderr().write_all(b"Usage: cafe-mcp-bridge <target> <private-connection-file>\n");
        return ExitCode::FAILURE;
    };

    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .enable_time()
        .build()
    {
        Ok(rt) => rt,
        Err(_) => {
            let _ = io::stderr().write_all(target.fatal_message().as_bytes());
            return ExitCode::FAILURE;
        }
    };

    let (result_tx, mut result_rx) = mpsc::unbounded_channel();
    let mut state = BridgeState {
        connection_path: std::path::PathBuf::from(&args[2]),
        target,
        protocol_version: DEFAULT_PROTOCOL_VERSION.to_owned(),
        next_slot_id: 1,
        active_tasks: HashMap::new(),
        result_tx,
        wq: WriteQueue::new(),
    };

    match rt.block_on(stdio::run_event_loop(&mut state, &mut result_rx)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(()) => {
            let _ = io::stderr().write_all(target.fatal_message().as_bytes());
            ExitCode::FAILURE
        }
    }
}
