use super::{
    adapter::{Adapter, Emit, Event, TokenUsage, Turn},
    *,
};
use reqwest::{Client, Url};
use std::collections::BTreeMap;

#[derive(Deserialize, Serialize)]
pub struct Connection {
    base: String,
    key: String,
    models: Vec<String>,
}

impl Connection {
    fn validate(&mut self) -> Result<(), String> {
        self.key = self.key.trim().to_owned();
        let base = self.base.trim().trim_end_matches('/');
        self.base = base
            .strip_suffix("/chat/completions")
            .or_else(|| base.strip_suffix("/models"))
            .unwrap_or(base)
            .to_owned();
        let url = Url::parse(&self.base).map_err(|_| "Invalid base URL")?;
        if !(url.scheme() == "https"
            || (url.scheme() == "http"
                && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))))
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("Use an HTTPS base URL without credentials, query or fragment.".into());
        }
        if self.key.trim().is_empty() {
            return Err("Enter an API key.".into());
        }
        Ok(())
    }

    fn load(profile: Option<&str>) -> Result<Self, String> {
        let file = Path::new(profile.ok_or("Missing API profile")?).join("connection");
        let data = crate::secrets::decode(&fs::read(file).map_err(|_| "Cannot read API profile")?)?;
        let mut config: Self =
            serde_json::from_str(data.get("config").ok_or("Missing configuration")?)
                .map_err(|_| "Invalid API profile")?;
        config.validate()?;
        Ok(config)
    }

    fn request(
        &self,
        method: reqwest::Method,
        path: &str,
    ) -> Result<reqwest::RequestBuilder, String> {
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(180))
            .build()
            .map_err(|_| "Cannot initialize HTTP client")?;
        Ok(client
            .request(method, format!("{}/{path}", self.base))
            .bearer_auth(&self.key))
    }
}

enum ResponseError {
    Permanent(String),
    Transient(reqwest::StatusCode, Option<Duration>),
}
impl ResponseError {
    fn message(self) -> String {
        match self {
            Self::Permanent(message) => message,
            Self::Transient(status, _) => format!("API returned HTTP {}", status.as_u16()),
        }
    }
}

async fn read_response(request: reqwest::RequestBuilder) -> Result<Value, ResponseError> {
    let bad = |message: &str| ResponseError::Permanent(message.into());
    let listing = request
        .try_clone()
        .and_then(|r| r.build().ok())
        .is_some_and(|r| r.method() == reqwest::Method::GET);
    let mut res = request
        .send()
        .await
        .map_err(|_| bad("Could not reach API. Check the URL and connection."))?;
    let status = res.status();
    if matches!(status.as_u16(), 429 | 503 | 529) {
        return Err(ResponseError::Transient(
            status,
            crate::io::retry_after(res.headers()),
        ));
    }
    if listing {
        match status.as_u16() {
            401 | 403 => return Err(bad(&format!("Model access denied (HTTP {}). Check your bearer key and permissions.",status.as_u16()))),
            404 | 405 | 501 => return Err(bad("Model listing unavailable at this URL. Check the gateway prefix or enter IDs manually.")),
            _ => {}
        }
    }
    if !status.is_success() {
        return Err(bad(&format!("API returned HTTP {}", status.as_u16())));
    }
    let mut bytes = vec![];
    while let Some(chunk) = res
        .chunk()
        .await
        .map_err(|_| bad("Incomplete API response"))?
    {
        if bytes.len() + chunk.len() > 8 * 1024 * 1024 {
            return Err(bad("API response too large"));
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| bad("Expected a JSON response"))
}

const CHAT_ATTEMPTS: u8 = 10;
const CHAT_RETRY_BUDGET: Duration = Duration::from_secs(10 * 180 + 9 * 120 + 10);

async fn chat_response(
    request: reqwest::RequestBuilder,
    emit: &Emit,
    budget: Duration,
    base: Duration,
) -> Result<Value, (String, bool)> {
    let start = tokio::time::Instant::now();
    let deadline = start + budget;
    let mut last_transient = None;
    for attempt in 1..=CHAT_ATTEMPTS {
        let request = request
            .try_clone()
            .ok_or_else(|| ("Could not prepare chat request".into(), false))?;
        let result = tokio::time::timeout_at(deadline, read_response(request)).await;
        match result {
            Ok(Ok(response)) => return Ok(response),
            Ok(Err(ResponseError::Permanent(message))) => return Err((message, false)),
            Ok(Err(ResponseError::Transient(status, retry_after))) => {
                last_transient = Some(status);
                eprintln!("chat rejected HTTP {} attempt {attempt}/{CHAT_ATTEMPTS} elapsed {:?} retry-after {retry_after:?} budget {budget:?}",status.as_u16(),start.elapsed());
                if attempt == CHAT_ATTEMPTS {
                    break;
                }
                let backoff = base
                    .saturating_mul(2_u32.pow(u32::from(attempt - 1)))
                    .min(Duration::from_secs(5));
                let jitter = u64::from(Uuid::new_v4().as_bytes()[0]);
                let delay = (backoff + Duration::from_millis(jitter))
                    .min(Duration::from_secs(5))
                    .max(retry_after.unwrap_or_default());
                if delay > Duration::from_secs(120) {
                    return Err((
                        format!(
                            "HTTP {}. Provider requested a long wait. Retry after {} seconds.",
                            status.as_u16(),
                            delay.as_secs()
                        ),
                        true,
                    ));
                }
                eprintln!("chat retry delay {delay:?}");
                if delay >= deadline.saturating_duration_since(tokio::time::Instant::now()) {
                    break;
                }
                emit(Event::Retrying {
                    attempt: attempt + 1,
                    total: CHAT_ATTEMPTS,
                });
                tokio::time::sleep(delay).await;
            }
            Err(_) => {
                return Err((
                    "The provider timed out. Check the connection and try again.".into(),
                    false,
                ))
            }
        }
    }
    Err((
        format!(
            "The provider is temporarily unavailable (HTTP {}). Retry when it is back online.",
            last_transient
                .unwrap_or(reqwest::StatusCode::SERVICE_UNAVAILABLE)
                .as_u16()
        ),
        true,
    ))
}

#[tauri::command]
pub async fn agent_api_models(mut config: Connection) -> Result<Vec<String>, String> {
    config.validate()?;
    let data = read_response(
        config
            .request(reqwest::Method::GET, "models")?
            .timeout(Duration::from_secs(15)),
    )
    .await
    .map_err(ResponseError::message)?;
    parse_models(&data)
}

fn parse_models(data: &Value) -> Result<Vec<String>, String> {
    let invalid = "Malformed model listing. Enter model IDs manually.";
    let rows = data
        .get("data")
        .or_else(|| data.get("models"))
        .unwrap_or(data)
        .as_array()
        .ok_or(invalid)?;
    let mut models = vec![];
    for row in rows.iter().take(2000) {
        let id = row
            .as_str()
            .or_else(|| row["id"].as_str())
            .or_else(|| row["model"].as_str())
            .or_else(|| row["name"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or(invalid)?;
        if !models.iter().any(|m| m == id) {
            models.push(id.to_owned());
        }
    }
    if models.is_empty() {
        return Err("No models found. Enter model IDs manually.".into());
    }
    Ok(models)
}

#[tauri::command]
pub async fn agent_api_add(
    mut config: Connection,
    label: String,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    config.validate()?;
    config.models.retain(|m| !m.trim().is_empty());
    if config.models.is_empty() {
        return Err("Enter at least one model ID.".into());
    }
    let bytes = crate::secrets::encode(&BTreeMap::from([(
        "config".into(),
        serde_json::to_string(&config).map_err(|_| "Invalid configuration")?,
    )]))?;
    let agent = agent.inner().clone();
    run(move || {
        agent.with(|s| {
            let p = s.add_provider("api", &label)?;
            let dir = Path::new(p.profile_dir.as_deref().unwrap());
            if fs::write(dir.join("connection"), bytes).is_err() {
                s.remove_provider(&p.id)?;
                return Err("Could not save credentials.".to_string());
            }
            Ok(())
        })?;
        agent.flush()
    })
    .await
}

pub(super) fn models(profile: Option<&str>) -> Result<ModelList, String> {
    Ok(ModelList {
        error: None,
        models: Connection::load(profile)?
            .models
            .into_iter()
            .map(|id| ModelInfo {
                name: id.clone(),
                id,
                description: String::new(),
                supports_effort: false,
                effort_levels: vec![],
            })
            .collect(),
    })
}

struct Chat {
    config: Connection,
    emit: Emit,
    instructions: Option<String>,
    task: Option<tauri::async_runtime::JoinHandle<()>>,
}
pub(super) fn open(
    profile: Option<&str>,
    emit: Emit,
    instructions: Option<String>,
) -> Result<Box<dyn Adapter>, String> {
    Ok(Box::new(Chat {
        config: Connection::load(profile)?,
        emit,
        instructions,
        task: None,
    }))
}
impl Drop for Chat {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}
impl Adapter for Chat {
    fn interrupt(&mut self) -> Result<(), String> {
        if let Some(task) = self.task.take() {
            task.abort();
        }
        Err("Interrupted".into())
    }
    fn send(&mut self, turn: &Turn) -> Result<(), String> {
        if !turn.images.is_empty() {
            return Err("API chat supports text only.".into());
        }
        let model = turn
            .model
            .or_else(|| self.config.models.first().map(String::as_str))
            .ok_or("Select a model")?;
        let mut messages = vec![];
        if let Some(text) = &self.instructions {
            messages.push(json!({"role":"system","content":text}));
        }
        messages.push(json!({"role":"user","content":turn.prompt}));
        let mut payload = json!({"model":model,"messages":messages});
        if let Some(effort) = turn.effort {
            payload["reasoning_effort"] = json!(effort);
        }
        let request = self
            .config
            .request(reqwest::Method::POST, "chat/completions")?
            .json(&payload);
        let emit = self.emit.clone();
        self.task = Some(tauri::async_runtime::spawn(async move {
            let start = Instant::now();
            // This adapter sends a buffered text completion, with no tool definitions or
            // streaming. Never replay a successful-but-incomplete body or a network timeout.
            let result = chat_response(
                request,
                &emit,
                CHAT_RETRY_BUDGET,
                Duration::from_millis(250),
            )
            .await
            .and_then(|v| {
                let delta = v["choices"][0]["message"]["content"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| ("No text in API response".into(), false))?
                    .to_owned();
                let usage = &v["usage"];
                let tokens = usage["prompt_tokens"]
                    .as_u64()
                    .zip(usage["completion_tokens"].as_u64())
                    .map(|(input, output)| {
                        let cached = usage["prompt_tokens_details"]["cached_tokens"]
                            .as_u64()
                            .unwrap_or(0)
                            .min(input);
                        TokenUsage {
                            input_tokens: input - cached,
                            output_tokens: output,
                            cache_read_tokens: cached,
                            ..TokenUsage::default()
                        }
                    });
                Ok((delta, tokens))
            });
            match result {
                Ok((delta, usage)) => {
                    emit(Event::Text {
                        message_id: Uuid::new_v4().to_string(),
                        delta,
                    });
                    emit(Event::Done {
                        duration_ms: start.elapsed().as_millis() as u64,
                        cost_usd: None,
                        usage,
                    });
                }
                Err((message, true)) => emit(Event::RetryExhausted { message }),
                Err((message, false)) => emit(Event::Error { message }),
            }
        }));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
    };

    fn completion_fixture(
        statuses: impl IntoIterator<Item = u16> + Send + 'static,
    ) -> (reqwest::RequestBuilder, std::thread::JoinHandle<()>) {
        let socket = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/v1", socket.local_addr().unwrap());
        let request = Connection {
            base,
            key: "test-only".into(),
            models: vec![],
        }
        .request(reqwest::Method::POST, "chat/completions")
        .unwrap()
        .json(&json!({"model": "fixture", "messages": [{"role": "user", "content": "hi"}]}));
        let thread = std::thread::spawn(move || {
            for status in statuses {
                let (mut client, _) = socket.accept().unwrap();
                client
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut bytes = Vec::new();
                while !bytes.ends_with(b"}") {
                    let mut buf = [0; 1024];
                    let count = client.read(&mut buf).unwrap();
                    assert!(count > 0);
                    bytes.extend_from_slice(&buf[..count]);
                }
                let body = if status == 200 {
                    r#"{"choices":[]}"#
                } else {
                    "{}"
                };
                write!(client, "HTTP/1.1 {status} Fixture\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        (request, thread)
    }

    #[test]
    fn listing_shapes() {
        for v in [
            json!({"data":[{"id":"a"}]}),
            json!({"models":[{"model":"a","name":"alias"}]}),
            json!(["a", "a"]),
        ] {
            assert_eq!(parse_models(&v).unwrap(), ["a"]);
        }
        assert!(parse_models(&json!({"data":[]}))
            .unwrap_err()
            .contains("No models"));
        assert!(parse_models(&json!({"data":[{}]}))
            .unwrap_err()
            .contains("Malformed"));
    }

    #[test]
    fn retries_only_transient_statuses_and_limits_attempts() {
        for (statuses, retries, expected) in [
            (vec![503, 200], 1, Ok(())),
            (vec![429, 503, 200], 2, Ok(())),
            (
                vec![503; usize::from(CHAT_ATTEMPTS)],
                CHAT_ATTEMPTS - 1,
                Err(true),
            ),
            (vec![504], 0, Err(false)),
            (vec![502], 0, Err(false)),
            (vec![401], 0, Err(false)),
        ] {
            let (request, server) = completion_fixture(statuses);
            let (tx, rx) = mpsc::channel();
            let emit: Emit = Arc::new(move |event| {
                let _ = tx.send(event);
            });
            let result = tauri::async_runtime::block_on(chat_response(
                request,
                &emit,
                Duration::from_secs(10),
                Duration::ZERO,
            ));
            assert_eq!(
                result.map(|_| ()).map_err(|(_, retryable)| retryable),
                expected
            );
            assert_eq!(
                rx.try_iter()
                    .filter(|event| matches!(event, Event::Retrying { .. }))
                    .count(),
                usize::from(retries)
            );
            server.join().unwrap();
        }
    }

    #[test]
    fn abort_stops_the_retry_wait() {
        let (request, server) = completion_fixture([503]);
        let (tx, rx) = mpsc::channel();
        let emit: Emit = Arc::new(move |event| {
            let _ = tx.send(event);
        });
        let task = tauri::async_runtime::spawn(async move {
            chat_response(
                request,
                &emit,
                Duration::from_secs(20),
                Duration::from_secs(5),
            )
            .await
        });
        assert!(matches!(
            rx.recv_timeout(Duration::from_secs(3)),
            Ok(Event::Retrying { attempt: 2, .. })
        ));
        task.abort();
        assert!(tauri::async_runtime::block_on(task).is_err());
        server.join().unwrap();
    }

    #[test]
    fn discovers_and_calls_a_compatible_endpoint() {
        let socket = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/v1/", socket.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            for (method, body) in [
                ("GET /v1/models ", r#"{"data":[{"id":"test-model"}]}"#),
                (
                    "POST /v1/chat/completions ",
                    r#"{"choices":[{"message":{"content":"pong"}}]}"#,
                ),
            ] {
                let (mut client, _) = socket.accept().unwrap();
                client
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                loop {
                    let mut buf = [0; 1024];
                    let n = client.read(&mut buf).unwrap();
                    assert!(n > 0);
                    request.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&request);
                    if text.contains("\r\n\r\n")
                        && (method.starts_with("GET") || text.ends_with('}'))
                    {
                        break;
                    }
                }
                let text = String::from_utf8(request).unwrap();
                assert!(text.starts_with(method));
                assert!(text
                    .to_lowercase()
                    .contains("authorization: bearer test-only"));
                if method.starts_with("POST") {
                    assert!(text.contains("test-model") && text.contains("ping"));
                }
                write!(
                    client,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                )
                .unwrap();
            }
        });
        let config = || Connection {
            base: base.clone(),
            key: "test-only".into(),
            models: vec![],
        };
        let models = tauri::async_runtime::block_on(agent_api_models(config())).unwrap();
        assert_eq!(models, ["test-model"]);
        let (tx, rx) = mpsc::channel();
        let mut chat = Chat {
            config: Connection { models, ..config() },
            emit: Arc::new(move |event| {
                let _ = tx.send(event);
            }),
            instructions: None,
            task: None,
        };
        chat.config.validate().unwrap();
        chat.send(&Turn {
            prompt: "ping",
            images: &[],
            model: None,
            effort: None,
            mode: Mode::Chat,
        })
        .unwrap();
        assert!(
            matches!(rx.recv_timeout(Duration::from_secs(10)),Ok(Event::Text{delta,..}) if delta=="pong")
        );
        server.join().unwrap();
    }
}
