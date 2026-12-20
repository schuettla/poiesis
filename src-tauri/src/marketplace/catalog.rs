//! Unified catalog model + the language-model speed estimate. The fit
//! classifier itself now lives in `runtime::hardware`, since the image catalog
//! asks the same question of the same hardware.

use serde::{Deserialize, Serialize};

use crate::runtime::hardware::Fit;

/// A model offering normalized across sources (curated, Hugging Face, GitHub).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogModel {
    /// Stable id, e.g. "hf:bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M".
    pub id: String,
    pub name: String,
    /// One-line plain description (§5.4.2).
    pub description: String,
    /// Quantization label, e.g. "Q4_K_M".
    pub quant: String,
    /// Approximate on-disk size in MB (drives the fit estimate + display).
    pub size_mb: u64,
    /// It can look at images: it has a vision file (`mmproj_url`).
    pub vision: bool,
    /// `EYE-10`: the vision file downloaded with the model, and its size.
    pub mmproj_url: Option<String>,
    pub mmproj_mb: u64,
    /// Direct download URL for the GGUF file.
    pub url: String,
    /// "huggingface" | "github" | "curated".
    pub source: String,
    pub license: Option<String>,
}

/// A rough, clearly-approximate tokens/sec band for a model on this machine
/// (MKT-2). Generation speed is dominated by memory bandwidth, which we don't
/// know precisely, so this is a coarse band by fit + size — labelled as an
/// estimate in the UI, never a promise.
pub fn estimate_speed(size_mb: u64, fit: Fit) -> String {
    let gb = size_mb as f64 / 1024.0;
    match fit {
        Fit::Great => {
            if gb < 2.0 {
                "≈ 40–60 tok/s"
            } else if gb < 5.0 {
                "≈ 20–40 tok/s"
            } else if gb < 9.0 {
                "≈ 12–22 tok/s"
            } else {
                "≈ 6–12 tok/s"
            }
        }
        Fit::Slow => "≈ 3–8 tok/s (CPU)",
        Fit::WontFit => "—",
    }
    .to_string()
}

fn hf_url(repo: &str, file: &str) -> String {
    format!("https://huggingface.co/{repo}/resolve/main/{file}?download=true")
}

/// The curated "recommended" overlay for the consumer persona (D-5), strongest
/// first: on a machine where several run great, the first of them is the pick
/// (`rank_for_machine`). Sizes are MiB as Hugging Face lists them, and every
/// architecture here is one the pinned engine build knows.
pub fn recommended_catalog() -> Vec<CatalogModel> {
    /// `file` and `eyes` (the vision file) are a name in `repo` and its size in MB.
    fn model(
        id: &str,
        name: &str,
        description: &str,
        quant: &str,
        repo: &str,
        file: (&str, u64),
        eyes: Option<(&str, u64)>,
        license: &str,
    ) -> CatalogModel {
        CatalogModel {
            id: format!("curated:{id}"),
            name: name.into(),
            description: description.into(),
            quant: quant.into(),
            size_mb: file.1,
            vision: eyes.is_some(),
            mmproj_url: eyes.map(|(f, _)| hf_url(repo, f)),
            mmproj_mb: eyes.map_or(0, |(_, mb)| mb),
            url: hf_url(repo, file.0),
            source: "curated".into(),
            license: Some(license.into()),
        }
    }
    vec![
        model(
            "qwen4-35b-a3b-q4",
            "Qwen4 35B-A3B",
            "Alibaba's newest, for a 48 GB card or a 64 GB Mac.",
            "Q4_K_M",
            "lmstudio-community/Qwen4-35B-A3B-GGUF",
            ("Qwen4-35B-A3B-Q4_K_M.gguf", 34407),
            Some(("mmproj-Qwen4-35B-A3B-BF16.gguf", 861)),
            "Apache-2.0",
        ),
        model(
            "gpt-oss-120b-mxfp4",
            "GPT-OSS 120B",
            "OpenAI's large one, for a 96 GB card or a 128 GB Mac.",
            "MXFP4",
            "ggml-org/gpt-oss-120b-GGUF",
            ("gpt-oss-120b-MXFP4.gguf", 60451),
            None,
            "Apache-2.0",
        ),
        model(
            "qwen3.8-27b-q4",
            "Qwen3.8 27B",
            "Strong all-rounder for a 24 GB card.",
            "UD-Q4_K_M",
            "unsloth/Qwen3.8-27B-GGUF",
            ("Qwen3.8-27B-UD-Q4_K_M.gguf", 15797),
            Some(("mmproj-F16.gguf", 885)),
            "Apache-2.0",
        ),
        model(
            "gemma-4-26b-a4b-q4",
            "Gemma 4 26B-A4B Instruct",
            "High quality from Google, quick for its size.",
            "Q4_K_M",
            "bartowski/google_gemma-4-26B-A4B-it-GGUF",
            ("google_gemma-4-26B-A4B-it-Q4_K_M.gguf", 16245),
            Some(("mmproj-google_gemma-4-26B-A4B-it-f16.gguf", 1137)),
            "Apache-2.0",
        ),
        model(
            "glm-4.7-flash-q4",
            "GLM 4.7 Flash",
            "Z.ai's small model, good at coding and tools.",
            "Q4_K_M",
            "unsloth/GLM-4.7-Flash-GGUF",
            ("GLM-4.7-Flash-Q4_K_M.gguf", 17464),
            None,
            "MIT",
        ),
        model(
            "muse-glimmer-1.5-30b-q4",
            "Muse Glimmer 1.5 30B",
            "Meta's open model for reasoning, tools and images.",
            "UD-Q4_K_XL",
            "unsloth/Muse-Glimmer-1.5-30B-GGUF",
            ("Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf", 14960),
            Some(("mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf", 1960)),
            "Apache-2.0",
        ),
        model(
            "devstral-small-2-24b-q4",
            "Devstral Small 2 24B",
            "Mistral's coding model, for work with tools.",
            "Q4_K_M",
            "unsloth/Devstral-Small-2-24B-Instruct-2512-GGUF",
            ("Devstral-Small-2-24B-Instruct-2512-Q4_K_M.gguf", 13670),
            Some(("mmproj-F16.gguf", 837)),
            "Apache-2.0",
        ),
        model(
            "gpt-oss-20b-q4",
            "GPT-OSS 20B",
            "OpenAI's smaller one, for a 16 GB card.",
            "Q4_K_M",
            "unsloth/gpt-oss-20b-GGUF",
            ("gpt-oss-20b-Q4_K_M.gguf", 11086),
            None,
            "Apache-2.0",
        ),
        model(
            "ministral-3-14b-q4",
            "Ministral 3 14B",
            "Mistral's everyday model for a 12 GB card.",
            "Q4_K_M",
            "unsloth/Ministral-3-14B-Instruct-2512-GGUF",
            ("Ministral-3-14B-Instruct-2512-Q4_K_M.gguf", 7857),
            Some(("mmproj-F16.gguf", 837)),
            "Apache-2.0",
        ),
        model(
            "qwen3.5-9b-q4",
            "Qwen3.5 9B",
            "Good reasoning for its size; made for an 8 GB card.",
            "Q4_K_M",
            "unsloth/Qwen3.5-9B-GGUF",
            ("Qwen3.5-9B-Q4_K_M.gguf", 5417),
            Some(("mmproj-F16.gguf", 876)),
            "Apache-2.0",
        ),
        model(
            "gemma-4-e4b-q4",
            "Gemma 4 E4B Instruct",
            "Google's model for laptops, quick in everyday chat.",
            "Q4_K_M",
            "unsloth/gemma-4-E4B-it-GGUF",
            ("gemma-4-E4B-it-Q4_K_M.gguf", 4747),
            Some(("mmproj-F16.gguf", 944)),
            "Apache-2.0",
        ),
        model(
            "qwen3.5-4b-q4",
            "Qwen3.5 4B",
            "Small and quick. The one for modest PCs.",
            "Q4_K_M",
            "unsloth/Qwen3.5-4B-GGUF",
            ("Qwen3.5-4B-Q4_K_M.gguf", 2614),
            Some(("mmproj-F16.gguf", 641)),
            "Apache-2.0",
        ),
    ]
}

/// `EYE-10`: models that were recommended once and can see: the model's file, then its
/// repo, vision file and that file's size in MB. No longer offered, but a library that
/// has one from before vision files came with the download can still fetch its own.
const RETIRED_EYES: [(&str, &str, &str, u64); 5] = [
    ("google_gemma-3-4b-it-Q4_K_M.gguf", "bartowski/google_gemma-3-4b-it-GGUF", "mmproj-google_gemma-3-4b-it-f16.gguf", 811),
    ("google_gemma-3-12b-it-Q4_K_M.gguf", "bartowski/google_gemma-3-12b-it-GGUF", "mmproj-google_gemma-3-12b-it-f16.gguf", 814),
    ("google_gemma-3-27b-it-Q4_K_M.gguf", "bartowski/google_gemma-3-27b-it-GGUF", "mmproj-google_gemma-3-27b-it-f16.gguf", 818),
    ("Muse-Glimmer-30B-UD-Q4_K_XL.gguf", "unsloth/Muse-Glimmer-30B-GGUF", "mmproj-Muse-Glimmer-30B-Q8_0.gguf", 1956),
    ("Qwen_Qwen3.6-27B-Q4_K_M.gguf", "bartowski/Qwen_Qwen3.6-27B-GGUF", "mmproj-Qwen_Qwen3.6-27B-f16.gguf", 884),
];

/// The vision file and its size of a retired model, by the model's file name.
pub fn retired_vision_file(file: &str) -> Option<(String, u64)> {
    RETIRED_EYES.iter().find(|(f, ..)| *f == file).map(|(_, repo, eyes, mb)| (hf_url(repo, eyes), *mb))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `EYE-10`: the curated models that can see come with their vision file, and
    /// "sees" means exactly that there is one.
    #[test]
    fn curated_models_that_see_bring_their_vision_file() {
        let catalog = recommended_catalog();
        let mut ids = std::collections::HashSet::new();
        for m in &catalog {
            assert!(ids.insert(m.id.clone()), "{} twice", m.id);
            assert_eq!(m.vision, m.mmproj_url.is_some(), "{}", m.id);
            assert_eq!(m.vision, m.mmproj_mb > 0, "{}", m.id);
            if let Some(eyes) = &m.mmproj_url {
                let repo = m.url.split("/resolve/").next().unwrap();
                assert!(eyes.starts_with(repo) && eyes.contains("mmproj"), "{}", m.id);
            }
        }
        assert!(catalog.iter().any(|m| m.vision) && catalog.iter().any(|m| !m.vision));
    }
}
