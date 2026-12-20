(() => {
  "use strict";

  const { invoke } = window.__TAURI__.core;
  const dialog = window.__TAURI__.dialog;
  const webviewWindow = window.__TAURI__.webviewWindow;

  let nextTabId = 1;
  let nextTransferId = 1;

  const state = {
    config: {
      default_folders: {},
      last_host: null,
      view_mode: "grid",
      show_hidden: false,
      sort_by: "name",
      sort_asc: true,
      theme: "system",
      download_dir: null,
      hosts_expanded: false,
    },
    hosts: [],
    tabs: [],
    closedTabs: [],
    activeTabId: null,
    // App-level clipboard for Ctrl+C / Ctrl+X / Ctrl+V
    clipboard: null, // { mode: "copy"|"cut", host, dir, items: [{ name, path, is_dir, size }] }
    lasso: null, // { startX, startY, rectEl, baseSelected, additive }
    // Optimistic upload buffer (NOT directory cache!): active transfers overlaid onto live listings
    transfers: [],
    // One-shot staged files for outbound OS drag-and-drop (expires in 2 min)
    stagedDrags: new Map(), // key: "host:path" -> { localPath, ts }
    dragStagingRoot: null,
    pointerDown: false,
    internalDrag: null, // { host, dir, entry, ghostEl, dropEl, outboundStarted }
    dragPrepCount: 0,
    toastTimer: null,
    modalCleanup: null,
    uploadDoneHideTimer: null,
  };

  const el = (id) => document.getElementById(id);

  function escapeHtml(s) {
    return String(s ?? "").replace(/[&<>"']/g, (m) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;",
    }[m]));
  }

  function formatSize(bytes) {
    if (!bytes) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let v = bytes;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return i === 0 ? `${bytes} B` : `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
  }

  function basename(path) {
    if (!path || path === "/") return "/";
    const clean = path.replace(/\/+$/, "");
    const parts = clean.split("/");
    return parts[parts.length - 1] || "/";
  }

  function parentDir(path) {
    if (!path || path === "/") return "/";
    const clean = path.replace(/\/+$/, "");
    const idx = clean.lastIndexOf("/");
    if (idx <= 0) return "/";
    return clean.slice(0, idx);
  }

  function normalizePath(p) {
    if (!p) return "";
    const trimmed = p.trim();
    if (trimmed === "/") return "/";
    return trimmed.replace(/\/+$/, "");
  }

  function joinRemote(dir, name) {
    const d = (dir || "").replace(/\/+$/, "");
    return d ? `${d}/${name}` : `/${name}`;
  }

  function showToast(msg, duration = 2700) {
    const t = el("toast");
    t.textContent = msg;
    t.classList.remove("hidden");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => t.classList.add("hidden"), duration);
  }

  function setStatus(dotClass, text) {
    el("connDot").className = "status-dot" + (dotClass ? ` ${dotClass}` : "");
    el("connText").textContent = text;
  }

  function applyTheme(theme) {
    state.config.theme = theme || "system";
    const root = document.documentElement;
    if (state.config.theme === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", state.config.theme);
    document.querySelectorAll(".theme-pill").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.theme === state.config.theme);
    });
  }

  async function persistPrefs(patch) {
    try {
      state.config = await invoke("save_prefs", { update: patch });
    } catch (e) {
      console.error("save_prefs failed", e);
    }
  }

  // ── Tabs ──
  function makeTab(host = null, cwd = "") {
    return {
      id: nextTabId++,
      host,
      cwd,
      entries: [],
      selectedPaths: new Set(),
      lastSelectedPath: null,
      searchQuery: "",
      searchOpen: false,
      history: [],
      historyIndex: -1,
      loading: false,
      loadingText: "불러오는 중…",
      errorTitle: null,
      errorDesc: null,
      reqSeq: 0,
    };
  }

  function activeTab() {
    return state.tabs.find((t) => t.id === state.activeTabId) || state.tabs[0] || null;
  }

  function currentHostObj(tab = activeTab()) {
    if (!tab || !tab.host) return null;
    return state.hosts.find((h) => h.alias === tab.host) || null;
  }

  function openNewTab(host = null, startPath = null) {
    const cur = activeTab();
    const targetHost = host !== null ? host : (cur ? cur.host : null);
    const tab = makeTab(targetHost, "");
    state.tabs.push(tab);
    state.activeTabId = tab.id;
    renderTabBar();
    renderActiveTabView();
    if (targetHost) {
      const h = state.hosts.find((x) => x.alias === targetHost);
      const firstDef = h && h.default_folders && h.default_folders[0] ? h.default_folders[0].path : null;
      const dest = startPath || (cur && cur.host === targetHost && cur.cwd ? cur.cwd : (firstDef || "~"));
      navigateTab(tab, dest, true);
    }
  }

  function closeTab(tabId) {
    const idx = state.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return;
    if (state.tabs.length === 1) {
      // Reset last tab to empty welcome instead of closing window
      const only = state.tabs[0];
      state.closedTabs.push({ host: only.host, cwd: only.cwd });
      const fresh = makeTab(null, "");
      state.tabs[0] = fresh;
      state.activeTabId = fresh.id;
      renderTabBar();
      renderActiveTabView();
      return;
    }
    const [removed] = state.tabs.splice(idx, 1);
    if (removed.host) {
      state.closedTabs.push({ host: removed.host, cwd: removed.cwd || "~" });
      if (state.closedTabs.length > 15) state.closedTabs.shift();
    }
    if (state.activeTabId === tabId) {
      state.activeTabId = state.tabs[Math.min(idx, state.tabs.length - 1)].id;
    }
    renderTabBar();
    renderActiveTabView();
  }

  function reopenClosedTab() {
    const last = state.closedTabs.pop();
    if (!last || !last.host) return showToast("다시 열 탭이 없습니다.");
    openNewTab(last.host, last.cwd || "~");
  }

  function switchTab(tabId) {
    if (state.activeTabId === tabId) return;
    if (!state.tabs.some((t) => t.id === tabId)) return;
    state.activeTabId = tabId;
    renderTabBar();
    renderActiveTabView();
  }

  function stepTab(delta) {
    if (state.tabs.length <= 1) return;
    const idx = state.tabs.findIndex((t) => t.id === state.activeTabId);
    const next = (idx + delta + state.tabs.length) % state.tabs.length;
    switchTab(state.tabs[next].id);
  }

  function renderTabBar() {
    const list = el("tabList");
    list.innerHTML = state.tabs.map((t, idx) => {
      const active = t.id === state.activeTabId;
      const title = t.host
        ? `${t.host}: ${t.cwd ? basename(t.cwd) : "연결 중…"}`
        : "새 탭";
      return `<div class="tab-item${active ? " active" : ""}" data-tab-id="${t.id}" title="${escapeHtml(t.host ? `${t.host}:${t.cwd || "~"}` : "새 탭")} (Alt+${idx + 1})">
        ${t.loading ? `<span class="mini-spinner"></span>` : ""}
        <span class="tab-title">${escapeHtml(title)}</span>
        <button class="tab-close" data-close-tab="${t.id}" title="탭 닫기 (Ctrl+W)">×</button>
      </div>`;
    }).join("");

    list.querySelectorAll(".tab-item").forEach((node) => {
      const id = Number(node.dataset.tabId);
      node.addEventListener("click", (e) => {
        if (e.target.closest("[data-close-tab]")) return;
        switchTab(id);
      });
      node.addEventListener("auxclick", (e) => {
        if (e.button === 1) {
          e.preventDefault();
          closeTab(id);
        }
      });
    });

    list.querySelectorAll("[data-close-tab]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        closeTab(Number(btn.dataset.closeTab));
      });
    });
  }

  // ── Upload / Drag Buffer Indicator (Top-Left) ──
  function renderUploadStatus() {
    const activeUploads = state.transfers.filter((x) => x.status === "uploading");
    const activeDrags = state.transfers.filter((x) => x.status === "staging");
    const activeCount = activeUploads.length + activeDrags.length;
    const failedCount = state.transfers.filter((x) => x.status === "error").length;
    const pill = el("btnUploadStatus");
    const spinner = el("uploadSpinner");
    const text = el("uploadPillText");

    clearTimeout(state.uploadDoneHideTimer);

    if (activeCount > 0) {
      pill.classList.remove("hidden", "done", "error");
      spinner.classList.remove("hidden");
      if (activeUploads.length > 0 && activeDrags.length > 0) {
        text.textContent = `전송 중 (${activeCount})`;
      } else if (activeUploads.length > 0) {
        text.textContent = activeUploads.length > 1 ? `업로드 중 (${activeUploads.length})` : "업로드 중";
      } else {
        text.textContent = activeDrags.length > 1 ? `드래그 준비 중 (${activeDrags.length})` : "드래그 준비 중";
      }
    } else if (failedCount > 0) {
      pill.classList.remove("hidden", "done");
      pill.classList.add("error");
      spinner.classList.add("hidden");
      text.textContent = `전송 실패 (${failedCount})`;
    } else if (state.transfers.length > 0) {
      const anyDone = state.transfers.some((x) => x.status === "done");
      pill.classList.remove("hidden", "error");
      pill.classList.toggle("done", anyDone);
      spinner.classList.add("hidden");
      text.textContent = anyDone ? "전송 완료" : "취소됨";
      state.uploadDoneHideTimer = setTimeout(() => {
        if (state.transfers.every((x) => x.status !== "uploading" && x.status !== "staging")) {
          pill.classList.add("hidden");
        }
      }, 3000);
    } else {
      pill.classList.add("hidden");
    }

    const listEl = el("transferList");
    if (state.transfers.length === 0) {
      listEl.innerHTML = `<div class="sidebar-empty-hint" style="text-align:center;">진행 중이거나 최근 전송된 항목이 없습니다.</div>`;
    } else {
      listEl.innerHTML = state.transfers.slice().reverse().map((tr) => {
        const isActive = tr.status === "uploading" || tr.status === "staging";
        const stLabel =
          tr.status === "uploading" ? "업로드 중…"
          : tr.status === "staging" ? "드래그 준비 중…"
          : tr.status === "done" ? "완료"
          : tr.status === "cancelled" ? "취소됨"
          : "실패";
        const prefix = tr.kind === "drag" ? "↓ " : "↑ ";
        return `<div class="transfer-row">
          <div class="transfer-top">
            <span class="transfer-name" title="${escapeHtml(tr.name)}">${prefix}${escapeHtml(tr.name)}</span>
            <div class="transfer-right">
              <span class="transfer-state ${tr.status}">${stLabel}</span>
              ${isActive ? `<button class="cancel-btn" data-cancel-job="${escapeHtml(tr.jobId)}" title="전송 즉시 취소">취소</button>` : ""}
            </div>
          </div>
          <div class="transfer-sub" title="${escapeHtml(tr.host + ":" + tr.dir)}">${escapeHtml(tr.host)}:${escapeHtml(tr.dir)}${tr.error ? ` · ${escapeHtml(tr.error)}` : ""}</div>
        </div>`;
      }).join("");

      listEl.querySelectorAll("[data-cancel-job]").forEach((btn) => {
        btn.addEventListener("click", async (e) => {
          e.stopPropagation();
          await cancelTransferJob(btn.dataset.cancelJob);
        });
      });
    }
  }

  async function cancelTransferJob(jobId) {
    const job = state.transfers.find((x) => x.jobId === jobId);
    if (!job || (job.status !== "uploading" && job.status !== "staging")) return;
    job.cancelledByUser = true;
    job.status = "cancelled";
    job.error = null;
    renderUploadStatus();
    const tab = activeTab();
    if (tab && job.kind === "upload" && tab.host === job.host && normalizePath(tab.cwd) === normalizePath(job.dir)) {
      renderEntries(tab);
    }
    try {
      await invoke("cancel_transfer", { id: jobId });
      showToast(`'${job.name}' 전송을 취소했습니다.`);
    } catch (e) {
      showToast(`취소 요청 실패: ${e}`, 3500);
    }
  }

  function entriesWithBuffer(tab) {
    const base = tab.entries.slice();
    if (!tab.host || !tab.cwd) return base;
    const normCwd = normalizePath(tab.cwd);
    const pending = state.transfers.filter(
      (tr) => tr.status === "uploading" && tr.host === tab.host && normalizePath(tr.dir) === normCwd
    );
    const existingNames = new Set(base.map((e) => e.name));
    pending.forEach((tr) => {
      if (existingNames.has(tr.name)) {
        const idx = base.findIndex((e) => e.name === tr.name);
        if (idx !== -1) {
          base[idx] = {
            ...base[idx],
            size: tr.size,
            pendingUpload: true,
            localPath: tr.localPath,
          };
        }
      } else {
        base.push({
          name: tr.name,
          path: joinRemote(tab.cwd, tr.name),
          is_dir: tr.isDir,
          is_symlink: false,
          symlink_target: null,
          size: tr.size,
          permissions: tr.isDir ? "drwx------" : "-rw-------",
          modified: "업로드 중",
          pendingUpload: true,
          localPath: tr.localPath,
        });
      }
    });
    return base;
  }

  // ── SVG Icons ──
  function fileIconSvg(entry) {
    if (entry.is_dir) {
      return `<svg viewBox="0 0 64 64" aria-hidden="true">
        <path d="M6 16a5 5 0 0 1 5-5h15l5 6h22a5 5 0 0 1 5 5v26a5 5 0 0 1-5 5H11a5 5 0 0 1-5-5V16z" fill="var(--folder-back)"/>
        <rect x="6" y="21" width="52" height="32" rx="5" fill="var(--folder-main)"/>
        <rect x="6" y="21" width="52" height="5" rx="2.5" fill="rgba(255,255,255,0.22)"/>
      </svg>`;
    }
    const ext = (entry.name.split(".").pop() || "").toLowerCase();
    let badgeColor = "#77767b";
    let label = "";
    if (["png", "jpg", "jpeg", "webp", "gif", "svg", "bmp"].includes(ext)) {
      badgeColor = "#2ec27e"; label = "IMG";
    } else if (["mp4", "mkv", "avi", "mov", "webm"].includes(ext)) {
      badgeColor = "#9141ac"; label = "VID";
    } else if (["mp3", "wav", "flac", "ogg", "m4a"].includes(ext)) {
      badgeColor = "#e66100"; label = "AUD";
    } else if (["zip", "tar", "gz", "xz", "7z", "rar", "zst"].includes(ext)) {
      badgeColor = "#c64600"; label = "ZIP";
    } else if (["pdf"].includes(ext)) {
      badgeColor = "#e01b24"; label = "PDF";
    } else if (["json", "toml", "yaml", "yml", "xml", "csv"].includes(ext)) {
      badgeColor = "#1a5fb4"; label = ext.slice(0, 3).toUpperCase();
    } else if (["rs", "py", "js", "ts", "c", "cpp", "h", "sh", "html", "css", "md", "txt", "go", "java"].includes(ext)) {
      badgeColor = "#3584e4"; label = ext.slice(0, 3).toUpperCase();
    }
    const badge = label
      ? `<rect x="17" y="34" width="30" height="14" rx="4" fill="${badgeColor}"/>
         <text x="32" y="44" text-anchor="middle" font-size="8.5" font-weight="700" fill="#fff" font-family="system-ui,sans-serif">${escapeHtml(label)}</text>`
      : `<rect x="20" y="29" width="24" height="3" rx="1.5" fill="rgba(0,0,0,0.16)"/>
         <rect x="20" y="36" width="18" height="3" rx="1.5" fill="rgba(0,0,0,0.12)"/>`;
    return `<svg viewBox="0 0 64 64" aria-hidden="true">
      <path d="M14 8h24l12 12v34a4 4 0 0 1-4 4H14a4 4 0 0 1-4-4V12a4 4 0 0 1 4-4z" fill="#f6f5f4" stroke="rgba(0,0,0,0.18)" stroke-width="1.4"/>
      <path d="M38 8v10a2 2 0 0 0 2 2h10z" fill="#deddda"/>
      ${badge}
    </svg>`;
  }

  // ── Hosts Drawer (bottom-left collapsible) ──
  function applyHostsDrawerUI() {
    const expanded = !!state.config.hosts_expanded;
    el("hostsDrawerBody").classList.toggle("hidden", !expanded);
    el("hostsChevron").classList.toggle("open", expanded);
    el("hostsCount").textContent = String(state.hosts.length);
  }

  async function loadHosts() {
    try {
      state.hosts = await invoke("list_hosts");
    } catch (e) {
      state.hosts = [];
      showToast(`~/.ssh/config 읽기 실패: ${e}`, 4000);
    }
    renderHosts();
    renderDefaultFolders();
    applyHostsDrawerUI();
  }

  function renderHosts() {
    const list = el("hostList");
    const tab = activeTab();
    if (state.hosts.length === 0) {
      list.innerHTML = `<div class="sidebar-empty-hint">~/.ssh/config 에 등록된 호스트가 없습니다.</div>`;
      return;
    }
    list.innerHTML = state.hosts.map((h) => {
      const sub = `${h.user ? h.user + "@" : ""}${h.hostname || h.alias}${h.port && h.port !== 22 ? ":" + h.port : ""}`;
      const isActive = tab && tab.host === h.alias;
      const pinCount = h.default_folders && h.default_folders.length ? h.default_folders.length : 0;
      return `<button class="host-item${isActive ? " active" : ""}" data-host="${escapeHtml(h.alias)}" title="${escapeHtml(sub)} (휠 클릭: 새 탭)">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><line x1="8" y1="20" x2="16" y2="20"/><line x1="12" y1="16" x2="12" y2="20"/></svg>
        <div class="host-meta">
          <span class="host-alias">${escapeHtml(h.alias)}</span>
          <span class="host-sub">${escapeHtml(sub)}</span>
        </div>
        ${pinCount > 0 ? `<span class="host-pin-count" title="기본 폴더 ${pinCount}개">★${pinCount}</span>` : ""}
      </button>`;
    }).join("");

    list.querySelectorAll(".host-item").forEach((btn) => {
      btn.addEventListener("click", () => selectHostInActiveTab(btn.dataset.host));
      btn.addEventListener("auxclick", (e) => {
        if (e.button === 1) {
          e.preventDefault();
          openNewTab(btn.dataset.host);
        }
      });
    });
  }

  // ── Multiple Default Folders ──
  function renderDefaultFolders() {
    const container = el("defaultFolderList");
    const tab = activeTab();
    const h = currentHostObj(tab);
    el("btnAddDefaultFolder").disabled = !h;

    if (!h) {
      container.innerHTML = `<div class="sidebar-empty-hint">아래 <strong>SSH 기기</strong>를 펼쳐 선택하세요.</div>`;
      return;
    }
    const folders = h.default_folders || [];
    if (folders.length === 0) {
      container.innerHTML = `<div class="sidebar-empty-hint">저장된 기본 폴더가 없습니다.<br/>상단 <strong>☆</strong> 또는 <strong>+</strong>로 추가하세요.</div>`;
      return;
    }
    const normCwd = normalizePath(tab.cwd);
    container.innerHTML = folders.map((f, idx) => {
      const isActive = normCwd && normalizePath(f.path) === normCwd;
      return `<div class="bookmark-row${isActive ? " active" : ""}">
        <button class="bookmark-main" data-bm-idx="${idx}" title="${escapeHtml(f.path)} (휠 클릭: 새 탭)">
          <svg viewBox="0 0 24 24" fill="currentColor"><polygon points="12 2.8 14.9 8.6 21.3 9.5 16.6 14.1 17.7 20.5 12 17.4 6.3 20.5 7.4 14.1 2.7 9.5 9.1 8.6 12 2.8"/></svg>
          <span class="item-text">${escapeHtml(f.label)}</span>
        </button>
        <div class="bookmark-actions">
          <button class="icon-btn tiny" data-bm-edit="${idx}" title="편집">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
          </button>
          <button class="icon-btn tiny" data-bm-del="${idx}" title="삭제">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
      </div>`;
    }).join("");

    container.querySelectorAll("[data-bm-idx]").forEach((btn) => {
      const f = folders[Number(btn.dataset.bmIdx)];
      btn.addEventListener("click", () => navigateTab(activeTab(), f.path, true));
      btn.addEventListener("auxclick", (e) => {
        if (e.button === 1) {
          e.preventDefault();
          openNewTab(h.alias, f.path);
        }
      });
    });
    container.querySelectorAll("[data-bm-edit]").forEach((btn) => {
      const idx = Number(btn.dataset.bmEdit);
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openDefaultFolderModal(h.alias, idx);
      });
    });
    container.querySelectorAll("[data-bm-del]").forEach((btn) => {
      const idx = Number(btn.dataset.bmDel);
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const next = folders.filter((_, i) => i !== idx);
        await saveDefaultFolders(h.alias, next, `'${folders[idx].label}'을(를) 기본 폴더에서 뺐습니다.`);
      });
    });
  }

  async function saveDefaultFolders(host, folders, toastMsg = null) {
    try {
      state.config = await invoke("set_default_folders", { host, folders });
      const target = state.hosts.find((x) => x.alias === host);
      if (target) target.default_folders = state.config.default_folders[host] || [];
      renderHosts();
      renderDefaultFolders();
      updateHeaderControls();
      if (toastMsg) showToast(toastMsg);
    } catch (e) {
      showToast(`기본 폴더 저장 실패: ${e}`, 4000);
    }
  }

  async function togglePinCurrentDir() {
    const tab = activeTab();
    const h = currentHostObj(tab);
    if (!tab || !h || !tab.cwd) return;
    const list = (h.default_folders || []).slice();
    const normCwd = normalizePath(tab.cwd);
    const idx = list.findIndex((f) => normalizePath(f.path) === normCwd);
    if (idx !== -1) {
      const removed = list.splice(idx, 1)[0];
      await saveDefaultFolders(h.alias, list, `'${removed.label}' 기본 폴더 해제됨`);
    } else {
      const label = basename(tab.cwd);
      list.push({ label, path: tab.cwd });
      await saveDefaultFolders(h.alias, list, `기본 폴더에 추가됨: ${label}`);
    }
  }

  function openDefaultFolderModal(hostAlias, editIdx = -1, prefillPath = "") {
    const h = state.hosts.find((x) => x.alias === hostAlias);
    if (!h) return showToast("먼저 SSH 기기를 선택해 주세요.");
    const list = (h.default_folders || []).slice();
    const existing = editIdx >= 0 ? list[editIdx] : null;
    const tab = activeTab();
    const initialPath = existing ? existing.path : (prefillPath || (tab && tab.host === hostAlias ? tab.cwd : ""));
    const initialLabel = existing ? existing.label : (initialPath ? basename(initialPath) : "");

    openModal({
      title: existing ? `기본 폴더 수정 — ${hostAlias}` : `기본 폴더 추가 — ${hostAlias}`,
      bodyHtml: `
        <div>
          <label for="mDefLabel">표시 이름</label>
          <input type="text" id="mDefLabel" value="${escapeHtml(initialLabel)}" placeholder="예) 공유 폴더" autocomplete="off" />
        </div>
        <div>
          <label for="mDefDir">원격 경로</label>
          <div class="modal-inline-row">
            <input type="text" id="mDefDir" value="${escapeHtml(initialPath)}" placeholder="예) ~/Documents/공유" spellcheck="false" />
            <button class="btn" id="mUseCur" type="button" style="flex-shrink:0;">현재 경로</button>
          </div>
        </div>
        <div class="modal-hint">기본 폴더는 기기마다 여러 개 추가할 수 있으며, 기기 선택 시 첫 번째 기본 폴더가 바로 열립니다.</div>
      `,
      footerButtons: [
        { label: "취소", cls: "ghost", onClick: closeModal },
        { label: existing ? "저장" : "추가", cls: "primary", onClick: submit },
      ],
      onOpen: () => {
        const lbl = el("mDefLabel");
        const dir = el("mDefDir");
        lbl.focus();
        lbl.select();
        el("mUseCur").addEventListener("click", () => {
          const cur = activeTab();
          if (cur && cur.cwd) {
            dir.value = cur.cwd;
            if (!lbl.value.trim()) lbl.value = basename(cur.cwd);
          }
          dir.focus();
        });
        [lbl, dir].forEach((inp) => inp.addEventListener("keydown", (e) => {
          if (e.key === "Enter") submit();
        }));
      },
    });

    async function submit() {
      const path = el("mDefDir").value.trim();
      if (!path) return showToast("경로를 입력해 주세요.");
      const label = el("mDefLabel").value.trim() || basename(path);
      closeModal();
      if (editIdx >= 0) {
        list[editIdx] = { label, path };
        await saveDefaultFolders(hostAlias, list, `'${label}' 수정됨`);
      } else {
        if (list.some((f) => normalizePath(f.path) === normalizePath(path))) {
          return showToast("이미 등록된 경로입니다.");
        }
        list.push({ label, path });
        await saveDefaultFolders(hostAlias, list, `기본 폴더 추가됨: ${label}`);
      }
    }
  }

  // ── Navigation (NO directory cache — always live!) ──
  async function selectHostInActiveTab(alias) {
    const tab = activeTab();
    if (!tab) return;
    tab.host = alias;
    tab.cwd = "";
    tab.entries = [];
    tab.selectedPaths.clear();
    tab.lastSelectedPath = null;
    tab.searchQuery = "";
    tab.searchOpen = false;
    tab.history = [];
    tab.historyIndex = -1;
    tab.errorTitle = null;
    tab.errorDesc = null;
    await persistPrefs({ last_host: alias });
    renderHosts();
    renderDefaultFolders();
    const h = state.hosts.find((x) => x.alias === alias);
    const startPath = (h && h.default_folders && h.default_folders[0]) ? h.default_folders[0].path : "~";
    await navigateTab(tab, startPath, true);
  }

  async function navigateTab(tab, path, pushHistory = true, silent = false) {
    if (!tab || !tab.host) return;
    const seq = ++tab.reqSeq;
    const isActive = tab.id === state.activeTabId;
    if (!silent) {
      tab.loading = true;
      tab.loadingText = `${tab.host} 불러오는 중…`;
      tab.errorTitle = null;
      tab.errorDesc = null;
      if (isActive) {
        setStatus("busy", `${tab.host} 연결 중…`);
        renderActiveTabView();
      }
      renderTabBar();
    }

    try {
      const res = await invoke("list_dir", { host: tab.host, path });
      if (seq !== tab.reqSeq) return; // stale response
      tab.cwd = res.cwd;
      tab.entries = res.entries;
      tab.errorTitle = null;
      tab.errorDesc = null;
      if (!silent) {
        tab.selectedPaths.clear();
        tab.lastSelectedPath = null;
      }

      if (pushHistory) {
        tab.history = tab.history.slice(0, tab.historyIndex + 1);
        const last = tab.history[tab.history.length - 1];
        if (!last || last !== res.cwd) {
          tab.history.push(res.cwd);
          tab.historyIndex = tab.history.length - 1;
        }
      }
      if (tab.id === state.activeTabId) {
        setStatus("online", `${tab.host} 연결됨`);
      }
    } catch (e) {
      if (seq !== tab.reqSeq) return;
      if (!silent) {
        tab.errorTitle = `${tab.host}에 연결할 수 없습니다`;
        tab.errorDesc = String(e);
        if (tab.id === state.activeTabId) setStatus("error", `${tab.host} 연결 실패`);
      }
    } finally {
      if (seq === tab.reqSeq) {
        tab.loading = false;
        renderTabBar();
        if (tab.id === state.activeTabId) renderActiveTabView();
      }
    }
  }

  function updateHeaderControls() {
    const tab = activeTab();
    const h = currentHostObj(tab);
    const hasHost = !!(tab && h);

    el("navHomeDir").disabled = !hasHost;
    el("navRootDir").disabled = !hasHost;
    el("btnNewMenu").disabled = !hasHost;
    el("btnSearch").disabled = !hasHost;
    el("btnRefresh").disabled = !hasHost;
    el("btnEditPath").disabled = !hasHost;
    el("btnPinDefault").disabled = !hasHost || !tab.cwd;

    const isPinned = !!(h && tab.cwd && (h.default_folders || []).some((f) => normalizePath(f.path) === normalizePath(tab.cwd)));
    el("btnPinDefault").classList.toggle("pinned", isPinned);
    el("btnPinDefault").title = isPinned
      ? "기본 폴더에 등록됨 (클릭하여 해제)"
      : "현재 폴더를 기본 폴더에 추가";

    el("navRootDir").classList.toggle("active", hasHost && tab.cwd === "/");
    el("btnBack").disabled = !tab || tab.historyIndex <= 0;
    el("btnForward").disabled = !tab || tab.historyIndex >= tab.history.length - 1;
    el("menuHiddenLabel").textContent = state.config.show_hidden ? "숨김 파일 숨기기" : "숨김 파일 표시";

    el("searchbar").classList.toggle("hidden", !(tab && tab.searchOpen));
    el("btnSearch").classList.toggle("active", !!(tab && tab.searchOpen));
    if (tab && el("searchInput").value !== tab.searchQuery) {
      el("searchInput").value = tab.searchQuery;
    }
  }

  function renderActiveTabView() {
    const tab = activeTab();
    renderHosts();
    renderDefaultFolders();
    updateHeaderControls();
    renderBreadcrumbs(tab);

    el("loadingOverlay").classList.toggle("hidden", !(tab && tab.loading));
    if (tab && tab.loading) el("loadingText").textContent = tab.loadingText;

    if (!tab || !tab.host) {
      setStatus("", "기기를 선택하세요");
      el("welcomeState").classList.remove("hidden");
      el("errorState").classList.add("hidden");
      el("emptyDirState").classList.add("hidden");
      el("fileGrid").classList.add("hidden");
      el("fileListWrap").classList.add("hidden");
      el("statusLeft").textContent = "준비됨";
      el("statusRight").textContent = "";
      return;
    }

    if (tab.errorTitle) {
      el("welcomeState").classList.add("hidden");
      el("emptyDirState").classList.add("hidden");
      el("fileGrid").classList.add("hidden");
      el("fileListWrap").classList.add("hidden");
      el("errorTitle").textContent = tab.errorTitle;
      el("errorDesc").textContent = tab.errorDesc || "";
      el("errorState").classList.remove("hidden");
      el("statusLeft").textContent = "오류";
      el("statusRight").textContent = "";
      return;
    }

    el("welcomeState").classList.add("hidden");
    el("errorState").classList.add("hidden");
    renderEntries(tab);
  }

  function renderBreadcrumbs(tab) {
    const bc = el("breadcrumbs");
    if (!tab || !tab.host) {
      bc.innerHTML = `<span class="crumb-placeholder">왼쪽 아래 SSH 기기에서 선택하세요</span>`;
      return;
    }
    const cwd = tab.cwd || "/";
    const parts = [`<button class="crumb-btn" data-path="/">${escapeHtml(tab.host)}</button>`];
    if (cwd !== "/") {
      const segs = cwd.split("/").filter(Boolean);
      let acc = "";
      segs.forEach((seg, idx) => {
        acc += `/${seg}`;
        const cur = idx === segs.length - 1;
        parts.push(`<span class="crumb-sep">›</span>`);
        parts.push(`<button class="crumb-btn${cur ? " current" : ""}" data-path="${escapeHtml(acc)}">${escapeHtml(seg)}</button>`);
      });
    } else {
      parts.push(`<span class="crumb-sep">›</span><button class="crumb-btn current" data-path="/">/</button>`);
    }
    bc.innerHTML = parts.join("");
    bc.querySelectorAll(".crumb-btn").forEach((btn) => {
      btn.addEventListener("click", () => navigateTab(activeTab(), btn.dataset.path, true));
    });
    bc.scrollLeft = bc.scrollWidth;
  }

  function getFilteredSortedEntries(tab) {
    const q = (tab.searchQuery || "").trim().toLowerCase();
    let list = entriesWithBuffer(tab).filter((entry) => {
      if (!state.config.show_hidden && entry.name.startsWith(".")) return false;
      if (q && !entry.name.toLowerCase().includes(q)) return false;
      return true;
    });
    const dirFactor = state.config.sort_asc ? 1 : -1;
    list.sort((a, b) => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
      if (state.config.sort_by === "size") return (a.size - b.size) * dirFactor || a.name.localeCompare(b.name, "ko");
      if (state.config.sort_by === "date") return a.modified.localeCompare(b.modified) * dirFactor || a.name.localeCompare(b.name, "ko");
      return a.name.localeCompare(b.name, "ko", { numeric: true }) * dirFactor;
    });
    return list;
  }

  function renderEntries(tab) {
    const list = getFilteredSortedEntries(tab);
    const grid = el("fileGrid");
    const listWrap = el("fileListWrap");
    const emptyDir = el("emptyDirState");

    updateViewToggleIcon();
    updateSortIndicators();

    if (list.length === 0) {
      grid.classList.add("hidden");
      listWrap.classList.add("hidden");
      if (!tab.loading) emptyDir.classList.remove("hidden");
      else emptyDir.classList.add("hidden");
      el("statusLeft").textContent = tab.searchQuery ? "검색 결과 없음" : "항목 0개";
      el("statusRight").textContent = `${tab.host}:${tab.cwd}`;
      return;
    }

    emptyDir.classList.add("hidden");

    if (state.config.view_mode === "grid") {
      listWrap.classList.add("hidden");
      grid.classList.remove("hidden");
      grid.innerHTML = list.map((e) => `
        <div class="grid-item${tab.selectedPaths.has(e.path) ? " selected" : ""}${e.pendingUpload ? " pending-upload" : ""}${isEntryCut(tab, e.path) ? " cut-item" : ""}" data-path="${escapeHtml(e.path)}" data-name="${escapeHtml(e.name)}" data-is-dir="${e.is_dir ? "true" : "false"}" title="${escapeHtml(e.name)}${e.pendingUpload ? " (업로드 중…)" : ""}">
          <div class="entry-icon">
            ${fileIconSvg(e)}
            ${e.is_symlink ? `<span class="symlink-badge">↗</span>` : ""}
            ${e.pendingUpload ? `<span class="pending-badge" title="업로드 중">↑</span>` : ""}
          </div>
          <div class="entry-name">${escapeHtml(e.name)}</div>
        </div>
      `).join("");
      bindEntryEvents(grid.querySelectorAll(".grid-item"), list);
    } else {
      grid.classList.add("hidden");
      listWrap.classList.remove("hidden");
      const tbody = el("fileListBody");
      tbody.innerHTML = list.map((e) => `
        <tr class="list-row${tab.selectedPaths.has(e.path) ? " selected" : ""}${e.pendingUpload ? " pending-upload" : ""}${isEntryCut(tab, e.path) ? " cut-item" : ""}" data-path="${escapeHtml(e.path)}" data-name="${escapeHtml(e.name)}" data-is-dir="${e.is_dir ? "true" : "false"}">
          <td class="col-name">
            <div class="list-name-cell">
              <div class="entry-icon">
                ${fileIconSvg(e)}
                ${e.is_symlink ? `<span class="symlink-badge">↗</span>` : ""}
                ${e.pendingUpload ? `<span class="pending-badge" title="업로드 중">↑</span>` : ""}
              </div>
              <span class="name-text" title="${escapeHtml(e.name)}">${escapeHtml(e.name)}${e.symlink_target ? ` → ${escapeHtml(e.symlink_target)}` : ""}</span>
              ${e.pendingUpload ? `<span class="uploading-chip">업로드 중</span>` : ""}
            </div>
          </td>
          <td class="col-size">${e.is_dir ? "폴더" : formatSize(e.size)}</td>
          <td class="col-date">${escapeHtml(e.modified)}</td>
          <td class="col-perm">${escapeHtml(e.permissions)}</td>
        </tr>
      `).join("");
      bindEntryEvents(tbody.querySelectorAll(".list-row"), list);
    }

    updateStatusBarSelection(tab, list);
  }

  function isEntryCut(tab, path) {
    return !!(
      state.clipboard &&
      state.clipboard.mode === "cut" &&
      state.clipboard.host === tab.host &&
      state.clipboard.items.some((x) => x.path === path)
    );
  }

  function getSelectedEntries(tab = activeTab(), displayedList = null) {
    if (!tab) return [];
    const list = displayedList || getFilteredSortedEntries(tab);
    return list.filter((x) => tab.selectedPaths.has(x.path));
  }

  function updateStatusBarSelection(tab, displayedList = null) {
    const list = displayedList || getFilteredSortedEntries(tab);
    const selected = list.filter((x) => tab.selectedPaths.has(x.path));
    if (selected.length === 1) {
      const sel = selected[0];
      el("statusLeft").textContent = `선택됨: ${sel.name}${sel.is_dir ? " (폴더)" : ` (${formatSize(sel.size)})`}${sel.pendingUpload ? " · 업로드 중" : ""}`;
    } else if (selected.length > 1) {
      const totalBytes = selected.reduce((sum, x) => sum + (x.is_dir ? 0 : (x.size || 0)), 0);
      const sizeNote = totalBytes > 0 ? ` (${formatSize(totalBytes)})` : "";
      el("statusLeft").textContent = `${selected.length}개 항목 선택됨${sizeNote}`;
    } else {
      el("statusLeft").textContent = `항목 ${list.length}개`;
    }
    el("statusRight").textContent = `${tab.host}:${tab.cwd}`;
  }

  function syncSelectionClasses(tab) {
    document.querySelectorAll("[data-path].grid-item, [data-path].list-row").forEach((n) => {
      n.classList.toggle("selected", tab.selectedPaths.has(n.dataset.path));
      n.classList.toggle("cut-item", isEntryCut(tab, n.dataset.path));
    });
  }

  function bindEntryEvents(nodes, displayedList) {
    nodes.forEach((node) => {
      const findEntry = () => displayedList.find((x) => x.path === node.dataset.path);

      node.addEventListener("click", (ev) => {
        ev.stopPropagation();
        handleEntryClick(node.dataset.path, ev, displayedList);
      });
      node.addEventListener("dblclick", (ev) => {
        ev.stopPropagation();
        const entry = findEntry();
        if (entry) openEntry(entry);
      });
      node.addEventListener("auxclick", (ev) => {
        if (ev.button === 1) {
          ev.preventDefault();
          const entry = findEntry();
          const tab = activeTab();
          if (entry && entry.is_dir && tab && !entry.pendingUpload) {
            openNewTab(tab.host, entry.path);
          }
        }
      });
      node.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const tab = activeTab();
        if (tab && !tab.selectedPaths.has(node.dataset.path)) {
          selectSingle(node.dataset.path, displayedList);
        }
        const entry = findEntry();
        if (entry) openEntryContextMenu(ev.clientX, ev.clientY, entry);
      });

      // In-app drag-and-drop (supports dragging multiple selected items!) + outbound OS drag
      let startX = 0, startY = 0, tracking = false;
      node.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0) return;
        startX = ev.clientX;
        startY = ev.clientY;
        tracking = true;
      });
      node.addEventListener("pointermove", (ev) => {
        if (!tracking || state.internalDrag || state.lasso) return;
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 7) return;
        tracking = false;
        const entry = findEntry();
        const tab = activeTab();
        if (!entry || !tab || !tab.host) return;
        if (!tab.selectedPaths.has(entry.path)) {
          selectSingle(entry.path, displayedList);
        }
        const dragItems = getSelectedEntries(tab, displayedList).filter((x) => !x.pendingUpload);
        if (dragItems.length > 0) {
          startInternalDrag(tab.host, tab.cwd, dragItems, ev.clientX, ev.clientY);
        } else if (entry.pendingUpload && entry.localPath) {
          beginOutboundDrag(entry);
        }
      });
      const stopTrack = () => { tracking = false; };
      node.addEventListener("pointerup", stopTrack);
      node.addEventListener("pointercancel", stopTrack);
    });
  }

  function selectSingle(path, displayedList = null) {
    const tab = activeTab();
    if (!tab) return;
    tab.selectedPaths.clear();
    if (path) {
      tab.selectedPaths.add(path);
      tab.lastSelectedPath = path;
    } else {
      tab.lastSelectedPath = null;
    }
    syncSelectionClasses(tab);
    updateStatusBarSelection(tab, displayedList);
  }

  function handleEntryClick(path, ev, displayedList) {
    const tab = activeTab();
    if (!tab) return;
    const ctrl = ev.ctrlKey || ev.metaKey;
    if (ev.shiftKey && tab.lastSelectedPath) {
      const idxA = displayedList.findIndex((x) => x.path === tab.lastSelectedPath);
      const idxB = displayedList.findIndex((x) => x.path === path);
      if (idxA !== -1 && idxB !== -1) {
        const [lo, hi] = idxA < idxB ? [idxA, idxB] : [idxB, idxA];
        if (!ctrl) tab.selectedPaths.clear();
        for (let i = lo; i <= hi; i++) tab.selectedPaths.add(displayedList[i].path);
        syncSelectionClasses(tab);
        updateStatusBarSelection(tab, displayedList);
        return;
      }
    }
    if (ctrl) {
      if (tab.selectedPaths.has(path)) tab.selectedPaths.delete(path);
      else tab.selectedPaths.add(path);
      tab.lastSelectedPath = path;
      syncSelectionClasses(tab);
      updateStatusBarSelection(tab, displayedList);
      return;
    }
    selectSingle(path, displayedList);
  }

  function selectAllEntries() {
    const tab = activeTab();
    if (!tab || !tab.host) return;
    const list = getFilteredSortedEntries(tab);
    tab.selectedPaths = new Set(list.map((x) => x.path));
    if (list.length > 0) tab.lastSelectedPath = list[list.length - 1].path;
    syncSelectionClasses(tab);
    updateStatusBarSelection(tab, list);
  }

  function selectEntry(path, displayedList = null) {
    selectSingle(path, displayedList);
  }

  function clearInternalDropHighlight() {
    if (state.internalDrag && state.internalDrag.dropEl) {
      state.internalDrag.dropEl.classList.remove("drop-target");
      state.internalDrag.dropEl = null;
    }
  }

  function endInternalDrag() {
    if (!state.internalDrag) return;
    clearInternalDropHighlight();
    if (state.internalDrag.ghostEl) {
      state.internalDrag.ghostEl.remove();
    }
    state.internalDrag = null;
  }

  function resolveInternalDropTarget(x, y) {
    const elem = document.elementFromPoint(x, y);
    if (!elem) return null;
    const drag = state.internalDrag;
    if (!drag) return null;

    // 1. Subfolder in current view
    const item = elem.closest(".grid-item[data-is-dir='true'], .list-row[data-is-dir='true']");
    if (item && !drag.entries.some((e) => e.path === item.dataset.path)) {
      const tab = activeTab();
      if (tab && tab.host) {
        return { el: item, host: tab.host, dir: item.dataset.path, label: item.dataset.name };
      }
    }
    // 2. Breadcrumb segment
    const crumb = elem.closest(".crumb-btn[data-path]");
    if (crumb) {
      const tab = activeTab();
      if (tab && tab.host && normalizePath(crumb.dataset.path) !== normalizePath(drag.dir)) {
        return { el: crumb, host: tab.host, dir: crumb.dataset.path, label: basename(crumb.dataset.path) };
      }
    }
    // 3. Saved default folder bookmark
    const bm = elem.closest(".bookmark-row");
    if (bm) {
      const btn = bm.querySelector("[data-bm-idx]");
      const h = currentHostObj();
      if (btn && h) {
        const f = (h.default_folders || [])[Number(btn.dataset.bmIdx)];
        if (f && !(h.alias === drag.host && normalizePath(f.path) === normalizePath(drag.dir))) {
          return { el: bm, host: h.alias, dir: f.path, label: f.label };
        }
      }
    }
    // 4. Another tab in the tab bar
    const tabEl = elem.closest(".tab-item[data-tab-id]");
    if (tabEl) {
      const targetTab = state.tabs.find((t) => t.id === Number(tabEl.dataset.tabId));
      if (targetTab && targetTab.host && targetTab.cwd && !(targetTab.host === drag.host && normalizePath(targetTab.cwd) === normalizePath(drag.dir))) {
        return { el: tabEl, host: targetTab.host, dir: targetTab.cwd, label: `${targetTab.host}:${basename(targetTab.cwd)}` };
      }
    }
    return null;
  }

  function startInternalDrag(host, dir, entries, x, y) {
    endInternalDrag();
    const ghost = document.createElement("div");
    ghost.className = "drag-ghost";
    if (entries.length === 1) {
      const e = entries[0];
      ghost.textContent = `${e.is_dir ? "📁" : "📄"} ${e.name}`;
    } else {
      ghost.textContent = `📦 ${entries.length}개 항목`;
    }
    ghost.style.left = `${x}px`;
    ghost.style.top = `${y}px`;
    document.body.appendChild(ghost);
    state.internalDrag = {
      host,
      dir,
      entry: entries[0],
      entries,
      ghostEl: ghost,
      dropEl: null,
      outboundStarted: false,
    };
  }

  async function executeInternalDrop(drag, target) {
    const items = drag.entries || [drag.entry];
    if (drag.host === target.host) {
      const srcTab = activeTab();
      if (srcTab) {
        srcTab.loading = true;
        srcTab.loadingText = items.length === 1 ? `'${items[0].name}' 이동 중…` : `${items.length}개 항목 이동 중…`;
        renderActiveTabView();
      }
      let okCount = 0;
      const errs = [];
      try {
        for (const it of items) {
          try {
            await invoke("move_entry", { host: drag.host, srcDir: drag.dir, name: it.name, destDir: target.dir });
            okCount++;
          } catch (e) {
            errs.push(`${it.name}: ${e}`);
          }
        }
        if (okCount > 0 && errs.length === 0) {
          showToast(okCount === 1 ? `'${items[0].name}' → '${target.label}'(으)로 이동했습니다.` : `${okCount}개 항목을 '${target.label}'(으)로 이동했습니다.`);
        } else if (errs.length > 0) {
          showToast(`이동 오류 (${errs.length}건): ${errs[0]}`, 4500);
        }
        state.tabs.forEach((t) => {
          if (t.host === drag.host && (normalizePath(t.cwd) === normalizePath(drag.dir) || normalizePath(t.cwd) === normalizePath(target.dir))) {
            navigateTab(t, t.cwd, false, true);
          }
        });
      } finally {
        if (srcTab) {
          srcTab.loading = false;
          renderActiveTabView();
        }
      }
    } else {
      for (const it of items) {
        const jobId = `d-${nextTransferId++}`;
        const job = {
          id: jobId,
          jobId,
          kind: "drag",
          host: drag.host,
          dir: drag.dir,
          name: it.name,
          isDir: it.is_dir,
          size: it.size || 0,
          status: "staging",
          error: null,
          cancelledByUser: false,
        };
        state.transfers.push(job);
        renderUploadStatus();
        try {
          const localPath = await invoke("stage_for_drag", {
            host: drag.host,
            remoteDir: drag.dir,
            name: it.name,
            isDir: it.is_dir,
            jobId,
          });
          if (job.cancelledByUser) continue;
          job.status = "done";
          renderUploadStatus();
          uploadLocalPaths([localPath], target.host, target.dir);
        } catch (e) {
          job.status = job.cancelledByUser ? "cancelled" : "error";
          job.error = job.cancelledByUser ? null : String(e);
          renderUploadStatus();
          if (!job.cancelledByUser) showToast(`복사 실패 (${it.name}): ${e}`, 4200);
        }
      }
    }
  }

  async function beginOutboundDrag(entry) {
    const tab = activeTab();
    if (!tab || !tab.host) return;

    // 1. If it's a pending buffered upload, we already have its local path!
    if (entry.pendingUpload && entry.localPath) {
      try {
        await invoke("start_native_drag", { localPath: entry.localPath });
      } catch (e) {
        showToast(`드래그 실패: ${e}`, 3500);
      }
      return;
    }

    // 2. Check if this specific item was just staged for retry drag (2 min window)
    const key = `${tab.host}:${entry.path}`;
    const existing = state.stagedDrags.get(key);
    if (existing && Date.now() - existing.ts < 120_000) {
      try {
        await invoke("start_native_drag", { localPath: existing.localPath });
        return;
      } catch {
        state.stagedDrags.delete(key);
      }
    }

    // 3. Stage the remote file/folder into temp drag folder, then start native drag if still pressed
    const jobId = `d-${nextTransferId++}`;
    const job = {
      id: jobId,
      jobId,
      kind: "drag",
      host: tab.host,
      dir: tab.cwd,
      name: entry.name,
      isDir: entry.is_dir,
      size: entry.size || 0,
      status: "staging",
      error: null,
      cancelledByUser: false,
    };
    state.transfers.push(job);
    renderUploadStatus();
    try {
      const localPath = await invoke("stage_for_drag", {
        host: job.host,
        remoteDir: job.dir,
        name: job.name,
        isDir: job.isDir,
        jobId,
      });
      if (job.cancelledByUser) return;
      job.status = "done";
      state.stagedDrags.set(key, { localPath, ts: Date.now() });
      renderUploadStatus();
      if (state.pointerDown) {
        await invoke("start_native_drag", { localPath });
      } else {
        showToast(`'${entry.name}' 준비 완료! 한 번 더 끌어다 놓으면 바로 복사됩니다.`, 3600);
      }
    } catch (e) {
      if (job.cancelledByUser || String(e).includes("취소되었습니다")) {
        job.status = "cancelled";
        job.error = null;
      } else {
        job.status = "error";
        job.error = String(e);
        showToast(`파일 드래그 준비 실패: ${e}`, 4200);
      }
      renderUploadStatus();
    }
  }

  function updateViewToggleIcon() {
    const svg = el("viewToggleIcon");
    if (state.config.view_mode === "grid") {
      svg.innerHTML = `<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><circle cx="4" cy="6" r="1" fill="currentColor"/><circle cx="4" cy="12" r="1" fill="currentColor"/><circle cx="4" cy="18" r="1" fill="currentColor"/>`;
    } else {
      svg.innerHTML = `<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>`;
    }
  }

  function updateSortIndicators() {
    const arrow = state.config.sort_asc ? "↑" : "↓";
    el("sortIndName").textContent = state.config.sort_by === "name" ? arrow : "";
    el("sortIndSize").textContent = state.config.sort_by === "size" ? arrow : "";
    el("sortIndDate").textContent = state.config.sort_by === "date" ? arrow : "";
  }

  // ── Path Editing ──
  function enterPathEdit() {
    const tab = activeTab();
    if (!tab || !tab.host) return;
    el("breadcrumbs").classList.add("hidden");
    const inp = el("pathInput");
    inp.value = tab.cwd || "~";
    inp.classList.remove("hidden");
    inp.focus();
    inp.select();
  }

  function exitPathEdit() {
    el("pathInput").classList.add("hidden");
    el("breadcrumbs").classList.remove("hidden");
  }

  // ── Popovers & Context Menu ──
  function closePopovers() {
    el("newMenu").classList.add("hidden");
    el("mainMenu").classList.add("hidden");
    el("contextMenu").classList.add("hidden");
    el("transferPopover").classList.add("hidden");
  }

  function positionContextMenu(x, y) {
    const menu = el("contextMenu");
    menu.classList.remove("hidden");
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
  }

  function copySelection() {
    const tab = activeTab();
    if (!tab || !tab.host) return;
    const items = getSelectedEntries(tab).filter((e) => !e.pendingUpload);
    if (items.length === 0) return;
    state.clipboard = {
      mode: "copy",
      host: tab.host,
      dir: tab.cwd,
      items: items.map((e) => ({ name: e.name, path: e.path, is_dir: e.is_dir, size: e.size || 0 })),
    };
    syncSelectionClasses(tab);
    showToast(items.length === 1 ? `'${items[0].name}' 복사됨` : `${items.length}개 항목 복사됨`);
  }

  function cutSelection() {
    const tab = activeTab();
    if (!tab || !tab.host) return;
    const items = getSelectedEntries(tab).filter((e) => !e.pendingUpload);
    if (items.length === 0) return;
    state.clipboard = {
      mode: "cut",
      host: tab.host,
      dir: tab.cwd,
      items: items.map((e) => ({ name: e.name, path: e.path, is_dir: e.is_dir, size: e.size || 0 })),
    };
    syncSelectionClasses(tab);
    showToast(items.length === 1 ? `'${items[0].name}' 잘라냄` : `${items.length}개 항목 잘라냄`);
  }

  function uniqueCopyName(name, isDir, usedNames) {
    if (!usedNames.has(name)) return name;
    let base = name;
    let ext = "";
    if (!isDir) {
      const dot = name.lastIndexOf(".");
      if (dot > 0) {
        base = name.slice(0, dot);
        ext = name.slice(dot);
      }
    }
    let candidate = `${base} (복사본)${ext}`;
    let n = 2;
    while (usedNames.has(candidate)) {
      candidate = `${base} (복사본 ${n})${ext}`;
      n++;
    }
    return candidate;
  }

  async function pasteClipboard() {
    const clip = state.clipboard;
    const tab = activeTab();
    if (!clip || !clip.items || clip.items.length === 0) return;
    if (!tab || !tab.host || !tab.cwd) {
      showToast("먼저 붙여넣을 SSH 기기와 폴더를 열어 주세요.");
      return;
    }

    const destHost = tab.host;
    const destDir = tab.cwd;
    const items = clip.items.slice();
    const isMove = clip.mode === "cut";

    if (clip.host === destHost) {
      if (isMove && normalizePath(clip.dir) === normalizePath(destDir)) {
        state.clipboard = null;
        syncSelectionClasses(tab);
        showToast("같은 폴더입니다. 잘라내기를 취소했습니다.");
        return;
      }

      tab.loading = true;
      tab.loadingText = `${items.length}개 항목 ${isMove ? "이동" : "복사"} 중…`;
      renderActiveTabView();

      let ok = 0;
      const errs = [];
      const failedItems = [];
      try {
        let usedNames = null;
        if (!isMove) {
          try {
            const listing = await invoke("list_dir", { host: destHost, path: destDir });
            usedNames = new Set((listing.entries || []).map((e) => e.name));
          } catch {
            usedNames = new Set(tab.entries.map((e) => e.name));
          }
        }
        for (const it of items) {
          try {
            if (isMove) {
              await invoke("move_entry", { host: destHost, srcDir: clip.dir, name: it.name, destDir });
            } else {
              const destName = uniqueCopyName(it.name, it.is_dir, usedNames);
              usedNames.add(destName);
              await invoke("copy_entry", { host: destHost, srcDir: clip.dir, name: it.name, destDir, destName });
            }
            ok++;
          } catch (e) {
            errs.push(`${it.name}: ${e}`);
            failedItems.push(it);
          }
        }
        if (isMove) {
          state.clipboard = failedItems.length > 0 ? { ...clip, items: failedItems } : null;
        }
        if (errs.length === 0) {
          showToast(items.length === 1 ? `'${items[0].name}' ${isMove ? "이동" : "복사"} 완료` : `${ok}개 항목 ${isMove ? "이동" : "복사"} 완료`);
        } else {
          showToast(`${ok}개 완료, ${errs.length}개 실패: ${errs[0]}`, 4500);
        }
        state.tabs.forEach((t) => {
          if (t.host === destHost && (normalizePath(t.cwd) === normalizePath(destDir) || normalizePath(t.cwd) === normalizePath(clip.dir))) {
            navigateTab(t, t.cwd, false, true);
          }
        });
      } finally {
        tab.loading = false;
        renderActiveTabView();
      }
      return;
    }

    // Cross-host copy/cut via local staging buffer + optimistic upload
    if (isMove) state.clipboard = null;
    syncSelectionClasses(tab);
    let movedCount = 0;
    for (const it of items) {
      const jobId = `d-${nextTransferId++}`;
      const job = {
        id: jobId,
        jobId,
        kind: "drag",
        host: clip.host,
        dir: clip.dir,
        name: it.name,
        isDir: it.is_dir,
        size: it.size || 0,
        status: "staging",
        error: null,
        cancelledByUser: false,
      };
      state.transfers.push(job);
      renderUploadStatus();
      try {
        const localPath = await invoke("stage_for_drag", {
          host: clip.host,
          remoteDir: clip.dir,
          name: it.name,
          isDir: it.is_dir,
          jobId,
        });
        if (job.cancelledByUser) continue;
        job.status = "done";
        renderUploadStatus();
        const upRes = await uploadLocalPaths([localPath], destHost, destDir);
        if (isMove && upRes && upRes.ok > 0 && upRes.failed === 0) {
          try {
            await invoke("delete_entry", {
              host: clip.host,
              dir: clip.dir,
              name: it.name,
              isDir: it.is_dir,
              recursive: it.is_dir,
            });
            movedCount++;
          } catch (delErr) {
            showToast(`원본 삭제 실패 (${it.name}): ${delErr}`, 4500);
          }
        }
      } catch (e) {
        if (job.cancelledByUser || String(e).includes("취소되었습니다")) {
          job.status = "cancelled";
          job.error = null;
        } else {
          job.status = "error";
          job.error = String(e);
          showToast(`붙여넣기 실패 (${it.name}): ${e}`, 4200);
        }
        renderUploadStatus();
      }
    }
    if (isMove && movedCount > 0) {
      state.tabs.forEach((t) => {
        if (t.host === clip.host && normalizePath(t.cwd) === normalizePath(clip.dir)) {
          navigateTab(t, t.cwd, false, true);
        }
      });
    }
  }

  function openEntryContextMenu(x, y, entry) {
    const tab = activeTab();
    const menu = el("contextMenu");
    const selected = getSelectedEntries(tab);
    const realSelected = selected.filter((e) => !e.pendingUpload);

    if (selected.length > 1) {
      menu.innerHTML = `
        ${realSelected.length > 0 ? `
          <button class="popover-item" data-ctx="copy-multi"><span>복사 (${realSelected.length}개)</span><span class="shortcut">Ctrl+C</span></button>
          <button class="popover-item" data-ctx="cut-multi"><span>잘라내기 (${realSelected.length}개)</span><span class="shortcut">Ctrl+X</span></button>
          <div class="popover-sep"></div>
          <button class="popover-item" data-ctx="download-multi"><span>다운로드… (${realSelected.length}개)</span></button>
        ` : ""}
        <button class="popover-item" data-ctx="copy-paths"><span>경로 복사 (${selected.length}개)</span></button>
        ${realSelected.length > 0 ? `
          <div class="popover-sep"></div>
          <button class="popover-item danger" data-ctx="delete-multi"><span>삭제… (${realSelected.length}개)</span><span class="shortcut">Delete</span></button>
        ` : ""}
      `;
      menu.querySelectorAll("[data-ctx]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          closePopovers();
          const act = btn.dataset.ctx;
          if (act === "copy-multi") copySelection();
          else if (act === "cut-multi") cutSelection();
          else if (act === "download-multi") await downloadEntries(realSelected);
          else if (act === "copy-paths") {
            await copyText(selected.map((e) => `${tab.host}:${e.path}`).join("\n"));
            showToast(`${selected.length}개 경로를 클립보드에 복사했습니다.`);
          } else if (act === "delete-multi") openDeleteSelectionModal(realSelected);
        });
      });
      positionContextMenu(x, y);
      return;
    }

    menu.innerHTML = `
      <button class="popover-item" data-ctx="open"><span>${entry.is_dir ? "열기" : "열기 / 미리보기"}</span></button>
      ${entry.is_dir && !entry.pendingUpload ? `<button class="popover-item" data-ctx="open-tab"><span>새 탭에서 열기</span></button>` : ""}
      ${!entry.pendingUpload ? `<button class="popover-item" data-ctx="open-gvfs"><span>GNOME 파일(sftp://)로 열기</span></button>` : ""}
      ${!entry.pendingUpload ? `<button class="popover-item" data-ctx="download"><span>다운로드…</span></button>` : ""}
      ${entry.is_dir && !entry.pendingUpload ? `<button class="popover-item" data-ctx="add-default"><span>기본 폴더에 추가…</span></button>` : ""}
      ${!entry.pendingUpload ? `
        <div class="popover-sep"></div>
        <button class="popover-item" data-ctx="copy"><span>복사</span><span class="shortcut">Ctrl+C</span></button>
        <button class="popover-item" data-ctx="cut"><span>잘라내기</span><span class="shortcut">Ctrl+X</span></button>
        <button class="popover-item" data-ctx="rename"><span>이름 변경…</span><span class="shortcut">F2</span></button>
      ` : ""}
      <button class="popover-item" data-ctx="copy-path"><span>경로 복사</span></button>
      ${!entry.pendingUpload ? `
        <div class="popover-sep"></div>
        <button class="popover-item danger" data-ctx="delete"><span>삭제…</span><span class="shortcut">Delete</span></button>
      ` : ""}
    `;
    menu.querySelectorAll("[data-ctx]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        closePopovers();
        const act = btn.dataset.ctx;
        if (act === "open") await openEntry(entry);
        else if (act === "open-tab") openNewTab(tab.host, entry.path);
        else if (act === "open-gvfs") await openInFileManager(entry.is_dir ? entry.path : tab.cwd);
        else if (act === "download") await downloadEntry(entry);
        else if (act === "add-default") openDefaultFolderModal(tab.host, -1, entry.path);
        else if (act === "copy") copySelection();
        else if (act === "cut") cutSelection();
        else if (act === "rename") openRenameModal(entry);
        else if (act === "copy-path") {
          await copyText(`${tab.host}:${entry.path}`);
          showToast("경로를 클립보드에 복사했습니다.");
        } else if (act === "delete") openDeleteModal(entry);
      });
    });
    positionContextMenu(x, y);
  }

  function openEmptyContextMenu(x, y) {
    const tab = activeTab();
    if (!tab || !tab.host) return;
    const menu = el("contextMenu");
    const clip = state.clipboard && state.clipboard.items && state.clipboard.items.length > 0 ? state.clipboard : null;
    menu.innerHTML = `
      ${clip ? `
        <button class="popover-item" data-ctx="paste"><span>붙여넣기 (${clip.items.length}개 · ${clip.mode === "cut" ? "이동" : "복사"})</span><span class="shortcut">Ctrl+V</span></button>
        <div class="popover-sep"></div>
      ` : ""}
      <button class="popover-item" data-ctx="new-folder"><span>새 폴더…</span><span class="shortcut">Ctrl+Shift+N</span></button>
      <button class="popover-item" data-ctx="new-file"><span>새 파일…</span><span class="shortcut">Ctrl+N</span></button>
      <div class="popover-sep"></div>
      <button class="popover-item" data-ctx="upload-files"><span>파일 업로드…</span></button>
      <button class="popover-item" data-ctx="upload-folder"><span>폴더 업로드…</span></button>
      <div class="popover-sep"></div>
      <button class="popover-item" data-ctx="add-default"><span>이 폴더를 기본 폴더에 추가</span></button>
      <button class="popover-item" data-ctx="open-gvfs"><span>GNOME 파일(sftp://)로 열기</span></button>
      <button class="popover-item" data-ctx="open-terminal"><span>여기서 터미널 열기</span></button>
      <button class="popover-item" data-ctx="refresh"><span>새로고침</span><span class="shortcut">F5</span></button>
    `;
    menu.querySelectorAll("[data-ctx]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        closePopovers();
        const act = btn.dataset.ctx;
        if (act === "paste") await pasteClipboard();
        else if (act === "new-folder") openNewFolderModal();
        else if (act === "new-file") openNewFileModal();
        else if (act === "upload-files") triggerUploadDialog(false);
        else if (act === "upload-folder") triggerUploadDialog(true);
        else if (act === "add-default") togglePinCurrentDir();
        else if (act === "open-gvfs") openInFileManager(tab.cwd);
        else if (act === "open-terminal") openTerminalHere();
        else if (act === "refresh") navigateTab(activeTab(), tab.cwd, false);
      });
    });
    positionContextMenu(x, y);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
  }

  // ── Modals ──
  function openModal({ title, bodyHtml, footerButtons, wide = false, onOpen }) {
    const modal = el("modal");
    modal.classList.toggle("wide", wide);
    el("modalTitle").textContent = title;
    el("modalBody").innerHTML = bodyHtml;
    const footer = el("modalFooter");
    footer.innerHTML = "";
    footerButtons.forEach((b) => {
      const btn = document.createElement("button");
      btn.className = `btn ${b.cls || ""}`.trim();
      btn.textContent = b.label;
      btn.addEventListener("click", () => b.onClick());
      footer.appendChild(btn);
    });
    el("modalBackdrop").classList.remove("hidden");
    state.modalCleanup = onOpen ? onOpen(modal) : null;
  }

  function closeModal() {
    el("modalBackdrop").classList.add("hidden");
    if (typeof state.modalCleanup === "function") {
      state.modalCleanup();
      state.modalCleanup = null;
    }
  }

  function openShortcutsModal() {
    openModal({
      title: "키보드 단축키",
      bodyHtml: `
        <div class="shortcut-grid">
          <div class="shortcut-sec">탭 관리</div>
          <span>새 탭 열기</span><span class="kbd">Ctrl + T</span>
          <span>현재 탭 닫기</span><span class="kbd">Ctrl + W</span>
          <span>방금 닫은 탭 다시 열기</span><span class="kbd">Ctrl + Shift + T</span>
          <span>다음 / 이전 탭</span><span class="kbd">Ctrl + Tab / Ctrl + Shift + Tab</span>
          <span>다음 / 이전 탭 (보조)</span><span class="kbd">Ctrl + PageDown / PageUp</span>
          <span>1~9번 탭 바로 이동</span><span class="kbd">Alt + 1 ~ 9</span>

          <div class="shortcut-sec">탐색</div>
          <span>경로 직접 입력</span><span class="kbd">Ctrl + L</span>
          <span>뒤로 / 앞으로</span><span class="kbd">Alt + ← / →</span>
          <span>상위 폴더로 이동</span><span class="kbd">Alt + ↑</span>
          <span>첫 번째 기본 폴더로 이동</span><span class="kbd">Alt + Home</span>
          <span>새로고침</span><span class="kbd">F5 / Ctrl + R</span>
          <span>검색 필터</span><span class="kbd">Ctrl + F</span>
          <span>숨김 파일 표시 / 숨기기</span><span class="kbd">Ctrl + H</span>

          <div class="shortcut-sec">파일 및 폴더</div>
          <span>전체 선택</span><span class="kbd">Ctrl + A</span>
          <span>다중 선택 (개별 / 범위)</span><span class="kbd">Ctrl+클릭 / Shift+클릭</span>
          <span>복사 / 잘라내기 / 붙여넣기</span><span class="kbd">Ctrl + C / X / V</span>
          <span>새 폴더 만들기</span><span class="kbd">Ctrl + Shift + N</span>
          <span>새 파일 만들기</span><span class="kbd">Ctrl + N</span>
          <span>이름 변경</span><span class="kbd">F2</span>
          <span>삭제</span><span class="kbd">Delete</span>
          <span>열기 / 미리보기</span><span class="kbd">Enter</span>
          <span>편집기에서 저장</span><span class="kbd">Ctrl + S</span>
          <span>단축키 안내</span><span class="kbd">F1 / Ctrl + /</span>
        </div>
      `,
      footerButtons: [{ label: "닫기", cls: "primary", onClick: closeModal }],
    });
  }

  function openNewFolderModal() {
    const tab = activeTab();
    if (!tab || !tab.host) return;
    openModal({
      title: "새 폴더 만들기",
      bodyHtml: `
        <div>
          <label for="mFolderName">폴더 이름</label>
          <input type="text" id="mFolderName" placeholder="예) 자료정리" autocomplete="off" />
        </div>
        <div class="modal-hint">생성 위치: ${escapeHtml(tab.host)}:${escapeHtml(tab.cwd)}</div>
      `,
      footerButtons: [
        { label: "취소", cls: "ghost", onClick: closeModal },
        { label: "만들기", cls: "primary", onClick: submit },
      ],
      onOpen: () => {
        const inp = el("mFolderName");
        inp.focus();
        inp.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
      },
    });
    async function submit() {
      const name = el("mFolderName").value.trim();
      if (!name) return showToast("폴더 이름을 입력해 주세요.");
      closeModal();
      tab.loading = true;
      tab.loadingText = "폴더 생성 중…";
      renderActiveTabView();
      try {
        await invoke("create_dir", { host: tab.host, parentDir: tab.cwd, name });
        showToast(`'${name}' 폴더를 만들었습니다.`);
        await navigateTab(tab, tab.cwd, false);
      } catch (e) {
        tab.loading = false;
        renderActiveTabView();
        showToast(`폴더 생성 실패: ${e}`, 4200);
      }
    }
  }

  function openNewFileModal() {
    const tab = activeTab();
    if (!tab || !tab.host) return;
    openModal({
      title: "새 파일 만들기",
      bodyHtml: `
        <div>
          <label for="mFileName">파일 이름</label>
          <input type="text" id="mFileName" placeholder="예) 메모.txt" autocomplete="off" />
        </div>
        <div>
          <label for="mFileContent">초기 내용 (선택)</label>
          <textarea id="mFileContent" placeholder="비워두면 빈 파일로 생성됩니다."></textarea>
        </div>
        <div class="modal-hint">생성 위치: ${escapeHtml(tab.host)}:${escapeHtml(tab.cwd)}</div>
      `,
      footerButtons: [
        { label: "취소", cls: "ghost", onClick: closeModal },
        { label: "만들기", cls: "primary", onClick: submit },
      ],
      onOpen: () => {
        const inp = el("mFileName");
        inp.focus();
        inp.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
      },
    });
    async function submit() {
      const name = el("mFileName").value.trim();
      const content = el("mFileContent").value;
      if (!name) return showToast("파일 이름을 입력해 주세요.");
      closeModal();
      tab.loading = true;
      tab.loadingText = "파일 생성 중…";
      renderActiveTabView();
      try {
        await invoke("create_file", { host: tab.host, parentDir: tab.cwd, name, content });
        showToast(`'${name}' 파일을 만들었습니다.`);
        await navigateTab(tab, tab.cwd, false);
      } catch (e) {
        tab.loading = false;
        renderActiveTabView();
        showToast(`파일 생성 실패: ${e}`, 4200);
      }
    }
  }

  function openRenameModal(entry) {
    const tab = activeTab();
    if (!tab || !tab.host) return;
    openModal({
      title: "이름 변경",
      bodyHtml: `
        <div>
          <label for="mRename">새 이름</label>
          <input type="text" id="mRename" value="${escapeHtml(entry.name)}" autocomplete="off" />
        </div>
      `,
      footerButtons: [
        { label: "취소", cls: "ghost", onClick: closeModal },
        { label: "변경", cls: "primary", onClick: submit },
      ],
      onOpen: () => {
        const inp = el("mRename");
        inp.focus();
        const dot = entry.is_dir ? -1 : entry.name.lastIndexOf(".");
        if (dot > 0) inp.setSelectionRange(0, dot);
        else inp.select();
        inp.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
      },
    });
    async function submit() {
      const newName = el("mRename").value.trim();
      if (!newName || newName === entry.name) return closeModal();
      closeModal();
      tab.loading = true;
      tab.loadingText = "이름 변경 중…";
      renderActiveTabView();
      try {
        await invoke("rename_entry", { host: tab.host, dir: tab.cwd, oldName: entry.name, newName });
        showToast(`'${newName}'(으)로 변경했습니다.`);
        await navigateTab(tab, tab.cwd, false);
      } catch (e) {
        tab.loading = false;
        renderActiveTabView();
        showToast(`이름 변경 실패: ${e}`, 4200);
      }
    }
  }

  function openDeleteSelectionModal(entries) {
    if (!entries || entries.length === 0) return;
    if (entries.length === 1) return openDeleteModal(entries[0]);
    const tab = activeTab();
    if (!tab || !tab.host) return;
    const hasDir = entries.some((e) => e.is_dir);
    openModal({
      title: `${entries.length}개 항목 삭제 확인`,
      bodyHtml: `
        <p style="font-size:13.5px;line-height:1.55;">
          선택한 <strong>${entries.length}개 항목</strong>을 원격 서버에서 삭제하시겠습니까?<br/>
          <span style="color:var(--danger);font-size:12px;">이 작업은 휴지통을 거치지 않으며 되돌릴 수 없습니다.</span>
        </p>
        ${hasDir ? `
          <label class="modal-check">
            <input type="checkbox" id="mRecursiveMulti" />
            <span>폴더 안에 파일이 있어도 모두 함께 삭제 (<code>rm -rf</code>)</span>
          </label>
        ` : ""}
      `,
      footerButtons: [
        { label: "취소", cls: "ghost", onClick: closeModal },
        { label: `${entries.length}개 삭제`, cls: "danger", onClick: submit },
      ],
    });
    async function submit() {
      const recursive = hasDir ? !!el("mRecursiveMulti")?.checked : false;
      closeModal();
      tab.loading = true;
      tab.loadingText = `${entries.length}개 항목 삭제 중…`;
      renderActiveTabView();
      let ok = 0;
      const errs = [];
      for (const e of entries) {
        try {
          await invoke("delete_entry", { host: tab.host, dir: tab.cwd, name: e.name, isDir: e.is_dir, recursive: e.is_dir && recursive });
          ok++;
        } catch (err) {
          errs.push(`${e.name}: ${err}`);
        }
      }
      if (errs.length === 0) showToast(`${ok}개 항목을 삭제했습니다.`);
      else showToast(`${ok}개 삭제됨, ${errs.length}개 실패: ${errs[0]}`, 4500);
      await navigateTab(tab, tab.cwd, false);
    }
  }

  async function downloadEntries(entries) {
    if (!entries || entries.length === 0) return;
    if (entries.length === 1) return downloadEntry(entries[0]);
    const tab = activeTab();
    if (!tab || !tab.host) return;
    try {
      const dest = await dialog.open({
        directory: true,
        multiple: false,
        defaultPath: state.config.download_dir || undefined,
        title: `${entries.length}개 항목 저장할 폴더 선택`,
      });
      if (!dest) return;
      const destDir = Array.isArray(dest) ? dest[0] : dest;
      if (!destDir) return;
      await persistPrefs({ download_dir: destDir });
      setStatus("busy", `${entries.length}개 다운로드 중…`);
      let ok = 0;
      const errs = [];
      for (const e of entries) {
        try {
          await invoke("download_entry", { host: tab.host, remoteDir: tab.cwd, name: e.name, isDir: e.is_dir, localDestDir: destDir });
          ok++;
        } catch (err) {
          errs.push(`${e.name}: ${err}`);
        }
      }
      setStatus("online", `${tab.host} 연결됨`);
      if (errs.length === 0) showToast(`${ok}개 항목 다운로드 완료: ${destDir}`, 4000);
      else showToast(`${ok}개 완료, ${errs.length}개 실패: ${errs[0]}`, 4500);
    } catch (e) {
      setStatus("online", `${tab.host} 연결됨`);
      showToast(`다운로드 실패: ${e}`, 4500);
    }
  }

  function openDeleteModal(entry) {
    const tab = activeTab();
    if (!tab || !tab.host) return;
    openModal({
      title: "삭제 확인",
      bodyHtml: `
        <p style="font-size:13.5px;line-height:1.55;">
          <strong>${escapeHtml(entry.name)}</strong>${entry.is_dir ? " 폴더" : " 파일"}를 원격 서버에서 삭제하시겠습니까?<br/>
          <span style="color:var(--danger);font-size:12px;">이 작업은 휴지통을 거치지 않으며 되돌릴 수 없습니다.</span>
        </p>
        ${entry.is_dir ? `
          <label class="modal-check">
            <input type="checkbox" id="mRecursive" />
            <span>하위 파일·폴더가 있어도 모두 함께 삭제 (<code>rm -rf</code>)</span>
          </label>
        ` : ""}
      `,
      footerButtons: [
        { label: "취소", cls: "ghost", onClick: closeModal },
        { label: "삭제", cls: "danger", onClick: submit },
      ],
    });
    async function submit() {
      const recursive = entry.is_dir ? !!el("mRecursive")?.checked : false;
      closeModal();
      tab.loading = true;
      tab.loadingText = "삭제 중…";
      renderActiveTabView();
      try {
        await invoke("delete_entry", { host: tab.host, dir: tab.cwd, name: entry.name, isDir: entry.is_dir, recursive });
        showToast(`'${entry.name}'을(를) 삭제했습니다.`);
        await navigateTab(tab, tab.cwd, false);
      } catch (e) {
        tab.loading = false;
        renderActiveTabView();
        showToast(`삭제 실패: ${e}`, 4500);
      }
    }
  }

  const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "ico"]);

  function isImageName(name) {
    const ext = (name.split(".").pop() || "").toLowerCase();
    return IMAGE_EXTS.has(ext);
  }

  // ── Open / Preview / Edit / Download / Optimistic Upload Buffer ──
  async function openEntry(entry) {
    const tab = activeTab();
    if (!tab || !tab.host) return;
    if (entry.pendingUpload && entry.localPath && !entry.is_dir) {
      if (isImageName(entry.name)) {
        try {
          const img = await invoke("read_local_image_preview", { localPath: entry.localPath });
          openImagePreviewModal(img, true);
        } catch (e) {
          showToast(String(e), 3800);
        }
        return;
      }
      try {
        const doc = await invoke("read_local_text_file", { localPath: entry.localPath });
        openEditorModal(doc, true);
      } catch (e) {
        showToast(String(e), 3800);
      }
      return;
    }
    if (entry.is_dir || entry.is_symlink) {
      if (entry.pendingUpload) {
        return showToast("이 폴더는 업로드 중입니다. 완료 후 열 수 있습니다.");
      }
      const prevDir = tab.cwd;
      try {
        await navigateTab(tab, entry.path, true);
        return;
      } catch {
        if (!entry.is_symlink) return;
        tab.cwd = prevDir;
      }
      if (entry.is_dir) return;
    }
    if (isImageName(entry.name)) {
      tab.loading = true;
      tab.loadingText = `'${entry.name}' 미리보기 불러오는 중…`;
      renderActiveTabView();
      try {
        const img = await invoke("read_image_preview", { host: tab.host, remotePath: entry.path });
        tab.loading = false;
        renderActiveTabView();
        openImagePreviewModal(img, false);
      } catch (e) {
        tab.loading = false;
        renderActiveTabView();
        showToast(String(e), 4200);
      }
      return;
    }
    tab.loading = true;
    tab.loadingText = `'${entry.name}' 읽는 중…`;
    renderActiveTabView();
    try {
      const doc = await invoke("read_text_file", { host: tab.host, remotePath: entry.path });
      tab.loading = false;
      renderActiveTabView();
      openEditorModal(doc, false);
    } catch (e) {
      tab.loading = false;
      renderActiveTabView();
      const msg = String(e);
      if (msg.includes("텍스트(UTF-8) 파일이 아니라") || msg.includes("2MB를 초과")) {
        openModal({
          title: entry.name,
          bodyHtml: `<p style="font-size:13px;line-height:1.55;">${escapeHtml(msg)}<br/><strong>GNOME 파일(sftp://)</strong>로 열면 따로 복사하지 않고 기본 앱(영상·PDF·문서 뷰어)으로 바로 열 수 있습니다.</p>`,
          footerButtons: [
            { label: "닫기", cls: "ghost", onClick: closeModal },
            { label: "다운로드…", onClick: () => { closeModal(); downloadEntry(entry); } },
            { label: "GNOME 파일로 열기", cls: "primary", onClick: () => { closeModal(); openInFileManager(tab.cwd); } },
          ],
        });
      } else {
        showToast(msg, 4200);
      }
    }
  }

  function openImagePreviewModal(img, isPendingLocal = false) {
    const tab = activeTab();
    openModal({
      title: `${img.name} (${formatSize(img.size)})${isPendingLocal ? " · 업로드 중" : ""}`,
      wide: true,
      bodyHtml: `
        <div class="img-preview-wrap">
          <img id="mPreviewImg" src="${img.data_url}" alt="${escapeHtml(img.name)}" />
        </div>
        <div class="modal-hint" id="mImgMeta">${isPendingLocal ? "업로드 중인 이미지 미리보기" : `${escapeHtml(tab.host)}:${escapeHtml(img.path)} · 임시 파일은 즉시 삭제됨`}</div>
      `,
      footerButtons: [
        ...(!isPendingLocal ? [
          {
            label: "GNOME 파일로 열기",
            cls: "ghost left",
            onClick: () => openInFileManager(tab.cwd),
          },
          {
            label: "다운로드…",
            onClick: () => downloadEntry({ name: img.name, path: img.path, is_dir: false }),
          },
        ] : []),
        { label: "닫기", cls: "primary", onClick: closeModal },
      ],
      onOpen: () => {
        const imageEl = el("mPreviewImg");
        imageEl.addEventListener("load", () => {
          const meta = el("mImgMeta");
          if (meta) {
            meta.textContent = `${imageEl.naturalWidth}×${imageEl.naturalHeight} · ${formatSize(img.size)} · ${isPendingLocal ? "업로드 중" : `${tab.host}:${img.path}`}`;
          }
        });
      },
    });
  }

  function openEditorModal(doc, isPendingLocal = false) {
    const tab = activeTab();
    let dirty = false;
    openModal({
      title: `${doc.name} (${formatSize(doc.size)})${isPendingLocal ? " · 업로드 중" : ""}`,
      wide: true,
      bodyHtml: `
        <textarea id="mEditor" class="editor" spellcheck="false" ${isPendingLocal ? "readonly" : ""}></textarea>
        <div class="modal-hint">${isPendingLocal ? "업로드가 진행 중인 파일입니다 (읽기 전용 미리보기)." : `${escapeHtml(tab.host)}:${escapeHtml(doc.path)} · <strong>Ctrl+S</strong>로 저장`}</div>
      `,
      footerButtons: [
        ...(!isPendingLocal ? [{
          label: "다운로드…",
          cls: "ghost left",
          onClick: () => downloadEntry({ name: doc.name, path: doc.path, is_dir: false }),
        }] : []),
        { label: "닫기", cls: "ghost", onClick: closeModal },
        ...(!isPendingLocal ? [{ label: "저장", cls: "primary", onClick: saveDoc }] : []),
      ],
      onOpen: () => {
        const ta = el("mEditor");
        ta.value = doc.content;
        ta.focus();
        if (!isPendingLocal) {
          ta.addEventListener("input", () => {
            if (!dirty) {
              dirty = true;
              el("modalTitle").textContent = `● ${doc.name} (${formatSize(doc.size)})`;
            }
          });
          const onKey = (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              saveDoc();
            }
          };
          ta.addEventListener("keydown", onKey);
          return () => ta.removeEventListener("keydown", onKey);
        }
      },
    });
    async function saveDoc() {
      const content = el("mEditor").value;
      try {
        await invoke("write_text_file", { host: tab.host, remotePath: doc.path, content });
        dirty = false;
        el("modalTitle").textContent = `${doc.name} (${formatSize(new Blob([content]).size)})`;
        showToast("저장했습니다.");
        await navigateTab(tab, tab.cwd, false, true);
      } catch (e) {
        showToast(`저장 실패: ${e}`, 4200);
      }
    }
  }

  async function triggerUploadDialog(isFolder) {
    const tab = activeTab();
    if (!tab || !tab.host) return;
    try {
      const picked = await dialog.open({
        multiple: true,
        directory: isFolder,
        title: isFolder ? "업로드할 폴더 선택" : "업로드할 파일 선택",
      });
      if (!picked) return;
      const paths = Array.isArray(picked) ? picked : [picked];
      if (paths.length > 0) await uploadLocalPaths(paths, tab.host, tab.cwd);
    } catch (e) {
      showToast(`파일 선택 오류: ${e}`, 3500);
    }
  }

  // Optimistic Upload Buffer: immediately appears as uploaded while transferring in background!
  async function uploadLocalPaths(localPaths, targetHost = null, targetDir = null) {
    const tab = activeTab();
    const host = targetHost || (tab && tab.host);
    const dir = targetDir || (tab && tab.cwd);
    if (!host || !dir) {
      showToast("먼저 왼쪽 아래에서 SSH 기기를 선택해 주세요.");
      return;
    }

    let infos = [];
    try {
      infos = await invoke("stat_local_paths", { paths: localPaths });
    } catch {
      infos = localPaths.map((p) => ({ path: p, name: basename(p), is_dir: false, size: 0 }));
    }
    if (infos.length === 0) return;

    // 1. Add immediately to buffer & render instantaneously (zero wait!)
    const jobEntries = infos.map((info) => {
      const jobId = `u-${nextTransferId++}`;
      return {
        id: jobId,
        jobId,
        kind: "upload",
        host,
        dir,
        name: info.name,
        localPath: info.path,
        isDir: info.is_dir,
        size: info.size,
        status: "uploading",
        error: null,
        cancelledByUser: false,
      };
    });
    state.transfers.push(...jobEntries);
    renderUploadStatus();
    if (tab && tab.host === host && normalizePath(tab.cwd) === normalizePath(dir)) {
      renderEntries(tab);
    }

    // 2. Transfer each item in background sequentially so status stays crisp
    let okCount = 0;
    let failCount = 0;
    for (const job of jobEntries) {
      if (job.cancelledByUser) continue;
      try {
        const res = await invoke("upload_paths", {
          host: job.host,
          remoteDir: job.dir,
          localPaths: [job.localPath],
          jobId: job.jobId,
        });
        if (job.cancelledByUser) {
          job.status = "cancelled";
          job.error = null;
          failCount++;
        } else if (res.errors && res.errors.length > 0) {
          failCount++;
          if (res.errors[0].includes("취소되었습니다")) {
            job.status = "cancelled";
            job.error = null;
          } else {
            job.status = "error";
            job.error = res.errors[0];
            showToast(`업로드 실패: ${res.errors[0]}`, 4500);
          }
        } else {
          job.status = "done";
          okCount++;
        }
      } catch (e) {
        failCount++;
        if (job.cancelledByUser || String(e).includes("취소되었습니다")) {
          job.status = "cancelled";
          job.error = null;
        } else {
          job.status = "error";
          job.error = String(e);
          showToast(`업로드 실패 (${job.name}): ${e}`, 4500);
        }
      }
      renderUploadStatus();

      // Silently sync any open tab currently viewing that directory
      state.tabs.forEach((t) => {
        if (t.host === job.host && normalizePath(t.cwd) === normalizePath(job.dir)) {
          navigateTab(t, t.cwd, false, true);
        }
      });
    }
    return { ok: okCount, failed: failCount };
  }

  async function downloadEntry(entry) {
    const tab = activeTab();
    if (!tab || !tab.host) return;
    try {
      const dest = await dialog.open({
        directory: true,
        multiple: false,
        defaultPath: state.config.download_dir || undefined,
        title: `'${entry.name}' 저장할 폴더 선택`,
      });
      if (!dest) return;
      const destDir = Array.isArray(dest) ? dest[0] : dest;
      if (!destDir) return;
      await persistPrefs({ download_dir: destDir });
      setStatus("busy", `다운로드 중: ${entry.name}`);
      const saved = await invoke("download_entry", {
        host: tab.host,
        remoteDir: tab.cwd,
        name: entry.name,
        isDir: entry.is_dir,
        localDestDir: destDir,
      });
      setStatus("online", `${tab.host} 연결됨`);
      showToast(`다운로드 완료: ${saved}`, 3800);
    } catch (e) {
      setStatus("online", `${tab.host} 연결됨`);
      showToast(`다운로드 실패: ${e}`, 4500);
    }
  }

  async function openInFileManager(remotePath) {
    const tab = activeTab();
    if (!tab || !tab.host) return;
    try {
      await invoke("open_in_file_manager", { host: tab.host, remotePath: remotePath || tab.cwd || "~" });
      showToast("GNOME 파일(sftp://)로 여는 중…");
    } catch (e) {
      showToast(`파일 관리자 열기 실패: ${e}`, 4000);
    }
  }

  async function openTerminalHere() {
    const tab = activeTab();
    if (!tab || !tab.host) return;
    try {
      await invoke("open_terminal_here", { host: tab.host, remoteDir: tab.cwd || "~" });
    } catch (e) {
      showToast(`터미널 실행 실패: ${e}`, 4000);
    }
  }

  // ── Inbound OS Drag & Drop (Client -> Remote) ──
  async function bindDragDrop() {
    try {
      const win = webviewWindow.getCurrentWebviewWindow();
      await win.onDragDropEvent((event) => {
        const type = event.payload.type;
        const tab = activeTab();
        if (type === "enter" || type === "over") {
          if (tab && tab.host) {
            el("dropTitle").textContent = `여기에 놓아 '${basename(tab.cwd)}'에 업로드`;
            el("dropSub").textContent = `${tab.host}:${tab.cwd} · 즉시 표시 후 백그라운드 전송`;
          } else {
            el("dropTitle").textContent = "먼저 왼쪽 아래 SSH 기기를 선택하세요";
            el("dropSub").textContent = "기기를 선택한 뒤 파일을 놓으면 업로드됩니다";
          }
          el("dropOverlay").classList.remove("hidden");
        } else if (type === "leave") {
          el("dropOverlay").classList.add("hidden");
        } else if (type === "drop") {
          el("dropOverlay").classList.add("hidden");
          const rawPaths = event.payload.paths || [];
          // Ignore self-drops coming from our outbound drag staging directory!
          const root = state.dragStagingRoot ? state.dragStagingRoot.replace(/\/+$/, "") + "/" : null;
          const paths = root ? rawPaths.filter((p) => !p.startsWith(root)) : rawPaths;
          if (paths.length > 0) uploadLocalPaths(paths);
        }
      });
    } catch (e) {
      console.warn("onDragDropEvent unavailable:", e);
    }
  }

  // ── UI Event Wiring ──
  function bindEvents() {
    window.addEventListener("pointerdown", (e) => {
      if (e.button === 0) state.pointerDown = true;
    }, true);
    window.addEventListener("pointermove", (e) => {
      const lasso = state.lasso;
      if (lasso) {
        const dx = e.clientX - lasso.startX;
        const dy = e.clientY - lasso.startY;
        if (!lasso.active && Math.hypot(dx, dy) >= 5) {
          lasso.active = true;
          const rectEl = document.createElement("div");
          rectEl.className = "lasso-rect";
          document.body.appendChild(rectEl);
          lasso.rectEl = rectEl;
        }
        if (lasso.active && lasso.rectEl) {
          const left = Math.min(lasso.startX, e.clientX);
          const top = Math.min(lasso.startY, e.clientY);
          const right = Math.max(lasso.startX, e.clientX);
          const bottom = Math.max(lasso.startY, e.clientY);
          lasso.rectEl.style.left = `${left}px`;
          lasso.rectEl.style.top = `${top}px`;
          lasso.rectEl.style.width = `${right - left}px`;
          lasso.rectEl.style.height = `${bottom - top}px`;

          const tab = activeTab();
          if (tab && tab.id === lasso.tabId) {
            const next = new Set(lasso.ctrl ? lasso.baseSelected : []);
            document.querySelectorAll("[data-path].grid-item, [data-path].list-row").forEach((n) => {
              const r = n.getBoundingClientRect();
              if (r.right >= left && r.left <= right && r.bottom >= top && r.top <= bottom) {
                next.add(n.dataset.path);
              }
            });
            tab.selectedPaths = next;
            syncSelectionClasses(tab);
            updateStatusBarSelection(tab);
          }
        }
        return;
      }

      const drag = state.internalDrag;
      if (!drag) return;
      if (drag.ghostEl) {
        drag.ghostEl.style.left = `${e.clientX}px`;
        drag.ghostEl.style.top = `${e.clientY}px`;
      }
      // If pointer hits window border while holding button -> trigger native OS drag out to Nautilus!
      const nearEdge = e.clientX <= 2 || e.clientY <= 2 || e.clientX >= window.innerWidth - 2 || e.clientY >= window.innerHeight - 2;
      if (nearEdge && !drag.outboundStarted) {
        drag.outboundStarted = true;
        const entry = drag.entry;
        endInternalDrag();
        beginOutboundDrag(entry);
        return;
      }
      const tgt = resolveInternalDropTarget(e.clientX, e.clientY);
      if (tgt && tgt.el !== drag.dropEl) {
        clearInternalDropHighlight();
        tgt.el.classList.add("drop-target");
        drag.dropEl = tgt.el;
      } else if (!tgt) {
        clearInternalDropHighlight();
      }
    }, true);
    document.documentElement.addEventListener("pointerleave", () => {
      const drag = state.internalDrag;
      if (drag && state.pointerDown && !drag.outboundStarted) {
        drag.outboundStarted = true;
        const entry = drag.entry;
        endInternalDrag();
        beginOutboundDrag(entry);
      }
    });
    window.addEventListener("pointerup", (e) => {
      state.pointerDown = false;
      if (state.lasso) {
        const wasActive = state.lasso.active;
        if (state.lasso.rectEl) state.lasso.rectEl.remove();
        state.lasso = null;
        if (wasActive) {
          state.suppressNextContentClick = true;
          setTimeout(() => { state.suppressNextContentClick = false; }, 60);
        }
        return;
      }
      const drag = state.internalDrag;
      if (!drag) return;
      const tgt = resolveInternalDropTarget(e.clientX, e.clientY);
      endInternalDrag();
      if (tgt) {
        executeInternalDrop(drag, tgt);
      }
    }, true);
    window.addEventListener("pointercancel", () => {
      state.pointerDown = false;
      if (state.lasso) {
        if (state.lasso.rectEl) state.lasso.rectEl.remove();
        state.lasso = null;
      }
      endInternalDrag();
    }, true);

    el("btnToggleSidebar").addEventListener("click", () => {
      el("sidebar").classList.toggle("collapsed");
    });

    el("btnBack").addEventListener("click", () => {
      const tab = activeTab();
      if (tab && tab.historyIndex > 0) {
        tab.historyIndex--;
        navigateTab(tab, tab.history[tab.historyIndex], false);
      }
    });

    el("btnForward").addEventListener("click", () => {
      const tab = activeTab();
      if (tab && tab.historyIndex < tab.history.length - 1) {
        tab.historyIndex++;
        navigateTab(tab, tab.history[tab.historyIndex], false);
      }
    });

    el("btnUploadStatus").addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = el("transferPopover").classList.contains("hidden");
      closePopovers();
      if (willOpen) el("transferPopover").classList.remove("hidden");
    });

    el("btnClearTransfers").addEventListener("click", (e) => {
      e.stopPropagation();
      state.transfers = state.transfers.filter((x) => x.status === "uploading" || x.status === "staging");
      renderUploadStatus();
    });

    el("btnToggleHosts").addEventListener("click", async () => {
      const next = !state.config.hosts_expanded;
      state.config.hosts_expanded = next;
      applyHostsDrawerUI();
      await persistPrefs({ hosts_expanded: next });
    });

    el("btnReloadHosts").addEventListener("click", async () => {
      await loadHosts();
      showToast("~/.ssh/config 목록을 갱신했습니다.");
    });

    el("btnAddDefaultFolder").addEventListener("click", () => {
      const tab = activeTab();
      if (tab && tab.host) openDefaultFolderModal(tab.host, -1, tab.cwd || "");
    });

    el("navHomeDir").addEventListener("click", () => navigateTab(activeTab(), "~", true));
    el("navRootDir").addEventListener("click", () => navigateTab(activeTab(), "/", true));
    el("btnPinDefault").addEventListener("click", togglePinCurrentDir);
    el("btnEditPath").addEventListener("click", enterPathEdit);
    el("pathbar").addEventListener("dblclick", (e) => {
      if (e.target === el("pathbar") || e.target === el("breadcrumbs")) enterPathEdit();
    });

    el("pathInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const target = e.target.value.trim();
        exitPathEdit();
        if (target) navigateTab(activeTab(), target, true);
      } else if (e.key === "Escape") {
        exitPathEdit();
      }
    });
    el("pathInput").addEventListener("blur", exitPathEdit);

    el("btnAddTab").addEventListener("click", () => openNewTab());

    el("btnNewMenu").addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = el("newMenu").classList.contains("hidden");
      closePopovers();
      if (willOpen) el("newMenu").classList.remove("hidden");
    });

    el("newMenu").querySelectorAll("[data-new]").forEach((btn) => {
      btn.addEventListener("click", () => {
        closePopovers();
        const act = btn.dataset.new;
        if (act === "folder") openNewFolderModal();
        else if (act === "file") openNewFileModal();
        else if (act === "upload-files") triggerUploadDialog(false);
        else if (act === "upload-folder") triggerUploadDialog(true);
      });
    });

    el("btnMainMenu").addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = el("mainMenu").classList.contains("hidden");
      closePopovers();
      if (willOpen) el("mainMenu").classList.remove("hidden");
    });

    el("mainMenu").querySelectorAll("[data-menu]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        closePopovers();
        const act = btn.dataset.menu;
        const tab = activeTab();
        if (act === "new-tab") openNewTab();
        else if (act === "add-default") {
          if (tab && tab.host) openDefaultFolderModal(tab.host, -1, tab.cwd || "");
          else showToast("먼저 SSH 기기를 선택해 주세요.");
        } else if (act === "toggle-hidden") {
          await persistPrefs({ show_hidden: !state.config.show_hidden });
          renderActiveTabView();
        } else if (act === "open-terminal") openTerminalHere();
        else if (act === "open-gvfs") openInFileManager(tab && tab.cwd);
        else if (act === "reload-hosts") {
          await loadHosts();
          showToast("~/.ssh/config 목록을 갱신했습니다.");
        } else if (act === "shortcuts") openShortcutsModal();
      });
    });

    document.querySelectorAll(".theme-pill").forEach((btn) => {
      btn.addEventListener("click", async () => {
        applyTheme(btn.dataset.theme);
        await persistPrefs({ theme: btn.dataset.theme });
      });
    });

    el("btnSearch").addEventListener("click", toggleSearch);
    el("btnSearchClose").addEventListener("click", closeSearch);
    el("searchInput").addEventListener("input", (e) => {
      const tab = activeTab();
      if (!tab) return;
      tab.searchQuery = e.target.value;
      renderEntries(tab);
    });
    el("searchInput").addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeSearch();
    });

    el("btnViewToggle").addEventListener("click", async () => {
      const next = state.config.view_mode === "grid" ? "list" : "grid";
      await persistPrefs({ view_mode: next });
      renderActiveTabView();
    });

    el("btnRefresh").addEventListener("click", () => {
      const tab = activeTab();
      if (tab && tab.host) navigateTab(tab, tab.cwd, false);
    });

    el("btnRetry").addEventListener("click", () => {
      const tab = activeTab();
      if (tab && tab.host) navigateTab(tab, tab.cwd || "~", false);
    });

    document.querySelectorAll("th.sortable").forEach((th) => {
      th.addEventListener("click", async () => {
        const col = th.dataset.sort;
        const asc = state.config.sort_by === col ? !state.config.sort_asc : true;
        await persistPrefs({ sort_by: col, sort_asc: asc });
        renderActiveTabView();
      });
    });

    el("content").addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || state.internalDrag) return;
      if (e.target.closest("[data-path], button, input, textarea, th, a")) return;
      const contentEl = el("content");
      const crect = contentEl.getBoundingClientRect();
      // Ignore scrollbar clicks
      if (e.clientX >= crect.left + contentEl.clientWidth || e.clientY >= crect.top + contentEl.clientHeight) return;
      const tab = activeTab();
      if (!tab || !tab.host || tab.loading || tab.errorTitle) return;
      state.lasso = {
        startX: e.clientX,
        startY: e.clientY,
        active: false,
        rectEl: null,
        ctrl: e.ctrlKey || e.metaKey,
        baseSelected: new Set(tab.selectedPaths),
        tabId: tab.id,
      };
    });
    el("content").addEventListener("click", () => {
      if (state.suppressNextContentClick) {
        state.suppressNextContentClick = false;
        return;
      }
      selectEntry(null);
    });
    el("content").addEventListener("contextmenu", (e) => {
      if (e.target.closest("[data-path]")) return;
      e.preventDefault();
      openEmptyContextMenu(e.clientX, e.clientY);
    });

    el("modalClose").addEventListener("click", closeModal);
    el("modalBackdrop").addEventListener("click", (e) => {
      if (e.target === el("modalBackdrop")) closeModal();
    });

    window.addEventListener("click", closePopovers);

    // Complete Keyboard Shortcuts
    window.addEventListener("keydown", async (e) => {
      const inInput = ["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName);
      const modalOpen = !el("modalBackdrop").classList.contains("hidden");
      const ctrl = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      if (e.key === "Escape") {
        if (modalOpen) return closeModal();
        if (!el("contextMenu").classList.contains("hidden") || !el("newMenu").classList.contains("hidden") || !el("mainMenu").classList.contains("hidden") || !el("transferPopover").classList.contains("hidden")) {
          return closePopovers();
        }
        if (!el("searchbar").classList.contains("hidden")) return closeSearch();
        if (!el("pathInput").classList.contains("hidden")) return exitPathEdit();
        if (state.clipboard && state.clipboard.mode === "cut") {
          state.clipboard = null;
          const t = activeTab();
          if (t) syncSelectionClasses(t);
          showToast("잘라내기를 취소했습니다.");
        }
        return;
      }

      if (e.key === "F1" || (ctrl && key === "/")) {
        e.preventDefault();
        return modalOpen ? closeModal() : openShortcutsModal();
      }

      if (modalOpen) return;

      // Tabs
      if (ctrl && e.shiftKey && key === "t") {
        e.preventDefault();
        return reopenClosedTab();
      }
      if (ctrl && !e.shiftKey && key === "t") {
        e.preventDefault();
        return openNewTab();
      }
      if (ctrl && key === "w") {
        e.preventDefault();
        const tab = activeTab();
        if (tab) closeTab(tab.id);
        return;
      }
      if (ctrl && (e.key === "Tab" || e.key === "PageDown" || e.key === "PageUp")) {
        e.preventDefault();
        const back = e.shiftKey || e.key === "PageUp";
        return stepTab(back ? -1 : 1);
      }
      if (e.altKey && e.key >= "1" && e.key <= "9") {
        const idx = Number(e.key) - 1;
        if (idx < state.tabs.length) {
          e.preventDefault();
          switchTab(state.tabs[idx].id);
        }
        return;
      }

      // Navigation & file ops
      const tab = activeTab();
      if (!inInput && ctrl && !e.shiftKey && key === "a" && tab && tab.host) {
        e.preventDefault();
        selectAllEntries();
      } else if (!inInput && ctrl && !e.shiftKey && key === "c" && tab && tab.host) {
        e.preventDefault();
        copySelection();
      } else if (!inInput && ctrl && !e.shiftKey && key === "x" && tab && tab.host) {
        e.preventDefault();
        cutSelection();
      } else if (!inInput && ctrl && !e.shiftKey && key === "v" && tab && tab.host) {
        e.preventDefault();
        await pasteClipboard();
      } else if (ctrl && key === "l") {
        e.preventDefault();
        enterPathEdit();
      } else if (ctrl && key === "f") {
        e.preventDefault();
        openSearch();
      } else if (ctrl && key === "h") {
        e.preventDefault();
        await persistPrefs({ show_hidden: !state.config.show_hidden });
        renderActiveTabView();
      } else if (ctrl && e.shiftKey && key === "n") {
        e.preventDefault();
        openNewFolderModal();
      } else if (ctrl && key === "n") {
        e.preventDefault();
        openNewFileModal();
      } else if (e.key === "F5" || (ctrl && key === "r")) {
        e.preventDefault();
        if (tab && tab.host) navigateTab(tab, tab.cwd, false);
      } else if (e.altKey && e.key === "ArrowLeft") {
        e.preventDefault();
        el("btnBack").click();
      } else if (e.altKey && e.key === "ArrowRight") {
        e.preventDefault();
        el("btnForward").click();
      } else if (e.altKey && e.key === "ArrowUp") {
        e.preventDefault();
        if (tab && tab.host && tab.cwd !== "/") navigateTab(tab, parentDir(tab.cwd), true);
      } else if (e.altKey && e.key === "Home") {
        e.preventDefault();
        const h = currentHostObj(tab);
        if (h && h.default_folders && h.default_folders[0]) {
          navigateTab(tab, h.default_folders[0].path, true);
        }
      } else if (!inInput && e.key === "Backspace" && tab && tab.historyIndex > 0) {
        e.preventDefault();
        el("btnBack").click();
      } else if (!inInput && e.key === "F2" && tab) {
        const selected = getSelectedEntries(tab);
        if (selected.length === 1 && !selected[0].pendingUpload) openRenameModal(selected[0]);
      } else if (!inInput && e.key === "Delete" && tab) {
        const real = getSelectedEntries(tab).filter((x) => !x.pendingUpload);
        if (real.length > 0) openDeleteSelectionModal(real);
      } else if (!inInput && e.key === "Enter" && tab) {
        const selected = getSelectedEntries(tab);
        if (selected.length === 1) openEntry(selected[0]);
      }
    });
  }

  function openSearch() {
    const tab = activeTab();
    if (!tab || !tab.host) return;
    tab.searchOpen = true;
    updateHeaderControls();
    el("searchInput").focus();
  }

  function closeSearch() {
    const tab = activeTab();
    if (!tab) return;
    tab.searchOpen = false;
    tab.searchQuery = "";
    el("searchInput").value = "";
    updateHeaderControls();
    if (tab.host) renderEntries(tab);
  }

  function toggleSearch() {
    const tab = activeTab();
    if (!tab) return;
    if (!tab.searchOpen) openSearch();
    else closeSearch();
  }

  // ── Init ──
  async function init() {
    try {
      state.config = await invoke("get_config");
    } catch (e) {
      console.error("get_config failed", e);
    }
    try {
      state.dragStagingRoot = await invoke("get_drag_staging_root");
    } catch {}

    applyTheme(state.config.theme);
    const firstTab = makeTab(null, "");
    state.tabs = [firstTab];
    state.activeTabId = firstTab.id;

    bindEvents();
    bindDragDrop();
    renderTabBar();
    await loadHosts();

    if (state.config.last_host && state.hosts.some((h) => h.alias === state.config.last_host)) {
      await selectHostInActiveTab(state.config.last_host);
    } else {
      renderActiveTabView();
    }
  }

  init();
})();
