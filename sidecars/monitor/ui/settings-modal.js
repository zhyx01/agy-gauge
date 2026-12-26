(() => {
  if (window.__AGY_GAUGE_SETTINGS__) return;

  const initialCfg = window.__AGY_GAUGE_CONFIG__ || {};
  let apiBase = initialCfg.apiBaseUrl || window.location.origin;
  let uiToken = initialCfg.uiToken || new URLSearchParams(window.location.search).get('token') || '';

  const NAV_ITEM_ID = 'agy-gauge-native-nav-item';
  const NAV_STYLE_ID = 'agy-gauge-native-settings-style';
  const PANEL_HOST_ID = 'agy-gauge-settings-host';

  const SETTINGS_NAV_KEYWORDS = [
    // English native Settings categories
    'general',
    'account',
    'models',
    'model',
    'shortcuts',
    'keyboard',
    'appearance',
    'notifications',
    'sound',
    'audio',
    'privacy',
    'data',
    'updater',
    'update',
    'execution',
    'browser',
    'environment',
    'environments',
    'subscription',
    'application',
    'app',
    'accessibility',
    'advanced',
    'remote',
    'terminal',
    'editor',
    'billing',
    'profile',
    'customization',
    // Chinese localized Settings categories
    '通用',
    '常规',
    '账号',
    '账户',
    '模型',
    '快捷键',
    '外观',
    '主题',
    '通知',
    '声音',
    '音效',
    '隐私',
    '数据',
    '更新',
    '执行',
    '浏览器',
    '环境',
    '订阅',
    '应用',
    '辅助功能',
    '高级',
    '远程',
    '终端',
    '编辑器',
  ];

  const SETTINGS_TITLE_RE = /\b(settings|preferences)\b|设置|偏好设置/i;

  const state = {
    open: false,
    mode: 'closed', // 'closed' | 'embedded' | 'modal'
    activeTab: 'general',
    settings: null,
    accounts: null,
    cdp: null,
    toastTimer: null,
    pendingAutoSelect: null, // { tabName, expiresAt, fallbackTimer }
    attachedCtx: null, // { dialog, navContainer, navColumn, contentPane, splitParent, navWrapper, navBtn, savedContentDisplay, hasNativeCloseInside, onDialogClick, onDialogKeydown }
    syncRafId: null,
    destroyed: false,
  };

  function buildApiUrl(pathname, extra = {}) {
    const params = new URLSearchParams(extra);
    if (uiToken) params.set('token', uiToken);
    const qs = params.toString();
    return `${apiBase}${pathname}${qs ? `?${qs}` : ''}`;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatK(n) {
    if (!Number.isFinite(n)) return '0';
    return n >= 1000 ? `${Math.round(n / 1000)}K` : String(Math.round(n));
  }

  // Clean up any legacy bottom-left floating trigger left from older versions
  for (const staleId of ['agy-gauge-settings-trigger', 'agy-gauge-settings-popover']) {
    const stale = document.getElementById(staleId);
    if (stale) stale.remove();
  }

  // Inject minimal host styles strictly scoped to our nav item & active tab override
  function ensureHostStyle() {
    let st = document.getElementById(NAV_STYLE_ID);
    if (st) return st;
    st = document.createElement('style');
    st.id = NAV_STYLE_ID;
    st.setAttribute('data-agy-gauge-owned', '1');
    st.textContent = `
      #${NAV_ITEM_ID} {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        min-height: 32px;
        padding: 6px 10px;
        border: none;
        border-radius: 8px;
        background: transparent;
        color: var(--muted-foreground, #64748b);
        font: inherit;
        font-size: 13px;
        font-weight: 450;
        line-height: 1.35;
        text-align: left;
        cursor: pointer;
        user-select: none;
        box-sizing: border-box;
        transition: background-color 0.14s ease, color 0.14s ease;
      }
      #${NAV_ITEM_ID}:hover {
        background: var(--accent, rgba(148, 163, 184, 0.12));
        color: var(--foreground, inherit);
      }
      #${NAV_ITEM_ID}[data-active="1"] {
        background: var(--secondary, rgba(148, 163, 184, 0.18));
        color: var(--foreground, inherit);
        font-weight: 600;
      }
      #${NAV_ITEM_ID} svg {
        width: 15px;
        height: 15px;
        flex-shrink: 0;
        opacity: 0.82;
      }
      #${NAV_ITEM_ID}[data-active="1"] svg {
        opacity: 1;
        color: var(--primary, #3b82f6);
      }
      [data-agy-gauge-tab-active="1"] [data-agy-gauge-native-nav-peer="1"] {
        background: transparent !important;
        background-color: transparent !important;
        box-shadow: none !important;
        font-weight: 400 !important;
      }
      [data-agy-gauge-tab-active="1"] [data-agy-gauge-native-nav-peer="1"]:hover {
        background: var(--accent, rgba(148, 163, 184, 0.12)) !important;
      }
    `;
    (document.head || document.documentElement).appendChild(st);
    return st;
  }

  // Unified Settings Panel (Shadow DOM): supports 'embedded' inside native Settings right pane,
  // and 'modal' centered fallback when opened from composer pill on pages without native Settings.
  const panelHost = document.createElement('div');
  panelHost.id = PANEL_HOST_ID;
  panelHost.setAttribute('data-agy-gauge-owned', '1');
  panelHost.setAttribute('data-mode', 'closed');
  const panelShadow = panelHost.attachShadow({ mode: 'open' });

  panelShadow.innerHTML = `
    <style>
      :host {
        --font-ui: var(--font-sans, "Google Sans Flex", "Google Sans", "Google Sans Text", "Inter", "Segoe UI Variable", "Microsoft YaHei UI", sans-serif);
        --font-num: var(--font-mono, "Google Sans Code", "JetBrains Mono", "Cascadia Code", "Consolas", ui-monospace, monospace);
        --bg: rgba(255, 255, 255, 0.98);
        --sub: #f8fafc;
        --card-bg: rgba(248, 250, 252, 0.92);
        --border: rgba(203, 213, 225, 0.85);
        --text: #0f172a;
        --muted: #64748b;
        --accent: #2563eb;
        --accent-soft: rgba(37, 99, 235, 0.1);
        --ok: #10b981;
        --ok-soft: rgba(16, 185, 129, 0.12);
        --danger: #ef4444;
        --track: #cbd5e1;
        --btn-bg: #f1f5f9;
        --shadow: 0 22px 54px rgba(15, 23, 42, 0.22), 0 4px 14px rgba(15, 23, 42, 0.08);
        font-family: var(--font-ui);
        -webkit-font-smoothing: antialiased;
        text-rendering: optimizeLegibility;
        color: var(--text);
        box-sizing: border-box;
      }
      :host([data-theme="dark"]) {
        --bg: rgba(21, 25, 35, 0.98);
        --sub: rgba(30, 36, 50, 0.85);
        --card-bg: rgba(255, 255, 255, 0.035);
        --border: rgba(148, 163, 184, 0.18);
        --text: #f1f5f9;
        --muted: #94a3b8;
        --accent: #60a5fa;
        --accent-soft: rgba(96, 165, 250, 0.14);
        --track: #334155;
        --btn-bg: rgba(255, 255, 255, 0.07);
        --shadow: 0 24px 56px rgba(0, 0, 0, 0.56);
      }
      @media (prefers-color-scheme: dark) {
        :host(:not([data-theme="light"])) {
          --bg: rgba(21, 25, 35, 0.98);
          --sub: rgba(30, 36, 50, 0.85);
          --card-bg: rgba(255, 255, 255, 0.035);
          --border: rgba(148, 163, 184, 0.18);
          --text: #f1f5f9;
          --muted: #94a3b8;
          --accent: #60a5fa;
          --accent-soft: rgba(96, 165, 250, 0.14);
          --track: #334155;
          --btn-bg: rgba(255, 255, 255, 0.07);
          --shadow: 0 24px 56px rgba(0, 0, 0, 0.56);
        }
      }
      * { box-sizing: border-box; }

      .backdrop {
        display: none;
        width: 100%;
        height: 100%;
      }
      :host([data-mode="embedded"]) {
        display: flex;
        flex: 1 1 0%;
        align-self: stretch;
        min-width: 0;
        min-height: 0;
        width: 100%;
        max-height: 100%;
        overflow: hidden;
      }
      :host([data-mode="embedded"]) .backdrop {
        display: flex;
        flex-direction: column;
        width: 100%;
        height: 100%;
        min-height: 0;
        background: transparent;
      }
      :host([data-mode="embedded"]) .panel {
        width: 100%;
        height: 100%;
        max-height: none;
        border: none;
        border-radius: 0;
        box-shadow: none;
        background: transparent;
        backdrop-filter: none;
      }
      :host([data-mode="embedded"]) .head {
        padding: 18px 24px 12px;
      }
      :host([data-mode="embedded"][data-external-close="1"]) .head {
        padding-right: 52px;
      }
      :host([data-mode="embedded"]:not([data-show-embedded-close="1"])) .close-btn {
        display: none;
      }
      :host([data-mode="embedded"]) .tabs {
        margin: 0 24px;
        border-radius: 10px;
        border: 1px solid var(--border);
      }
      :host([data-mode="embedded"]) .body {
        padding: 16px 24px 20px;
      }
      :host([data-mode="embedded"]) .foot {
        padding: 10px 24px;
        background: transparent;
      }
      :host([data-mode="embedded"]) .toast {
        margin: 10px 24px 0;
      }

      :host([data-mode="modal"]) {
        position: fixed;
        inset: 0;
        z-index: 2147483645;
        display: block;
      }
      :host([data-mode="modal"]) .backdrop {
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
        background: rgba(15, 23, 42, 0.36);
        backdrop-filter: blur(4px);
      }
      :host([data-mode="modal"]) .panel {
        width: min(520px, calc(100vw - 32px));
        max-height: min(620px, 84vh);
        background: var(--bg);
        border: 1px solid var(--border);
        border-radius: 14px;
        box-shadow: var(--shadow);
        backdrop-filter: blur(16px);
        animation: modalIn 0.14s ease-out;
      }
      @keyframes modalIn {
        from { opacity: 0; transform: translateY(6px) scale(0.985); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }

      .panel {
        display: flex;
        flex-direction: column;
        overflow: hidden;
        color: var(--text);
        min-height: 0;
      }
      .head {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
        padding: 14px 16px 10px;
        border-bottom: 1px solid var(--border);
        flex-shrink: 0;
      }
      .head-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .head-title { font-size: 15px; font-weight: 700; display: flex; align-items: center; gap: 7px; }
      .head-sub { font-size: 12px; color: var(--muted); }
      .close-btn {
        border: none;
        background: transparent;
        color: var(--muted);
        font-size: 18px;
        width: 28px;
        height: 28px;
        border-radius: 7px;
        cursor: pointer;
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .close-btn:hover { background: var(--btn-bg); color: var(--text); }

      .tabs {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 4px;
        padding: 5px;
        margin: 10px 16px 0;
        background: var(--sub);
        border-radius: 9px;
        border: 1px solid var(--border);
        flex-shrink: 0;
      }
      .tab-btn {
        border: none;
        background: transparent;
        color: var(--muted);
        padding: 6px 8px;
        border-radius: 6px;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        transition: background-color 0.12s, color 0.12s;
      }
      .tab-btn:hover { color: var(--text); background: var(--btn-bg); }
      .tab-btn.active {
        background: var(--bg);
        color: var(--accent);
        font-weight: 600;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
      }

      .toast {
        margin: 8px 16px 0;
        padding: 7px 11px;
        border-radius: 8px;
        font-size: 12px;
        background: var(--accent-soft);
        color: var(--accent);
        display: none;
        flex-shrink: 0;
      }
      .toast.show { display: block; }
      .toast.err { background: rgba(239, 68, 68, 0.14); color: var(--danger); }

      .body {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        padding: 14px 16px 16px;
      }
      .tab-pane { display: none; flex-direction: column; gap: 12px; }
      .tab-pane.active { display: flex; }

      .card {
        border: 1px solid var(--border);
        border-radius: 12px;
        background: var(--card-bg);
        padding: 4px 14px;
      }
      .row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 14px;
        padding: 11px 0;
        border-bottom: 1px solid var(--border);
      }
      .row:last-child { border-bottom: none; }
      .row-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .row-title { font-size: 13px; font-weight: 600; }
      .row-desc { font-size: 11.5px; color: var(--muted); line-height: 1.4; }

      .switch { position: relative; width: 38px; height: 21px; flex-shrink: 0; }
      .switch input { opacity: 0; width: 0; height: 0; }
      .slider-knob {
        position: absolute;
        inset: 0;
        background: var(--track);
        border-radius: 999px;
        cursor: pointer;
        transition: background-color 0.16s ease;
      }
      .slider-knob::before {
        content: "";
        position: absolute;
        width: 15px;
        height: 15px;
        left: 3px;
        top: 3px;
        border-radius: 50%;
        background: #ffffff;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.22);
        transition: transform 0.16s ease;
      }
      .switch input:checked + .slider-knob { background: var(--accent); }
      .switch input:checked + .slider-knob::before { transform: translateX(17px); }

      .seg-group { display: inline-flex; background: var(--btn-bg); padding: 2px; border-radius: 7px; gap: 2px; flex-shrink: 0; }
      .seg-btn { border: none; background: transparent; color: var(--muted); font-size: 12px; padding: 4px 10px; border-radius: 5px; cursor: pointer; }
      .seg-btn.active { background: var(--bg); color: var(--text); font-weight: 600; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }

      .range-ctrl { display: flex; align-items: center; gap: 10px; min-width: 168px; }
      .range-ctrl input[type="range"] { flex: 1; accent-color: var(--accent); }
      .range-val { font-family: var(--font-num); font-size: 12px; font-weight: 600; min-width: 44px; text-align: right; font-variant-numeric: tabular-nums; }

      .session-card {
        padding: 11px 13px;
        border-radius: 10px;
        background: var(--ok-soft);
        border: 1px solid rgba(16, 185, 129, 0.35);
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .session-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .session-email { font-size: 13px; font-weight: 700; word-break: break-all; }
      .session-badges { display: flex; flex-wrap: wrap; gap: 4px; }
      .src-tag {
        font-size: 10.5px;
        padding: 1px 7px;
        border-radius: 999px;
        background: var(--bg);
        color: var(--muted);
        border: 1px solid var(--border);
      }

      .acc-card {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 10px 12px;
        background: var(--card-bg);
        border: 1px solid var(--border);
        border-radius: 10px;
      }
      .acc-card.active { border-color: rgba(16, 185, 129, 0.6); }
      .acc-name { font-size: 13px; font-weight: 600; }
      .acc-sub { font-size: 11.5px; color: var(--muted); }
      .acc-input {
        flex: 1;
        min-width: 0;
        height: 30px;
        padding: 0 10px;
        border-radius: 7px;
        border: 1px solid var(--border);
        background: var(--sub);
        color: var(--text);
        font-size: 12px;
        outline: none;
      }
      .acc-input:focus { border-color: var(--accent); }
      .btn {
        border: 1px solid var(--border);
        background: var(--btn-bg);
        color: var(--text);
        border-radius: 7px;
        padding: 5px 10px;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        flex-shrink: 0;
      }
      .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
      .btn:hover { filter: brightness(0.95); }

      .foot {
        padding: 8px 16px;
        border-top: 1px solid var(--border);
        background: var(--sub);
        font-size: 11.5px;
        color: var(--muted);
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-shrink: 0;
      }
    </style>
    <div class="backdrop" id="backdrop">
      <div class="panel" id="panel" role="region" aria-label="agy-gauge 设置">
        <header class="head">
          <div class="head-text">
            <span class="head-title">agy-gauge</span>
            <span class="head-sub">实时 5H/7D 额度、上下文水位、缓存命中率与多账号切换</span>
          </div>
          <button type="button" class="close-btn" id="closeBtn" title="关闭">×</button>
        </header>
        <nav class="tabs" role="tablist">
          <button type="button" class="tab-btn active" data-tab="general">通用与显示</button>
          <button type="button" class="tab-btn" data-tab="thresholds">上下文与预警</button>
          <button type="button" class="tab-btn" data-tab="accounts">账号管理</button>
        </nav>
        <div class="toast" id="modalToast"></div>
        <div class="body">
          <!-- Tab 1: General -->
          <div class="tab-pane active" id="tab-general">
            <div class="card">
              <div class="row">
                <div class="row-info">
                  <span class="row-title">输入框底栏胶囊条</span>
                  <span class="row-desc">在输入框底栏显示核心状态</span>
                </div>
                <label class="switch"><input type="checkbox" id="sShowPill" /><span class="slider-knob"></span></label>
              </div>
              <div class="row">
                <div class="row-info">
                  <span class="row-title">显示 5H / 7D 额度</span>
                  <span class="row-desc">胶囊条显示主模型池剩余占比</span>
                </div>
                <label class="switch"><input type="checkbox" id="sShowQuota" /><span class="slider-knob"></span></label>
              </div>
              <div class="row">
                <div class="row-info">
                  <span class="row-title">显示上下文水位 (CTX)</span>
                  <span class="row-desc">实时显示当前会话 Token 数</span>
                </div>
                <label class="switch"><input type="checkbox" id="sShowCtx" /><span class="slider-knob"></span></label>
              </div>
              <div class="row">
                <div class="row-info">
                  <span class="row-title">显示缓存命中率</span>
                  <span class="row-desc">胶囊条显示当前会话缓存命中率</span>
                </div>
                <label class="switch"><input type="checkbox" id="sShowCache" /><span class="slider-knob"></span></label>
              </div>
            </div>
            <div class="card">
              <div class="row">
                <div class="row-info">
                  <span class="row-title">外观主题</span>
                  <span class="row-desc">控制胶囊与 agy-gauge 设置面板明暗</span>
                </div>
                <div class="seg-group" id="themeGroup">
                  <button type="button" class="seg-btn" data-theme="system">系统</button>
                  <button type="button" class="seg-btn" data-theme="light">浅色</button>
                  <button type="button" class="seg-btn" data-theme="dark">深色</button>
                </div>
              </div>
              <div class="row">
                <div class="row-info">
                  <span class="row-title">轮询间隔</span>
                  <span class="row-desc">刷新本地 Language Server 频率</span>
                </div>
                <div class="range-ctrl">
                  <input type="range" id="sPollSec" min="5" max="60" step="5" />
                  <span class="range-val" id="sPollSecVal">15s</span>
                </div>
              </div>
            </div>
          </div>

          <!-- Tab 2: Thresholds -->
          <div class="tab-pane" id="tab-thresholds">
            <div class="card">
              <div class="row">
                <div class="row-info">
                  <span class="row-title">上下文预警阈值</span>
                  <span class="row-desc">达到后变黄提醒收敛上下文</span>
                </div>
                <div class="range-ctrl">
                  <input type="range" id="sWarnTok" min="20000" max="180000" step="5000" />
                  <span class="range-val" id="sWarnTokVal">80K</span>
                </div>
              </div>
              <div class="row">
                <div class="row-info">
                  <span class="row-title">上下文危险阈值</span>
                  <span class="row-desc">达到后变红提醒新开会话</span>
                </div>
                <div class="range-ctrl">
                  <input type="range" id="sDangerTok" min="40000" max="195000" step="5000" />
                  <span class="range-val" id="sDangerTokVal">120K</span>
                </div>
              </div>
              <div class="row">
                <div class="row-info">
                  <span class="row-title">额度偏低预警</span>
                  <span class="row-desc">5H / 7D 剩余额度低于此值变黄</span>
                </div>
                <div class="range-ctrl">
                  <input type="range" id="sQuotaWarn" min="10" max="60" step="5" />
                  <span class="range-val" id="sQuotaWarnVal">30%</span>
                </div>
              </div>
              <div class="row">
                <div class="row-info">
                  <span class="row-title">额度告急预警</span>
                  <span class="row-desc">5H / 7D 剩余额度低于此值变红</span>
                </div>
                <div class="range-ctrl">
                  <input type="range" id="sQuotaDanger" min="5" max="30" step="5" />
                  <span class="range-val" id="sQuotaDangerVal">15%</span>
                </div>
              </div>
            </div>
          </div>

          <!-- Tab 3: Accounts -->
          <div class="tab-pane" id="tab-accounts">
            <div id="mCurrentSessionBox"></div>
            <div class="card">
              <div class="row">
                <div class="row-info">
                  <span class="row-title">切号后自动重启 Antigravity</span>
                  <span class="row-desc">替换本地凭据后重启使新账号立即生效</span>
                </div>
                <label class="switch"><input type="checkbox" id="sAutoRestart" /><span class="slider-knob"></span></label>
              </div>
            </div>
            <div style="display:flex;flex-direction:column;gap:8px;">
              <span style="font-size:12px;color:var(--muted);font-weight:600;">已保存账号池（AES-256-GCM 加密）</span>
              <div style="display:flex;gap:8px;align-items:center;">
                <input type="text" id="mAccLabelInput" class="acc-input" placeholder="账号简称（可选，默认邮箱前缀）" maxlength="32" />
                <button type="button" class="btn primary" id="mCaptureAccBtn">+ 保存当前账号</button>
              </div>
            </div>
            <div id="mAccList" style="display:flex;flex-direction:column;gap:8px;"></div>
          </div>
        </div>
        <footer class="foot">
          <span id="cdpStatusFoot">内置插件 · 检测中...</span>
          <span id="footHint">已接入原生设置</span>
        </footer>
      </div>
    </div>
  `;

  const $m = (id) => panelShadow.getElementById(id);

  function showToast(msg, isErr = false) {
    const el = $m('modalToast');
    el.textContent = msg;
    el.className = `toast show${isErr ? ' err' : ''}`;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.className = 'toast';
    }, 3200);
  }

  function detectHostTheme(dialogEl) {
    const html = document.documentElement;
    const body = document.body;
    const explicit =
      html?.getAttribute('data-ag-cs-theme') ||
      html?.getAttribute('data-theme') ||
      body?.getAttribute('data-agy-theme') ||
      body?.getAttribute('data-theme') ||
      '';
    if (/dark/i.test(explicit)) return 'dark';
    if (/light/i.test(explicit)) return 'light';
    if (html?.classList?.contains('dark') || body?.classList?.contains('dark')) return 'dark';
    if (html?.classList?.contains('light') || body?.classList?.contains('light')) return 'light';
    const probe = dialogEl || body;
    if (probe && typeof window.getComputedStyle === 'function') {
      const bg = window.getComputedStyle(probe).backgroundColor || '';
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
        return lum < 128 ? 'dark' : 'light';
      }
    }
    return '';
  }

  function applyTheme(mode) {
    if (mode === 'light' || mode === 'dark') {
      panelHost.setAttribute('data-theme', mode);
      return;
    }
    const hostTheme = detectHostTheme(state.attachedCtx?.dialog);
    if (hostTheme === 'light' || hostTheme === 'dark') {
      panelHost.setAttribute('data-theme', hostTheme);
    } else {
      panelHost.removeAttribute('data-theme');
    }
  }

  function renderForm() {
    const s = state.settings;
    if (!s) return;
    applyTheme(s.themeMode || 'system');

    $m('sShowPill').checked = s.showComposerPill !== false;
    $m('sShowQuota').checked = s.showQuotaSegment !== false;
    $m('sShowCtx').checked = s.showContextSegment !== false;
    $m('sShowCache').checked = s.showCacheSegment !== false;
    $m('sAutoRestart').checked = s.autoRestartOnSwitch !== false;

    $m('sPollSec').value = String(s.pollIntervalSeconds || 5);
    $m('sPollSecVal').textContent = `${s.pollIntervalSeconds || 5}s`;
    $m('sWarnTok').value = String(s.contextWarnTokens || 80_000);
    $m('sWarnTokVal').textContent = formatK(s.contextWarnTokens || 80_000);
    $m('sDangerTok').value = String(s.contextDangerTokens || 120_000);
    $m('sDangerTokVal').textContent = formatK(s.contextDangerTokens || 120_000);
    $m('sQuotaWarn').value = String(s.quotaWarnPercent || 30);
    $m('sQuotaWarnVal').textContent = `${s.quotaWarnPercent || 30}%`;
    $m('sQuotaDanger').value = String(s.quotaDangerPercent || 15);
    $m('sQuotaDangerVal').textContent = `${s.quotaDangerPercent || 15}%`;

    panelShadow.querySelectorAll('#themeGroup .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-theme') === (s.themeMode || 'system'));
    });

    const cdpFoot = $m('cdpStatusFoot');
    if (state.cdp && state.cdp.connected) {
      cdpFoot.textContent = `内置插件 · 已连接 (${state.cdp.port})`;
    } else {
      cdpFoot.textContent = '内置插件 · 本地预览';
    }
  }

  function renderAccounts() {
    const sessionBox = $m('mCurrentSessionBox');
    const session = state.accounts && state.accounts.currentSession;

    if (session && (session.email || session.hasCredentials)) {
      const q = session.lastQuota;
      const qStr = q
        ? `5H ${q.fiveHourPercent}%${q.weeklyPercent !== null && q.weeklyPercent !== undefined ? ` · 7D ${q.weeklyPercent}%` : ''}`
        : session.planName || '';
      const badges = (session.sources || [])
        .map((src) => `<span class="src-tag">${escapeHtml(src)}</span>`)
        .join('');
      sessionBox.innerHTML = `
        <div class="session-card">
          <div class="session-head">
            <div>
              <div style="font-size:11px;color:var(--ok);font-weight:600;">● 当前客户端登录账号</div>
              <div class="session-email">${escapeHtml(session.email || '已检测本地会话')}</div>
              <div class="acc-sub">${escapeHtml(qStr)}</div>
            </div>
            ${
              session.isSaved
                ? '<button type="button" class="btn" id="quickSaveSessionBtn">更新快照</button>'
                : '<button type="button" class="btn primary" id="quickSaveSessionBtn">一键入池</button>'
            }
          </div>
          ${badges ? `<div class="session-badges">${badges}</div>` : ''}
        </div>
      `;
      const quickBtn = sessionBox.querySelector('#quickSaveSessionBtn');
      if (quickBtn) {
        quickBtn.addEventListener('click', () => captureAccountFlow());
      }
    } else {
      sessionBox.innerHTML =
        '<div class="row-desc">暂未扫描到本机登录凭据，请先在 Antigravity Desktop 登录账号后点击刷新。</div>';
    }

    const wrap = $m('mAccList');
    const items = (state.accounts && state.accounts.accounts) || [];
    const activeId = state.accounts && state.accounts.activeAccountId;

    if (!items.length) {
      wrap.innerHTML = '<div class="row-desc">账号池为空。先保存当前账号，再退出登录第 2 个账号后再次保存即可一键互切。</div>';
      return;
    }

    wrap.innerHTML = '';
    for (const acc of items) {
      const isActive = acc.id === activeId;
      const q = acc.lastQuota;
      const qText = q
        ? `5H ${q.fiveHourPercent}%${q.weeklyPercent !== null && q.weeklyPercent !== undefined ? ` · 7D ${q.weeklyPercent}%` : ''}`
        : acc.planName || '已保存';
      const card = document.createElement('div');
      card.className = `acc-card${isActive ? ' active' : ''}`;
      card.innerHTML = `
        <div style="min-width:0;">
          <div class="acc-name">${escapeHtml(acc.label)} ${isActive ? '<span style="color:var(--ok);font-size:11px;">● 当前</span>' : ''}</div>
          <div class="acc-sub">${escapeHtml(acc.email)} · ${escapeHtml(qText)}</div>
        </div>
        <div style="display:flex;gap:5px;flex-shrink:0;">
          ${isActive ? '' : `<button type="button" class="btn primary" data-sw="${escapeHtml(acc.id)}">切换</button>`}
          <button type="button" class="btn" data-rm="${escapeHtml(acc.id)}">删除</button>
        </div>
      `;
      wrap.appendChild(card);
    }

    wrap.querySelectorAll('[data-sw]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-sw');
        btn.disabled = true;
        btn.textContent = '切换中...';
        try {
          const res = await fetch(buildApiUrl('/api/accounts/switch'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, restartDesktop: Boolean(state.settings?.autoRestartOnSwitch) }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          showToast(data.message || '已切换账号');
          await loadData();
          window.dispatchEvent(new CustomEvent('agy-gauge:refresh'));
        } catch (err) {
          showToast(`切换失败：${err.message}`, true);
          btn.disabled = false;
          btn.textContent = '切换';
        }
      });
    });

    wrap.querySelectorAll('[data-rm]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-rm');
        const res = await fetch(buildApiUrl('/api/accounts/delete'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id }),
        });
        if (res.ok) {
          showToast('已删除账号快照');
          await loadData();
          window.dispatchEvent(new CustomEvent('agy-gauge:refresh'));
        }
      });
    });
  }

  async function captureAccountFlow() {
    const btn = $m('mCaptureAccBtn');
    const input = $m('mAccLabelInput');
    const defaultLabel = state.accounts?.currentSession?.email
      ? state.accounts.currentSession.email.split('@')[0]
      : '';
    const label = (input && input.value.trim()) || defaultLabel;
    if (btn) {
      btn.disabled = true;
      btn.textContent = '保存中...';
    }
    try {
      const res = await fetch(buildApiUrl('/api/accounts/capture'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (input) input.value = '';
      showToast(data.message || '已保存当前账号');
      await loadData();
      window.dispatchEvent(new CustomEvent('agy-gauge:refresh'));
    } catch (err) {
      showToast(`保存失败：${err.message}`, true);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '+ 保存当前账号';
      }
    }
  }

  async function savePatch(patch) {
    try {
      const res = await fetch(buildApiUrl('/api/settings'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.settings = data.settings;
      renderForm();
      window.dispatchEvent(
        new CustomEvent('agy-gauge:settings-updated', { detail: data.settings }),
      );
    } catch (err) {
      showToast(`保存失败：${err.message}`, true);
    }
  }

  async function loadData() {
    try {
      const res = await fetch(buildApiUrl('/api/status'));
      if (!res.ok) return;
      const data = await res.json();
      state.settings = data.settings;
      state.accounts = data.accounts;
      state.cdp = data.cdp;
      renderForm();
      renderAccounts();
    } catch {
      // ignore transient offline error
    }
  }

  function switchTab(tabName) {
    if (!tabName) return;
    state.activeTab = tabName;
    panelShadow.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-tab') === tabName);
    });
    panelShadow.querySelectorAll('.tab-pane').forEach((pane) => {
      pane.classList.toggle('active', pane.id === `tab-${tabName}`);
    });
  }

  // --- Native Antigravity Settings Dialog Detection & Injection ---

  function isVisibleElement(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!r) return true;
    return r.width > 0 && r.height > 0;
  }

  function countSettingsKeywordHits(buttons) {
    let hits = 0;
    const matched = new Set();
    for (const btn of buttons) {
      const txt = String(btn.textContent || '').trim().toLowerCase();
      if (!txt || txt.length > 48) continue;
      for (const kw of SETTINGS_NAV_KEYWORDS) {
        if (txt === kw || txt.includes(kw)) {
          if (!matched.has(kw)) {
            matched.add(kw);
            hits += 1;
          }
          break;
        }
      }
    }
    return hits;
  }

  function collectNativeNavButtons(container) {
    if (!container) return [];
    return Array.from(container.querySelectorAll('button, [role="tab"], a, [role="button"]')).filter((el) => {
      if (el.closest('[data-agy-gauge-owned="1"]')) return false;
      const role = el.getAttribute('role') || '';
      if (role === 'switch' || role === 'checkbox' || role === 'radio') return false;
      const txt = String(el.textContent || '').trim();
      if (!txt || txt.length > 48) return false;
      if (/^(×|✕|x|close|关闭)$/i.test(txt)) return false;
      const aria = String(el.getAttribute('aria-label') || '');
      if (/^(close|关闭)$/i.test(aria.trim())) return false;
      return isVisibleElement(el);
    });
  }

  function findCloseButton(root) {
    if (!root) return null;
    return (
      root.querySelector(
        'button[aria-label*="close" i], button[aria-label*="关闭"], button[data-slot="dialog-close"]',
      ) || null
    );
  }

  function resolveInsertionTarget(navColumn, navButtons) {
    // Prefer the list container that owns the majority of category nav buttons
    // (avoids appending next to an isolated bottom "Sign out" button).
    const counts = new Map();
    for (const btn of navButtons) {
      const holder = btn.parentElement && btn.parentElement.tagName === 'LI'
        ? btn.parentElement.parentElement
        : btn.parentElement;
      if (!holder) continue;
      counts.set(holder, (counts.get(holder) || 0) + 1);
    }
    let bestParent = navColumn;
    let bestCount = -1;
    for (const [parent, count] of counts.entries()) {
      if (count > bestCount) {
        bestCount = count;
        bestParent = parent;
      }
    }
    const itemsInBest = navButtons.filter((btn) => {
      const holder = btn.parentElement && btn.parentElement.tagName === 'LI'
        ? btn.parentElement.parentElement
        : btn.parentElement;
      return holder === bestParent;
    });
    const lastItem = itemsInBest[itemsInBest.length - 1] || navButtons[navButtons.length - 1] || null;
    const wrapInLi = Boolean(lastItem && lastItem.parentElement && lastItem.parentElement.tagName === 'LI');
    return { navList: bestParent, itemsInBest, lastItem, wrapInLi };
  }

  function isIgnoredDialog(dlg) {
    if (!dlg) return true;
    if (dlg.closest('[data-agy-gauge-owned="1"]')) return true;
    if (dlg.classList && dlg.classList.contains('agy-overlay')) return true;
    const tid = dlg.getAttribute('data-testid') || '';
    if (tid === 'agy-account-popover' || tid.includes('popover') || tid.includes('menu')) return true;
    return false;
  }

  function findNativeSettingsDialog() {
    // 1. Explicit preview/test contract
    const explicitDlg = document.querySelector('[data-agy-native-settings-dialog]');
    if (explicitDlg && isVisibleElement(explicitDlg)) {
      const navList = explicitDlg.querySelector('[data-agy-native-settings-nav]');
      const contentPane = explicitDlg.querySelector('[data-agy-native-settings-content]');
      if (navList && contentPane && contentPane.parentElement) {
        const navButtons = collectNativeNavButtons(navList);
        return {
          dialog: explicitDlg,
          navColumn: navList,
          navList,
          contentPane,
          splitParent: contentPane.parentElement,
          navButtons,
          wrapInLi: Boolean(navButtons[0]?.parentElement?.tagName === 'LI'),
          lastItem: navButtons[navButtons.length - 1] || null,
        };
      }
    }

    const candidates = Array.from(
      document.querySelectorAll('[role="dialog"], [aria-modal="true"], .agy-dialog'),
    ).filter((el) => !isIgnoredDialog(el) && isVisibleElement(el));

    let bestMatch = null;
    let bestScore = 0;

    for (const dlg of candidates) {
      const dlgRect = dlg.getBoundingClientRect();
      if (dlgRect.width < 420 || dlgRect.height < 260) continue;

      const isPrismTagged = dlg.getAttribute('data-ag-cs-settings-dlg') === '1';
      const titleMatch = SETTINGS_TITLE_RE.test(
        `${dlg.getAttribute('aria-label') || ''} ${(dlg.querySelector('h1, h2, [role="heading"]')?.textContent || '')}`,
      );

      // Walk split containers inside the dialog (including dlg itself, up to depth 4)
      const queue = [{ el: dlg, depth: 0 }];
      while (queue.length > 0) {
        const { el: parent, depth } = queue.shift();
        const children = Array.from(parent.children).filter(
          (ch) =>
            ch.tagName !== 'STYLE' &&
            ch.tagName !== 'SCRIPT' &&
            !ch.hasAttribute('data-agy-gauge-owned') &&
            isVisibleElement(ch),
        );

        if (children.length >= 2) {
          for (let i = 0; i < children.length; i += 1) {
            const navCol = children[i];
            const navRect = navCol.getBoundingClientRect();
            const isLeftColumn =
              navRect.width >= 96 &&
              navRect.width <= dlgRect.width * 0.45 &&
              navRect.height >= 150 &&
              navRect.left - dlgRect.left <= 96;
            const isTopTablist =
              navCol.getAttribute('role') === 'tablist' &&
              navRect.height >= 28 &&
              navRect.height <= 72 &&
              navRect.width >= dlgRect.width * 0.45;

            if (!isLeftColumn && !isTopTablist) continue;

            const contentCol = children.find((sib) => {
              if (sib === navCol) return false;
              const sr = sib.getBoundingClientRect();
              if (isLeftColumn) {
                return (
                  sr.left >= navRect.right - 20 &&
                  sr.width >= dlgRect.width * 0.42 &&
                  sr.height >= 150
                );
              }
              return (
                sr.top >= navRect.bottom - 12 &&
                sr.width >= dlgRect.width * 0.5 &&
                sr.height >= 150
              );
            });
            if (!contentCol) continue;

            const navButtons = collectNativeNavButtons(navCol);
            if (navButtons.length < 3) continue;

            const kwHits = countSettingsKeywordHits(navButtons);
            const hasPrismNav =
              navCol.getAttribute('data-ag-cs-settings-nav') === '1' ||
              Boolean(navCol.querySelector('[data-ag-cs-settings-nav="1"]'));

            let score = kwHits * 3 + (isLeftColumn ? 3 : 1);
            if (isPrismTagged || hasPrismNav) score += 8;
            if (titleMatch) score += 3;

            const qualified =
              kwHits >= 2 ||
              ((isPrismTagged || hasPrismNav) && navButtons.length >= 3) ||
              (titleMatch && isLeftColumn && navButtons.length >= 4);

            if (qualified && score > bestScore) {
              const ins = resolveInsertionTarget(navCol, navButtons);
              bestScore = score;
              bestMatch = {
                dialog: dlg,
                navColumn: navCol,
                navList: ins.navList,
                contentPane: contentCol,
                splitParent: parent,
                navButtons,
                wrapInLi: ins.wrapInLi,
                lastItem: ins.lastItem,
              };
            }
          }
        }

        if (depth < 6) {
          for (const ch of children) {
            queue.push({ el: ch, depth: depth + 1 });
          }
        }
      }
    }

    return bestMatch;
  }

  function isPeerActive(btn) {
    if (!btn) return false;
    return (
      btn.getAttribute('aria-selected') === 'true' ||
      btn.getAttribute('aria-current') === 'page' ||
      btn.getAttribute('data-state') === 'active' ||
      btn.getAttribute('data-active') === 'true' ||
      btn.getAttribute('data-ag-cs-nav-active') === '1'
    );
  }

  function createNativeNavButton(peerButtons) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = NAV_ITEM_ID;
    btn.setAttribute('data-agy-gauge-owned', '1');
    btn.setAttribute('aria-selected', 'false');
    btn.setAttribute('title', 'agy-gauge 插件设置');

    // Align basic metrics with an inactive native peer button when available
    const samplePeer = peerButtons.find((b) => !isPeerActive(b)) || peerButtons[0];
    if (samplePeer && window.getComputedStyle) {
      const cs = window.getComputedStyle(samplePeer);
      if (cs.fontSize && cs.fontSize !== '0px') btn.style.fontSize = cs.fontSize;
      if (cs.borderRadius && cs.borderRadius !== '0px') btn.style.borderRadius = cs.borderRadius;
      const h = parseFloat(cs.height);
      if (Number.isFinite(h) && h >= 26 && h <= 46) btn.style.minHeight = `${Math.round(h)}px`;
      const pl = parseFloat(cs.paddingLeft);
      const pr = parseFloat(cs.paddingRight);
      if (Number.isFinite(pl) && pl >= 6 && pl <= 20) btn.style.paddingLeft = `${Math.round(pl)}px`;
      if (Number.isFinite(pr) && pr >= 6 && pr <= 20) btn.style.paddingRight = `${Math.round(pr)}px`;
    }

    btn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M12 14l4-4"></path>' +
      '<path d="M3.34 19a10 10 0 1 1 17.32 0"></path>' +
      '</svg>' +
      '<span>agy-gauge</span>';
    return btn;
  }

  function markNativePeers(navColumn) {
    const peers = collectNativeNavButtons(navColumn);
    for (const peer of peers) {
      if (peer.getAttribute('data-agy-gauge-native-nav-peer') !== '1') {
        peer.setAttribute('data-agy-gauge-native-nav-peer', '1');
      }
    }
    return peers;
  }

  function deactivateInNativeDialog() {
    const ctx = state.attachedCtx;
    if (!ctx) return;

    ctx.dialog?.removeAttribute?.('data-agy-gauge-tab-active');
    if (ctx.navBtn) {
      ctx.navBtn.removeAttribute('data-active');
      ctx.navBtn.setAttribute('aria-selected', 'false');
      ctx.navBtn.removeAttribute('data-ag-cs-nav-active');
    }
    if (panelHost.parentElement && state.mode === 'embedded') {
      panelHost.remove();
    }
    if (ctx.contentPane && ctx.savedContentDisplay !== null) {
      ctx.contentPane.style.display = ctx.savedContentDisplay;
      ctx.savedContentDisplay = null;
    }
    if (state.mode === 'embedded') {
      state.mode = 'closed';
      state.open = false;
      panelHost.setAttribute('data-mode', 'closed');
      panelHost.removeAttribute('data-external-close');
      panelHost.removeAttribute('data-show-embedded-close');
    }
  }

  function activateInNativeDialog(ctx, tabName) {
    if (!ctx || !ctx.dialog?.isConnected || !ctx.contentPane?.isConnected || !ctx.splitParent?.isConnected) {
      return false;
    }
    if (state.mode === 'modal') {
      closeModalFallback();
    }
    if (tabName) switchTab(tabName);

    markNativePeers(ctx.navColumn);
    ctx.dialog.setAttribute('data-agy-gauge-tab-active', '1');
    ctx.navBtn.setAttribute('data-active', '1');
    ctx.navBtn.setAttribute('aria-selected', 'true');
    ctx.navBtn.setAttribute('data-ag-cs-nav-active', '1');

    if (ctx.savedContentDisplay === null) {
      ctx.savedContentDisplay = ctx.contentPane.style.display || '';
    }
    ctx.contentPane.style.display = 'none';

    const closeInsideContent = findCloseButton(ctx.contentPane);
    const closeInDialog = findCloseButton(ctx.dialog);
    const hasExternalClose = Boolean(closeInDialog && !ctx.contentPane.contains(closeInDialog));
    ctx.hasNativeCloseInside = Boolean(closeInsideContent && !hasExternalClose);

    panelHost.setAttribute('data-mode', 'embedded');
    if (hasExternalClose) {
      panelHost.setAttribute('data-external-close', '1');
    } else {
      panelHost.removeAttribute('data-external-close');
    }
    if (ctx.hasNativeCloseInside) {
      panelHost.setAttribute('data-show-embedded-close', '1');
    } else {
      panelHost.removeAttribute('data-show-embedded-close');
    }
    $m('footHint').textContent = '原生设置内嵌视图';

    if (panelHost.parentElement !== ctx.splitParent || ctx.contentPane.nextSibling !== panelHost) {
      ctx.splitParent.insertBefore(panelHost, ctx.contentPane.nextSibling);
    }

    state.mode = 'embedded';
    state.open = true;
    applyTheme(state.settings?.themeMode || 'system');
    loadData();
    return true;
  }

  function detachNativeContext() {
    const ctx = state.attachedCtx;
    if (!ctx) return;

    deactivateInNativeDialog();

    if (ctx.dialog) {
      ctx.dialog.removeEventListener('click', ctx.onDialogClick, true);
      ctx.dialog.removeEventListener('keydown', ctx.onDialogKeydown, true);
      ctx.dialog.removeAttribute('data-agy-gauge-tab-active');
      ctx.dialog.querySelectorAll('[data-agy-gauge-native-nav-peer="1"]').forEach((el) => {
        el.removeAttribute('data-agy-gauge-native-nav-peer');
      });
    }
    if (ctx.navWrapper && ctx.navWrapper.isConnected) {
      ctx.navWrapper.remove();
    } else if (ctx.navBtn && ctx.navBtn.isConnected) {
      ctx.navBtn.remove();
    }
    state.attachedCtx = null;
  }

  function attachToNativeSettings(found) {
    ensureHostStyle();
    const peers = markNativePeers(found.navColumn);
    const navBtn = createNativeNavButton(peers);

    let navWrapper = navBtn;
    if (found.wrapInLi) {
      const li = document.createElement('li');
      li.setAttribute('data-agy-gauge-owned', '1');
      li.style.listStyle = 'none';
      li.appendChild(navBtn);
      navWrapper = li;
    }

    const insertAfterNode = found.wrapInLi ? found.lastItem?.parentElement : found.lastItem;
    if (insertAfterNode && insertAfterNode.parentElement === found.navList) {
      found.navList.insertBefore(navWrapper, insertAfterNode.nextSibling);
    } else {
      found.navList.appendChild(navWrapper);
    }

    const ctx = {
      dialog: found.dialog,
      navColumn: found.navColumn,
      navList: found.navList,
      contentPane: found.contentPane,
      splitParent: found.splitParent,
      navBtn,
      navWrapper,
      savedContentDisplay: null,
      hasNativeCloseInside: false,
      onDialogClick: null,
      onDialogKeydown: null,
    };

    navBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      activateInNativeDialog(ctx);
    });

    ctx.onDialogClick = (e) => {
      if (state.mode !== 'embedded' || state.attachedCtx !== ctx) return;
      const target = e.target;
      if (!target || typeof target.closest !== 'function') return;
      if (target.closest('[data-agy-gauge-owned="1"]')) return;
      if (target.closest('[data-agy-gauge-native-nav-peer="1"]')) {
        deactivateInNativeDialog();
        return;
      }
      if (ctx.navColumn.contains(target) && target.closest('button, [role="tab"], a')) {
        deactivateInNativeDialog();
      }
    };

    ctx.onDialogKeydown = (e) => {
      if (state.mode !== 'embedded' || state.attachedCtx !== ctx) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const target = e.target;
      if (!target || typeof target.closest !== 'function') return;
      if (target.closest('[data-agy-gauge-owned="1"]')) return;
      if (ctx.navColumn.contains(target) && target.closest('button, [role="tab"], a')) {
        deactivateInNativeDialog();
      }
    };

    found.dialog.addEventListener('click', ctx.onDialogClick, true);
    found.dialog.addEventListener('keydown', ctx.onDialogKeydown, true);

    state.attachedCtx = ctx;
    return ctx;
  }

  function consumePendingAutoSelect(ctx) {
    const pending = state.pendingAutoSelect;
    if (!pending) return;
    if (pending.fallbackTimer) clearTimeout(pending.fallbackTimer);
    state.pendingAutoSelect = null;
    if (Date.now() <= pending.expiresAt) {
      activateInNativeDialog(ctx, pending.tabName);
    }
  }

  function syncNativeSettingsIntegration() {
    if (state.destroyed) return;

    // Clean up if previously attached dialog was closed or unmounted
    if (state.attachedCtx && !state.attachedCtx.dialog.isConnected) {
      detachNativeContext();
    }

    // If still attached, ensure our nav item wasn't wiped by a React re-render
    if (state.attachedCtx) {
      const ctx = state.attachedCtx;
      if (!ctx.navBtn.isConnected || !ctx.navList.isConnected || !ctx.contentPane.isConnected) {
        const wasEmbedded = state.mode === 'embedded';
        detachNativeContext();
        const rediscovered = findNativeSettingsDialog();
        if (rediscovered) {
          const nextCtx = attachToNativeSettings(rediscovered);
          if (wasEmbedded) activateInNativeDialog(nextCtx, state.activeTab);
          else consumePendingAutoSelect(nextCtx);
        }
      } else {
        consumePendingAutoSelect(ctx);
      }
      return;
    }

    const found = findNativeSettingsDialog();
    if (!found) return;
    const ctx = attachToNativeSettings(found);
    consumePendingAutoSelect(ctx);
  }

  function scheduleSync() {
    if (state.destroyed || state.syncRafId !== null) return;
    const schedule = typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame
      : (fn) => setTimeout(fn, 16);
    state.syncRafId = schedule(() => {
      state.syncRafId = null;
      syncNativeSettingsIntegration();
    });
  }

  // --- Centered Modal Fallback (only when native Settings dialog is unavailable) ---

  function openModalFallback(tabName) {
    if (tabName) switchTab(tabName);
    if (state.mode === 'embedded') {
      deactivateInNativeDialog();
    }
    panelHost.setAttribute('data-mode', 'modal');
    panelHost.removeAttribute('data-external-close');
    $m('footHint').textContent = 'Esc 关闭';
    if (!panelHost.isConnected) {
      document.body.appendChild(panelHost);
    }
    state.mode = 'modal';
    state.open = true;
    applyTheme(state.settings?.themeMode || 'system');
    loadData();
  }

  function closeModalFallback() {
    if (state.mode !== 'modal') return;
    state.mode = 'closed';
    state.open = false;
    panelHost.setAttribute('data-mode', 'closed');
    if (panelHost.isConnected) panelHost.remove();
  }

  function findNativeSettingsTrigger() {
    return (
      document.querySelector('[data-testid="settings-button"]') ||
      document.querySelector('[data-agy-native-settings-trigger]') ||
      null
    );
  }

  function open(tabName) {
    syncNativeSettingsIntegration();

    // 1. Native Settings dialog is already open -> switch straight to agy-gauge item
    if (state.attachedCtx && state.attachedCtx.dialog.isConnected) {
      activateInNativeDialog(state.attachedCtx, tabName);
      return;
    }

    // 2. Try opening native Settings via host button and auto-selecting agy-gauge
    const nativeTrigger = findNativeSettingsTrigger();
    if (nativeTrigger) {
      if (state.pendingAutoSelect?.fallbackTimer) {
        clearTimeout(state.pendingAutoSelect.fallbackTimer);
      }
      const fallbackTimer = setTimeout(() => {
        if (state.pendingAutoSelect) {
          const tab = state.pendingAutoSelect.tabName;
          state.pendingAutoSelect = null;
          if (state.mode !== 'embedded') {
            openModalFallback(tab);
          }
        }
      }, 500);
      state.pendingAutoSelect = {
        tabName: tabName || null,
        expiresAt: Date.now() + 2500,
        fallbackTimer,
      };
      nativeTrigger.click();
      scheduleSync();
      return;
    }

    // 3. Fallback centered modal (e.g. standalone preview without native Settings button)
    openModalFallback(tabName);
  }

  function close() {
    if (state.pendingAutoSelect?.fallbackTimer) {
      clearTimeout(state.pendingAutoSelect.fallbackTimer);
      state.pendingAutoSelect = null;
    }
    if (state.mode === 'modal') {
      closeModalFallback();
      return;
    }
    if (state.mode === 'embedded' && state.attachedCtx) {
      const ctx = state.attachedCtx;
      const closeBtn = findCloseButton(ctx.contentPane) || findCloseButton(ctx.dialog);
      deactivateInNativeDialog();
      if (closeBtn) closeBtn.click();
    }
  }

  // --- Event Bindings ---

  $m('closeBtn').addEventListener('click', close);
  $m('backdrop').addEventListener('click', (e) => {
    if (state.mode === 'modal' && e.target === $m('backdrop')) {
      closeModalFallback();
    }
  });

  const onKeyDown = (e) => {
    if (e.key === 'Escape' && state.mode === 'modal') {
      closeModalFallback();
    }
  };
  document.addEventListener('keydown', onKeyDown);

  panelShadow.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
  });

  $m('sShowPill').addEventListener('change', (e) => savePatch({ showComposerPill: e.target.checked }));
  $m('sShowQuota').addEventListener('change', (e) => savePatch({ showQuotaSegment: e.target.checked }));
  $m('sShowCtx').addEventListener('change', (e) => savePatch({ showContextSegment: e.target.checked }));
  $m('sShowCache').addEventListener('change', (e) => savePatch({ showCacheSegment: e.target.checked }));
  $m('sAutoRestart').addEventListener('change', (e) => savePatch({ autoRestartOnSwitch: e.target.checked }));

  panelShadow.querySelectorAll('#themeGroup .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => savePatch({ themeMode: btn.getAttribute('data-theme') }));
  });

  const bindRange = (id, valId, key, formatter) => {
    const input = $m(id);
    input.addEventListener('input', () => {
      $m(valId).textContent = formatter(Number(input.value));
    });
    input.addEventListener('change', () => {
      savePatch({ [key]: Number(input.value) });
    });
  };
  bindRange('sPollSec', 'sPollSecVal', 'pollIntervalSeconds', (v) => `${v}s`);
  bindRange('sWarnTok', 'sWarnTokVal', 'contextWarnTokens', (v) => formatK(v));
  bindRange('sDangerTok', 'sDangerTokVal', 'contextDangerTokens', (v) => formatK(v));
  bindRange('sQuotaWarn', 'sQuotaWarnVal', 'quotaWarnPercent', (v) => `${v}%`);
  bindRange('sQuotaDanger', 'sQuotaDangerVal', 'quotaDangerPercent', (v) => `${v}%`);

  $m('mCaptureAccBtn').addEventListener('click', () => captureAccountFlow());

  const onReconnect = (e) => {
    const detail = e?.detail || {};
    if (detail.apiBaseUrl) apiBase = detail.apiBaseUrl;
    if (typeof detail.uiToken === 'string') uiToken = detail.uiToken;
    if (state.open) loadData();
  };
  window.addEventListener('agy-gauge:reconnect', onReconnect);

  const isOwnMutation = (m) => {
    const t = m.target;
    if (t && t.nodeType === 1 && t.closest && t.closest('[data-agy-gauge-owned="1"]')) return true;
    const nodes = [...(m.addedNodes || []), ...(m.removedNodes || [])];
    return (
      nodes.length > 0 &&
      nodes.every((n) => n && n.nodeType === 1 && n.getAttribute && n.getAttribute('data-agy-gauge-owned') === '1')
    );
  };

  syncNativeSettingsIntegration();
  const obs = new MutationObserver((mutations) => {
    if (mutations.every(isOwnMutation)) return;
    scheduleSync();
  });
  obs.observe(document.documentElement, { childList: true, subtree: true });

  window.__AGY_GAUGE_SETTINGS__ = {
    open,
    close,
    syncNativeSettings: syncNativeSettingsIntegration,
    destroy: () => {
      state.destroyed = true;
      obs.disconnect();
      if (state.syncRafId !== null) {
        if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(state.syncRafId);
        else clearTimeout(state.syncRafId);
        state.syncRafId = null;
      }
      if (state.pendingAutoSelect?.fallbackTimer) {
        clearTimeout(state.pendingAutoSelect.fallbackTimer);
        state.pendingAutoSelect = null;
      }
      if (state.toastTimer) clearTimeout(state.toastTimer);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('agy-gauge:reconnect', onReconnect);
      detachNativeContext();
      closeModalFallback();
      const st = document.getElementById(NAV_STYLE_ID);
      if (st) st.remove();
      panelHost.remove();
    },
  };
})();
