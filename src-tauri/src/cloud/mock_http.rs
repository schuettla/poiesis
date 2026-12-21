//! A small local HTTP server for the ChatGPT plan tests (`CGP-3`, `CGP-5`): it answers each
//! request from a handler and keeps what it was asked, so a test can check both sides.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Debug, Clone)]
pub(crate) struct Req {
    pub path: String,
    /// Header names in lower case.
    pub headers: Vec<(String, String)>,
    pub body: String,
}

impl Req {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }

    /// The body as a form, for the token endpoint.
    pub fn form(&self) -> Vec<(String, String)> {
        url::form_urlencoded::parse(self.body.as_bytes()).into_owned().collect()
    }

    pub fn json(&self) -> serde_json::Value {
        serde_json::from_str(&self.body).unwrap_or_default()
    }
}

pub(crate) struct Resp {
    pub status: u16,
    pub content_type: &'static str,
    /// Parts of the body, each after its delay in milliseconds.
    pub chunks: Vec<(u64, String)>,
    /// Keep the connection open after the last part, like a model that has gone quiet.
    pub hold: bool,
}

impl Resp {
    pub fn json(status: u16, body: &str) -> Resp {
        Resp { status, content_type: "application/json", chunks: vec![(0, body.to_string())], hold: false }
    }

    pub fn sse(body: &str) -> Resp {
        Resp { status: 200, content_type: "text/event-stream", chunks: vec![(0, body.to_string())], hold: false }
    }
}

pub(crate) struct Mock {
    pub base: String,
    pub seen: Arc<Mutex<Vec<Req>>>,
}

impl Mock {
    pub fn requests(&self) -> Vec<Req> {
        self.seen.lock().unwrap().clone()
    }
}

/// Start a server on `127.0.0.1`. Every connection is one request, answered and closed.
pub(crate) async fn serve(handler: impl Fn(&Req) -> Resp + Send + Sync + 'static) -> Mock {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let seen: Arc<Mutex<Vec<Req>>> = Arc::default();
    let handler = Arc::new(handler);
    let log = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { return };
            let handler = handler.clone();
            let log = log.clone();
            tokio::spawn(async move {
                let Some(req) = read_request(&mut sock).await else { return };
                log.lock().unwrap().push(req.clone());
                let resp = handler(&req);
                let head = format!(
                    "HTTP/1.1 {} X\r\nContent-Type: {}\r\nConnection: close\r\n\r\n",
                    resp.status, resp.content_type
                );
                if sock.write_all(head.as_bytes()).await.is_err() {
                    return;
                }
                for (delay, part) in resp.chunks {
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                    if sock.write_all(part.as_bytes()).await.is_err() {
                        return;
                    }
                }
                if resp.hold {
                    tokio::time::sleep(Duration::from_secs(10)).await;
                }
                let _ = sock.shutdown().await;
            });
        }
    });
    Mock { base, seen }
}

async fn read_request(sock: &mut tokio::net::TcpStream) -> Option<Req> {
    let mut seen = Vec::new();
    let mut buf = [0u8; 8192];
    let split = loop {
        let n = sock.read(&mut buf).await.ok()?;
        if n == 0 {
            return None;
        }
        seen.extend_from_slice(&buf[..n]);
        if let Some(at) = seen.windows(4).position(|w| w == b"\r\n\r\n") {
            break at;
        }
    };
    let head = String::from_utf8_lossy(&seen[..split]).to_string();
    let mut lines = head.lines();
    let mut first = lines.next()?.split_whitespace();
    let (_method, path) = (first.next()?, first.next()?.to_string());
    let headers: Vec<(String, String)> = lines
        .filter_map(|l| l.split_once(':').map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string())))
        .collect();
    let len = headers.iter().find(|(k, _)| k == "content-length").and_then(|(_, v)| v.parse::<usize>().ok()).unwrap_or(0);
    while seen.len() < split + 4 + len {
        let n = sock.read(&mut buf).await.ok()?;
        if n == 0 {
            break;
        }
        seen.extend_from_slice(&buf[..n]);
    }
    let body = String::from_utf8_lossy(&seen[(split + 4).min(seen.len())..]).to_string();
    Some(Req { path, headers, body })
}
