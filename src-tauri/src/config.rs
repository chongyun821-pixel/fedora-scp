use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DefaultFolder {
    pub label: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppConfig {
    /// Legacy single default dir map (migrated into `default_folders` on load)
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub default_dirs: HashMap<String, String>,
    /// Multiple saved default folders per SSH host alias
    pub default_folders: HashMap<String, Vec<DefaultFolder>>,
    pub last_host: Option<String>,
    pub view_mode: String,
    pub show_hidden: bool,
    pub sort_by: String,
    pub sort_asc: bool,
    pub theme: String,
    pub download_dir: Option<String>,
    pub hosts_expanded: bool,
}

impl Default for AppConfig {
    fn default() -> Self {
        let dl = dirs::download_dir().map(|p| p.to_string_lossy().into_owned());
        Self {
            default_dirs: HashMap::new(),
            default_folders: HashMap::new(),
            last_host: None,
            view_mode: "grid".to_string(),
            show_hidden: false,
            sort_by: "name".to_string(),
            sort_asc: true,
            theme: "system".to_string(),
            download_dir: dl,
            hosts_expanded: false,
        }
    }
}

pub fn config_path() -> Result<PathBuf, String> {
    let base = dirs::config_dir()
        .ok_or_else(|| "설정 디렉터리 경로를 찾을 수 없습니다.".to_string())?;
    Ok(base.join("fedora-scp").join("config.json"))
}

fn label_from_path(path: &str) -> String {
    let trimmed = path.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed == "/" {
        return "/".to_string();
    }
    trimmed
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed)
        .to_string()
}

pub fn load_config() -> AppConfig {
    let path = match config_path() {
        Ok(p) => p,
        Err(_) => return AppConfig::default(),
    };
    let text = match fs::read_to_string(&path) {
        Ok(t) => t,
        Err(_) => return AppConfig::default(),
    };
    let mut cfg = serde_json::from_str::<AppConfig>(&text).unwrap_or_default();

    // Migrate legacy single default_dirs into default_folders seamlessly
    if !cfg.default_dirs.is_empty() {
        let legacy = std::mem::take(&mut cfg.default_dirs);
        for (host, dir) in legacy {
            let clean = dir.trim();
            if clean.is_empty() {
                continue;
            }
            let list = cfg.default_folders.entry(host).or_default();
            if !list.iter().any(|f| f.path.trim_end_matches('/') == clean.trim_end_matches('/')) {
                list.push(DefaultFolder {
                    label: label_from_path(clean),
                    path: clean.to_string(),
                });
            }
        }
        let _ = save_config(&cfg);
    }
    cfg
}

pub fn save_config(cfg: &AppConfig) -> Result<(), String> {
    let path = config_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("설정 폴더 생성 실패: {e}"))?;
    }
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("설정 직렬화 실패: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|e| format!("설정 저장 실패: {e}"))?;
    fs::rename(&tmp, &path).map_err(|e| format!("설정 파일 교체 실패: {e}"))?;
    Ok(())
}
