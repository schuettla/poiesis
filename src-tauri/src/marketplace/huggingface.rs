//! Hugging Face source (MKT-1): search for GGUF models and list a repo's GGUF
//! files with real sizes and parsed quantization labels.

use serde::{Deserialize, Serialize};

use super::catalog::CatalogModel;

const HF_API: &str = "https://huggingface.co/api";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HfModelSummary {
    pub id: String,
    pub downloads: Option<u64>,
    pub likes: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct HfTreeEntry {
    path: String,
    #[serde(default)]
    size: u64,
}

/// Parse a quantization label (e.g. "Q4_K_M", "Q8_0", "F16") out of a GGUF
/// filename, falling back to the whole stem.
fn parse_quant(filename: &str) -> String {
    let upper = filename.to_ascii_uppercase();
    for token in upper.split(['.', '-', '_']) {
        if (token.starts_with('Q') && token.chars().nth(1).is_some_and(|c| c.is_ascii_digit()))
            || token == "F16"
            || token == "F32"
            || token == "BF16"
        {
            // Reconstruct multi-part labels like Q4_K_M from the original name.
            if let Some(idx) = upper.find(token) {
                let tail = &filename[idx..];
                let label: String = tail
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                    .collect();
                return label.trim_end_matches(".gguf").to_string();
            }
        }
    }
    filename.trim_end_matches(".gguf").to_string()
}

/// Search Hugging Face for GGUF models, most-downloaded first (MKT-1).
pub async fn search_models(
    client: &reqwest::Client,
    query: &str,
    limit: u32,
) -> Result<Vec<HfModelSummary>, reqwest::Error> {
    let url = format!(
        "{HF_API}/models?search={}&filter=gguf&sort=downloads&direction=-1&limit={}",
        urlencoding(query),
        limit
    );
    client.get(&url).send().await?.error_for_status()?.json().await
}

/// List the GGUF files in a repo as catalog entries with real sizes (MKT-2).
pub async fn list_gguf_files(
    client: &reqwest::Client,
    repo: &str,
) -> Result<Vec<CatalogModel>, reqwest::Error> {
    let url = format!("{HF_API}/models/{repo}/tree/main?recursive=true");
    let entries: Vec<HfTreeEntry> = client
        .get(&url)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;

    Ok(models_from_tree(repo, entries))
}

fn resolve_url(repo: &str, path: &str) -> String {
    format!("https://huggingface.co/{repo}/resolve/main/{path}?download=true")
}

/// `EYE-10`: the vision file a repo's models get: 16-bit, else 8-bit, else the first.
fn pick_vision_file(files: &[HfTreeEntry]) -> Option<&HfTreeEntry> {
    let named = |mark: &str| {
        files.iter().find(|e| {
            e.path.to_ascii_lowercase().split(['/', '-', '.']).any(|part| part == mark)
        })
    };
    named("f16").or_else(|| named("q8_0")).or_else(|| files.first())
}

/// The models of a repo. Its `mmproj` files are not models: one of them goes along
/// with each model, as its eyes.
fn models_from_tree(repo: &str, entries: Vec<HfTreeEntry>) -> Vec<CatalogModel> {
    let short_name = repo.rsplit('/').next().unwrap_or(repo).replace("-GGUF", "");
    let (projectors, models): (Vec<_>, Vec<_>) = entries
        .into_iter()
        .filter(|e| e.path.to_ascii_lowercase().ends_with(".gguf"))
        .partition(|e| e.path.rsplit('/').next().unwrap_or(&e.path).to_ascii_lowercase().contains("mmproj"));
    let eyes = pick_vision_file(&projectors);
    models
        .into_iter()
        .map(|e| {
            let filename = e.path.rsplit('/').next().unwrap_or(&e.path).to_string();
            let quant = parse_quant(&filename);
            CatalogModel {
                id: format!("hf:{repo}:{quant}"),
                name: format!("{short_name} · {quant}"),
                description: format!("From {repo}"),
                quant,
                size_mb: e.size / (1024 * 1024),
                vision: eyes.is_some(),
                mmproj_url: eyes.map(|f| resolve_url(repo, &f.path)),
                mmproj_mb: eyes.map_or(0, |f| f.size / (1024 * 1024)),
                url: resolve_url(repo, &e.path),
                source: "huggingface".into(),
                license: None,
            }
        })
        .collect()
}

/// Minimal percent-encoding for the search query.
fn urlencoding(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            'a'..='z' | 'A'..='Z' | '0'..='9' | '-' | '_' | '.' | '~' => c.to_string(),
            ' ' => "+".to_string(),
            other => format!("%{:02X}", other as u32),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(paths: &[(&str, u64)]) -> Vec<HfTreeEntry> {
        paths.iter().map(|(p, mb)| HfTreeEntry { path: p.to_string(), size: mb * 1024 * 1024 }).collect()
    }

    /// `EYE-10`: the vision files of a repo are not offered as models; every model gets
    /// the 16-bit one.
    #[test]
    fn a_repos_vision_files_go_with_its_models() {
        let models = models_from_tree(
            "org/Gemma-GGUF",
            tree(&[
                ("README.md", 1),
                ("gemma-Q4_K_M.gguf", 2000),
                ("gemma-Q8_0.gguf", 4000),
                ("mmproj-gemma-bf16.gguf", 900),
                ("mmproj-gemma-f16.gguf", 800),
                ("mmproj-gemma-f32.gguf", 1600),
            ]),
        );
        assert_eq!(models.len(), 2);
        for m in &models {
            assert!(m.vision);
            assert_eq!(m.mmproj_url.as_deref(), Some("https://huggingface.co/org/Gemma-GGUF/resolve/main/mmproj-gemma-f16.gguf?download=true"));
            assert_eq!(m.mmproj_mb, 800);
        }

        let eight = tree(&[("mmproj-BF16.gguf", 3600), ("mmproj-Q8_0.gguf", 1900)]);
        assert_eq!(pick_vision_file(&eight).unwrap().path, "mmproj-Q8_0.gguf");

        // A name is not eyes.
        let blind = models_from_tree("org/Some-VL-GGUF", tree(&[("some-vision-Q4_K_M.gguf", 100)]));
        assert!(!blind[0].vision && blind[0].mmproj_url.is_none());
    }
}
