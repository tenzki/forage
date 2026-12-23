//! Helpers shared by the self-verifying example apps. Each example includes
//! this file as a module, so an example that needs only some of it leaves the
//! rest unused.
#![allow(dead_code)]

use block2::RcBlock;
use objc2::runtime::AnyObject;
use objc2_foundation::{NSError, NSString};
use objc2_web_kit::WKWebView;
use serde_json::Value;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;

/// Fails a verification step with `message` unless `ok` holds.
pub fn require(ok: bool, message: &str) -> Result<(), String> {
    if ok {
        Ok(())
    } else {
        Err(message.into())
    }
}

/// Evaluates `script` in the webview labelled `label` and returns its JSON value.
pub async fn javascript(app: &AppHandle, label: &str, script: &str) -> Result<Value, String> {
    let view = app.get_webview(label).ok_or("Missing native page")?;
    let script = format!("JSON.stringify({script})");
    let (done, received) = oneshot::channel();
    view.with_webview(move |platform| {
        // Callback may only be called once, and never outlives its channel.
        let done = std::cell::Cell::new(Some(done));
        let callback = RcBlock::new(move |value: *mut AnyObject, error: *mut NSError| {
            let result = if !error.is_null() || value.is_null() {
                Err("WebKit JavaScript evaluation failed".to_string())
            } else {
                // SAFETY: JSON.stringify returns an NSString through WebKit's
                // completion callback. This fixture never returns another type.
                let text = unsafe { &*value.cast::<NSString>() }.to_string();
                serde_json::from_str(&text).map_err(|error| error.to_string())
            };
            if let Some(done) = done.take() {
                let _ = done.send(result);
            }
        });
        // SAFETY: with_webview runs on the main thread with a live WKWebView.
        unsafe {
            let web = &*platform.inner().cast::<WKWebView>();
            web.evaluateJavaScript_completionHandler(
                &NSString::from_str(&script),
                Some(&callback),
            );
        }
    })
    .map_err(|error| error.to_string())?;
    tokio::time::timeout(Duration::from_secs(5), received)
        .await
        .map_err(|_| "JavaScript evaluation timed out".to_string())?
        .map_err(|_| "JavaScript evaluation callback dropped".to_string())?
}

/// A loopback page server whose document names the requested path, for
/// exercising navigation and responsive layout in native Page surfaces.
pub fn page_server() -> Result<String, String> {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let address = listener.local_addr().map_err(|e| e.to_string())?;
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut buffer = [0; 8192];
            let n = stream.read(&mut buffer).unwrap_or(0);
            let request = String::from_utf8_lossy(&buffer[..n]);
            let path = request.split_whitespace().nth(1).unwrap_or("/");
            let html = format!(
                r#"<!doctype html><title>{path}</title><style>body{{margin:0}}.grid{{display:grid;grid-template-columns:repeat(2,1fr)}}@media(max-width:400px){{.grid{{grid-template-columns:1fr}}}}</style><body data-page="{path}"><div class=grid><p>left</p><p>right</p></div><a href="/next" id=next>Next</a><input id=input><p id=body tabindex=0>Page body</p><button id=count onclick='this.textContent=Number(this.textContent)+1'>0</button>"#
            );
            let response=format!("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",html.len(),html);
            let _ = stream.write_all(response.as_bytes());
        }
    });
    Ok(format!("http://{address}"))
}
