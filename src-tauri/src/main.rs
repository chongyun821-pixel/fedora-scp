#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod config;
mod sftp;
mod ssh_config;

use config::{load_config, save_config, AppConfig, DefaultFolder};
use serde::{Deserialize, Serialize};
use sftp::{CancelRegistry, DirListing, ImagePreview, TextFileContent, UploadResult};
use ssh_config::{parse_ssh_config, SshHost};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{Manager, State, WebviewWindow};

#[cfg(target_os = "linux")]
mod wayland_drag {
    use gtk::gdk;
    use gtk::glib::{self, Propagation, SignalHandlerId};
    use gtk::prelude::*;
    use std::cell::{Cell, RefCell};
    use std::path::PathBuf;
    use std::rc::Rc;
    use std::sync::{Arc, Mutex};

    thread_local! {
        static LAST_BUTTON_EVENT: RefCell<Option<gdk::Event>> = const { RefCell::new(None) };
    }

    pub fn install_event_capture(webview: &webkit2gtk::WebView) {
        webview.connect_button_press_event(|_, ev| {
            if ev.button() == 1 {
                let copy: gdk::Event = (**ev).clone();
                LAST_BUTTON_EVENT.with(|slot| {
                    *slot.borrow_mut() = Some(copy);
                });
            }
            Propagation::Proceed
        });
    }

    pub fn start_file_drag(
        window: &gtk::ApplicationWindow,
        path: PathBuf,
        icon_png: &[u8],
    ) -> Result<(), String> {
        let last_event = LAST_BUTTON_EVENT.with(|slot| slot.borrow().clone());
        let (x, y) = last_event
            .as_ref()
            .and_then(|e| e.coords())
            .map(|(fx, fy)| (fx as i32, fy as i32))
            .unwrap_or((-1, -1));
        let button = last_event
            .as_ref()
            .and_then(|e| e.button())
            .map(|b| b as i32)
            .unwrap_or(1);

        let handler_ids: Arc<Mutex<Vec<SignalHandlerId>>> = Arc::new(Mutex::new(Vec::new()));
        let drag_action = gdk::DragAction::COPY;
        window.drag_source_set(gdk::ModifierType::BUTTON1_MASK, &[], drag_action);
        window.drag_source_add_uri_targets();

        let uri = glib::filename_to_uri(&path, None)
            .map_err(|e| format!("URI 변환 실패: {e}"))?
            .to_string();

        handler_ids.lock().unwrap().push(
            window.connect_drag_data_get(move |_, _, data, _, _| {
                data.set_uris(&[uri.as_str()]);
            }),
        );

        let target_list = window
            .drag_source_get_target_list()
            .ok_or_else(|| "드래그 대상 목록이 비어 있습니다.".to_string())?;

        let ctx = window
            .drag_begin_with_coordinates(
                &target_list,
                drag_action,
                button,
                last_event.as_ref(),
                x,
                y,
            )
            .ok_or_else(|| "네이티브 드래그를 시작할 수 없습니다 (Wayland 포인터 시리얼 만료).".to_string())?;

        if let Some(loader_pixbuf) = {
            let loader = gtk::gdk_pixbuf::PixbufLoader::new();
            loader
                .write(icon_png)
                .and_then(|_| loader.close())
                .ok()
                .and_then(|_| loader.pixbuf())
        } {
            ctx.drag_set_icon_pixbuf(&loader_pixbuf, 0, 0);
        }

        let failed_ids = handler_ids.clone();
        handler_ids.lock().unwrap().push(window.connect_drag_failed(move |w, _, _| {
            for id in failed_ids.lock().unwrap().drain(..) {
                w.disconnect(id);
            }
            w.drag_source_unset();
            Propagation::Proceed
        }));

        let end_ids = handler_ids.clone();
        handler_ids.lock().unwrap().push(window.connect_drag_end(move |w, _| {
            for id in end_ids.lock().unwrap().drain(..) {
                w.disconnect(id);
            }
            w.drag_source_unset();
        }));

        let _keep = Rc::new(Cell::new(true));
        Ok(())
    }
}

const DRAG_ICON_PNG: &[u8] = include_bytes!("../icons/32x32.png");

#[derive(Debug, Deserialize)]
struct PrefsUpdate {
    view_mode: Option<String>,
    show_hidden: Option<bool>,
    sort_by: Option<String>,
    sort_asc: Option<bool>,
    theme: Option<String>,
    last_host: Option<String>,
    download_dir: Option<String>,
    hosts_expanded: Option<bool>,
}

#[derive(Debug, Serialize)]
struct LocalPathInfo {
    path: String,
    name: String,
    is_dir: bool,
    size: u64,
}

#[tauri::command]
fn get_config() -> AppConfig {
    load_config()
}

#[tauri::command]
fn get_drag_staging_root() -> Option<String> {
    sftp::drag_staging_root()
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
fn list_hosts() -> Vec<SshHost> {
    let cfg = load_config();
    parse_ssh_config()
        .into_iter()
        .map(|mut h| {
            h.default_folders = cfg
                .default_folders
                .get(&h.alias)
                .cloned()
                .unwrap_or_default();
            h
        })
        .collect()
}

#[tauri::command]
fn set_default_folders(host: String, folders: Vec<DefaultFolder>) -> Result<AppConfig, String> {
    let mut cfg = load_config();
    let cleaned: Vec<DefaultFolder> = folders
        .into_iter()
        .filter_map(|f| {
            let p = f.path.trim().to_string();
            if p.is_empty() {
                return None;
            }
            let lbl = {
                let l = f.label.trim();
                if l.is_empty() {
                    let norm = p.trim_end_matches('/');
                    norm.rsplit('/')
                        .next()
                        .filter(|s| !s.is_empty())
                        .unwrap_or("/")
                        .to_string()
                } else {
                    l.to_string()
                }
            };
            Some(DefaultFolder {
                label: lbl,
                path: p,
            })
        })
        .collect();
    if cleaned.is_empty() {
        cfg.default_folders.remove(&host);
    } else {
        cfg.default_folders.insert(host, cleaned);
    }
    save_config(&cfg)?;
    Ok(cfg)
}

#[tauri::command]
fn save_prefs(update: PrefsUpdate) -> Result<AppConfig, String> {
    let mut cfg = load_config();
    if let Some(v) = update.view_mode {
        if v == "grid" || v == "list" {
            cfg.view_mode = v;
        }
    }
    if let Some(v) = update.show_hidden {
        cfg.show_hidden = v;
    }
    if let Some(v) = update.sort_by {
        if matches!(v.as_str(), "name" | "size" | "date") {
            cfg.sort_by = v;
        }
    }
    if let Some(v) = update.sort_asc {
        cfg.sort_asc = v;
    }
    if let Some(v) = update.theme {
        if matches!(v.as_str(), "system" | "dark" | "light") {
            cfg.theme = v;
        }
    }
    if let Some(v) = update.last_host {
        cfg.last_host = if v.is_empty() { None } else { Some(v) };
    }
    if let Some(v) = update.download_dir {
        cfg.download_dir = if v.is_empty() { None } else { Some(v) };
    }
    if let Some(v) = update.hosts_expanded {
        cfg.hosts_expanded = v;
    }
    save_config(&cfg)?;
    Ok(cfg)
}

#[tauri::command]
fn stat_local_paths(paths: Vec<String>) -> Vec<LocalPathInfo> {
    paths
        .into_iter()
        .filter_map(|raw| {
            let p = Path::new(&raw);
            let meta = fs::metadata(p).ok()?;
            let name = p.file_name()?.to_string_lossy().into_owned();
            Some(LocalPathInfo {
                path: raw,
                name,
                is_dir: meta.is_dir(),
                size: if meta.is_dir() { 0 } else { meta.len() },
            })
        })
        .collect()
}

#[tauri::command]
fn read_local_text_file(local_path: String) -> Result<TextFileContent, String> {
    let p = Path::new(&local_path);
    let meta = fs::metadata(p).map_err(|e| format!("로컬 파일 확인 실패: {e}"))?;
    if meta.len() > 2 * 1024 * 1024 {
        return Err("2MB를 초과하는 파일은 내장 편집기에서 열 수 없습니다.".to_string());
    }
    let bytes = fs::read(p).map_err(|e| format!("로컬 파일 읽기 실패: {e}"))?;
    let content = String::from_utf8(bytes)
        .map_err(|_| "텍스트(UTF-8) 파일이 아니라 내장 편집기에서 열 수 없습니다.".to_string())?;
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| local_path.clone());
    Ok(TextFileContent {
        path: local_path,
        name,
        content,
        size: meta.len(),
    })
}

#[tauri::command]
async fn list_dir(host: String, path: String) -> Result<DirListing, String> {
    tauri::async_runtime::spawn_blocking(move || sftp::list_dir(&host, &path))
        .await
        .map_err(|e| format!("작업 오류: {e}"))?
}

#[tauri::command]
async fn create_dir(host: String, parent_dir: String, name: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || sftp::mkdir(&host, &parent_dir, &name))
        .await
        .map_err(|e| format!("작업 오류: {e}"))?
}

#[tauri::command]
async fn create_file(
    host: String,
    parent_dir: String,
    name: String,
    content: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        sftp::create_file(&host, &parent_dir, &name, &content)
    })
    .await
    .map_err(|e| format!("작업 오류: {e}"))?
}

#[tauri::command]
async fn read_text_file(host: String, remote_path: String) -> Result<TextFileContent, String> {
    tauri::async_runtime::spawn_blocking(move || sftp::read_text_file(&host, &remote_path))
        .await
        .map_err(|e| format!("작업 오류: {e}"))?
}

#[tauri::command]
async fn write_text_file(
    host: String,
    remote_path: String,
    content: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        sftp::write_text_file(&host, &remote_path, &content)
    })
    .await
    .map_err(|e| format!("작업 오류: {e}"))?
}

#[tauri::command]
async fn rename_entry(
    host: String,
    dir: String,
    old_name: String,
    new_name: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        sftp::rename_entry(&host, &dir, &old_name, &new_name)
    })
    .await
    .map_err(|e| format!("작업 오류: {e}"))?
}

#[tauri::command]
async fn move_entry(
    host: String,
    src_dir: String,
    name: String,
    dest_dir: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        sftp::move_entry(&host, &src_dir, &name, &dest_dir)
    })
    .await
    .map_err(|e| format!("작업 오류: {e}"))?
}

#[tauri::command]
async fn copy_entry(
    host: String,
    src_dir: String,
    name: String,
    dest_dir: String,
    dest_name: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        sftp::copy_entry(&host, &src_dir, &name, &dest_dir, &dest_name)
    })
    .await
    .map_err(|e| format!("작업 오류: {e}"))?
}

#[tauri::command]
async fn delete_entry(
    host: String,
    dir: String,
    name: String,
    is_dir: bool,
    recursive: bool,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        sftp::delete_entry(&host, &dir, &name, is_dir, recursive)
    })
    .await
    .map_err(|e| format!("작업 오류: {e}"))?
}

#[tauri::command]
async fn upload_paths(
    host: String,
    remote_dir: String,
    local_paths: Vec<String>,
    job_id: Option<String>,
    registry: State<'_, Arc<CancelRegistry>>,
) -> Result<UploadResult, String> {
    let reg = Arc::clone(&registry);
    tauri::async_runtime::spawn_blocking(move || {
        sftp::upload_paths(&host, &remote_dir, &local_paths, job_id.as_deref(), Some(&reg))
    })
    .await
    .map_err(|e| format!("작업 오류: {e}"))?
}

#[tauri::command]
async fn download_entry(
    host: String,
    remote_dir: String,
    name: String,
    is_dir: bool,
    local_dest_dir: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        sftp::download_entry(&host, &remote_dir, &name, is_dir, &local_dest_dir)
    })
    .await
    .map_err(|e| format!("작업 오류: {e}"))?
}

#[tauri::command]
async fn stage_for_drag(
    host: String,
    remote_dir: String,
    name: String,
    is_dir: bool,
    job_id: String,
    registry: State<'_, Arc<CancelRegistry>>,
) -> Result<String, String> {
    let reg = Arc::clone(&registry);
    tauri::async_runtime::spawn_blocking(move || {
        sftp::stage_for_drag(&host, &remote_dir, &name, is_dir, &job_id, &reg)
    })
    .await
    .map_err(|e| format!("작업 오류: {e}"))?
}

#[tauri::command]
fn cancel_transfer(id: String, registry: State<'_, Arc<CancelRegistry>>) -> bool {
    registry.cancel(&id)
}

#[tauri::command]
async fn start_native_drag(window: WebviewWindow, local_path: String) -> Result<(), String> {
    let abs = fs::canonicalize(&local_path)
        .unwrap_or_else(|_| PathBuf::from(&local_path));
    if !abs.exists() {
        return Err(format!("드래그할 파일을 찾을 수 없습니다: {}", abs.display()));
    }
    let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
    let win_clone = window.clone();
    window
        .run_on_main_thread(move || {
            #[cfg(target_os = "linux")]
            let res = win_clone
                .gtk_window()
                .map_err(|e| format!("GTK 창 접근 실패: {e}"))
                .and_then(|gtk_win| wayland_drag::start_file_drag(&gtk_win, abs, DRAG_ICON_PNG));
            #[cfg(not(target_os = "linux"))]
            let res = {
                let item = drag::DragItem::Files(vec![abs]);
                let preview = drag::Image::Raw(DRAG_ICON_PNG.to_vec());
                let opts = drag::Options {
                    mode: drag::DragMode::Copy,
                    ..Default::default()
                };
                drag::start_drag(&win_clone, item, preview, |_r, _pos| {}, opts)
                    .map_err(|e| format!("드래그 시작 실패: {e}"))
            };
            let _ = tx.send(res);
        })
        .map_err(|e| format!("메인 스레드 실행 실패: {e}"))?;

    rx.recv()
        .map_err(|e| format!("드래그 응답 대기 실패: {e}"))?
}

#[tauri::command]
async fn read_image_preview(host: String, remote_path: String) -> Result<ImagePreview, String> {
    tauri::async_runtime::spawn_blocking(move || sftp::read_image_preview(&host, &remote_path))
        .await
        .map_err(|e| format!("작업 오류: {e}"))?
}

#[tauri::command]
fn read_local_image_preview(local_path: String) -> Result<ImagePreview, String> {
    let p = Path::new(&local_path);
    let bytes = fs::read(p).map_err(|e| format!("로컬 이미지 읽기 실패: {e}"))?;
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| local_path.clone());
    sftp::build_image_preview_from_bytes(local_path, name, &bytes)
}

#[tauri::command]
async fn open_in_file_manager(host: String, remote_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || sftp::open_in_file_manager(&host, &remote_path))
        .await
        .map_err(|e| format!("작업 오류: {e}"))?
}

#[tauri::command]
fn open_terminal_here(host: String, remote_dir: String) -> Result<(), String> {
    sftp::open_terminal_here(&host, &remote_dir)
}

fn main() {
    sftp::cleanup_drag_staging();
    tauri::Builder::default()
        .manage(Arc::new(CancelRegistry::default()))
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            #[cfg(target_os = "linux")]
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.with_webview(|wv| {
                    let inner: webkit2gtk::WebView = wv.inner();
                    wayland_drag::install_event_capture(&inner);
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_config,
            get_drag_staging_root,
            list_hosts,
            set_default_folders,
            save_prefs,
            stat_local_paths,
            read_local_text_file,
            list_dir,
            create_dir,
            create_file,
            read_text_file,
            write_text_file,
            read_image_preview,
            read_local_image_preview,
            rename_entry,
            move_entry,
            copy_entry,
            delete_entry,
            upload_paths,
            download_entry,
            stage_for_drag,
            cancel_transfer,
            start_native_drag,
            open_in_file_manager,
            open_terminal_here,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Fedora SCP");
}
