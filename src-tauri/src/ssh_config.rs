use crate::config::DefaultFolder;
use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
pub struct SshHost {
    pub alias: String,
    pub hostname: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub identity_file: Option<String>,
    pub default_folders: Vec<DefaultFolder>,
}

fn strip_inline_comment(line: &str) -> &str {
    let mut in_quotes = false;
    for (idx, ch) in line.char_indices() {
        match ch {
            '"' => in_quotes = !in_quotes,
            '#' if !in_quotes => return &line[..idx],
            _ => {}
        }
    }
    line
}

fn split_directive(line: &str) -> Option<(String, String)> {
    let trimmed = strip_inline_comment(line).trim();
    if trimmed.is_empty() {
        return None;
    }
    let split_pos = trimmed.find(|c: char| c.is_whitespace() || c == '=')?;
    let key = trimmed[..split_pos].trim().to_ascii_lowercase();
    let rest = trimmed[split_pos..].trim_start_matches(|c: char| c.is_whitespace() || c == '=');
    let val = rest.trim().trim_matches('"').to_string();
    if key.is_empty() || val.is_empty() {
        return None;
    }
    Some((key, val))
}

fn expand_tilde(path_str: &str) -> PathBuf {
    if let Some(rest) = path_str.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    } else if path_str == "~" {
        if let Some(home) = dirs::home_dir() {
            return home;
        }
    }
    PathBuf::from(path_str)
}

fn expand_include(base_dir: &Path, pattern: &str) -> Vec<PathBuf> {
    let expanded = if pattern.starts_with('/') || pattern.starts_with('~') {
        expand_tilde(pattern)
    } else {
        base_dir.join(pattern)
    };
    let s = expanded.to_string_lossy();
    if !s.contains('*') && !s.contains('?') {
        return if expanded.is_file() {
            vec![expanded]
        } else {
            vec![]
        };
    }
    let Some(parent) = expanded.parent() else {
        return vec![];
    };
    let Some(file_pat) = expanded.file_name().and_then(|n| n.to_str()) else {
        return vec![];
    };
    let Ok(entries) = fs::read_dir(parent) else {
        return vec![];
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
            if simple_glob_match(file_pat, name) {
                out.push(p);
            }
        }
    }
    out.sort();
    out
}

fn simple_glob_match(pat: &str, text: &str) -> bool {
    let (p, t): (Vec<char>, Vec<char>) = (pat.chars().collect(), text.chars().collect());
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_p, mut star_t) = (None::<usize>, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_p = Some(pi);
            star_t = ti;
            pi += 1;
        } else if let Some(sp) = star_p {
            pi = sp + 1;
            star_t += 1;
            ti = star_t;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn is_concrete_alias(alias: &str) -> bool {
    !alias.is_empty()
        && !alias.starts_with('-')
        && !alias.contains('*')
        && !alias.contains('?')
        && !alias.contains('!')
}

fn parse_file(
    path: &Path,
    depth: usize,
    hosts: &mut Vec<SshHost>,
    seen: &mut HashSet<String>,
) {
    if depth > 6 {
        return;
    }
    let Ok(content) = fs::read_to_string(path) else {
        return;
    };
    let base_dir = path
        .parent()
        .map(Path::to_path_buf)
        .or_else(|| dirs::home_dir().map(|h| h.join(".ssh")))
        .unwrap_or_else(|| PathBuf::from("."));

    let mut current_indices: Vec<usize> = Vec::new();
    let mut in_match = false;

    for raw_line in content.lines() {
        let Some((key, val)) = split_directive(raw_line) else {
            continue;
        };
        match key.as_str() {
            "include" => {
                for pat in val.split_whitespace() {
                    let clean = pat.trim_matches('"');
                    for inc in expand_include(&base_dir, clean) {
                        parse_file(&inc, depth + 1, hosts, seen);
                    }
                }
            }
            "match" => {
                current_indices.clear();
                in_match = true;
            }
            "host" => {
                in_match = false;
                current_indices.clear();
                for token in val.split_whitespace() {
                    let alias = token.trim_matches('"');
                    if is_concrete_alias(alias) && seen.insert(alias.to_string()) {
                        let idx = hosts.len();
                        hosts.push(SshHost {
                            alias: alias.to_string(),
                            hostname: None,
                            user: None,
                            port: None,
                            identity_file: None,
                            default_folders: Vec::new(),
                        });
                        current_indices.push(idx);
                    }
                }
            }
            "hostname" if !in_match => {
                for &idx in &current_indices {
                    if hosts[idx].hostname.is_none() {
                        hosts[idx].hostname = Some(val.clone());
                    }
                }
            }
            "user" if !in_match => {
                for &idx in &current_indices {
                    if hosts[idx].user.is_none() {
                        hosts[idx].user = Some(val.clone());
                    }
                }
            }
            "port" if !in_match => {
                if let Ok(port) = val.parse::<u16>() {
                    for &idx in &current_indices {
                        if hosts[idx].port.is_none() {
                            hosts[idx].port = Some(port);
                        }
                    }
                }
            }
            "identityfile" if !in_match => {
                for &idx in &current_indices {
                    if hosts[idx].identity_file.is_none() {
                        hosts[idx].identity_file = Some(val.clone());
                    }
                }
            }
            _ => {}
        }
    }
}

pub fn parse_ssh_config() -> Vec<SshHost> {
    let Some(home) = dirs::home_dir() else {
        return vec![];
    };
    let cfg_path = home.join(".ssh").join("config");
    let mut hosts = Vec::new();
    let mut seen = HashSet::new();
    parse_file(&cfg_path, 0, &mut hosts, &mut seen);
    hosts
}
