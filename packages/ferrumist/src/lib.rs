mod http;

use http::{error, post, put};
use js_sys::Function;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;
use web_sys::{AbortSignal, File};

const PART_SIZE: u64 = 6 * 1024 * 1024;
const BATCH_SIZE: u32 = 2;
const MAX_PARTS: u64 = 10_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    key: String,
    upload_id: String,
}

#[derive(Deserialize)]
struct SignedBatch {
    urls: Vec<SignedPart>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignedPart {
    part_number: u32,
    url: String,
    #[serde(rename = "checksumSHA256")]
    checksum: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    part_number: u32,
    etag: String,
}

#[derive(Deserialize)]
struct Completed {
    key: String,
}

fn part_count(size: u64) -> Option<u32> {
    let parts = size.div_ceil(PART_SIZE);
    (1..=MAX_PARTS).contains(&parts).then_some(parts as u32)
}

fn valid_batch(parts: &[SignedPart], requested: &[u32]) -> bool {
    parts.len() == requested.len()
        && parts.iter().zip(requested).all(|(part, n)| {
            part.part_number == *n && !part.url.is_empty() && !part.checksum.is_empty()
        })
}

fn check_cancelled(signal: &AbortSignal) -> Result<(), JsValue> {
    if signal.aborted() {
        Err(signal.reason())
    } else {
        Ok(())
    }
}

#[wasm_bindgen]
pub async fn upload(
    endpoint: String,
    request_id: String,
    name: String,
    file: File,
    signal: AbortSignal,
    progress: Function,
) -> Result<String, JsValue> {
    let size = file.size() as u64;
    let count =
        part_count(size).ok_or_else(|| error("File must have between 1 and 10000 parts"))?;
    check_cancelled(&signal)?;
    let start = json!({"requestId": request_id, "name": name, "size": size, "partSize": PART_SIZE});
    // The backend can clean up by request ID even if the start response was lost.
    let mut identity = json!({"requestId": request_id, "name": name});
    let result = async {
        let session: Session = post(&endpoint, "start", &start, Some(&signal)).await?;
        if session.key.is_empty() || session.upload_id.is_empty() {
            return Err(error("Missing upload identity"));
        }
        identity =
            json!({"requestId": request_id, "key": session.key, "uploadId": session.upload_id});
        let mut receipts = Vec::with_capacity(count as usize);
        for first in (1..=count).step_by(BATCH_SIZE as usize) {
            check_cancelled(&signal)?;
            let requested: Vec<_> = (first..=(first + BATCH_SIZE - 1).min(count)).collect();
            let mut body = identity.clone();
            body["partNumbers"] = json!(requested);
            let mut batch: SignedBatch = post(&endpoint, "sign", &body, Some(&signal)).await?;
            batch.urls.sort_unstable_by_key(|part| part.part_number);
            if !valid_batch(&batch.urls, &requested) {
                return Err(error("Signed parts differ from the requested batch"));
            }
            for part in batch.urls {
                check_cancelled(&signal)?;
                let start = u64::from(part.part_number - 1) * PART_SIZE;
                let end = (start + PART_SIZE).min(size);
                let bytes = file.slice_with_f64_and_f64(start as f64, end as f64)?;
                let etag = put(&part.url, &part.checksum, &bytes, &signal).await?;
                receipts.push(Receipt {
                    part_number: part.part_number,
                    etag,
                });
                let _ = progress.call1(&JsValue::UNDEFINED, &(end as f64 / size as f64).into());
            }
        }
        check_cancelled(&signal)?;
        let mut body = identity.clone();
        body["parts"] = json!(receipts);
        // Once dispatched, completion may already have committed. Await its receipt.
        let completed: Completed = post(&endpoint, "complete", &body, None).await?;
        if completed.key != session.key {
            return Err(error("Completion returned a different object key"));
        }
        Ok(completed.key)
    }
    .await;
    if result.is_err() {
        post::<Value>(&endpoint, "abort", &identity, None)
            .await
            .map_err(|_| {
                error("Upload outcome is uncertain: backend abort could not be confirmed")
            })?;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn part_boundaries_and_s3_limit() {
        for (bytes, expected) in [
            (0, None),
            (1, Some(1)),
            (PART_SIZE, Some(1)),
            (PART_SIZE + 1, Some(2)),
            (MAX_PARTS * PART_SIZE, Some(10000)),
            (MAX_PARTS * PART_SIZE + 1, None),
        ] {
            assert_eq!(part_count(bytes), expected);
        }
    }

    #[test]
    fn validate_the_entire_signing_batch_before_a_put() {
        let part = |n| SignedPart {
            part_number: n,
            url: "signed".into(),
            checksum: "hash".into(),
        };
        assert!(valid_batch(&[part(5), part(6)], &[5, 6]));
        assert!(valid_batch(&[part(5)], &[5]));
        for wrong in [
            vec![part(5)],
            vec![part(5), part(5)],
            vec![part(6), part(5)],
            vec![
                part(5),
                SignedPart {
                    checksum: String::new(),
                    ..part(6)
                },
            ],
        ] {
            assert!(!valid_batch(&wrong, &[5, 6]));
        }
    }
}
