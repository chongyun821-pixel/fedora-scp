use crate::ssh_config::parse_ssh_config;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Default)]
pub struct CancelRegistry {
    active: Mutex<HashMap<String, ActiveJob>>,
}

struct ActiveJob {
    cancelled: bool,
    pid: Option<u32>,
    cleanup_dir: Option<PathBuf>,
}

impl CancelRegistry {
    pub fn register(&self, id: &str, cleanup_dir: Option<PathBuf>) {
        if let Ok(mut map) = self.active.lock() {
            map.insert(
                id.to_string(),
                ActiveJob {
                    cancelled: false,
                    pid: None,
                    cleanup_dir,
                },
            );
        }
    }

    pub fn set_pid(&self, id: &str, pid: u32) -> bool {
        let should_kill = {
            let Ok(mut map) = self.active.lock() else {
                return false;
            };
            if let Some(job) = map.get_mut(id) {
                job.pid = Some(pid);
                job.cancelled
            } else {
                false
            }
        };
        if should_kill {
            kill_pid(pid);
        }
        should_kill
    }

    pub fn is_cancelled(&self, id: &str) -> bool {
        self.active
            .lock()
            .ok()
            .and_then(|map| map.get(id).map(|j| j.cancelled))
            .unwrap_or(false)
    }

    pub fn cancel(&self, id: &str) -> bool {
        let (found, pid_opt, cleanup_opt) = {
            let Ok(mut map) = self.active.lock() else {
                return false;
            };
            if let Some(job) = map.get_mut(id) {
                job.cancelled = true;
                (true, job.pid, job.cleanup_dir.clone())
            } else {
                (false, None, None)
            }
        };
        if let Some(pid) = pid_opt {
            kill_pid(pid);
        }
        if let Some(dir) = cleanup_opt {
            let _ = fs::remove_dir_all(dir);
        }
        found
    }

    pub fn finish(&self, id: &str) -> (bool, Option<PathBuf>) {
        let Ok(mut map) = self.active.lock() else {
            return (false, None);
        };
        if let Some(job) = map.remove(id) {
            (job.cancelled, job.cleanup_dir)
        } else {
            (false, None)
        }
    }
}

fn kill_pid(pid: u32) {
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(250));
            let _ = Command::new("kill")
                .args(["-KILL", &pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        });
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub symlink_target: Option<String>,
    pub size: u64,
    pub permissions: String,
    pub modified: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DirListing {
    pub host: String,
    pub cwd: String,
    pub entries: Vec<FileEntry>,
}

#[derive(Debug, Clone, Serialize)]
pub struct UploadResult {
    pub uploaded: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TextFileContent {
    pub path: String,
    pub name: String,
    pub content: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImagePreview {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub data_url: String,
}

fn ensure_valid_host(host: &str) -> Result<(), String> {
    if host.is_empty() || host.starts_with('-') || host.contains('\0') {
        return Err("올바르지 않은 SSH 호스트 이름입니다.".to_string());
    }
    let hosts = parse_ssh_config();
    if !hosts.iter().any(|h| h.alias == host) {
        return Err(format!("~/.ssh/config에 등록되지 않은 호스트입니다: {host}"));
    }
    Ok(())
}

fn validate_entry_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("이름을 입력해 주세요.".to_string());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("'.' 또는 '..'은 이름으로 사용할 수 없습니다.".to_string());
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains('\0') {
        return Err("이름에 '/', '\\' 문자를 포함할 수 없습니다.".to_string());
    }
    Ok(trimmed.to_string())
}

fn check_no_nul(s: &str) -> Result<(), String> {
    if s.contains('\0') {
        return Err("경로에 잘못된 문자가 포함되어 있습니다.".to_string());
    }
    Ok(())
}

fn sftp_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '\\' | '"' | '*' | '?' | '[' | ']' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

fn shell_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

fn join_remote(dir: &str, name: &str) -> String {
    let d = dir.trim_end_matches('/');
    if d.is_empty() {
        format!("/{name}")
    } else {
        format!("{d}/{name}")
    }
}

fn control_socket_opt() -> Option<String> {
    let cache = dirs::cache_dir()?;
    let dir = cache.join("fedora-scp");
    if fs::create_dir_all(&dir).is_err() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }
    Some(dir.join("cm-%C").to_string_lossy().into_owned())
}

fn ssh_common_args() -> Vec<String> {
    let mut args = vec![
        "-o".into(),
        "BatchMode=yes".into(),
        "-o".into(),
        "ConnectTimeout=8".into(),
        "-o".into(),
        "ServerAliveInterval=30".into(),
    ];
    if let Some(sock) = control_socket_opt() {
        args.push("-o".into());
        args.push("ControlMaster=auto".into());
        args.push("-o".into());
        args.push(format!("ControlPath={sock}"));
        args.push("-o".into());
        args.push("ControlPersist=180".into());
    }
    args
}

fn run_sftp_batch(host: &str, batch: &str) -> Result<String, String> {
    run_sftp_batch_tracked(host, batch, None)
}

fn run_sftp_batch_tracked(
    host: &str,
    batch: &str,
    tracking: Option<(&str, &CancelRegistry)>,
) -> Result<String, String> {
    ensure_valid_host(host)?;
    if let Some((id, reg)) = tracking {
        if reg.is_cancelled(id) {
            return Err("취소되었습니다.".to_string());
        }
    }
    let mut cmd = Command::new("sftp");
    for a in ssh_common_args() {
        cmd.arg(a);
    }
    cmd.arg("-b").arg("-").arg(host);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("sftp 실행 실패 (OpenSSH 설치 확인 필요): {e}"))?;
    if let Some((id, reg)) = tracking {
        if reg.set_pid(id, child.id()) {
            let _ = child.wait();
            return Err("취소되었습니다.".to_string());
        }
    }
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(batch.as_bytes());
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("sftp 대기 실패: {e}"))?;

    if let Some((id, reg)) = tracking {
        if reg.is_cancelled(id) {
            return Err("취소되었습니다.".to_string());
        }
    }

    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();

    if !output.status.success() {
        let msg = if !stderr.is_empty() {
            stderr
        } else {
            format!("SFTP 오류 (종료 코드 {:?})", output.status.code())
        };
        return Err(simplify_ssh_error(&msg));
    }
    Ok(stdout)
}

fn simplify_ssh_error(raw: &str) -> String {
    let last_lines: Vec<&str> = raw
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with("sftp>"))
        .collect();
    if last_lines.is_empty() {
        return raw.to_string();
    }
    last_lines.join("\n")
}

fn sftp_cd_command(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed == "~" || trimmed == "~/" {
        String::new()
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        format!("cd {}\n", sftp_quote(rest))
    } else {
        format!("cd {}\n", sftp_quote(trimmed))
    }
}

fn make_temp_file(prefix: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let path = std::env::temp_dir().join(format!("fedora_scp_{prefix}_{pid}_{ts}"));
    fs::write(&path, bytes).map_err(|e| format!("임시 파일 생성 실패: {e}"))?;
    Ok(path)
}

fn parse_ls_line(line: &str, cwd: &str) -> Option<FileEntry> {
    let trimmed = line.trim_end();
    if trimmed.is_empty()
        || trimmed.starts_with("sftp>")
        || trimmed.starts_with("total ")
        || trimmed.starts_with("Remote working directory:")
    {
        return None;
    }
    let first = trimmed.chars().next()?;
    if !matches!(first, 'd' | '-' | 'l' | 'c' | 'b' | 'p' | 's') {
        return None;
    }

    // Parse 8 whitespace-delimited columns, keeping the remainder verbatim as filename.
    let mut rest = trimmed;
    let mut cols: Vec<&str> = Vec::with_capacity(8);
    for _ in 0..8 {
        rest = rest.trim_start();
        let end = rest.find(char::is_whitespace)?;
        cols.push(&rest[..end]);
        rest = &rest[end..];
    }
    let name_part = rest.trim_start();
    if name_part.is_empty() || name_part == "." || name_part == ".." {
        return None;
    }

    let perms = cols[0].to_string();
    let size = cols[4].parse::<u64>().unwrap_or(0);
    let modified = format!("{} {} {}", cols[5], cols[6], cols[7]);
    let is_symlink = perms.starts_with('l');
    let (name, symlink_target) = if is_symlink {
        if let Some(idx) = name_part.rfind(" -> ") {
            (
                name_part[..idx].to_string(),
                Some(name_part[idx + 4..].to_string()),
            )
        } else {
            (name_part.to_string(), None)
        }
    } else {
        (name_part.to_string(), None)
    };
    if name == "." || name == ".." {
        return None;
    }
    let is_dir = perms.starts_with('d');
    let path = join_remote(cwd, &name);
    Some(FileEntry {
        name,
        path,
        is_dir,
        is_symlink,
        symlink_target,
        size,
        permissions: perms,
        modified,
    })
}

pub fn list_dir(host: &str, path: &str) -> Result<DirListing, String> {
    check_no_nul(path)?;
    let mut batch = String::new();
    batch.push_str(&sftp_cd_command(path));
    batch.push_str("pwd\nls -la\n");

    let out = run_sftp_batch(host, &batch)?;
    let mut cwd = path.to_string();
    for line in out.lines() {
        if let Some(rest) = line.strip_prefix("Remote working directory:") {
            cwd = rest.trim().to_string();
            break;
        }
    }
    if cwd.is_empty() {
        cwd = "/".to_string();
    }

    let mut entries = Vec::new();
    for line in out.lines() {
        if let Some(entry) = parse_ls_line(line, &cwd) {
            entries.push(entry);
        }
    }

    Ok(DirListing {
        host: host.to_string(),
        cwd,
        entries,
    })
}

pub fn mkdir(host: &str, parent_dir: &str, name: &str) -> Result<String, String> {
    check_no_nul(parent_dir)?;
    let clean = validate_entry_name(name)?;
    let mut batch = sftp_cd_command(parent_dir);
    batch.push_str(&format!("mkdir {}\n", sftp_quote(&clean)));
    run_sftp_batch(host, &batch)?;
    Ok(join_remote(parent_dir, &clean))
}

pub fn create_file(
    host: &str,
    parent_dir: &str,
    name: &str,
    content: &str,
) -> Result<String, String> {
    check_no_nul(parent_dir)?;
    let clean = validate_entry_name(name)?;
    let tmp = make_temp_file("new", content.as_bytes())?;
    let mut batch = sftp_cd_command(parent_dir);
    batch.push_str(&format!(
        "put {} {}\n",
        sftp_quote(&tmp.to_string_lossy()),
        sftp_quote(&clean)
    ));
    let res = run_sftp_batch(host, &batch);
    let _ = fs::remove_file(&tmp);
    res?;
    Ok(join_remote(parent_dir, &clean))
}

pub fn read_text_file(host: &str, remote_path: &str) -> Result<TextFileContent, String> {
    check_no_nul(remote_path)?;
    let tmp = make_temp_file("read", &[])?;
    let batch = format!(
        "get {} {}\n",
        sftp_quote(remote_path),
        sftp_quote(&tmp.to_string_lossy())
    );
    let res = run_sftp_batch(host, &batch);
    if let Err(e) = res {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    let meta = fs::metadata(&tmp).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("파일 정보 확인 실패: {e}")
    })?;
    const MAX_EDIT_BYTES: u64 = 2 * 1024 * 1024;
    if meta.len() > MAX_EDIT_BYTES {
        let _ = fs::remove_file(&tmp);
        return Err("2MB를 초과하는 파일은 내장 편집기에서 열 수 없습니다. 다운로드해서 열어주세요.".to_string());
    }
    let bytes = fs::read(&tmp).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("파일 읽기 실패: {e}")
    })?;
    let _ = fs::remove_file(&tmp);
    let content = String::from_utf8(bytes)
        .map_err(|_| "텍스트(UTF-8) 파일이 아니라 내장 편집기에서 열 수 없습니다. 다운로드해 주세요.".to_string())?;
    let name = Path::new(remote_path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| remote_path.to_string());
    Ok(TextFileContent {
        path: remote_path.to_string(),
        name,
        content,
        size: meta.len(),
    })
}

pub fn write_text_file(host: &str, remote_path: &str, content: &str) -> Result<(), String> {
    check_no_nul(remote_path)?;
    let tmp = make_temp_file("write", content.as_bytes())?;
    let batch = format!(
        "put {} {}\n",
        sftp_quote(&tmp.to_string_lossy()),
        sftp_quote(remote_path)
    );
    let res = run_sftp_batch(host, &batch);
    let _ = fs::remove_file(&tmp);
    res?;
    Ok(())
}

pub fn rename_entry(
    host: &str,
    dir: &str,
    old_name: &str,
    new_name: &str,
) -> Result<String, String> {
    check_no_nul(dir)?;
    let old_clean = validate_entry_name(old_name)?;
    let new_clean = validate_entry_name(new_name)?;
    let mut batch = sftp_cd_command(dir);
    batch.push_str(&format!(
        "rename {} {}\n",
        sftp_quote(&old_clean),
        sftp_quote(&new_clean)
    ));
    run_sftp_batch(host, &batch)?;
    Ok(join_remote(dir, &new_clean))
}

pub fn move_entry(
    host: &str,
    src_dir: &str,
    name: &str,
    dest_dir: &str,
) -> Result<String, String> {
    check_no_nul(src_dir)?;
    check_no_nul(dest_dir)?;
    let clean = validate_entry_name(name)?;
    let src_full = join_remote(src_dir, &clean);
    let dest_full = join_remote(dest_dir, &clean);
    if src_full == dest_full {
        return Err("같은 위치로 이동할 수 없습니다.".to_string());
    }
    if dest_dir == src_full || dest_dir.starts_with(&format!("{src_full}/")) {
        return Err("폴더를 자기 자신의 하위 폴더로 이동할 수 없습니다.".to_string());
    }
    let batch = format!(
        "rename {} {}\n",
        sftp_quote(&src_full),
        sftp_quote(&dest_full)
    );
    run_sftp_batch(host, &batch)?;
    Ok(dest_full)
}

pub fn copy_entry(
    host: &str,
    src_dir: &str,
    name: &str,
    dest_dir: &str,
    dest_name: &str,
) -> Result<String, String> {
    ensure_valid_host(host)?;
    check_no_nul(src_dir)?;
    check_no_nul(dest_dir)?;
    let src_clean = validate_entry_name(name)?;
    let dest_clean = validate_entry_name(dest_name)?;
    let src_full = join_remote(src_dir, &src_clean);
    let dest_full = join_remote(dest_dir, &dest_clean);
    if dest_dir == src_full || dest_dir.starts_with(&format!("{src_full}/")) {
        return Err("폴더를 자기 자신의 하위 폴더로 복사할 수 없습니다.".to_string());
    }
    let mut cmd = Command::new("ssh");
    for a in ssh_common_args() {
        cmd.arg(a);
    }
    cmd.arg(host).arg(format!(
        "cp -r -- {} {}",
        shell_quote(&src_full),
        shell_quote(&dest_full)
    ));
    let output = cmd
        .output()
        .map_err(|e| format!("ssh 복사 명령 실행 실패: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "복사에 실패했습니다.".to_string()
        } else {
            stderr
        });
    }
    Ok(dest_full)
}

pub fn delete_entry(
    host: &str,
    dir: &str,
    name: &str,
    is_dir: bool,
    recursive: bool,
) -> Result<(), String> {
    check_no_nul(dir)?;
    let clean = validate_entry_name(name)?;
    let full = join_remote(dir, &clean);
    if full == "/" || full.is_empty() {
        return Err("루트 디렉터리는 삭제할 수 없습니다.".to_string());
    }
    if !is_dir {
        let mut batch = sftp_cd_command(dir);
        batch.push_str(&format!("rm {}\n", sftp_quote(&clean)));
        run_sftp_batch(host, &batch)?;
        return Ok(());
    }
    if !recursive {
        let mut batch = sftp_cd_command(dir);
        batch.push_str(&format!("rmdir {}\n", sftp_quote(&clean)));
        run_sftp_batch(host, &batch)?;
        return Ok(());
    }
    ensure_valid_host(host)?;
    let mut cmd = Command::new("ssh");
    for a in ssh_common_args() {
        cmd.arg(a);
    }
    cmd.arg(host).arg(format!("rm -rf -- {}", shell_quote(&full)));
    let output = cmd
        .output()
        .map_err(|e| format!("ssh 삭제 명령 실행 실패: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "폴더 삭제에 실패했습니다.".to_string()
        } else {
            stderr
        });
    }
    Ok(())
}

pub fn upload_paths(
    host: &str,
    remote_dir: &str,
    local_paths: &[String],
    job_id: Option<&str>,
    registry: Option<&CancelRegistry>,
) -> Result<UploadResult, String> {
    check_no_nul(remote_dir)?;
    ensure_valid_host(host)?;
    if let (Some(id), Some(reg)) = (job_id, registry) {
        reg.register(id, None);
    }
    let mut uploaded = Vec::new();
    let mut errors = Vec::new();

    for raw in local_paths {
        if let (Some(id), Some(reg)) = (job_id, registry) {
            if reg.is_cancelled(id) {
                errors.push("취소되었습니다.".to_string());
                break;
            }
        }
        let p = Path::new(raw);
        if !p.exists() {
            errors.push(format!("파일을 찾을 수 없음: {raw}"));
            continue;
        }
        let Some(fname) = p.file_name().map(|n| n.to_string_lossy().into_owned()) else {
            errors.push(format!("잘못된 경로: {raw}"));
            continue;
        };
        let mut batch = sftp_cd_command(remote_dir);
        if p.is_dir() {
            batch.push_str(&format!("put -r {}\n", sftp_quote(raw)));
        } else {
            batch.push_str(&format!("put {}\n", sftp_quote(raw)));
        }
        let tracking = job_id.zip(registry);
        match run_sftp_batch_tracked(host, &batch, tracking) {
            Ok(_) => uploaded.push(fname),
            Err(e) => {
                if e == "취소되었습니다." {
                    errors.push(e);
                    break;
                }
                errors.push(format!("{fname}: {e}"));
            }
        }
    }

    if let (Some(id), Some(reg)) = (job_id, registry) {
        reg.finish(id);
    }
    Ok(UploadResult { uploaded, errors })
}

pub fn download_entry(
    host: &str,
    remote_dir: &str,
    name: &str,
    is_dir: bool,
    local_dest_dir: &str,
) -> Result<String, String> {
    download_entry_tracked(host, remote_dir, name, is_dir, local_dest_dir, None)
}

fn download_entry_tracked(
    host: &str,
    remote_dir: &str,
    name: &str,
    is_dir: bool,
    local_dest_dir: &str,
    tracking: Option<(&str, &CancelRegistry)>,
) -> Result<String, String> {
    check_no_nul(remote_dir)?;
    let clean = validate_entry_name(name)?;
    let dest_dir = Path::new(local_dest_dir);
    fs::create_dir_all(dest_dir).map_err(|e| format!("저장 폴더 생성 실패: {e}"))?;
    let mut batch = sftp_cd_command(remote_dir);
    batch.push_str(&format!("lcd {}\n", sftp_quote(local_dest_dir)));
    if is_dir {
        batch.push_str(&format!("get -r {}\n", sftp_quote(&clean)));
    } else {
        batch.push_str(&format!("get {}\n", sftp_quote(&clean)));
    }
    run_sftp_batch_tracked(host, &batch, tracking)?;
    Ok(dest_dir.join(&clean).to_string_lossy().into_owned())
}

pub fn drag_staging_root() -> Result<PathBuf, String> {
    let cache = dirs::cache_dir()
        .ok_or_else(|| "캐시 디렉터리 경로를 찾을 수 없습니다.".to_string())?;
    let root = cache.join("fedora-scp").join("drag");
    fs::create_dir_all(&root).map_err(|e| format!("임시 전송 폴더 생성 실패: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&root, fs::Permissions::from_mode(0o700));
    }
    Ok(root)
}

pub fn cleanup_drag_staging() {
    if let Some(cache) = dirs::cache_dir() {
        let root = cache.join("fedora-scp").join("drag");
        if root.exists() {
            let _ = fs::remove_dir_all(&root);
        }
    }
}

pub fn stage_for_drag(
    host: &str,
    remote_dir: &str,
    name: &str,
    is_dir: bool,
    job_id: &str,
    registry: &CancelRegistry,
) -> Result<String, String> {
    let root = drag_staging_root()?;
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let pid = std::process::id();
    let bucket = root.join(format!("{pid}_{ts}"));
    registry.register(job_id, Some(bucket.clone()));
    let res = download_entry_tracked(
        host,
        remote_dir,
        name,
        is_dir,
        &bucket.to_string_lossy(),
        Some((job_id, registry)),
    );
    let (cancelled, cleanup_dir) = registry.finish(job_id);
    if cancelled || res.is_err() {
        if let Some(dir) = cleanup_dir {
            let _ = fs::remove_dir_all(dir);
        }
        return Err(if cancelled {
            "취소되었습니다.".to_string()
        } else {
            res.unwrap_err()
        });
    }
    res
}

pub fn open_terminal_here(host: &str, remote_dir: &str) -> Result<(), String> {
    ensure_valid_host(host)?;
    check_no_nul(remote_dir)?;
    let ssh_cmd = format!(
        "cd {} && exec \"${{SHELL:-sh}}\" -l",
        shell_quote(remote_dir)
    );

    let candidates: &[(&str, &[&str])] = &[
        ("ptyxis", &["--"]),
        ("gnome-terminal", &["--"]),
        ("kgx", &["--"]),
        ("konsole", &["-e"]),
        ("kitty", &["--"]),
        ("alacritty", &["-e"]),
        ("xterm", &["-e"]),
    ];

    for (term, sep) in candidates {
        if Command::new("which")
            .arg(term)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
        {
            let mut cmd = Command::new(term);
            for s in *sep {
                cmd.arg(s);
            }
            cmd.arg("ssh").arg("-t").arg(host).arg(&ssh_cmd);
            cmd.spawn()
                .map_err(|e| format!("터미널 실행 실패 ({term}): {e}"))?;
            return Ok(());
        }
    }
    Err("실행 가능한 터미널 앱을 찾을 수 없습니다.".to_string())
}

fn percent_encode_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for b in path.bytes() {
        let is_safe = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~' | b'/');
        if is_safe {
            out.push(b as char);
        } else {
            out.push('%');
            out.push_str(&format!("{b:02X}"));
        }
    }
    out
}

fn resolve_sftp_authority(host: &str) -> String {
    let mut user: Option<String> = None;
    let mut hostname: Option<String> = None;
    let mut port: Option<u16> = None;

    if let Some(h) = parse_ssh_config().into_iter().find(|h| h.alias == host) {
        user = h.user;
        hostname = h.hostname;
        port = h.port;
    }
    // Note: GVFS/GIO lowercases hostnames in sftp:// URIs, which breaks case-sensitive
    // ~/.ssh/config Host aliases (e.g. MyServer -> myserver). Always resolve to real
    // user@hostname:port so Nautilus/GVFS connects reliably.
    let target_host = hostname.unwrap_or_else(|| host.to_string());
    let mut out = String::new();
    if let Some(u) = user {
        if !u.is_empty() {
            out.push_str(&u);
            out.push('@');
        }
    }
    out.push_str(&target_host);
    if let Some(p) = port {
        if p != 22 {
            out.push(':');
            out.push_str(&p.to_string());
        }
    }
    out
}

pub fn open_in_file_manager(host: &str, remote_path: &str) -> Result<(), String> {
    ensure_valid_host(host)?;
    check_no_nul(remote_path)?;
    let authority = resolve_sftp_authority(host);
    let trimmed = remote_path.trim();
    let base_uri = format!("sftp://{authority}/");
    let uri = if trimmed.is_empty() || trimmed == "~" {
        base_uri.clone()
    } else if trimmed.starts_with('/') {
        format!("sftp://{authority}{}", percent_encode_path(trimmed))
    } else {
        format!("sftp://{authority}/{}", percent_encode_path(trimmed))
    };

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&uri)
            .spawn()
            .map_err(|e| format!("파일 관리자 실행 실패: {e}"))?;
        return Ok(());
    }

    #[cfg(not(target_os = "macos"))]
    {
        // Pre-mount via gio when available so Nautilus lands directly on the folder
        let _ = Command::new("gio")
            .args(["mount", &base_uri])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();

        let launchers: &[(&str, &[&str])] = &[
            ("nautilus", &[]),
            ("gio", &["open"]),
            ("xdg-open", &[]),
        ];
        for (bin, args) in launchers {
            if Command::new("which")
                .arg(bin)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
            {
                let mut cmd = Command::new(bin);
                for a in *args {
                    cmd.arg(a);
                }
                cmd.arg(&uri);
                cmd.spawn()
                    .map_err(|e| format!("파일 관리자 실행 실패 ({bin}): {e}"))?;
                return Ok(());
            }
        }
        Err("nautilus 또는 gio 명령을 찾을 수 없습니다.".to_string())
    }
}

fn image_mime_for(name: &str) -> &'static str {
    match Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        _ => "application/octet-stream",
    }
}

fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((data.len() + 2) / 3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

pub fn build_image_preview_from_bytes(path: String, name: String, bytes: &[u8]) -> Result<ImagePreview, String> {
    const MAX_PREVIEW_BYTES: usize = 15 * 1024 * 1024;
    if bytes.len() > MAX_PREVIEW_BYTES {
        return Err("15MB를 초과하는 이미지는 미리보기 대신 GNOME 파일(sftp://) 또는 다운로드로 열어주세요.".to_string());
    }
    let mime = image_mime_for(&name);
    let b64 = base64_encode(bytes);
    Ok(ImagePreview {
        path,
        name,
        size: bytes.len() as u64,
        data_url: format!("data:{mime};base64,{b64}"),
    })
}

pub fn read_image_preview(host: &str, remote_path: &str) -> Result<ImagePreview, String> {
    check_no_nul(remote_path)?;
    let tmp = make_temp_file("img", &[])?;
    let batch = format!(
        "get {} {}\n",
        sftp_quote(remote_path),
        sftp_quote(&tmp.to_string_lossy())
    );
    let res = run_sftp_batch(host, &batch);
    if let Err(e) = res {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    let meta = fs::metadata(&tmp).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("이미지 정보 확인 실패: {e}")
    })?;
    if meta.len() > 15 * 1024 * 1024 {
        let _ = fs::remove_file(&tmp);
        return Err("15MB를 초과하는 이미지는 미리보기 대신 GNOME 파일(sftp://) 또는 다운로드로 열어주세요.".to_string());
    }
    let bytes = fs::read(&tmp).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("이미지 읽기 실패: {e}")
    })?;
    let _ = fs::remove_file(&tmp);
    let name = Path::new(remote_path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| remote_path.to_string());
    build_image_preview_from_bytes(remote_path.to_string(), name, &bytes)
}
