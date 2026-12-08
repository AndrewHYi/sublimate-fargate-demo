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
    let response = fetch(&format!("{endpoint}/{action}"), &init).await?;
    if !response.ok() {
        return Err(error(&format!(
            "{action} returned HTTP {}",
            response.status()
        )));
    }
    let text = JsFuture::from(response.text()?)
        .await?
        .as_string()
        .unwrap_or_default();
    serde_json::from_str(&text).map_err(|_| error(&format!("Invalid {action} response")))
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
