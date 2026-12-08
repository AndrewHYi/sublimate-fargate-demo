use serde::de::DeserializeOwned;
use serde_json::Value;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;
use web_sys::{AbortSignal, Blob, Headers, RequestCredentials, RequestInit, Response};

pub(crate) fn error(message: &str) -> JsValue {
    js_sys::Error::new(message).into()
}

async fn fetch(url: &str, init: &RequestInit) -> Result<Response, JsValue> {
    let window = web_sys::window().ok_or_else(|| error("A browser window is required"))?;
    JsFuture::from(window.fetch_with_str_and_init(url, init))
        .await?
        .dyn_into()
}

pub(crate) async fn post<T: DeserializeOwned>(
    endpoint: &str,
    action: &str,
    body: &Value,
    signal: Option<&AbortSignal>,
) -> Result<T, JsValue> {
    let headers = Headers::new()?;
    headers.set("Content-Type", "application/json")?;
    let init = RequestInit::new();
    init.set_method("POST");
    init.set_headers_headers(&headers);
    init.set_signal(signal);
    init.set_body(&body.to_string().into());
    let url = format!("{endpoint}/{action}");
    let send = || send_json(&url, &init, action);
    let result = match send().await {
        // Completing this manifest is idempotent. A lost reply can conceal a committed object.
        Err(PostFailure::Unconfirmed(_)) if action == "complete" => send().await,
        other => other,
    };
    result.map_err(|failure| match failure {
        PostFailure::Rejected(cause) | PostFailure::Unconfirmed(cause) => cause,
    })
}

enum PostFailure {
    Rejected(JsValue),
    Unconfirmed(JsValue),
}

async fn send_json<T: DeserializeOwned>(
    url: &str,
    init: &RequestInit,
    action: &str,
) -> Result<T, PostFailure> {
    use PostFailure::{Rejected, Unconfirmed};
    let response = fetch(url, init).await.map_err(Unconfirmed)?;
    if !response.ok() {
        let status = response.status();
        let cause = error(&format!("{action} returned HTTP {status}"));
        return Err(if matches!(status, 408 | 429 | 500..=599) {
            Unconfirmed(cause)
        } else {
            Rejected(cause)
        });
    }
    let text = JsFuture::from(response.text().map_err(Unconfirmed)?)
        .await
        .map_err(Unconfirmed)?
        .as_string()
        .unwrap_or_default();
    serde_json::from_str(&text)
        .map_err(|_| Unconfirmed(error(&format!("Invalid {action} response"))))
}

pub(crate) async fn put(
    url: &str,
    checksum: &str,
    bytes: &Blob,
    signal: &AbortSignal,
) -> Result<String, JsValue> {
    let headers = Headers::new()?;
    headers.set("x-amz-checksum-sha256", checksum)?;
    let init = RequestInit::new();
    init.set_method("PUT");
    init.set_headers_headers(&headers);
    init.set_credentials(RequestCredentials::Omit);
    init.set_signal(Some(signal));
    init.set_body(bytes.as_ref());
    let response = fetch(url, &init).await?;
    if !response.ok() {
        return Err(error(&format!(
            "Part PUT returned HTTP {}",
            response.status()
        )));
    }
    response
        .headers()
        .get("ETag")?
        .filter(|tag| !tag.is_empty())
        .ok_or_else(|| error("S3 did not return an ETag"))
}
