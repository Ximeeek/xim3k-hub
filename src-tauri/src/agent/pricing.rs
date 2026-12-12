//! Standard API-equivalent prices in USD per million tokens.
use super::adapter::TokenUsage;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::Path, sync::Mutex, time::Duration};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Price {
    input: f64,
    output: f64,
    cache_read: f64,
    cache_write: Option<f64>,
}

#[derive(Default)]
pub(crate) struct Prices(HashMap<String, Price>);

impl Prices {
    pub fn load(path: &Path) -> Self {
        Self(
            std::fs::read(path)
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default(),
        )
    }

    pub fn cost(&self, model: &str, usage: TokenUsage) -> Option<f64> {
        let model = model.rsplit('/').next()?.to_ascii_lowercase();
        let price = self
            .0
            .get(&model)
            .copied()
            .or_else(|| {
                self.0
                    .iter()
                    .filter_map(|(pattern, price)| {
                        let prefix = pattern.strip_suffix('*')?;
                        (!prefix.is_empty() && model.starts_with(prefix))
                            .then_some((prefix.len(), price))
                    })
                    .max_by_key(|(len, _)| *len)
                    .map(|(_, p)| *p)
            })
            .or_else(|| standard_price(&model))?;
        let cache_write = match price.cache_write {
            Some(rate) => rate,
            None if usage.cache_write_tokens == 0 => 0.0,
            None => return None,
        };
        let rates = [price.input, price.output, price.cache_read, cache_write];
        if rates.iter().any(|r| !r.is_finite() || *r < 0.0) {
            return None;
        }
        let cost = rates
            .into_iter()
            .zip([
                usage.input_tokens,
                usage.output_tokens,
                usage.cache_read_tokens,
                usage.cache_write_tokens,
            ])
            .map(|(rate, tokens)| rate * (tokens as f64 / 1_000_000.0))
            .sum::<f64>();
        cost.is_finite().then_some(cost)
    }
}

fn standard_price(model: &str) -> Option<Price> {
    // Match exact IDs and dated snapshots, leaving other variants unpriced.
    let model = [11, 9]
        .into_iter()
        .filter_map(|len| model.get(model.len().checked_sub(len)?..))
        .find(|s| {
            s.starts_with("-20")
                && s.bytes().enumerate().all(|(i, b)| {
                    if i == 0 || (s.len() == 11 && [5, 8].contains(&i)) {
                        b == b'-'
                    } else {
                        b.is_ascii_digit()
                    }
                })
        })
        .map_or(model, |date| &model[..model.len() - date.len()]);
    let (input, output, cache_read, cache_write) = match model {
        // https://developers.openai.com/api/docs/pricing
        "gpt-5.2" | "gpt-5.3-codex" => (1.75, 14.0, 0.175, None),
        "gpt-5.4" => (2.50, 15.0, 0.25, None),
        // Anthropic standard global rates, five-minute cache writes.
        "claude-sonnet-4-5" | "claude-sonnet-4-6" => (3.0, 15.0, 0.30, Some(3.75)),
        "claude-opus-4-5" | "claude-opus-4-6" | "claude-opus-4-7" => (5.0, 25.0, 0.50, Some(6.25)),
        "claude-haiku-4-5" => (1.0, 5.0, 0.10, Some(1.25)),
        _ => return None,
    };
    Some(Price {
        input,
        output,
        cache_read,
        cache_write,
    })
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rate {
    pub mid: f64,
    pub effective_date: String,
}

pub(super) fn refresh_rate(usage: &Mutex<crate::usage::Usage>) {
    #[derive(Deserialize)]
    struct Response {
        rates: Vec<Rate>,
    }
    let rate = || -> Option<Rate> {
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(8))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok()?;
        client
            .get("https://api.nbp.pl/api/exchangerates/rates/a/usd/?format=json")
            .send()
            .ok()?
            .error_for_status()
            .ok()?
            .json::<Response>()
            .ok()?
            .rates
            .into_iter()
            .next()
            .filter(|rate| rate.mid.is_finite() && rate.mid > 0.0)
    };
    if let Some(rate) = rate() {
        super::lock(usage).set_rate(rate);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prices_dated_models_and_user_overrides() {
        let tokens = TokenUsage {
            input_tokens: 1_000_000,
            cache_read_tokens: 1_000_000,
            ..Default::default()
        };
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pricing.json");
        std::fs::write(&path, r#"{"local-*":{"input":2,"output":4,"cacheRead":1}}"#).unwrap();
        let prices = Prices::load(&path);
        assert_eq!(
            prices.cost("anthropic/claude-sonnet-4-5-20250929", tokens),
            Some(3.3)
        );
        assert_eq!(
            prices.cost("openai/gpt-5.2-2025-12-11", tokens),
            Some(1.925)
        );
        assert_eq!(prices.cost("local-test", tokens), Some(3.0));
        assert_eq!(prices.cost("gpt-5.2-chat-latest", tokens), None);
        std::fs::write(&path, "invalid").unwrap();
        assert_eq!(Prices::load(&path).cost("local-test", tokens), None);
    }
}
