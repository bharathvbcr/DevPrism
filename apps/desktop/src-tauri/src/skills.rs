use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{Emitter, Manager, WebviewWindow};

/// Pinned 2026-11-02 (`git ls-remote` HEAD `a25cf9ec00e2745d03f8704acf6f6919694ccd9a`).
/// No `refs/heads/main` or `/main/` fallback. The legacy
/// `claude-scientific-skills` raw URL 404s at this commit and is omitted.
const TARBALL_URLS: &[&str] = &[
    "https://github.com/K-Dense-AI/scientific-agent-skills/archive/a25cf9ec00e2745d03f8704acf6f6919694ccd9a.tar.gz",
    "https://codeload.github.com/K-Dense-AI/scientific-agent-skills/tar.gz/a25cf9ec00e2745d03f8704acf6f6919694ccd9a",
];
const SKILLS_DOWNLOAD_ATTEMPTS: usize = 3;
const SKILLS_DOWNLOAD_TIMEOUT_SECS: u64 = 240;
const SKILLS_CONNECT_TIMEOUT_SECS: u64 = 20;
const SKILLS_INSTALL_TIMEOUT_SECS: u64 = 420;
const SKILL_CONTENT_TIMEOUT_SECS: u64 = 45;
const RAW_SKILL_URLS: &[&str] = &[
    "https://raw.githubusercontent.com/K-Dense-AI/scientific-agent-skills/a25cf9ec00e2745d03f8704acf6f6919694ccd9a/skills",
];
/// Gzip bytes accepted before extraction. The pinned archive is ~234 MiB.
const MAX_TARBALL_COMPRESSED_BYTES: u64 = 400 * 1024 * 1024;
/// Tar entries accepted before extraction finishes. The pinned tree is 3498 paths.
const MAX_TARBALL_ENTRIES: usize = 12_000;
/// Sum of regular-file sizes declared by tar headers. The pinned archive is ~278 MiB.
const MAX_TARBALL_UNCOMPRESSED_BYTES: u64 = 640 * 1024 * 1024;
const SKILLS_SUBFOLDERS: &[&str] = &["skills", "scientific-skills"];

// ─── Data Types ───

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SkillInfo {
    pub id: String,
    pub name: String,
    pub domain: String,
    pub description: String,
    pub folder: String,
}

#[derive(Debug, Serialize)]
pub struct InstallResult {
    pub success: bool,
    pub skills_installed: usize,
    pub target_dir: String,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct SkillsStatus {
    pub installed: bool,
    pub skill_count: usize,
    pub location: String,
}

#[derive(Debug, Serialize, Clone)]
pub struct SkillEntry {
    pub name: String,
    pub folder: String,
}

#[derive(Debug, Serialize, Clone)]
pub struct SkillCategory {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub skill_count: usize,
    pub skills: Vec<SkillEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SkillCommandError {
    pub code: String,
    pub user_message: String,
    pub technical_detail: Option<String>,
    pub retryable: bool,
}

impl SkillCommandError {
    pub fn new(
        code: impl Into<String>,
        user_message: impl Into<String>,
        technical_detail: Option<String>,
        retryable: bool,
    ) -> Self {
        Self {
            code: code.into(),
            user_message: user_message.into(),
            technical_detail,
            retryable,
        }
    }

    pub fn validation(
        code: impl Into<String>,
        user_message: impl Into<String>,
        technical_detail: Option<String>,
    ) -> Self {
        Self::new(code, user_message, technical_detail, false)
    }

    pub fn filesystem(
        code: impl Into<String>,
        user_message: impl Into<String>,
        technical_detail: Option<String>,
    ) -> Self {
        Self::new(code, user_message, technical_detail, true)
    }

    pub fn from_io(
        user_message: impl Into<String>,
        context: impl Into<String>,
        err: std::io::Error,
    ) -> Self {
        let code = match err.kind() {
            std::io::ErrorKind::PermissionDenied => "PERMISSION_DENIED",
            _ => "FILESYSTEM_ERROR",
        };
        let detail = format!("{}: {}", context.into(), err);
        Self::new(code, user_message, Some(detail), true)
    }

    pub fn network(
        code: impl Into<String>,
        user_message: impl Into<String>,
        technical_detail: Option<String>,
    ) -> Self {
        Self::new(code, user_message, technical_detail, true)
    }

    pub fn not_found(
        code: impl Into<String>,
        user_message: impl Into<String>,
        technical_detail: Option<String>,
        retryable: bool,
    ) -> Self {
        Self::new(code, user_message, technical_detail, retryable)
    }
}

impl std::fmt::Display for SkillCommandError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.user_message)
    }
}

impl std::error::Error for SkillCommandError {}

// ─── Skill Categories Data ───

/// Returns the known scientific skill categories with metadata.
fn skill_categories() -> Vec<SkillCategory> {
    fn s(name: &str, folder: &str) -> SkillEntry {
        SkillEntry {
            name: name.into(),
            folder: folder.into(),
        }
    }

    let mut cats = vec![
        SkillCategory {
            id: "bioinformatics".into(),
            name: "Bioinformatics & Genomics".into(),
            icon: "dna".into(),
            skill_count: 0,
            skills: vec![
                s("Scanpy (scRNA-seq)", "scanpy"),
                s("BioPython", "biopython"),
                s("PyDESeq2", "pydeseq2"),
                s("PySAM", "pysam"),
                s("gget", "gget"),
                s("scikit-bio", "scikit-bio"),
                s("DeepTools", "deeptools"),
                s("CELLxGENE Census", "cellxgene-census"),
                s("AnnData", "anndata"),
                s("GTARS", "gtars"),
                s("ETE Toolkit", "etetoolkit"),
                s("TileDB-VCF", "tiledbvcf"),
                s("FlowIO", "flowio"),
                s("GenIML", "geniml"),
                s("Ensembl Database", "ensembl-database"),
                s("Gene Database", "gene-database"),
            ],
        },
        SkillCategory {
            id: "cheminformatics".into(),
            name: "Cheminformatics & Drug Discovery".into(),
            icon: "flask-conical".into(),
            skill_count: 0,
            skills: vec![
                s("RDKit", "rdkit"),
                s("Datamol", "datamol"),
                s("MolFeat", "molfeat"),
                s("MedChem Filters", "medchem"),
                s("DeepChem", "deepchem"),
                s("PubChem Database", "pubchem-database"),
                s("ChEMBL Database", "chembl-database"),
                s("ZINC Database", "zinc-database"),
                s("TorchDrug", "torchdrug"),
                s("DiffDock", "diffdock"),
                s("Rowan", "rowan"),
            ],
        },
        SkillCategory {
            id: "clinical".into(),
            name: "Clinical Research".into(),
            icon: "heart-pulse".into(),
            skill_count: 0,
            skills: vec![
                s("ClinicalTrials.gov", "clinicaltrials-database"),
                s("ClinVar Database", "clinvar-database"),
                s("ClinPGx Database", "clinpgx-database"),
                s("Treatment Plans", "treatment-plans"),
                s("Clinical Reports", "clinical-reports"),
                s("Clinical Decision Support", "clinical-decision-support"),
                s("DrugBank Database", "drugbank-database"),
                s("FDA Database", "fda-database"),
                s("BRENDA Database", "brenda-database"),
                s("PyTDC", "pytdc"),
                s("ISO 13485 Certification", "iso-13485-certification"),
                s("COSMIC Database", "cosmic-database"),
            ],
        },
        SkillCategory {
            id: "data-analysis".into(),
            name: "Data Analysis & Visualization".into(),
            icon: "bar-chart-3".into(),
            skill_count: 0,
            skills: vec![
                s("Statistical Analysis", "statistical-analysis"),
                s("Exploratory Data Analysis", "exploratory-data-analysis"),
                s("Polars", "polars"),
                s("Dask", "dask"),
                s("Vaex", "vaex"),
                s("NetworkX", "networkx"),
                s("Seaborn", "seaborn"),
                s("Plotly", "plotly"),
                s("Matplotlib", "matplotlib"),
                s("Scientific Visualization", "scientific-visualization"),
                s("Zarr", "zarr-python"),
                s("Data Commons", "datacommons-client"),
                s("Aeon (Time Series ML)", "aeon"),
                s("TimesFM Forecasting", "timesfm-forecasting"),
            ],
        },
        SkillCategory {
            id: "ml-ai".into(),
            name: "Machine Learning & AI".into(),
            icon: "brain".into(),
            skill_count: 0,
            skills: vec![
                s("scikit-learn", "scikit-learn"),
                s("Transformers", "transformers"),
                s("PyTorch Lightning", "pytorch-lightning"),
                s("PyG (Graph Neural Nets)", "torch_geometric"),
                s("Stable Baselines3", "stable-baselines3"),
                s("PufferLib", "pufferlib"),
                s("SHAP", "shap"),
                s("UMAP", "umap-learn"),
                s("HypoGeniC", "hypogenic"),
                s("Hypothesis Generation", "hypothesis-generation"),
                s("Statsmodels", "statsmodels"),
                s("PyMC", "pymc"),
                s("PennyLane", "pennylane"),
                s("Qiskit", "qiskit"),
                s("Cirq", "cirq"),
            ],
        },
        SkillCategory {
            id: "scientific-communication".into(),
            name: "Scientific Communication".into(),
            icon: "book-open".into(),
            skill_count: 0,
            skills: vec![
                s("Scientific Writing", "scientific-writing"),
                s("Literature Review", "literature-review"),
                s("Peer Review", "peer-review"),
                s("Grant Writing", "research-grants"),
                s("Citation Management", "citation-management"),
                s("Scientific Slides", "scientific-slides"),
                s("LaTeX Posters", "latex-posters"),
                s("HTML/PPTX Posters", "pptx-posters"),
                s("Infographics", "infographics"),
                s("Scientific Schematics", "scientific-schematics"),
                s("Markdown & Mermaid", "markdown-mermaid-writing"),
                s("Scientific Brainstorming", "scientific-brainstorming"),
                s("Critical Thinking", "scientific-critical-thinking"),
                s("Scholar Evaluation", "scholar-evaluation"),
                s("Paper to Web", "paper-2-web"),
                s("Venue Templates", "venue-templates"),
                s("Market Research Reports", "market-research-reports"),
                s("Image Generation", "generate-image"),
                s("Open Notebook", "open-notebook"),
                s("MarkItDown", "markitdown"),
            ],
        },
        SkillCategory {
            id: "multi-omics".into(),
            name: "Multi-omics & Systems Biology".into(),
            icon: "microscope".into(),
            skill_count: 0,
            skills: vec![
                s("scvi-tools", "scvi-tools"),
                s("COBRApy", "cobrapy"),
                s("Bioservices", "bioservices"),
                s("Arboreto (GRN)", "arboreto"),
                s("Reactome Database", "reactome-database"),
            ],
        },
        SkillCategory {
            id: "engineering".into(),
            name: "Engineering & Simulation".into(),
            icon: "settings".into(),
            skill_count: 0,
            skills: vec![
                s("SimPy", "simpy"),
                s("pymoo", "pymoo"),
                s("FluidSim", "fluidsim"),
                s("MATLAB/Octave", "matlab"),
            ],
        },
        SkillCategory {
            id: "proteomics".into(),
            name: "Proteomics & Mass Spec".into(),
            icon: "atom".into(),
            skill_count: 0,
            skills: vec![
                s("PyOpenMS", "pyopenms"),
                s("matchms", "matchms"),
                s("ESM (Protein LM)", "esm"),
                s("PDB Database", "pdb-database"),
                s("UniProt Database", "uniprot-database"),
                s("HMDB Database", "hmdb-database"),
            ],
        },
        SkillCategory {
            id: "healthcare-ai".into(),
            name: "Healthcare AI & Clinical ML".into(),
            icon: "activity".into(),
            skill_count: 0,
            skills: vec![
                s("PyHealth", "pyhealth"),
                s("NeuroKit2", "neurokit2"),
                s("scikit-survival", "scikit-survival"),
                s("GWAS Catalog", "gwas-database"),
                s("OpenAlex Database", "openalex-database"),
                s("PubMed Database", "pubmed-database"),
                s("bioRxiv Database", "biorxiv-database"),
                s("GEO Database", "geo-database"),
            ],
        },
        SkillCategory {
            id: "medical-imaging".into(),
            name: "Medical Imaging".into(),
            icon: "scan".into(),
            skill_count: 0,
            skills: vec![
                s("pydicom", "pydicom"),
                s("HistoLab", "histolab"),
                s("PathML", "pathml"),
                s("Neuropixels Analysis", "neuropixels-analysis"),
                s("Imaging Data Commons", "imaging-data-commons"),
                s("GeoMaster", "geomaster"),
                s("GeoPandas", "geopandas"),
            ],
        },
        SkillCategory {
            id: "materials-science".into(),
            name: "Materials Science".into(),
            icon: "gem".into(),
            skill_count: 0,
            skills: vec![
                s("Pymatgen", "pymatgen"),
                s("QuTiP", "qutip"),
                s("SymPy", "sympy"),
                s("Astropy", "astropy"),
                s("Open Targets", "opentargets-database"),
            ],
        },
        SkillCategory {
            id: "physics-astronomy".into(),
            name: "Physics & Astronomy".into(),
            icon: "telescope".into(),
            skill_count: 0,
            skills: vec![
                s("Astropy", "astropy"),
                s("QuTiP", "qutip"),
                s("PennyLane", "pennylane"),
                s("SymPy", "sympy"),
            ],
        },
        SkillCategory {
            id: "lab-automation".into(),
            name: "Laboratory Automation".into(),
            icon: "pipette".into(),
            skill_count: 0,
            skills: vec![
                s("Opentrons", "opentrons-integration"),
                s("PyLabRobot", "pylabrobot"),
                s("Protocols.io", "protocolsio-integration"),
                s("LabArchive", "labarchive-integration"),
                s("Ginkgo Cloud Lab", "ginkgo-cloud-lab"),
            ],
        },
        SkillCategory {
            id: "protein-engineering".into(),
            name: "Protein Engineering".into(),
            icon: "helix".into(),
            skill_count: 0,
            skills: vec![
                s("AlphaFold Database", "alphafold-database"),
                s("ESM (Protein LM)", "esm"),
                s("DiffDock", "diffdock"),
                s("Adaptyv", "adaptyv"),
                s("STRING Database", "string-database"),
                s("LaminDB", "lamindb"),
            ],
        },
        SkillCategory {
            id: "research-methodology".into(),
            name: "Research Methodology".into(),
            icon: "lightbulb".into(),
            skill_count: 0,
            skills: vec![
                s("Hypothesis Generation", "hypothesis-generation"),
                s("Scientific Brainstorming", "scientific-brainstorming"),
                s("Critical Thinking", "scientific-critical-thinking"),
                s("Experimental Design", "hypothesis-generation"),
                s("Scholar Evaluation", "scholar-evaluation"),
                s("Peer Review", "peer-review"),
                s("Research Lookup", "research-lookup"),
                s("Denario", "denario"),
                s("bGPT Paper Search", "bgpt-paper-search"),
                s("Perplexity Search", "perplexity-search"),
            ],
        },
    ];

    for cat in &mut cats {
        cat.skill_count = cat.skills.len();
    }

    cats
}

// ─── Helpers ───

/// Resolve the target skills directory.
pub(crate) fn skills_dir(project_path: Option<&str>) -> PathBuf {
    match project_path {
        Some(p) => PathBuf::from(p).join(".claude").join("skills"),
        None => dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".claude")
            .join("skills"),
    }
}

fn sanitize_skill_folder_name(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .to_string()
}

/// Validate a frontend-supplied skill folder name before it touches the
/// filesystem or a URL: reject empty names, separators, and traversal so
/// `base.join(&skill_folder)` cannot escape the skills directory and the raw
/// value cannot smuggle path syntax into the GitHub raw URL. Unlike
/// `sanitize_skill_folder_name` this REJECTS rather than rewrites — rewriting
/// would silently change which folder is looked up.
fn validated_skill_folder(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Skill folder name is required.".into());
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains("..") {
        return Err(format!("Invalid skill folder name: '{}'.", name));
    }
    Ok(trimmed.to_string())
}

/// Percent-encode one URL path segment without pulling in a URL crate:
/// RFC 3986 unreserved characters pass through, every other byte becomes %XX.
fn percent_encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for b in segment.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Quote a string as ONE literal POSIX shell word. Delegates to the shared
/// elevation helper so the existing skills tests keep one call site.
#[cfg(test)]
fn shell_single_quote(s: &str) -> String {
    crate::elevation::shell_single_quote(s)
}

/// Whether `user` is safe to interpolate unquoted as the chown target.
#[cfg(test)]
fn is_valid_admin_username(user: &str) -> bool {
    crate::elevation::is_valid_username(user)
}

fn find_skill_md(skill_dir: &Path) -> Option<PathBuf> {
    for name in ["SKILL.md", "skill.md"] {
        let candidate = skill_dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    let entries = std::fs::read_dir(skill_dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file()
            && path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.eq_ignore_ascii_case("SKILL.md"))
        {
            return Some(path);
        }
    }

    None
}

pub(crate) fn collect_skill_dirs(root: &Path, output: &mut Vec<PathBuf>) {
    if find_skill_md(root).is_some() {
        output.push(root.to_path_buf());
        return;
    }

    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };

    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() || !file_type.is_dir() {
            continue;
        }
        collect_skill_dirs(&entry.path(), output);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProxyKind {
    All,
    Http,
    Https,
}

struct ProxyRule {
    kind: ProxyKind,
    url: String,
    source: String,
}

fn first_env_value(names: &[&str]) -> Option<(String, String)> {
    for name in names {
        let Ok(value) = std::env::var(name) else {
            continue;
        };
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return Some(((*name).to_string(), trimmed.to_string()));
        }
    }

    None
}

fn normalize_proxy_url(raw: &str) -> Option<String> {
    normalize_proxy_url_with_default(raw, "http")
}

fn normalize_proxy_url_with_default(raw: &str, default_scheme: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    if trimmed.contains("://") {
        Some(trimmed.to_string())
    } else {
        Some(format!("{}://{}", default_scheme, trimmed))
    }
}

fn explicit_env_proxy_rules() -> Vec<ProxyRule> {
    let mut rules = Vec::new();
    let mut has_https_proxy = false;
    let mut has_all_proxy = false;
    let mut http_proxy = None;

    if let Some((source, raw)) = first_env_value(&["HTTPS_PROXY", "https_proxy"]) {
        if let Some(url) = normalize_proxy_url(&raw) {
            rules.push(ProxyRule {
                kind: ProxyKind::Https,
                url,
                source,
            });
            has_https_proxy = true;
        }
    }

    if let Some((source, raw)) = first_env_value(&["HTTP_PROXY", "http_proxy"]) {
        if let Some(url) = normalize_proxy_url(&raw) {
            http_proxy = Some((source.clone(), url.clone()));
            rules.push(ProxyRule {
                kind: ProxyKind::Http,
                url,
                source,
            });
        }
    }

    if let Some((source, raw)) = first_env_value(&["ALL_PROXY", "all_proxy"]) {
        if let Some(url) = normalize_proxy_url(&raw) {
            rules.push(ProxyRule {
                kind: ProxyKind::All,
                url,
                source,
            });
            has_all_proxy = true;
        }
    }

    if !has_https_proxy && !has_all_proxy {
        if let Some((source, url)) = http_proxy {
            rules.insert(
                0,
                ProxyRule {
                    kind: ProxyKind::Https,
                    url,
                    source: format!("{} (HTTPS fallback)", source),
                },
            );
        }
    }

    rules
}

#[cfg(target_os = "windows")]
fn windows_proxy_override_to_no_proxy(raw: &str) -> Option<reqwest::NoProxy> {
    let entries = raw
        .split([';', ','])
        .filter_map(|part| {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                return None;
            }

            if trimmed.eq_ignore_ascii_case("<local>") {
                return Some("localhost,127.0.0.1,::1".to_string());
            }

            if trimmed == "*" {
                return Some(trimmed.to_string());
            }

            if trimmed.contains('*') {
                return trimmed
                    .strip_prefix("*.")
                    .map(|domain| format!(".{}", domain.trim_start_matches('.')));
            }

            Some(trimmed.to_string())
        })
        .collect::<Vec<_>>();

    if entries.is_empty() {
        None
    } else {
        reqwest::NoProxy::from_string(&entries.join(","))
    }
}

#[cfg(target_os = "windows")]
fn windows_system_no_proxy() -> Option<reqwest::NoProxy> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let settings = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        .ok()?;
    let raw = settings.get_value::<String, _>("ProxyOverride").ok()?;
    windows_proxy_override_to_no_proxy(&raw)
}

#[cfg(target_os = "windows")]
fn parse_windows_proxy_server(raw: &str) -> Vec<ProxyRule> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    if !trimmed.contains('=') {
        return normalize_proxy_url(trimmed)
            .map(|url| {
                vec![ProxyRule {
                    kind: ProxyKind::All,
                    url,
                    source: "Windows system proxy".to_string(),
                }]
            })
            .unwrap_or_default();
    }

    let mut rules = Vec::new();
    for entry in trimmed.split(';') {
        let Some((scheme, value)) = entry.split_once('=') else {
            continue;
        };
        let scheme = scheme.trim();
        let (kind, default_proxy_scheme) = match scheme.to_ascii_lowercase().as_str() {
            "http" => (ProxyKind::Http, "http"),
            "https" => (ProxyKind::Https, "http"),
            "socks" | "socks5" => (ProxyKind::All, "socks5"),
            "socks4" => (ProxyKind::All, "socks4"),
            _ => continue,
        };
        let Some(url) = normalize_proxy_url_with_default(value, default_proxy_scheme) else {
            continue;
        };

        rules.push(ProxyRule {
            kind,
            url,
            source: format!("Windows system proxy ({})", scheme.trim()),
        });
    }

    rules
}

#[cfg(target_os = "windows")]
fn windows_system_proxy_rules() -> Vec<ProxyRule> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let Ok(settings) = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
    else {
        return Vec::new();
    };

    let proxy_enabled = settings.get_value::<u32, _>("ProxyEnable").unwrap_or(0) != 0;
    if !proxy_enabled {
        return Vec::new();
    }

    settings
        .get_value::<String, _>("ProxyServer")
        .map(|raw| parse_windows_proxy_server(&raw))
        .unwrap_or_default()
}

#[cfg(not(target_os = "windows"))]
fn windows_system_proxy_rules() -> Vec<ProxyRule> {
    Vec::new()
}

#[cfg(not(target_os = "windows"))]
fn windows_system_no_proxy() -> Option<reqwest::NoProxy> {
    None
}

fn redacted_proxy_url(url: &str) -> String {
    let Ok(mut parsed) = reqwest::Url::parse(url) else {
        return "<invalid proxy URL>".to_string();
    };

    if !parsed.username().is_empty() {
        let _ = parsed.set_username("***");
        if parsed.password().is_some() {
            let _ = parsed.set_password(Some("***"));
        }
    }

    parsed.to_string()
}

fn add_proxy_rule(
    builder: reqwest::ClientBuilder,
    rule: &ProxyRule,
    no_proxy: Option<reqwest::NoProxy>,
) -> Result<reqwest::ClientBuilder, String> {
    let proxy = match rule.kind {
        ProxyKind::All => reqwest::Proxy::all(&rule.url),
        ProxyKind::Http => reqwest::Proxy::http(&rule.url),
        ProxyKind::Https => reqwest::Proxy::https(&rule.url),
    }
    .map_err(|e| {
        format!(
            "Invalid proxy from {} ({}): {}",
            rule.source,
            redacted_proxy_url(&rule.url),
            e
        )
    })?;

    let proxy = proxy.no_proxy(no_proxy);
    Ok(builder.proxy(proxy))
}

fn configure_proxy_for_client(
    mut builder: reqwest::ClientBuilder,
    window: Option<&WebviewWindow>,
) -> Result<reqwest::ClientBuilder, String> {
    let mut rules = explicit_env_proxy_rules();
    let mut no_proxy = reqwest::NoProxy::from_env();

    if rules.is_empty() {
        let windows_rules = windows_system_proxy_rules();
        if !windows_rules.is_empty() {
            rules = windows_rules;
            no_proxy = windows_system_no_proxy();
        }
    }

    if rules.is_empty() {
        if let Some(window) = window {
            emit_log(window, "Using system proxy settings when available");
        }
        return Ok(builder);
    }

    if let Some(window) = window {
        for rule in &rules {
            emit_log(
                window,
                &format!(
                    "Using proxy from {}: {}",
                    rule.source,
                    redacted_proxy_url(&rule.url)
                ),
            );
        }
    }

    for rule in &rules {
        builder = add_proxy_rule(builder, rule, no_proxy.clone())?;
    }

    Ok(builder)
}

fn build_skills_http_client(
    timeout_secs: u64,
    window: Option<&WebviewWindow>,
) -> Result<reqwest::Client, String> {
    let builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(SKILLS_CONNECT_TIMEOUT_SECS))
        .timeout(Duration::from_secs(timeout_secs));

    configure_proxy_for_client(builder, window)?
        .build()
        .map_err(|e| format!("Failed to create download client: {}", e))
}

fn tarball_source_label(url: &str) -> &'static str {
    if url.contains("codeload.github.com") {
        "GitHub codeload"
    } else if url.contains("claude-scientific-skills") {
        "legacy GitHub archive"
    } else {
        "GitHub archive"
    }
}

fn reset_download_workspace(tmp_dir: &Path) {
    let _ = std::fs::remove_dir_all(tmp_dir.join("repo"));
    let _ = std::fs::remove_dir_all(tmp_dir.join("repo-raw"));
}

fn find_extracted_repo_dir(raw_dir: &Path) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    let entries = std::fs::read_dir(raw_dir).ok()?;

    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            candidates.push(path);
        }
    }
    candidates.sort();

    for candidate in &candidates {
        if find_skills_source(candidate).is_some() {
            return Some(candidate.clone());
        }
    }

    candidates.into_iter().next()
}

fn unpack_tarball(bytes: &[u8], tmp_dir: &Path) -> Result<(), String> {
    if bytes.len() as u64 > MAX_TARBALL_COMPRESSED_BYTES {
        return Err(format!(
            "Tarball compressed size {} exceeds cap of {MAX_TARBALL_COMPRESSED_BYTES} bytes",
            bytes.len()
        ));
    }

    reset_download_workspace(tmp_dir);

    let raw_dir = tmp_dir.join("repo-raw");
    std::fs::create_dir_all(&raw_dir)
        .map_err(|e| format!("Failed to create extraction dir: {}", e))?;

    let decoder = flate2::read::GzDecoder::new(bytes);
    let mut archive = tar::Archive::new(decoder);
    extract_archive_capped(&mut archive, &raw_dir)?;

    let repo_source = find_extracted_repo_dir(&raw_dir)
        .ok_or_else(|| "Downloaded tarball did not contain a repository directory".to_string())?;

    std::fs::rename(&repo_source, tmp_dir.join("repo"))
        .map_err(|e| format!("Failed to prepare extracted repo: {}", e))?;

    let _ = std::fs::remove_dir_all(&raw_dir);
    Ok(())
}

/// Reject `..` and absolute names before anything is written for that entry.
fn safe_tar_rel_path(raw: &Path) -> Result<PathBuf, String> {
    if raw.as_os_str().is_empty() {
        return Err("Refusing empty tar entry name".to_string());
    }
    let mut rel = PathBuf::new();
    for component in raw.components() {
        match component {
            std::path::Component::Normal(part) => {
                if part == ".." || part == "." || part.is_empty() {
                    return Err(format!("Refusing tar entry {}", raw.display()));
                }
                rel.push(part);
            }
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_) => {
                return Err(format!(
                    "Refusing absolute or parent tar entry {}",
                    raw.display()
                ));
            }
        }
    }
    if rel.as_os_str().is_empty() {
        return Err(format!("Refusing tar entry {}", raw.display()));
    }
    Ok(rel)
}

fn refuse_symlink_component(root: &Path, dest: &Path) -> Result<(), String> {
    let mut cur = root.to_path_buf();
    let Ok(suffix) = dest.strip_prefix(root) else {
        return Err(format!(
            "Refusing tar entry outside extraction dir: {}",
            dest.display()
        ));
    };
    for component in suffix.components() {
        cur.push(component);
        if let Ok(meta) = std::fs::symlink_metadata(&cur) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Refusing to follow symlink {} while extracting skills",
                    cur.display()
                ));
            }
        }
    }
    Ok(())
}

fn open_extracted_file(path: &Path) -> Result<std::fs::File, String> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Do not follow a symlink planted at the final path.
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    opts.open(path)
        .map_err(|e| format!("Failed to create {}: {}", path.display(), e))
}

fn extract_archive_capped<R: std::io::Read>(
    archive: &mut tar::Archive<R>,
    raw_dir: &Path,
) -> Result<(), String> {
    let entries = archive
        .entries()
        .map_err(|e| format!("Failed to read tarball: {e}"))?;
    let mut entry_count: usize = 0;
    let mut uncompressed: u64 = 0;

    for entry in entries {
        let mut entry = entry.map_err(|e| format!("Failed to read tar entry: {e}"))?;
        entry_count += 1;
        if entry_count > MAX_TARBALL_ENTRIES {
            return Err(format!(
                "Tarball entry count exceeds cap of {MAX_TARBALL_ENTRIES}"
            ));
        }

        let entry_path = entry
            .path()
            .map_err(|e| format!("Failed to read tar entry path: {e}"))?;
        let rel = safe_tar_rel_path(entry_path.as_ref())?;
        let dest = raw_dir.join(&rel);
        if !dest.starts_with(raw_dir) {
            return Err(format!(
                "Refusing tar entry outside extraction dir: {}",
                entry_path.display()
            ));
        }
        refuse_symlink_component(raw_dir, &dest)?;

        // `Entry::size` is the pax size when a pax size record exists.
        // `header().size()` stays the ustar field, which a crafted archive can
        // leave at 0 while the body is larger than the cap. Reject before the
        // output file is opened and before the body is copied.
        let declared = entry.size();
        let next_uncompressed = uncompressed.saturating_add(declared);
        if next_uncompressed > MAX_TARBALL_UNCOMPRESSED_BYTES {
            return Err(format!(
                "Tarball uncompressed size exceeds cap of {MAX_TARBALL_UNCOMPRESSED_BYTES} bytes"
            ));
        }
        uncompressed = next_uncompressed;

        let kind = entry.header().entry_type();
        // Symlinks and hardlinks are not materialized. `archive.unpack` would
        // write the link itself, which can point outside the extraction dir.
        if kind.is_symlink() || kind.is_hard_link() {
            std::io::copy(&mut entry, &mut std::io::sink())
                .map_err(|e| format!("Failed to skip link entry {}: {e}", rel.display()))?;
            continue;
        }
        if kind.is_dir() {
            std::fs::create_dir_all(&dest)
                .map_err(|e| format!("Failed to create dir {}: {e}", dest.display()))?;
            std::io::copy(&mut entry, &mut std::io::sink())
                .map_err(|e| format!("Failed to read directory entry {}: {e}", rel.display()))?;
            continue;
        }
        if !kind.is_file() && !kind.is_contiguous() {
            // Fifo, device, and extension headers are not written.
            std::io::copy(&mut entry, &mut std::io::sink())
                .map_err(|e| format!("Failed to skip special entry {}: {e}", rel.display()))?;
            continue;
        }

        if let Some(parent) = dest.parent() {
            refuse_symlink_component(raw_dir, parent)?;
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create dir {}: {e}", parent.display()))?;
        }
        let mut file = open_extracted_file(&dest)?;
        let written = std::io::copy(&mut entry, &mut file)
            .map_err(|e| format!("Failed to extract {}: {e}", rel.display()))?;
        if written != declared {
            return Err(format!(
                "Tar entry {} was shorter than its declared size",
                rel.display()
            ));
        }
    }
    Ok(())
}

async fn download_tarball_once(
    client: &reqwest::Client,
    window: &WebviewWindow,
    tmp_dir: &Path,
    url: &str,
) -> Result<(), String> {
    reset_download_workspace(tmp_dir);

    let source_label = tarball_source_label(url);
    emit_log(window, &format!("Downloading from {}...", source_label));

    let mut response = client
        .get(url)
        .header(reqwest::header::USER_AGENT, "DevPrism skills installer")
        .send()
        .await
        .map_err(|e| format!("Failed to start download: {}", e))?;

    if !response.status().is_success() {
        return Err(format!(
            "Download failed with status: {}",
            response.status()
        ));
    }

    let total_size = response.content_length();
    if let Some(total) = total_size {
        if total > MAX_TARBALL_COMPRESSED_BYTES {
            return Err(format!(
                "Download compressed size {total} exceeds cap of {MAX_TARBALL_COMPRESSED_BYTES} bytes"
            ));
        }
    }
    let mut bytes =
        Vec::with_capacity(total_size.unwrap_or_default().min(64 * 1024 * 1024) as usize);
    let mut downloaded = 0_u64;
    let mut last_emitted_percent = 0_u64;

    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("Failed to read download bytes: {}", e))?
    {
        let next = downloaded.saturating_add(chunk.len() as u64);
        if next > MAX_TARBALL_COMPRESSED_BYTES {
            return Err(format!(
                "Download compressed size exceeds cap of {MAX_TARBALL_COMPRESSED_BYTES} bytes"
            ));
        }
        downloaded = next;
        bytes.extend_from_slice(&chunk);

        if let Some(total) = total_size {
            if let Some(percent) = downloaded.saturating_mul(100).checked_div(total) {
                let percent = percent.min(100);
                if percent >= last_emitted_percent + 5 || percent == 100 {
                    emit_log(window, &format!("Download progress {}%", percent));
                    last_emitted_percent = percent;
                }
            }
        } else if downloaded / (1024 * 1024) > last_emitted_percent {
            last_emitted_percent = downloaded / (1024 * 1024);
            emit_log(window, &format!("Downloaded {} MiB", last_emitted_percent));
        }
    }

    unpack_tarball(&bytes, tmp_dir)
}

/// Download and extract tarball.
async fn download_tarball(window: &WebviewWindow, tmp_dir: &Path) -> Result<(), String> {
    let client = build_skills_http_client(SKILLS_DOWNLOAD_TIMEOUT_SECS, Some(window))?;

    let mut last_error = None;
    for attempt in 1..=SKILLS_DOWNLOAD_ATTEMPTS {
        for url in TARBALL_URLS {
            let label = tarball_source_label(url);
            emit_log(
                window,
                &format!(
                    "Download attempt {}/{} ({})",
                    attempt, SKILLS_DOWNLOAD_ATTEMPTS, label
                ),
            );

            match download_tarball_once(&client, window, tmp_dir, url).await {
                Ok(()) => return Ok(()),
                Err(e) => {
                    let message = format!("{} failed: {}", label, e);
                    emit_log(window, &message);
                    last_error = Some(message);
                    reset_download_workspace(tmp_dir);
                }
            }
        }

        if attempt < SKILLS_DOWNLOAD_ATTEMPTS {
            let delay_secs = attempt as u64 * 2;
            emit_log(window, &format!("Retrying in {} seconds...", delay_secs));
            tokio::time::sleep(Duration::from_secs(delay_secs)).await;
        }
    }

    Err(format!(
        "Failed to download skills after {} attempts. Last error: {}",
        SKILLS_DOWNLOAD_ATTEMPTS,
        last_error.unwrap_or_else(|| "unknown download error".to_string())
    ))
}

fn contains_skill_dirs(path: &Path) -> bool {
    let mut dirs = Vec::new();
    collect_skill_dirs(path, &mut dirs);
    !dirs.is_empty()
}

fn find_skills_source(repo_dir: &Path) -> Option<PathBuf> {
    for subfolder in SKILLS_SUBFOLDERS {
        let candidate = repo_dir.join(subfolder);
        if contains_skill_dirs(&candidate) {
            return Some(candidate);
        }
    }

    if contains_skill_dirs(repo_dir) {
        return Some(repo_dir.to_path_buf());
    }

    let entries = std::fs::read_dir(repo_dir).ok()?;
    for entry in entries.flatten() {
        let candidate = entry.path();
        if candidate.is_dir() && contains_skill_dirs(&candidate) {
            return Some(candidate);
        }
    }

    None
}

fn skills_staging_dir(target_dir: &Path) -> PathBuf {
    let parent = target_dir
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let target_name = target_dir
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("skills");

    parent.join(format!(
        ".{}-installing-{}",
        target_name,
        uuid::Uuid::new_v4().simple()
    ))
}

fn hidden_sibling_path(path: &Path, label: &str) -> PathBuf {
    let parent = path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("skill");

    parent.join(format!(
        ".{}-{}-{}",
        name,
        label,
        uuid::Uuid::new_v4().simple()
    ))
}

fn replace_dir_from_staging(staged: &Path, target: &Path) -> Result<(), String> {
    let backup = hidden_sibling_path(target, "backup");
    let had_existing = target.exists();

    if had_existing {
        std::fs::rename(target, &backup).map_err(|e| {
            format!(
                "Failed to prepare replacement for {}: {}",
                target.display(),
                e
            )
        })?;
    }

    match std::fs::rename(staged, target) {
        Ok(()) => {
            if had_existing {
                let _ = std::fs::remove_dir_all(&backup);
            }
            Ok(())
        }
        Err(e) => {
            let restore_error = if had_existing {
                std::fs::rename(&backup, target)
                    .err()
                    .map(|restore| format!(" Restore also failed: {}", restore))
            } else {
                None
            };

            Err(format!(
                "Failed to install {}: {}{}",
                target.display(),
                e,
                restore_error.unwrap_or_default()
            ))
        }
    }
}

/// Copy the skills directory from the downloaded repo to the target.
fn copy_skills(repo_dir: &Path, target_dir: &Path) -> Result<usize, String> {
    let src = find_skills_source(repo_dir).ok_or_else(|| {
        format!(
            "skills directory not found in downloaded repo at {}",
            repo_dir.display()
        )
    })?;

    // Create target directory
    std::fs::create_dir_all(target_dir)
        .map_err(|e| format!("Failed to create target dir: {}", e))?;

    let mut skill_dirs = Vec::new();
    collect_skill_dirs(&src, &mut skill_dirs);
    skill_dirs.sort();

    if skill_dirs.is_empty() {
        return Err("No skills found in downloaded repository".into());
    }

    let staging_dir = skills_staging_dir(target_dir);
    std::fs::create_dir_all(&staging_dir)
        .map_err(|e| format!("Failed to create staging dir: {}", e))?;

    let mut staged_names = Vec::new();
    let stage_result = (|| -> Result<(), String> {
        for entry_path in &skill_dirs {
            let Some(skill_name) = entry_path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };

            let staged_skill = staging_dir.join(skill_name);
            copy_dir_recursive(entry_path, &staged_skill)?;
            staged_names.push(skill_name.to_string());
        }

        Ok(())
    })();

    if let Err(e) = stage_result {
        let _ = std::fs::remove_dir_all(&staging_dir);
        return Err(e);
    }

    let replace_result = (|| -> Result<usize, String> {
        let mut count = 0;
        for skill_name in staged_names {
            let staged_skill = staging_dir.join(&skill_name);
            let target_skill = target_dir.join(&skill_name);

            replace_dir_from_staging(&staged_skill, &target_skill).map_err(|e| {
                format!(
                    "Failed to replace {} with staged skill {}: {}",
                    target_skill.display(),
                    skill_name,
                    e
                )
            })?;
            count += 1;
        }

        Ok(count)
    })();

    let _ = std::fs::remove_dir_all(&staging_dir);
    replace_result
}

/// Refuse when `path`, or a missing path's parent component, is a symlink.
///
/// Stops at the first existing real directory. Ancestors above that directory
/// (for example `/var` -> `/private/var`) are not part of the destination.
fn refuse_dest_symlink(path: &Path) -> Result<(), String> {
    let mut cur = path.to_path_buf();
    let mut at_leaf = true;
    loop {
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) => {
                let file_type = meta.file_type();
                if file_type.is_symlink() {
                    return Err(format!(
                        "Refusing to follow symlink {} while copying skills",
                        cur.display()
                    ));
                }
                if file_type.is_dir() {
                    return Ok(());
                }
                if at_leaf {
                    return Ok(());
                }
                return Err(format!(
                    "Refusing to copy through non-directory {}",
                    cur.display()
                ));
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                at_leaf = false;
                if !cur.pop() {
                    return Ok(());
                }
            }
            Err(err) => {
                return Err(format!("Failed to stat {}: {}", cur.display(), err));
            }
        }
    }
}

/// Copy one regular file. `O_NOFOLLOW` on the destination rejects a symlink
/// planted at the final path; `std::fs::copy` would follow it.
fn copy_regular_file_nofollow(src: &Path, dst: &Path) -> Result<(), String> {
    refuse_dest_symlink(dst)?;
    let mut input =
        std::fs::File::open(src).map_err(|e| format!("Failed to read {}: {}", src.display(), e))?;
    let mut output = open_extracted_file(dst)?;
    std::io::copy(&mut input, &mut output)
        .map_err(|e| format!("Failed to copy {}: {}", src.display(), e))?;
    Ok(())
}

/// Recursively copy a directory without following symlinks.
///
/// `symlink_metadata` is required: `Path::is_dir` and `std::fs::copy` follow
/// links, which would copy a link target into `~/.claude/skills` or write
/// through a symlink already planted at the destination.
fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    let src_meta = std::fs::symlink_metadata(src)
        .map_err(|e| format!("Failed to stat {}: {}", src.display(), e))?;
    let src_type = src_meta.file_type();
    if src_type.is_symlink() {
        return Err(format!(
            "Refusing to follow symlink {} while copying skills",
            src.display()
        ));
    }
    if !src_type.is_dir() {
        return Err(format!("Not a directory: {}", src.display()));
    }

    refuse_dest_symlink(dst)?;
    std::fs::create_dir_all(dst)
        .map_err(|e| format!("Failed to create dir {}: {}", dst.display(), e))?;
    // `create_dir_all` follows a directory symlink. Re-check the final path
    // in case one was planted between the stat and the create.
    refuse_dest_symlink(dst)?;

    let entries = std::fs::read_dir(src)
        .map_err(|e| format!("Failed to read dir {}: {}", src.display(), e))?;

    for entry in entries.flatten() {
        let entry_path = entry.path();
        let target = dst.join(entry.file_name());
        let meta = std::fs::symlink_metadata(&entry_path)
            .map_err(|e| format!("Failed to stat {}: {}", entry_path.display(), e))?;
        let file_type = meta.file_type();
        if file_type.is_symlink() {
            // Skip. Do not copy the target and do not recreate the link.
            continue;
        }
        if file_type.is_dir() {
            copy_dir_recursive(&entry_path, &target)?;
        } else if file_type.is_file() {
            copy_regular_file_nofollow(&entry_path, &target)?;
        }
    }

    Ok(())
}

/// Parse a SKILL.md file to extract skill info.
/// Strip surrounding single/double quotes from a YAML scalar and unescape the
/// common `\"` / `\\` sequences inside a double-quoted value.
fn unquote_yaml_scalar(value: &str) -> String {
    let v = value.trim();
    let bytes = v.as_bytes();
    if v.len() >= 2
        && ((bytes[0] == b'"' && bytes[v.len() - 1] == b'"')
            || (bytes[0] == b'\'' && bytes[v.len() - 1] == b'\''))
    {
        let inner = &v[1..v.len() - 1];
        return inner.replace("\\\"", "\"").replace("\\\\", "\\");
    }
    v.to_string()
}

/// Parse the leading `--- ... ---` YAML frontmatter for `name` and `description`.
fn parse_skill_frontmatter(content: &str) -> (Option<String>, Option<String>) {
    let trimmed = content.trim_start();
    if !trimmed.starts_with("---") {
        return (None, None);
    }
    let mut name = None;
    let mut description = None;
    // Skip the opening `---`, then read until the closing `---`.
    for line in trimmed.lines().skip(1) {
        let l = line.trim();
        if l == "---" {
            break;
        }
        if let Some(rest) = l.strip_prefix("name:") {
            name = Some(unquote_yaml_scalar(rest));
        } else if let Some(rest) = l.strip_prefix("description:") {
            description = Some(unquote_yaml_scalar(rest));
        }
    }
    (name, description)
}

pub(crate) fn parse_skill_md(skill_dir: &Path) -> Option<SkillInfo> {
    let skill_md = find_skill_md(skill_dir)?;

    let content = std::fs::read_to_string(&skill_md).ok()?;
    let folder = skill_dir.file_name()?.to_string_lossy().to_string();

    // Prefer the SKILL.md YAML frontmatter (the canonical name/description); fall
    // back to the first `# ` heading + paragraph for skills without frontmatter.
    let (fm_name, fm_description) = parse_skill_frontmatter(&content);

    let name = fm_name
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            content
                .lines()
                .find(|l| l.starts_with("# "))
                .map(|l| l.trim_start_matches("# ").trim().to_string())
        })
        .unwrap_or_else(|| folder.clone());

    let description = fm_description
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            content
                .lines()
                .skip_while(|l| !l.starts_with("# "))
                .skip(1)
                .skip_while(|l| l.trim().is_empty())
                .take_while(|l| !l.trim().is_empty() && !l.starts_with('#'))
                .collect::<Vec<_>>()
                .join(" ")
        })
        .chars()
        .take(280)
        .collect::<String>();

    // Infer domain from folder name prefix (e.g., "bioinformatics-rna-seq" → "bioinformatics")
    let domain = folder.split('-').next().unwrap_or("general").to_string();

    Some(SkillInfo {
        id: folder.clone(),
        name,
        domain,
        description,
        folder,
    })
}

// ─── Tauri Commands ───

#[tauri::command]
pub async fn install_scientific_skills(
    window: WebviewWindow,
    project_path: String,
) -> Result<InstallResult, SkillCommandError> {
    let target = skills_dir(Some(&project_path));
    install_skills_with_timeout(&window, &target, Some(&project_path)).await
}

#[tauri::command]
pub async fn install_scientific_skills_global(
    window: WebviewWindow,
) -> Result<InstallResult, SkillCommandError> {
    let target = skills_dir(None);
    install_skills_with_timeout(&window, &target, None).await
}

fn import_skill_from_folder_into(
    source: &Path,
    target_root: &Path,
) -> Result<Vec<SkillInfo>, SkillCommandError> {
    if !source.is_dir() {
        return Err(SkillCommandError::validation(
            "NOT_A_FOLDER",
            "The selected path is not a folder. Choose a folder containing a SKILL.md file.",
            Some(format!("Path is not a directory: {}", source.display())),
        ));
    }

    let mut skill_dirs = Vec::new();
    collect_skill_dirs(source, &mut skill_dirs);
    skill_dirs.sort();

    if skill_dirs.is_empty() {
        return Err(SkillCommandError::validation(
            "MISSING_SKILL_MD",
            "No Claude skills were found in that folder. Choose a folder containing SKILL.md.",
            Some(format!("No SKILL.md found under {}", source.display())),
        ));
    }

    std::fs::create_dir_all(target_root).map_err(|e| {
        SkillCommandError::from_io(
            "Could not create the skills directory. Check folder permissions and try again.",
            format!("Failed to create skills dir {}", target_root.display()),
            e,
        )
    })?;

    let mut imported = Vec::new();
    for skill_dir in skill_dirs {
        let raw_folder_name = skill_dir
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| {
                SkillCommandError::validation(
                    "INVALID_SKILL_NAME",
                    "The selected skill folder has an invalid name.",
                    Some(format!("Non-UTF-8 folder name: {}", skill_dir.display())),
                )
            })?;
        let folder_name = sanitize_skill_folder_name(raw_folder_name);
        if folder_name.is_empty() {
            return Err(SkillCommandError::validation(
                "INVALID_SKILL_NAME",
                "The selected skill folder has an invalid name.",
                Some(format!(
                    "Sanitized folder name was empty for '{}'",
                    raw_folder_name
                )),
            ));
        }

        let target = target_root.join(folder_name);
        let source_canon = skill_dir.canonicalize().map_err(|e| {
            SkillCommandError::from_io(
                "Could not access the selected skill folder. Check folder permissions and try again.",
                format!("Failed to resolve selected skill folder {}", skill_dir.display()),
                e,
            )
        })?;

        if target.exists() {
            let target_canon = target.canonicalize().map_err(|e| {
                SkillCommandError::from_io(
                    "Could not access the existing skill folder. Check folder permissions and try again.",
                    format!("Failed to resolve existing skill folder {}", target.display()),
                    e,
                )
            })?;
            if target_canon == source_canon {
                let info = parse_skill_md(&target).ok_or_else(|| {
                    SkillCommandError::validation(
                        "UNREADABLE_SKILL_MD",
                        "The selected skill folder has an unreadable SKILL.md file.",
                        Some(format!("Failed to parse SKILL.md in {}", target.display())),
                    )
                })?;
                imported.push(info);
                continue;
            }

            std::fs::remove_dir_all(&target).map_err(|e| {
                SkillCommandError::from_io(
                    "Could not replace the existing skill. Check folder permissions and try again.",
                    format!("Failed to replace existing skill {}", target.display()),
                    e,
                )
            })?;
        }

        copy_dir_recursive(&skill_dir, &target).map_err(|e| {
            SkillCommandError::filesystem(
                "FILESYSTEM_ERROR",
                "Could not copy the skill files into the skills directory. Check folder permissions and try again.",
                Some(e),
            )
        })?;
        let info = parse_skill_md(&target).ok_or_else(|| {
            SkillCommandError::validation(
                "UNREADABLE_SKILL_MD",
                "The imported skill has an unreadable SKILL.md file.",
                Some(format!("Failed to parse SKILL.md in {}", target.display())),
            )
        })?;
        imported.push(info);
    }

    Ok(imported)
}

#[tauri::command]
pub async fn import_skill_from_folder(
    source_path: String,
) -> Result<Vec<SkillInfo>, SkillCommandError> {
    let source = PathBuf::from(&source_path);
    let target_root = skills_dir(None);
    import_skill_from_folder_into(&source, &target_root)
}

/// Resolve the directory containing DevPrism's bundled custom skill packages.
/// Tries the packaged app resource locations first, then falls back to the
/// in-repo path so it also works in `tauri dev` / `cargo` runs.
fn bundled_skills_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join("devprism-skills"));
        candidates.push(resource_dir.join("resources").join("devprism-skills"));
    }
    // Dev fallback: <crate>/resources/devprism-skills
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("devprism-skills"),
    );
    candidates.into_iter().find(|p| p.is_dir())
}

/// Install DevPrism's bundled, offline custom skill packages (resume-cv,
/// manuscript-paper, latex-toolkit, thesis, beamer-slides) into a project's
/// `.claude/skills/` directory. No network required.
#[tauri::command]
pub async fn install_bundled_skills(
    app: tauri::AppHandle,
    project_path: String,
    only: Option<Vec<String>>,
) -> Result<Vec<SkillInfo>, String> {
    let source_root = bundled_skills_dir(&app).ok_or_else(|| {
        "Bundled DevPrism skills were not found in the app resources.".to_string()
    })?;

    let mut skill_dirs = Vec::new();
    collect_skill_dirs(&source_root, &mut skill_dirs);
    skill_dirs.sort();
    if skill_dirs.is_empty() {
        return Err("No bundled skills with a SKILL.md were found.".into());
    }

    let target_root = skills_dir(Some(&project_path));
    std::fs::create_dir_all(&target_root).map_err(|e| {
        format!(
            "Failed to create skills dir {}: {}",
            target_root.display(),
            e
        )
    })?;

    // Install each skill independently so one bad skill doesn't abort the rest.
    let mut installed = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for skill_dir in skill_dirs {
        let raw = match skill_dir.file_name().and_then(|n| n.to_str()) {
            Some(r) => r,
            None => continue,
        };
        let folder = sanitize_skill_folder_name(raw);
        if folder.is_empty() {
            continue;
        }
        if let Some(ref filter) = only {
            let matches = filter
                .iter()
                .any(|name| name.eq_ignore_ascii_case(raw) || name.eq_ignore_ascii_case(&folder));
            if !matches {
                continue;
            }
        }
        let target = target_root.join(&folder);
        let result = (|| -> Result<(), String> {
            if target.exists() {
                std::fs::remove_dir_all(&target)
                    .map_err(|e| format!("replace {}: {}", folder, e))?;
            }
            copy_dir_recursive(&skill_dir, &target)
        })();
        match result {
            Ok(()) => {
                if let Some(info) = parse_skill_md(&target) {
                    installed.push(info);
                }
            }
            Err(e) => errors.push(e),
        }
    }

    // If nothing installed and we hit errors, surface them; otherwise return the
    // skills that did install (partial success is better than an all-or-nothing fail).
    if installed.is_empty() && !errors.is_empty() {
        return Err(format!("Failed to install skills: {}", errors.join("; ")));
    }
    Ok(installed)
}

/// Create a brand-new custom skill "on the go" from user-supplied fields and
/// install it into the project's `.claude/skills/` directory. Writes a valid
/// SKILL.md (YAML frontmatter + body) so the agent can use it immediately.
#[tauri::command]
pub async fn create_custom_skill(
    project_path: String,
    name: String,
    description: String,
    instructions: String,
) -> Result<SkillInfo, String> {
    let folder = sanitize_skill_folder_name(name.trim());
    if folder.is_empty() {
        return Err("Skill name must contain letters or numbers.".into());
    }
    let description = description.trim();
    if description.is_empty() {
        return Err(
            "Please provide a short description so the agent knows when to use this skill.".into(),
        );
    }

    let target_root = skills_dir(Some(&project_path));
    let target = target_root.join(&folder);
    if target.exists() {
        return Err(format!(
            "A skill named '{}' already exists in this project.",
            folder
        ));
    }
    std::fs::create_dir_all(&target)
        .map_err(|e| format!("Failed to create skill folder {}: {}", target.display(), e))?;

    // Escape the description for the single-line YAML double-quoted scalar.
    // Collapse control characters (newlines/tabs) to spaces so the frontmatter
    // stays a valid single-line scalar even if the user pasted multiple lines.
    let yaml_desc = description
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace(['\n', '\r', '\t'], " ");
    let body = if instructions.trim().is_empty() {
        "## Workflow\n\nDescribe the steps the agent should follow for this skill.\n".to_string()
    } else {
        format!("## Workflow\n\n{}\n", instructions.trim())
    };
    let contents = format!(
        "---\nname: {folder}\ndescription: \"{yaml_desc}\"\n---\n\n# {name}\n\n{body}",
        folder = folder,
        yaml_desc = yaml_desc,
        name = name.trim(),
        body = body,
    );
    std::fs::write(target.join("SKILL.md"), contents)
        .map_err(|e| format!("Failed to write SKILL.md: {}", e))?;

    parse_skill_md(&target).ok_or_else(|| "Created skill but its SKILL.md is unreadable.".into())
}

/// Split leading `--- ... ---` YAML frontmatter off a markdown document.
/// Returns the parsed frontmatter (name, description) plus the body with the
/// frontmatter block removed, so we never end up writing two frontmatter blocks
/// when an imported `.md` already had one.
fn split_markdown_frontmatter(content: &str) -> (Option<String>, Option<String>, String) {
    let (name, description) = parse_skill_frontmatter(content);
    let trimmed = content.trim_start();

    if trimmed.starts_with("---") {
        let mut lines = trimmed.lines();
        lines.next(); // skip the opening `---`
        let mut closed = false;
        let mut body_lines: Vec<&str> = Vec::new();
        for line in lines {
            if !closed && line.trim() == "---" {
                closed = true;
                continue;
            }
            if closed {
                body_lines.push(line);
            }
        }
        if closed {
            return (
                name,
                description,
                body_lines.join("\n").trim_start().to_string(),
            );
        }
    }

    (name, description, trimmed.to_string())
}

/// Extract the first non-heading paragraph from a markdown body, capped to a
/// short length. Used as a fallback skill description when the file has neither
/// a user-supplied description nor frontmatter.
fn first_markdown_paragraph(body: &str) -> Option<String> {
    let paragraph = body
        .lines()
        .skip_while(|l| l.trim().is_empty() || l.starts_with('#'))
        .take_while(|l| !l.trim().is_empty() && !l.starts_with('#'))
        .collect::<Vec<_>>()
        .join(" ");
    let paragraph = paragraph.trim();
    if paragraph.is_empty() {
        None
    } else {
        Some(paragraph.chars().take(280).collect())
    }
}

/// Register an existing Markdown document as a custom skill. The file's contents
/// become the SKILL.md body; a fresh YAML frontmatter (name + description) is
/// written on top. The description falls back to the file's own frontmatter or
/// first paragraph when the caller doesn't supply one, so registering a plain
/// `.md` file is one click. Installs into the project's `.claude/skills/`.
#[tauri::command]
pub async fn create_skill_from_markdown(
    project_path: String,
    name: String,
    description: String,
    content: String,
) -> Result<SkillInfo, String> {
    let folder = sanitize_skill_folder_name(name.trim());
    if folder.is_empty() {
        return Err("Skill name must contain letters or numbers.".into());
    }

    let (_, fm_description, body) = split_markdown_frontmatter(&content);
    if body.trim().is_empty() {
        return Err("The selected Markdown file is empty.".into());
    }

    // Effective description: caller's value wins, then the file's own
    // frontmatter, then its first paragraph. A skill needs one so the agent
    // knows when to use it.
    let description = {
        let ui = description.trim();
        if !ui.is_empty() {
            ui.to_string()
        } else if let Some(d) = fm_description.filter(|d| !d.trim().is_empty()) {
            d.trim().to_string()
        } else if let Some(d) = first_markdown_paragraph(&body) {
            d
        } else {
            return Err(
                "Please provide a short description so the agent knows when to use this skill."
                    .into(),
            );
        }
    };

    let target_root = skills_dir(Some(&project_path));
    let target = target_root.join(&folder);
    if target.exists() {
        return Err(format!(
            "A skill named '{}' already exists in this project.",
            folder
        ));
    }
    std::fs::create_dir_all(&target)
        .map_err(|e| format!("Failed to create skill folder {}: {}", target.display(), e))?;

    // Escape the description for the single-line YAML double-quoted scalar.
    let yaml_desc = description
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace(['\n', '\r', '\t'], " ");
    let contents = format!(
        "---\nname: {folder}\ndescription: \"{yaml_desc}\"\n---\n\n{body}\n",
        folder = folder,
        yaml_desc = yaml_desc,
        body = body.trim_end(),
    );
    std::fs::write(target.join("SKILL.md"), contents)
        .map_err(|e| format!("Failed to write SKILL.md: {}", e))?;

    parse_skill_md(&target).ok_or_else(|| "Created skill but its SKILL.md is unreadable.".into())
}

/// Ensure the target directory is creatable and writable.
/// If creation fails (e.g. ~/.claude is owned by root), prompt for admin password via osascript.
async fn ensure_target_writable(target: &Path) -> Result<(), String> {
    // Try without elevation first
    if std::fs::create_dir_all(target).is_ok() {
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        let home = dirs::home_dir().ok_or("Could not determine home directory")?;
        let user = std::env::var("USER").unwrap_or_default();
        if !crate::elevation::is_valid_username(&user) {
            return Err(format!(
                "Could not determine the current user ('{}'), so permissions for {} \
                 cannot be repaired automatically. You can fix this manually by running: \
                 sudo chown -R $(whoami) ~/.claude",
                user,
                target.display()
            ));
        }
        let claude_dir = home.join(".claude");

        // Paths are single-quoted and the whole script is AppleScript-escaped
        // by the elevation helper, so `'\''` cannot terminate `do shell script`.
        // The helper also enforces the deadline and kill_on_drop.
        let script = crate::elevation::build_mkdir_chown_script(target, &user, &claude_dir)?;
        crate::elevation::run_administrator_shell(&script)
            .await
            .map_err(|e| {
                format!(
                    "{e} You can fix this manually by running: sudo chown -R $(whoami) ~/.claude"
                )
            })?;

        // Verify writable
        let test_file = target.join(".prism_write_test");
        std::fs::write(&test_file, "test").map_err(|e| {
            format!(
                "Directory {} still not writable after elevation: {}",
                target.display(),
                e
            )
        })?;
        let _ = std::fs::remove_file(&test_file);
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        return Err(format!(
            "Failed to create directory {}. Please check permissions.",
            target.display()
        ));
    }
}

/// Emit a progress log event to the frontend + stderr for terminal debugging.
fn emit_log(window: &WebviewWindow, msg: &str) {
    eprintln!("[skills] {}", msg);
    let _ = window
        .app_handle()
        .emit("skills-install-log", msg.to_string());
}

async fn install_skills_with_timeout(
    window: &WebviewWindow,
    target: &Path,
    project_path: Option<&str>,
) -> Result<InstallResult, SkillCommandError> {
    match tokio::time::timeout(
        std::time::Duration::from_secs(SKILLS_INSTALL_TIMEOUT_SECS),
        install_skills_to(window, target, project_path),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => {
            let detail = format!(
                "Skills installation timed out after {} seconds.",
                SKILLS_INSTALL_TIMEOUT_SECS
            );
            emit_log(window, &detail);
            Err(SkillCommandError::network(
                "INSTALL_TIMEOUT",
                "Skills installation timed out. Check your internet connection and try again.",
                Some(detail),
            ))
        }
    }
}

/// Core installation logic.
async fn install_skills_to(
    window: &WebviewWindow,
    target: &Path,
    _project_path: Option<&str>,
) -> Result<InstallResult, SkillCommandError> {
    emit_log(window, &format!("Target directory: {}", target.display()));

    // Ensure target directory is writable before proceeding
    emit_log(window, "Checking directory permissions...");
    ensure_target_writable(target).await.map_err(|e| {
        emit_log(window, &format!("Permission error: {}", e));
        SkillCommandError::filesystem(
            "PERMISSION_DENIED",
            "Could not prepare the skills directory due to a permissions error. Check folder permissions and try again.",
            Some(e),
        )
    })?;
    emit_log(window, "Directory permissions OK");

    // Create a temporary directory for the clone/download
    let tmp_dir = std::env::temp_dir().join(format!(
        "scientific-agent-skills-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
    ));
    std::fs::create_dir_all(&tmp_dir).map_err(|e| {
        let detail = format!("Failed to create temp dir {}: {}", tmp_dir.display(), e);
        emit_log(window, &detail);
        SkillCommandError::from_io(
            "Could not create a temporary directory for installation. Check disk space and permissions, then try again.",
            format!("Failed to create temp dir {}", tmp_dir.display()),
            e,
        )
    })?;

    let result = async {
        // Download via tarball (faster, no git/git-lfs dependency)
        emit_log(window, "Downloading skills...");
        download_tarball(window, &tmp_dir).await.map_err(|e| {
            emit_log(window, &format!("Download failed: {}", e));
            SkillCommandError::network(
                "DOWNLOAD_FAILED",
                "Could not download the scientific skills archive. Check your internet connection and try again.",
                Some(e),
            )
        })?;
        emit_log(window, "Download complete");

        let repo_dir = tmp_dir.join("repo");

        // Copy skills to target directory
        emit_log(window, "Copying skills...");
        let count = copy_skills(&repo_dir, target).map_err(|e| {
            emit_log(window, &format!("Copy failed: {}", e));
            SkillCommandError::filesystem(
                "FILESYSTEM_ERROR",
                "Could not copy the downloaded skills into the skills directory. Check folder permissions and try again.",
                Some(e),
            )
        })?;
        emit_log(window, &format!("Copied {} skills", count));

        let target_str = target.to_string_lossy().to_string();

        Ok(InstallResult {
            success: true,
            skills_installed: count,
            target_dir: target_str.clone(),
            message: format!("Successfully installed {} skills to {}", count, target_str),
        })
    }
    .await;

    match std::fs::remove_dir_all(&tmp_dir) {
        Ok(_) => emit_log(window, "Cleanup complete"),
        Err(e) if tmp_dir.exists() => emit_log(window, &format!("Cleanup failed: {}", e)),
        Err(_) => {}
    }

    result
}

fn check_skills_installed_in(target: &Path) -> Result<SkillsStatus, SkillCommandError> {
    if !target.exists() {
        return Ok(SkillsStatus {
            installed: false,
            skill_count: 0,
            location: target.to_string_lossy().to_string(),
        });
    }

    std::fs::read_dir(target).map_err(|e| {
        SkillCommandError::from_io(
            "Could not inspect the skills directory. Check folder permissions and try again.",
            format!("Failed to read skills dir {}", target.display()),
            e,
        )
    })?;

    let mut skill_dirs = Vec::new();
    collect_skill_dirs(target, &mut skill_dirs);
    let count = skill_dirs.len();

    Ok(SkillsStatus {
        installed: count > 0,
        skill_count: count,
        location: target.to_string_lossy().to_string(),
    })
}

#[tauri::command]
pub async fn check_skills_installed(
    project_path: Option<String>,
) -> Result<SkillsStatus, SkillCommandError> {
    let target = skills_dir(project_path.as_deref());
    check_skills_installed_in(&target)
}

fn list_installed_skills_in(target: &Path) -> Result<Vec<SkillInfo>, SkillCommandError> {
    if !target.exists() {
        return Ok(Vec::new());
    }

    std::fs::read_dir(target).map_err(|e| {
        SkillCommandError::from_io(
            "Could not list installed skills. Check folder permissions and try again.",
            format!("Failed to read skills dir {}", target.display()),
            e,
        )
    })?;

    let mut skills = Vec::new();
    let mut skill_dirs = Vec::new();
    collect_skill_dirs(target, &mut skill_dirs);
    skill_dirs.sort();

    for skill_dir in skill_dirs {
        if let Some(info) = parse_skill_md(&skill_dir) {
            skills.push(info);
        }
    }

    skills.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(skills)
}

#[tauri::command]
pub async fn list_installed_skills(
    project_path: Option<String>,
) -> Result<Vec<SkillInfo>, SkillCommandError> {
    let target = skills_dir(project_path.as_deref());
    list_installed_skills_in(&target)
}

fn delete_installed_skill_in(skill_folder: &str, target: &Path) -> Result<(), SkillCommandError> {
    if skill_folder.trim().is_empty() {
        return Err(SkillCommandError::validation(
            "INVALID_SKILL_FOLDER",
            "Skill folder name is required.",
            None,
        ));
    }

    if !target.exists() {
        return Err(SkillCommandError::not_found(
            "SKILLS_DIR_NOT_FOUND",
            "No installed skills directory was found.",
            Some(format!("Directory does not exist: {}", target.display())),
            false,
        ));
    }

    let target_canon = target.canonicalize().map_err(|e| {
        SkillCommandError::from_io(
            "Could not access the skills directory. Check folder permissions and try again.",
            format!(
                "Failed to resolve global skills directory {}",
                target.display()
            ),
            e,
        )
    })?;

    let mut skill_dirs = Vec::new();
    collect_skill_dirs(target, &mut skill_dirs);
    let skill_dir = skill_dirs
        .into_iter()
        .find(|dir| {
            dir.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name == skill_folder)
        })
        .ok_or_else(|| {
            SkillCommandError::not_found(
                "SKILL_NOT_FOUND",
                format!("Skill '{}' is not installed.", skill_folder),
                None,
                false,
            )
        })?;

    let skill_canon = skill_dir.canonicalize().map_err(|e| {
        SkillCommandError::from_io(
            "Could not access the selected skill folder. Check folder permissions and try again.",
            format!("Failed to resolve skill folder {}", skill_dir.display()),
            e,
        )
    })?;
    if !skill_canon.starts_with(&target_canon) {
        return Err(SkillCommandError::validation(
            "PATH_OUTSIDE_SKILLS_DIR",
            "Cannot delete a skill outside the skills directory.",
            Some(format!(
                "Resolved path {} is outside {}",
                skill_canon.display(),
                target_canon.display()
            )),
        ));
    }

    std::fs::remove_dir_all(&skill_canon).map_err(|e| {
        SkillCommandError::from_io(
            format!(
                "Could not delete '{}'. Check folder permissions and try again.",
                skill_folder
            ),
            format!(
                "Failed to delete skill {} ({})",
                skill_folder,
                skill_canon.display()
            ),
            e,
        )
    })?;

    Ok(())
}

#[tauri::command]
pub async fn delete_installed_skill(skill_folder: String) -> Result<(), SkillCommandError> {
    let target = skills_dir(None);
    delete_installed_skill_in(&skill_folder, &target)
}

fn uninstall_scientific_skills_in(target: &Path) -> Result<(), SkillCommandError> {
    if target.exists() {
        std::fs::remove_dir_all(target).map_err(|e| {
            SkillCommandError::from_io(
                "Could not remove installed skills. Check folder permissions and try again.",
                format!("Failed to remove skills dir {}", target.display()),
                e,
            )
        })?;
    }

    Ok(())
}

#[tauri::command]
pub async fn uninstall_scientific_skills(
    project_path: Option<String>,
) -> Result<(), SkillCommandError> {
    let target = skills_dir(project_path.as_deref());
    uninstall_scientific_skills_in(&target)
}

#[tauri::command]
pub fn get_skill_categories() -> Result<Vec<SkillCategory>, SkillCommandError> {
    Ok(skill_categories())
}

async fn get_skill_content_from(
    skill_folder: &str,
    locations: &[PathBuf],
    raw_base_urls: &[&str],
) -> Result<String, SkillCommandError> {
    // Reject traversal/separators before the name is joined onto a skills dir
    // or interpolated into a GitHub raw URL.
    let skill_folder = validated_skill_folder(skill_folder).map_err(|e| {
        SkillCommandError::validation(
            "INVALID_SKILL_FOLDER",
            "The requested skill folder name is invalid.",
            Some(e),
        )
    })?;

    for base in locations {
        let skill_dir = base.join(&skill_folder);
        if let Some(skill_md) = find_skill_md(&skill_dir) {
            return std::fs::read_to_string(&skill_md).map_err(|e| {
                SkillCommandError::from_io(
                    "Could not read the local SKILL.md file. Check file permissions and try again.",
                    format!("Failed to read {}", skill_md.display()),
                    e,
                )
            });
        }

        let mut skill_dirs = Vec::new();
        collect_skill_dirs(base, &mut skill_dirs);
        for skill_dir in skill_dirs {
            if skill_dir
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name == skill_folder)
            {
                if let Some(skill_md) = find_skill_md(&skill_dir) {
                    return std::fs::read_to_string(&skill_md).map_err(|e| {
                        SkillCommandError::from_io(
                            "Could not read the local SKILL.md file. Check file permissions and try again.",
                            format!("Failed to read {}", skill_md.display()),
                            e,
                        )
                    });
                }
            }
        }
    }

    // Fallback: fetch SKILL.md from the pinned scientific-agent-skills commit.
    // The legacy claude-scientific-skills raw path 404s at that commit.
    let client = build_skills_http_client(SKILL_CONTENT_TIMEOUT_SECS, None).map_err(|e| {
        SkillCommandError::network(
            "NETWORK_ERROR",
            "Could not initialize the network client to load skill documentation.",
            Some(format!("Failed to create GitHub client: {}", e)),
        )
    })?;

    let mut last_error = None;
    let mut saw_retryable_network_error = false;
    let encoded_folder = percent_encode_segment(&skill_folder);
    for base_url in raw_base_urls {
        for skill_file in ["SKILL.md", "skill.md"] {
            let url = format!("{}/{}/{}", base_url, encoded_folder, skill_file);
            let response = match client
                .get(&url)
                .header(reqwest::header::USER_AGENT, "DevPrism skills viewer")
                .send()
                .await
            {
                Ok(response) => response,
                Err(e) => {
                    saw_retryable_network_error = true;
                    last_error = Some(format!("{}: {}", url, e));
                    continue;
                }
            };

            let status = response.status();
            if status.is_success() {
                match response.text().await {
                    Ok(text) => return Ok(text),
                    Err(e) => {
                        saw_retryable_network_error = true;
                        last_error = Some(format!("{}: failed to read response: {}", url, e));
                        continue;
                    }
                }
            }

            if status.is_server_error() || status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                saw_retryable_network_error = true;
            }
            last_error = Some(format!("{}: HTTP {}", url, status));
        }
    }

    if saw_retryable_network_error {
        return Err(SkillCommandError::network(
            "NETWORK_ERROR",
            "Could not load skill documentation. Check your internet connection and try again.",
            last_error,
        ));
    }

    Err(SkillCommandError::not_found(
        "SKILL_NOT_FOUND",
        format!("Documentation for '{}' could not be found.", skill_folder),
        last_error,
        false,
    ))
}

/// Read the raw SKILL.md content for a specific skill folder.
/// Tries local install first, then fetches from GitHub.
#[tauri::command]
pub async fn get_skill_content(
    skill_folder: String,
    project_path: Option<String>,
) -> Result<String, SkillCommandError> {
    // Try local (project-level first, then global)
    let locations: Vec<PathBuf> = match project_path.as_deref() {
        Some(pp) => vec![skills_dir(Some(pp)), skills_dir(None)],
        None => vec![skills_dir(None)],
    };

    get_skill_content_from(&skill_folder, &locations, RAW_SKILL_URLS).await
}

// ─── Tests ───

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_skills_dir_global() {
        let dir = skills_dir(None);
        assert!(dir.to_string_lossy().contains(".claude"));
        assert!(dir.to_string_lossy().ends_with("skills"));
    }

    #[test]
    fn test_skills_dir_project() {
        let dir = skills_dir(Some("/tmp/my-project"));
        assert_eq!(dir, PathBuf::from("/tmp/my-project/.claude/skills"));
    }

    #[test]
    fn test_sanitize_skill_folder_name() {
        assert_eq!(
            sanitize_skill_folder_name("My Local Skill!"),
            "my-local-skill"
        );
        assert_eq!(
            sanitize_skill_folder_name("__Data_Skill-01__"),
            "__data_skill-01__"
        );
    }

    #[test]
    fn test_validated_skill_folder_rejects_traversal_and_separators() {
        assert!(validated_skill_folder("../../etc/passwd").is_err());
        assert!(validated_skill_folder("a/b").is_err());
        assert!(validated_skill_folder("a\\b").is_err());
        assert!(validated_skill_folder("..").is_err());
        assert!(validated_skill_folder("").is_err());
        assert!(validated_skill_folder("   ").is_err());
        // Ordinary names pass through unchanged.
        assert_eq!(
            validated_skill_folder("exploratory-data-analysis").unwrap(),
            "exploratory-data-analysis"
        );
        assert_eq!(validated_skill_folder("  pdf  ").unwrap(), "pdf");
    }

    #[test]
    fn test_percent_encode_segment_encodes_only_unsafe_bytes() {
        assert_eq!(percent_encode_segment("pdf"), "pdf");
        assert_eq!(percent_encode_segment("data_viz-1.0"), "data_viz-1.0");
        assert_eq!(percent_encode_segment("my skill"), "my%20skill");
        assert_eq!(percent_encode_segment("a&b?c#d"), "a%26b%3Fc%23d");
        assert_eq!(percent_encode_segment("../.."), "..%2F..");
        assert_eq!(percent_encode_segment("café"), "caf%C3%A9");
    }

    #[test]
    fn test_shell_single_quote_produces_inert_literals() {
        assert_eq!(shell_single_quote("/tmp/a b"), "'/tmp/a b'");
        assert_eq!(shell_single_quote(""), "''");
        assert_eq!(shell_single_quote("it's"), "'it'\\''s'");
        // Shell metacharacters stay inert inside single quotes.
        assert_eq!(shell_single_quote("$(rm -rf ~)"), "'$(rm -rf ~)'");
        assert_eq!(shell_single_quote("a'; b #"), "'a'\\''; b #'");
    }

    #[test]
    fn test_is_valid_admin_username_shape() {
        assert!(is_valid_admin_username("bharath"));
        assert!(is_valid_admin_username("_svc-agent"));
        assert!(!is_valid_admin_username(""));
        assert!(!is_valid_admin_username("-lead"));
        assert!(!is_valid_admin_username("9user"));
        assert!(!is_valid_admin_username("bad name"));
        assert!(!is_valid_admin_username("u;rm"));
        assert!(!is_valid_admin_username("u'x"));
    }

    #[test]
    fn test_normalize_proxy_url_defaults_to_http() {
        assert_eq!(
            normalize_proxy_url("127.0.0.1:7890"),
            Some("http://127.0.0.1:7890".to_string())
        );
        assert_eq!(
            normalize_proxy_url("socks5://127.0.0.1:7891"),
            Some("socks5://127.0.0.1:7891".to_string())
        );
        assert_eq!(normalize_proxy_url("   "), None);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_parse_windows_proxy_server_single_proxy() {
        let rules = parse_windows_proxy_server("127.0.0.1:7890");
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].kind, ProxyKind::All);
        assert_eq!(rules[0].url, "http://127.0.0.1:7890");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_parse_windows_proxy_server_per_scheme_proxy() {
        let rules = parse_windows_proxy_server(
            "http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891",
        );
        assert_eq!(rules.len(), 3);
        assert_eq!(rules[0].kind, ProxyKind::Http);
        assert_eq!(rules[0].url, "http://127.0.0.1:7890");
        assert_eq!(rules[1].kind, ProxyKind::Https);
        assert_eq!(rules[1].url, "http://127.0.0.1:7890");
        assert_eq!(rules[2].kind, ProxyKind::All);
        assert_eq!(rules[2].url, "socks5://127.0.0.1:7891");
    }

    #[test]
    fn test_skill_categories_count() {
        let cats = skill_categories();
        assert_eq!(cats.len(), 16);
        // Verify skill_count matches actual skills vec length
        for cat in &cats {
            assert_eq!(cat.skill_count, cat.skills.len(), "Mismatch in {}", cat.id);
        }
        let total: usize = cats.iter().map(|c| c.skill_count).sum();
        assert!(total >= 100);
    }

    #[test]
    fn test_find_skills_source_new_repo_layout() {
        let tmp = tempfile::tempdir().unwrap();
        let skill_dir = tmp.path().join("skills").join("exploratory-data-analysis");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(skill_dir.join("SKILL.md"), "# Exploratory Data Analysis").unwrap();

        let src = find_skills_source(tmp.path()).unwrap();
        assert_eq!(
            src.file_name().and_then(|name| name.to_str()),
            Some("skills")
        );
    }

    #[test]
    fn test_find_skills_source_legacy_repo_layout() {
        let tmp = tempfile::tempdir().unwrap();
        let skill_dir = tmp
            .path()
            .join("scientific-skills")
            .join("exploratory-data-analysis");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(skill_dir.join("SKILL.md"), "# Exploratory Data Analysis").unwrap();

        let src = find_skills_source(tmp.path()).unwrap();
        assert_eq!(
            src.file_name().and_then(|name| name.to_str()),
            Some("scientific-skills")
        );
    }

    #[test]
    fn test_parse_skill_md() {
        let tmp = std::env::temp_dir().join("test-skill-parse");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let skill_content = "# RNA-seq Analysis\n\nComprehensive RNA-seq data analysis pipeline.\n\n## Usage\nUse this skill for RNA sequencing workflows.\n";
        std::fs::write(tmp.join("SKILL.md"), skill_content).unwrap();

        let info = parse_skill_md(&tmp).unwrap();
        assert_eq!(info.name, "RNA-seq Analysis");
        assert!(info.description.contains("RNA-seq"));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_split_markdown_frontmatter_with_frontmatter() {
        let content =
            "---\nname: foo\ndescription: \"Use for foo tasks\"\n---\n\n# Heading\n\nBody text.\n";
        let (name, description, body) = split_markdown_frontmatter(content);
        assert_eq!(name.as_deref(), Some("foo"));
        assert_eq!(description.as_deref(), Some("Use for foo tasks"));
        // The frontmatter block must be stripped from the body so we never write
        // two frontmatter blocks into SKILL.md.
        assert!(body.starts_with("# Heading"));
        assert!(!body.contains("description:"));
    }

    #[test]
    fn test_split_markdown_frontmatter_without_frontmatter() {
        let content = "# Heading\n\nJust a plain markdown file.\n";
        let (name, description, body) = split_markdown_frontmatter(content);
        assert!(name.is_none());
        assert!(description.is_none());
        assert_eq!(body, content.trim_start());
    }

    #[test]
    fn test_first_markdown_paragraph_skips_heading() {
        let body = "# Title\n\nThis is the summary paragraph.\n\nMore details follow.";
        assert_eq!(
            first_markdown_paragraph(body).as_deref(),
            Some("This is the summary paragraph.")
        );
        assert!(first_markdown_paragraph("# Only a heading\n").is_none());
    }

    const PINNED_SKILLS_COMMIT: &str = "a25cf9ec00e2745d03f8704acf6f6919694ccd9a";

    #[test]
    fn skills_download_urls_are_pinned_without_branch_fallback() {
        let urls: Vec<&str> = TARBALL_URLS
            .iter()
            .copied()
            .chain(RAW_SKILL_URLS.iter().copied())
            .collect();
        assert!(!urls.is_empty());
        for url in urls {
            assert!(
                url.contains(PINNED_SKILLS_COMMIT),
                "url is not pinned: {url}"
            );
            assert!(
                !url.contains("refs/heads/main") && !url.contains("/main/"),
                "branch fallback is still present: {url}"
            );
            assert!(
                !url.contains("claude-scientific-skills"),
                "legacy host must be dropped: {url}"
            );
            assert!(
                url.contains("K-Dense-AI/scientific-agent-skills"),
                "url left the canonical repo: {url}"
            );
        }
    }

    fn gzip_bytes(raw: &[u8]) -> Vec<u8> {
        use std::io::Write;
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        enc.write_all(raw).unwrap();
        enc.finish().unwrap()
    }

    fn gzip_tar_with(
        mut fill: impl FnMut(&mut tar::Builder<flate2::write::GzEncoder<Vec<u8>>>),
    ) -> Vec<u8> {
        let enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        let mut builder = tar::Builder::new(enc);
        fill(&mut builder);
        let enc = builder.into_inner().unwrap();
        enc.finish().unwrap()
    }

    fn append_bytes(
        builder: &mut tar::Builder<flate2::write::GzEncoder<Vec<u8>>>,
        path: &str,
        data: &[u8],
    ) {
        let mut header = tar::Header::new_gnu();
        header.set_mode(0o644);
        header.set_size(data.len() as u64);
        header.set_cksum();
        builder.append_data(&mut header, path, data).unwrap();
    }

    /// POSIX ustar header. Used when the size field must exceed what we are
    /// willing to ask `tar::Builder` to read from a real buffer.
    fn ustar_header(name: &str, size: u64, typeflag: u8, linkname: &str) -> [u8; 512] {
        fn put_octal(dst: &mut [u8], value: u64) {
            let text = format!("{value:o}");
            assert!(text.len() < dst.len());
            dst.fill(b'0');
            let end = dst.len() - 1;
            let start = end - text.len();
            dst[start..end].copy_from_slice(text.as_bytes());
            dst[end] = 0;
        }
        let mut header = [0u8; 512];
        let name_bytes = name.as_bytes();
        assert!(name_bytes.len() <= 100);
        header[..name_bytes.len()].copy_from_slice(name_bytes);
        put_octal(&mut header[100..108], 0o644);
        put_octal(&mut header[108..116], 0);
        put_octal(&mut header[116..124], 0);
        put_octal(&mut header[124..136], size);
        put_octal(&mut header[136..148], 0);
        header[148..156].fill(b' ');
        header[156] = typeflag;
        let link_bytes = linkname.as_bytes();
        assert!(link_bytes.len() <= 100);
        header[157..157 + link_bytes.len()].copy_from_slice(link_bytes);
        header[257..262].copy_from_slice(b"ustar");
        header[263..265].copy_from_slice(b"00");
        let sum: u32 = header.iter().map(|byte| u32::from(*byte)).sum();
        let checksum = format!("{sum:06o}");
        header[148..154].copy_from_slice(checksum.as_bytes());
        header[154] = 0;
        header[155] = b' ';
        header
    }

    #[test]
    fn unpack_rejects_compressed_bytes_over_the_cap() {
        let tmp = tempfile::tempdir().unwrap();
        let too_big = vec![0u8; MAX_TARBALL_COMPRESSED_BYTES as usize + 1];
        let err = unpack_tarball(&too_big, tmp.path()).unwrap_err();
        assert!(
            err.contains("compressed"),
            "over-cap gzip container must be rejected before extraction: {err}"
        );
        assert!(!tmp.path().join("repo").exists());
    }

    #[test]
    fn unpack_rejects_too_many_entries_before_finishing() {
        let bytes = gzip_tar_with(|builder| {
            let payload = b"x";
            for i in 0..=MAX_TARBALL_ENTRIES {
                append_bytes(builder, &format!("repo/f{i}.txt"), payload);
            }
        });
        let tmp = tempfile::tempdir().unwrap();
        let err = unpack_tarball(&bytes, tmp.path()).unwrap_err();
        assert!(
            err.contains("entry count"),
            "entry cap must fail the extract: {err}"
        );
        let written = tmp
            .path()
            .join("repo-raw")
            .join("repo")
            .read_dir()
            .map(|dir| dir.count())
            .unwrap_or(0);
        assert!(
            written <= MAX_TARBALL_ENTRIES,
            "extraction continued past the entry cap ({written})"
        );
    }

    #[test]
    fn unpack_rejects_declared_uncompressed_size_before_reading_the_body() {
        let header = ustar_header(
            "repo/huge.bin",
            MAX_TARBALL_UNCOMPRESSED_BYTES + 1,
            b'0',
            "",
        );
        let mut raw = header.to_vec();
        raw.extend_from_slice(&[0u8; 1024]);
        let bytes = gzip_bytes(&raw);
        let tmp = tempfile::tempdir().unwrap();
        let started = std::time::Instant::now();
        let err = unpack_tarball(&bytes, tmp.path()).unwrap_err();
        assert!(
            started.elapsed() < std::time::Duration::from_secs(2),
            "oversized header must be rejected before the body is read"
        );
        assert!(
            err.contains("uncompressed"),
            "uncompressed cap must be named: {err}"
        );
        assert!(!tmp
            .path()
            .join("repo-raw")
            .join("repo")
            .join("huge.bin")
            .exists());
    }

    #[test]
    fn unpack_skips_symlink_and_hardlink_and_rejects_traversal() {
        let bytes = gzip_tar_with(|builder| {
            append_bytes(builder, "repo/skills/demo/SKILL.md", b"hello-skill");
            let mut link = tar::Header::new_gnu();
            link.set_entry_type(tar::EntryType::symlink());
            link.set_size(0);
            builder
                .append_link(&mut link, "repo/skills/demo/escape", "/etc/passwd")
                .unwrap();
            let mut hard = tar::Header::new_gnu();
            hard.set_entry_type(tar::EntryType::hard_link());
            hard.set_size(0);
            builder
                .append_link(
                    &mut hard,
                    "repo/skills/demo/hard",
                    "repo/skills/demo/SKILL.md",
                )
                .unwrap();
        });
        let tmp = tempfile::tempdir().unwrap();
        unpack_tarball(&bytes, tmp.path()).unwrap();
        let demo = tmp.path().join("repo").join("skills").join("demo");
        assert_eq!(
            std::fs::read_to_string(demo.join("SKILL.md")).unwrap(),
            "hello-skill"
        );
        assert!(
            std::fs::symlink_metadata(demo.join("escape")).is_err(),
            "symlink entry was materialized"
        );
        assert!(
            std::fs::symlink_metadata(demo.join("hard")).is_err(),
            "hardlink entry was materialized"
        );

        let traversal = gzip_bytes(&{
            let header = ustar_header("../escaped.txt", 5, b'0', "");
            let mut raw = header.to_vec();
            raw.extend_from_slice(b"PWNED");
            raw.resize(512 + 512, 0);
            raw.extend_from_slice(&[0u8; 1024]);
            raw
        });
        let tmp = tempfile::tempdir().unwrap();
        let err = unpack_tarball(&traversal, tmp.path()).unwrap_err();
        assert!(
            err.to_lowercase().contains("refus")
                || err.to_lowercase().contains("parent")
                || err.to_lowercase().contains("absolute"),
            "parent entry must be rejected: {err}"
        );
        assert!(!tmp.path().join("escaped.txt").exists());
        assert!(
            !tree_has_bytes(tmp.path(), b"PWNED"),
            "traversal entry was written"
        );

        let absolute = gzip_bytes(&{
            let header = ustar_header("/tmp/devprism-absolute-escape", 5, b'0', "");
            let mut raw = header.to_vec();
            raw.extend_from_slice(b"PWNED");
            raw.resize(512 + 512, 0);
            raw.extend_from_slice(&[0u8; 1024]);
            raw
        });
        let tmp = tempfile::tempdir().unwrap();
        let err = unpack_tarball(&absolute, tmp.path()).unwrap_err();
        assert!(
            err.to_lowercase().contains("refus") || err.to_lowercase().contains("absolute"),
            "absolute entry must be rejected: {err}"
        );
        assert!(!std::path::Path::new("/tmp/devprism-absolute-escape").exists());
        assert!(!tree_has_bytes(tmp.path(), b"PWNED"));
    }

    fn tree_has_bytes(root: &Path, needle: &[u8]) -> bool {
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                let Ok(meta) = std::fs::symlink_metadata(&path) else {
                    continue;
                };
                if meta.file_type().is_symlink() {
                    continue;
                }
                if meta.is_dir() {
                    stack.push(path);
                } else if meta.is_file() && std::fs::read(&path).ok().as_deref() == Some(needle) {
                    return true;
                }
            }
        }
        false
    }

    #[cfg(unix)]
    #[test]
    fn copy_dir_recursive_does_not_follow_symlinks() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("real.txt"), b"ok").unwrap();
        let outside = tmp.path().join("outside.txt");
        std::fs::write(&outside, b"SECRET").unwrap();
        symlink(&outside, src.join("link")).unwrap();

        let dst = tmp.path().join("dst");
        copy_dir_recursive(&src, &dst).unwrap();
        assert_eq!(std::fs::read(dst.join("real.txt")).unwrap(), b"ok");
        assert!(
            std::fs::symlink_metadata(dst.join("link")).is_err(),
            "symlink target was copied into the destination"
        );
        assert!(!tree_has_bytes(&dst, b"SECRET"));

        let real_dir = tmp.path().join("real-dir");
        std::fs::create_dir_all(&real_dir).unwrap();
        std::fs::write(real_dir.join("secret.txt"), b"SECRET").unwrap();
        let link_dir = tmp.path().join("link-dir");
        symlink(&real_dir, &link_dir).unwrap();
        let linked_dst = tmp.path().join("linked-dst");
        let err = copy_dir_recursive(&link_dir, &linked_dst).unwrap_err();
        assert!(
            err.contains("symlink"),
            "copying a symlink root must fail: {err}"
        );
        assert!(!linked_dst.join("secret.txt").exists());
    }

    /// A symlink or hardlink entry must not be created, and a later file
    /// entry under that name must not write the link target outside the tree.
    #[cfg(unix)]
    #[test]
    fn adv_unpack_does_not_follow_symlink_or_hardlink_entries() {
        use std::os::unix::fs::MetadataExt;
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("outside-dir");
        std::fs::create_dir_all(&outside).unwrap();
        let sentinel_dir = tempfile::tempdir().unwrap();
        let sentinel = sentinel_dir.path().join("hard-sentinel");
        std::fs::write(&sentinel, b"SECRET-HARDLINK").unwrap();
        let before_nlink = std::fs::metadata(&sentinel).unwrap().nlink();
        let outside_link = outside.to_string_lossy().into_owned();
        let sentinel_link = sentinel.to_string_lossy().into_owned();
        let bytes = gzip_tar_with(|builder| {
            append_bytes(builder, "repo/skills/demo/SKILL.md", b"hello-skill");
            let mut link = tar::Header::new_gnu();
            link.set_entry_type(tar::EntryType::symlink());
            link.set_size(0);
            builder
                .append_link(&mut link, "repo/escape", &outside_link)
                .unwrap();
            append_bytes(builder, "repo/escape/pwned.txt", b"PWNED-SYMLINK");
            let mut hard = tar::Header::new_gnu();
            hard.set_entry_type(tar::EntryType::hard_link());
            hard.set_size(0);
            builder
                .append_link(&mut hard, "repo/skills/demo/hard", &sentinel_link)
                .unwrap();
        });
        let unpack_result = unpack_tarball(&bytes, tmp.path());
        assert!(
            !outside.join("pwned.txt").exists(),
            "symlink entry was followed and wrote outside: {unpack_result:?}"
        );
        assert!(
            !tree_has_bytes(&outside, b"PWNED-SYMLINK"),
            "link target directory received the file body"
        );
        let demo = tmp.path().join("repo").join("skills").join("demo");
        if demo.join("escape").exists() || tmp.path().join("repo").join("escape").exists() {
            let escape = tmp.path().join("repo").join("escape");
            if escape.exists() {
                let meta = std::fs::symlink_metadata(&escape).unwrap();
                assert!(
                    !meta.file_type().is_symlink(),
                    "symlink entry was materialized at {}",
                    escape.display()
                );
            }
        }
        assert!(
            std::fs::symlink_metadata(demo.join("hard")).is_err(),
            "hardlink entry was materialized"
        );
        assert_eq!(
            std::fs::metadata(&sentinel).unwrap().nlink(),
            before_nlink,
            "hardlink entry linked the outside sentinel"
        );
        let extracted = tmp.path().join("repo");
        assert!(
            !extracted.exists() || !tree_has_bytes(&extracted, b"SECRET-HARDLINK"),
            "hardlink target contents were written into the extracted tree"
        );
        let raw = tmp.path().join("repo-raw");
        assert!(
            !raw.exists() || !tree_has_bytes(&raw, b"SECRET-HARDLINK"),
            "hardlink target contents were written into the raw tree"
        );
    }

    fn adv_pax_record(key: &str, value: &str) -> Vec<u8> {
        let mut len = 1usize;
        for _ in 0..8 {
            let rec = format!("{len} {key}={value}\n");
            if rec.len() == len {
                return rec.into_bytes();
            }
            len = rec.len();
        }
        panic!("could not size pax record for {key}");
    }

    fn adv_pad_512(buf: &mut Vec<u8>) {
        let rem = buf.len() % 512;
        if rem != 0 {
            buf.resize(buf.len() + (512 - rem), 0);
        }
    }

    /// Pax `path` can hide `..` or an absolute name past the ustar name field.
    #[test]
    fn adv_unpack_refuses_pax_absolute_and_parent_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let abs_target = tmp.path().join("abs-escape-target");
        let parent_target = tmp.path().join("parent-escape-target");
        let abs_body = adv_pax_record("path", &abs_target.to_string_lossy());
        let mut raw = ustar_header("./PaxHeaders/abs", abs_body.len() as u64, b'x', "").to_vec();
        raw.extend_from_slice(&abs_body);
        adv_pad_512(&mut raw);
        raw.extend_from_slice(&ustar_header("repo/local.bin", 5, b'0', ""));
        raw.extend_from_slice(b"PWNED");
        adv_pad_512(&mut raw);
        raw.extend_from_slice(&[0u8; 1024]);
        let err = unpack_tarball(&gzip_bytes(&raw), tmp.path()).unwrap_err();
        assert!(
            err.to_lowercase().contains("refus")
                || err.to_lowercase().contains("absolute")
                || err.to_lowercase().contains("parent"),
            "absolute pax path must be refused: {err}"
        );
        assert!(!abs_target.exists(), "absolute pax path was written");
        assert!(!tree_has_bytes(tmp.path(), b"PWNED"));

        let parent_body = adv_pax_record(
            "path",
            &format!(
                "repo/../../{}",
                parent_target.file_name().unwrap().to_string_lossy()
            ),
        );
        let mut raw = ustar_header("./PaxHeaders/dot", parent_body.len() as u64, b'x', "").to_vec();
        raw.extend_from_slice(&parent_body);
        adv_pad_512(&mut raw);
        raw.extend_from_slice(&ustar_header("repo/local.bin", 5, b'0', ""));
        raw.extend_from_slice(b"PWNED");
        adv_pad_512(&mut raw);
        raw.extend_from_slice(&[0u8; 1024]);
        let err = unpack_tarball(&gzip_bytes(&raw), tmp.path()).unwrap_err();
        assert!(
            err.to_lowercase().contains("refus") || err.to_lowercase().contains("parent"),
            "pax parent path must be refused: {err}"
        );
        assert!(!parent_target.exists(), "pax .. path was written");
        assert!(!tree_has_bytes(tmp.path(), b"PWNED"));
    }

    #[cfg(unix)]
    #[test]
    fn adv_copy_dir_does_not_follow_preplanted_destination_symlink() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let outside_file = outside.join("planted-target.txt");
        std::fs::write(&outside_file, b"ORIGINAL").unwrap();

        let dst = tmp.path().join("dst");
        std::fs::create_dir_all(&dst).unwrap();
        symlink(&outside_file, dst.join("real.txt")).unwrap();
        symlink(&outside, dst.join("sub")).unwrap();

        let src = tmp.path().join("src");
        std::fs::create_dir_all(src.join("sub")).unwrap();
        std::fs::write(src.join("real.txt"), b"LEAKED-FILE").unwrap();
        std::fs::write(src.join("sub").join("secret.txt"), b"LEAKED-DIR").unwrap();

        let copied = copy_dir_recursive(&src, &dst);
        let file_bytes = std::fs::read(&outside_file).unwrap_or_default();
        let dir_leak = outside.join("secret.txt");
        let dir_bytes = std::fs::read(&dir_leak).unwrap_or_default();

        let outside_root = tmp.path().join("outside-root");
        std::fs::create_dir_all(&outside_root).unwrap();
        let dst_link = tmp.path().join("dst-link");
        symlink(&outside_root, &dst_link).unwrap();
        let src_root = tmp.path().join("src-root");
        std::fs::create_dir_all(&src_root).unwrap();
        std::fs::write(src_root.join("note.txt"), b"LEAKED-ROOT").unwrap();
        let copied_root = copy_dir_recursive(&src_root, &dst_link);
        let root_bytes = std::fs::read(outside_root.join("note.txt")).unwrap_or_default();

        let mut leaks = Vec::new();
        if file_bytes == b"LEAKED-FILE" {
            leaks.push(format!("file symlink followed ({copied:?})"));
        }
        if dir_bytes == b"LEAKED-DIR" {
            leaks.push(format!("directory symlink followed ({copied:?})"));
        }
        if root_bytes == b"LEAKED-ROOT" {
            leaks.push(format!(
                "destination root symlink followed ({copied_root:?})"
            ));
        }
        assert!(
            leaks.is_empty(),
            "pre-planted destination symlinks received file contents outside the tree: {}",
            leaks.join("; ")
        );
    }

    #[test]
    fn adv_unpack_pax_declared_size_over_cap_does_not_write_body() {
        let big = MAX_TARBALL_UNCOMPRESSED_BYTES + 1;
        let pax_body = adv_pax_record("size", &big.to_string());
        let mut header_bytes = Vec::new();
        header_bytes.extend_from_slice(&ustar_header(
            "./PaxHeaders/huge",
            pax_body.len() as u64,
            b'x',
            "",
        ));
        header_bytes.extend_from_slice(&pax_body);
        adv_pad_512(&mut header_bytes);
        header_bytes.extend_from_slice(&ustar_header("repo/huge.bin", 0, b'0', ""));

        let enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        let mut writer = std::io::BufWriter::new(enc);
        use std::io::Write;
        writer.write_all(&header_bytes).unwrap();
        let chunk = [0u8; 64 * 1024];
        let mut left = big;
        while left > 0 {
            let n = std::cmp::min(left, chunk.len() as u64) as usize;
            writer.write_all(&chunk[..n]).unwrap();
            left -= n as u64;
        }
        let rem = (big % 512) as usize;
        if rem != 0 {
            writer.write_all(&vec![0u8; 512 - rem]).unwrap();
        }
        writer.write_all(&[0u8; 1024]).unwrap();
        writer.flush().unwrap();
        let enc = writer.into_inner().unwrap();
        let bytes = enc.finish().unwrap();

        let tmp = tempfile::tempdir().unwrap();
        let started = std::time::Instant::now();
        let result = unpack_tarball(&bytes, tmp.path());
        let huge = tmp.path().join("repo-raw").join("repo").join("huge.bin");
        let written = std::fs::metadata(&huge).map(|meta| meta.len()).unwrap_or(0);
        let err = result.expect_err("pax size over the uncompressed cap must fail");
        assert!(
            written <= 1024,
            "pax-declared body wrote {written} bytes before failing: {err} \
             (elapsed {:?})",
            started.elapsed()
        );
        assert!(
            err.contains("uncompressed"),
            "over-cap pax size must be rejected as the uncompressed cap, got {err}"
        );
        assert!(
            started.elapsed() < std::time::Duration::from_secs(20),
            "over-cap pax size was not rejected before the body write"
        );
    }

    /// `dst/link/newfile` where `link` is a symlink to a directory and `newfile`
    /// does not exist yet. Recursing into that directory must not create it outside.
    #[cfg(unix)]
    #[test]
    fn adv_copy_dir_does_not_create_missing_file_through_dest_dir_symlink() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let dst = tmp.path().join("dst");
        std::fs::create_dir_all(&dst).unwrap();
        symlink(&outside, dst.join("link")).unwrap();

        let src = tmp.path().join("src");
        let nested = src.join("link").join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(src.join("link").join("newfile"), b"LEAKED-NEW").unwrap();
        std::fs::write(nested.join("newfile"), b"LEAKED-NESTED").unwrap();

        let copied = copy_dir_recursive(&src, &dst);

        let direct_src = tmp.path().join("direct-src");
        std::fs::create_dir_all(&direct_src).unwrap();
        std::fs::write(direct_src.join("newfile"), b"LEAKED-DIRECT").unwrap();
        let copied_direct = copy_dir_recursive(&direct_src, &dst.join("link").join("newdir"));
        let mut link_dot = dst.join("link");
        link_dot.push(".");
        let copied_dot = copy_dir_recursive(&direct_src, &link_dot);
        let mut link_slash = dst.join("link");
        link_slash.push("");
        let copied_slash = copy_dir_recursive(&direct_src, &link_slash);

        let leaked = [
            outside.join("newfile"),
            outside.join("nested"),
            outside.join("nested").join("newfile"),
            outside.join("newdir"),
            outside.join("newdir").join("newfile"),
        ];
        let hits: Vec<String> = leaked
            .iter()
            .filter(|path| path.exists())
            .map(|path| path.display().to_string())
            .collect();
        assert!(
            hits.is_empty(),
            "destination dir symlink created {}: recursive={copied:?} direct={copied_direct:?} dot={copied_dot:?} slash={copied_slash:?} dot_path={} slash_path={}",
            hits.join(", "),
            link_dot.display(),
            link_slash.display()
        );
        let err = copied.expect_err("recursing through a destination dir symlink must fail");
        assert!(
            err.contains("symlink"),
            "recursive copy failed closed for a reason other than the symlink: {err}"
        );
        let direct_err = copied_direct
            .expect_err("copy into a missing directory below a destination symlink must fail");
        assert!(
            direct_err.contains("symlink"),
            "direct copy failed closed for a reason other than the symlink: {direct_err}"
        );
        // `link/.` and `link/` make lstat report the target directory. The file
        // copy still walks back to the symlink, because `Path::pop` drops `.`.
        let dot_err = copied_dot.expect_err("copy through link/. must fail closed");
        assert!(dot_err.contains("symlink"), "{dot_err}");
        let slash_err = copied_slash.expect_err("copy through link/ must fail closed");
        assert!(slash_err.contains("symlink"), "{slash_err}");
    }

    /// Two declared sizes that each fit under the cap but sum over it.
    /// The second pax size is one byte over the remaining budget; its payload is a few bytes.
    #[test]
    fn adv_unpack_sum_of_pax_sizes_over_cap_does_not_create_second_file() {
        let first_len: u64 = 32;
        let second_declared = MAX_TARBALL_UNCOMPRESSED_BYTES - first_len + 1;
        assert!(second_declared < MAX_TARBALL_UNCOMPRESSED_BYTES);
        assert!(first_len + second_declared > MAX_TARBALL_UNCOMPRESSED_BYTES);
        let payload = b"LEAKED!!";
        let pax_body = adv_pax_record("size", &second_declared.to_string());
        let mut raw = Vec::new();
        raw.extend_from_slice(&ustar_header("repo/first.bin", first_len, b'0', ""));
        raw.extend(std::iter::repeat_n(b'a', first_len as usize));
        adv_pad_512(&mut raw);
        raw.extend_from_slice(&ustar_header(
            "./PaxHeaders/second",
            pax_body.len() as u64,
            b'x',
            "",
        ));
        raw.extend_from_slice(&pax_body);
        adv_pad_512(&mut raw);
        raw.extend_from_slice(&ustar_header(
            "repo/second.bin",
            payload.len() as u64,
            b'0',
            "",
        ));
        raw.extend_from_slice(payload);
        adv_pad_512(&mut raw);
        raw.extend_from_slice(&[0u8; 1024]);
        let bytes = gzip_bytes(&raw);

        let mut first_size = None;
        let mut second_size = None;
        let mut second_header = None;
        {
            let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes.as_slice()));
            let entries = archive.entries().unwrap();
            for entry in entries {
                let mut entry = entry.expect("tar entry");
                let name = entry.path().unwrap().display().to_string();
                let size = entry.size();
                let header_size = entry.header().size().unwrap();
                if name.ends_with("first.bin") {
                    first_size = Some(size);
                    std::io::copy(&mut entry, &mut std::io::sink()).unwrap();
                } else if name.ends_with("second.bin") {
                    second_size = Some(size);
                    second_header = Some(header_size);
                    break;
                } else if size <= 1024 * 1024 {
                    std::io::copy(&mut entry, &mut std::io::sink()).unwrap();
                } else {
                    break;
                }
            }
        }
        let first_size = first_size.expect("first entry missing");
        let second_size = second_size.expect("second entry missing");
        let second_header = second_header.expect("second header size missing");
        assert!(
            first_size <= MAX_TARBALL_UNCOMPRESSED_BYTES
                && second_size <= MAX_TARBALL_UNCOMPRESSED_BYTES
                && first_size + second_size > MAX_TARBALL_UNCOMPRESSED_BYTES,
            "probe sizes were not each under the cap and over it together: \
             first={first_size} second={second_size} header={second_header}"
        );

        let tmp = tempfile::tempdir().unwrap();
        let result = unpack_tarball(&bytes, tmp.path());
        let second_paths = [
            tmp.path().join("repo-raw").join("repo").join("second.bin"),
            tmp.path().join("repo").join("second.bin"),
        ];
        for path in &second_paths {
            let written = std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
            assert!(
                !path.exists(),
                "second file was created at {} ({written} bytes) despite declared sizes \
                 {first_size}+{second_size}: {result:?}",
                path.display()
            );
        }
        let err = result.expect_err("sum of declared sizes over the cap must fail");
        assert!(
            err.contains("uncompressed"),
            "sum over the cap must be the uncompressed cap, got {err} \
             (first={first_size} second={second_size} header={second_header})"
        );
        assert!(
            tmp.path()
                .join("repo-raw")
                .join("repo")
                .join("first.bin")
                .is_file(),
            "first file was not written before the second entry was rejected: {err}"
        );
    }

    /// Global pax `size` (typeflag `g`). tar 0.4.46 does not apply that record to
    /// the next entry; a body past the cap would be a break, a small ustar body is not.
    #[test]
    fn adv_unpack_global_pax_size_does_not_write_over_cap_body() {
        let big = MAX_TARBALL_UNCOMPRESSED_BYTES + 1;
        let pax_body = adv_pax_record("size", &big.to_string());
        let payload = b"tiny";
        let mut raw = Vec::new();
        raw.extend_from_slice(&ustar_header(
            "./PaxHeaders/global",
            pax_body.len() as u64,
            b'g',
            "",
        ));
        raw.extend_from_slice(&pax_body);
        adv_pad_512(&mut raw);
        raw.extend_from_slice(&ustar_header(
            "repo/after-global.bin",
            payload.len() as u64,
            b'0',
            "",
        ));
        raw.extend_from_slice(payload);
        adv_pad_512(&mut raw);
        raw.extend_from_slice(&[0u8; 1024]);
        let bytes = gzip_bytes(&raw);

        let mut file_size = None;
        let mut header_size = None;
        {
            let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes.as_slice()));
            let entries = archive.entries().unwrap();
            for entry in entries {
                let mut entry = entry.expect("tar entry");
                let is_file = entry.header().entry_type().is_file();
                let size = entry.size();
                let header = entry.header().size().unwrap();
                if is_file {
                    file_size = Some(size);
                    header_size = Some(header);
                    if size <= payload.len() as u64 {
                        std::io::copy(&mut entry, &mut std::io::sink()).unwrap();
                    }
                    break;
                } else if size <= 1024 * 1024 {
                    std::io::copy(&mut entry, &mut std::io::sink()).unwrap();
                } else {
                    break;
                }
            }
        }
        let file_size = file_size.expect("regular file after global pax missing");
        let header_size = header_size.expect("header size missing");

        let tmp = tempfile::tempdir().unwrap();
        let result = unpack_tarball(&bytes, tmp.path());
        let paths = [
            tmp.path()
                .join("repo-raw")
                .join("repo")
                .join("after-global.bin"),
            tmp.path().join("repo").join("after-global.bin"),
        ];
        let written = paths
            .iter()
            .map(|path| std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0))
            .max()
            .unwrap();
        let exists = paths.iter().any(|path| path.exists());
        if file_size > MAX_TARBALL_UNCOMPRESSED_BYTES {
            assert!(
                !exists && written == 0,
                "global pax Entry::size {file_size} is over the cap but wrote {written} bytes: {result:?}"
            );
            let err = result.expect_err("over-cap global pax size must fail");
            assert!(
                err.contains("uncompressed"),
                "over-cap global pax size was not the uncompressed cap: {err}"
            );
        } else {
            assert!(
                written <= file_size && written <= payload.len() as u64,
                "global pax wrote {written} bytes with Entry::size {file_size} header {header_size}: {result:?}"
            );
            assert!(
                written <= MAX_TARBALL_UNCOMPRESSED_BYTES,
                "global pax body of {written} bytes is past the cap"
            );
            let err = result.err();
            assert!(
                err.is_none(),
                "small ustar body after a global pax header failed: {err:?}"
            );
            let got = std::fs::read(tmp.path().join("repo").join("after-global.bin")).unwrap();
            assert_eq!(got, payload);
        }
    }

    #[test]
    fn skill_command_error_serializes_with_expected_schema() {
        let err = SkillCommandError::validation(
            "MISSING_SKILL_MD",
            "Choose a folder containing SKILL.md.",
            Some("No SKILL.md found under /tmp/empty".to_string()),
        );
        let value = serde_json::to_value(&err).unwrap();
        assert_eq!(value["code"], "MISSING_SKILL_MD");
        assert_eq!(
            value["user_message"],
            "Choose a folder containing SKILL.md."
        );
        assert_eq!(
            value["technical_detail"],
            "No SKILL.md found under /tmp/empty"
        );
        assert_eq!(value["retryable"], false);
    }

    #[test]
    fn import_skill_validation_errors_are_non_retryable() {
        let tmp = tempfile::tempdir().unwrap();
        let file_path = tmp.path().join("not-a-dir.txt");
        std::fs::write(&file_path, "hello").unwrap();
        let target_root = tmp.path().join("skills");

        let not_dir_err = import_skill_from_folder_into(&file_path, &target_root).unwrap_err();
        assert_eq!(not_dir_err.code, "NOT_A_FOLDER");
        assert!(!not_dir_err.retryable);
        assert!(not_dir_err.technical_detail.is_some());

        let empty_dir = tmp.path().join("empty-folder");
        std::fs::create_dir_all(&empty_dir).unwrap();
        let missing_err = import_skill_from_folder_into(&empty_dir, &target_root).unwrap_err();
        assert_eq!(missing_err.code, "MISSING_SKILL_MD");
        assert!(!missing_err.retryable);
        assert!(missing_err.user_message.contains("SKILL.md"));
        assert!(missing_err.technical_detail.is_some());
    }

    #[test]
    fn filesystem_and_permission_errors_are_retryable_with_technical_detail() {
        let perm_err = SkillCommandError::from_io(
            "Could not delete skill.",
            "Failed to delete /tmp/skill",
            std::io::Error::new(std::io::ErrorKind::PermissionDenied, "permission denied"),
        );
        assert_eq!(perm_err.code, "PERMISSION_DENIED");
        assert!(perm_err.retryable);
        assert!(perm_err
            .technical_detail
            .as_deref()
            .unwrap()
            .contains("permission denied"));

        let tmp = tempfile::tempdir().unwrap();
        let blocking_file = tmp.path().join("blocking-file");
        std::fs::write(&blocking_file, "not a directory").unwrap();

        let check_err = check_skills_installed_in(&blocking_file).unwrap_err();
        assert_eq!(check_err.code, "FILESYSTEM_ERROR");
        assert!(check_err.retryable);
        assert!(check_err.technical_detail.is_some());

        let list_err = list_installed_skills_in(&blocking_file).unwrap_err();
        assert_eq!(list_err.code, "FILESYSTEM_ERROR");
        assert!(list_err.retryable);

        let uninstall_err = uninstall_scientific_skills_in(&blocking_file).unwrap_err();
        assert_eq!(uninstall_err.code, "FILESYSTEM_ERROR");
        assert!(uninstall_err.retryable);
        assert!(uninstall_err.technical_detail.is_some());

        let valid_skill = tmp.path().join("valid-skill");
        std::fs::create_dir_all(&valid_skill).unwrap();
        std::fs::write(valid_skill.join("SKILL.md"), "# Demo Skill\n\nSummary.\n").unwrap();
        let import_fs_err =
            import_skill_from_folder_into(&valid_skill, &blocking_file).unwrap_err();
        assert_eq!(import_fs_err.code, "FILESYSTEM_ERROR");
        assert!(import_fs_err.retryable);
        assert!(import_fs_err.technical_detail.is_some());
    }

    #[test]
    fn delete_installed_skill_validation_and_not_found_errors() {
        let tmp = tempfile::tempdir().unwrap();
        let empty_err = delete_installed_skill_in("   ", tmp.path()).unwrap_err();
        assert_eq!(empty_err.code, "INVALID_SKILL_FOLDER");
        assert!(!empty_err.retryable);

        let missing_dir = tmp.path().join("does-not-exist");
        let dir_err = delete_installed_skill_in("scanpy", &missing_dir).unwrap_err();
        assert_eq!(dir_err.code, "SKILLS_DIR_NOT_FOUND");
        assert!(!dir_err.retryable);

        let not_installed_err = delete_installed_skill_in("scanpy", tmp.path()).unwrap_err();
        assert_eq!(not_installed_err.code, "SKILL_NOT_FOUND");
        assert!(!not_installed_err.retryable);
    }

    #[tokio::test]
    async fn get_skill_content_returns_structured_validation_not_found_and_network_errors() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let tmp = tempfile::tempdir().unwrap();
        let locations = vec![tmp.path().to_path_buf()];

        // 1. Validation error (path traversal)
        let invalid_err = get_skill_content_from("../etc/passwd", &locations, &[])
            .await
            .unwrap_err();
        assert_eq!(invalid_err.code, "INVALID_SKILL_FOLDER");
        assert!(!invalid_err.retryable);
        assert!(invalid_err.technical_detail.is_some());

        // 2. HTTP 404 -> SKILL_NOT_FOUND, retryable: false, no raw URL in user_message
        let listener_404 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr_404 = listener_404.local_addr().unwrap();
        let server_404 = tokio::spawn(async move {
            for _ in 0..2 {
                if let Ok((mut socket, _)) = listener_404.accept().await {
                    let mut buf = [0u8; 1024];
                    let _ = socket.read(&mut buf).await;
                    let _ = socket
                        .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                }
            }
        });
        let base_404 = format!("http://{}/skills", addr_404);
        let not_found_err =
            get_skill_content_from("missing-skill", &locations, &[base_404.as_str()])
                .await
                .unwrap_err();
        let _ = server_404.await;
        assert_eq!(not_found_err.code, "SKILL_NOT_FOUND");
        assert!(!not_found_err.retryable);
        assert!(!not_found_err.user_message.contains("http://"));
        assert!(not_found_err
            .technical_detail
            .as_deref()
            .unwrap()
            .contains("HTTP 404"));

        // 3. HTTP 500 -> NETWORK_ERROR, retryable: true, no raw URL in user_message
        let listener_500 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr_500 = listener_500.local_addr().unwrap();
        let server_500 = tokio::spawn(async move {
            for _ in 0..2 {
                if let Ok((mut socket, _)) = listener_500.accept().await {
                    let mut buf = [0u8; 1024];
                    let _ = socket.read(&mut buf).await;
                    let _ = socket
                        .write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                }
            }
        });
        let base_500 = format!("http://{}/skills", addr_500);
        let server_err = get_skill_content_from("flaky-skill", &locations, &[base_500.as_str()])
            .await
            .unwrap_err();
        let _ = server_500.await;
        assert_eq!(server_err.code, "NETWORK_ERROR");
        assert!(server_err.retryable);
        assert!(!server_err.user_message.contains("http://"));
        assert!(server_err
            .technical_detail
            .as_deref()
            .unwrap()
            .contains("HTTP 500"));
    }
}
