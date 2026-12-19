use super::{
    adapter::{Adapter, Emit, Event, Turn},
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
        self.base = self.base.trim().trim_end_matches('/').to_owned();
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

async fn response(request: reqwest::RequestBuilder) -> Result<Value, String> {
    let mut res = request
        .send()
        .await
        .map_err(|_| "Could not reach API. Check the URL and connection.")?;
    if !res.status().is_success() {
        return Err(format!("API returned HTTP {}", res.status().as_u16()));
    }
    let mut bytes = vec![];
    while let Some(chunk) = res.chunk().await.map_err(|_| "Incomplete API response")? {
        if bytes.len() + chunk.len() > 8 * 1024 * 1024 {
            return Err("API response too large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "Expected a JSON response".into())
}

#[tauri::command]
pub async fn agent_api_models(mut config: Connection) -> Result<Vec<String>, String> {
    config.validate()?;
    let data = response(
        config
            .request(reqwest::Method::GET, "models")?
            .timeout(Duration::from_secs(15)),
    )
    .await?;
    let models: Vec<_> = data["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| m["id"].as_str())
        .filter(|s| !s.trim().is_empty())
        .take(2000)
        .map(str::to_owned)
        .collect();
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
        let request = self
            .config
            .request(reqwest::Method::POST, "chat/completions")?
            .json(&json!({"model":model,"messages":messages}));
        let emit = self.emit.clone();
        self.task = Some(tauri::async_runtime::spawn(async move {
            let start = Instant::now();
            let result = response(request).await.and_then(|v| {
                v["choices"][0]["message"]["content"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .ok_or_else(|| "No text in API response".into())
            });
            match result {
                Ok(delta) => {
                    emit(Event::Text {
                        message_id: Uuid::new_v4().to_string(),
                        delta,
                    });
                    emit(Event::Done {
                        duration_ms: start.elapsed().as_millis() as u64,
                        cost_usd: None,
                        usage: None,
                    });
                    emit(Event::Status {
                        status: Status::Idle,
                    });
                }
                Err(message) => {
                    emit(Event::Error { message });
                    emit(Event::Status {
                        status: Status::Error,
                    });
                }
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
