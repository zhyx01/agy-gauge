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
    usageRange: 'all',
    usageSubView: 'summary', // 'summary' | 'anomalies'
    anomalyKindFilter: 'all', // 'all' | 'cleared' | 'dropped' | 'missed'
    anomalyModelFilter: 'all',
    expandedAnomalyId: '',
    usageData: null,
    usageLoading: false,
    addConfirmOpen: false,
    editingAccountId: '',
    settings: null,
    accounts: null,
    update: null,
    checkingUpdate: false,
    installingUpdate: false,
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
    if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 1000) {
      const k = n / 1000;
      return k >= 100 ? `${Math.round(k)}K` : `${Number(k.toFixed(1))}K`;
    }
    return String(Math.round(n));
  }

  function formatCompactReset(isoTime) {
    if (!isoTime) return '';
    const ts = Date.parse(isoTime);
    if (!Number.isFinite(ts)) return '';
    const diffSec = Math.round((ts - Date.now()) / 1000);
    if (diffSec <= 0) return '已重置';
    const d = Math.floor(diffSec / 86400);
    const h = Math.floor((diffSec % 86400) / 3600);
    const m = Math.floor((diffSec % 3600) / 60);
    if (d > 0) return `${d}d${h}h`;
    if (h > 0) return `${h}h${m}m`;
    return `${Math.max(1, m)}m`;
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
        --m3-ease: cubic-bezier(0.2, 0, 0, 1);
        --m3-surface: #ffffff;
        --bg: rgba(248, 250, 253, 0.99);
        --sub: #e9eef6;
        --card-bg: #f0f4f9;
        --border: #d3dbe5;
        --outline: #747775;
        --text: #1f1f1f;
        --muted: #444746;
        --accent: #0b57d0;
        --m3-on-primary: #ffffff;
        --accent-soft: #d3e3fd;
        --m3-on-primary-container: #041e49;
        --m3-secondary-container: #c2e7ff;
        --m3-on-secondary-container: #001d35;
        --ok: #146c2e;
        --ok-bar: #1e8e3e;
        --ok-soft: #c4eed0;
        --on-ok-soft: #072711;
        --warn: #b06000;
        --warn-bar: #f29900;
        --warn-soft: #feefc3;
        --on-warn-soft: #3f2300;
        --danger: #b3261e;
        --danger-bar: #d93025;
        --danger-soft: #f9dedc;
        --on-danger-soft: #410e0b;
        --track: #dde3ea;
        --btn-bg: #e9eef6;
        --state-hover: rgba(31, 31, 31, 0.06);
        --shadow: 0 22px 54px rgba(11, 31, 68, 0.18), 0 4px 14px rgba(11, 31, 68, 0.08);
        font-family: var(--font-ui);
        -webkit-font-smoothing: antialiased;
        text-rendering: optimizeLegibility;
        color: var(--text);
        box-sizing: border-box;
      }
      :host([data-theme="dark"]) {
        --m3-surface: #131314;
        --bg: rgba(27, 28, 30, 0.99);
        --sub: #282a2e;
        --card-bg: #202225;
        --border: #3b3f46;
        --outline: #8e918f;
        --text: #e3e3e3;
        --muted: #c4c7c5;
        --accent: #a8c7fa;
        --m3-on-primary: #062e6f;
        --accent-soft: #0842a0;
        --m3-on-primary-container: #d3e3fd;
        --m3-secondary-container: #004a77;
        --m3-on-secondary-container: #c2e7ff;
        --ok: #6dd58c;
        --ok-bar: #34a853;
        --ok-soft: #0f5223;
        --on-ok-soft: #c4eed0;
        --warn: #fdd663;
        --warn-bar: #fbbc04;
        --warn-soft: #563800;
        --on-warn-soft: #feefc3;
        --danger: #f2b8b5;
        --danger-bar: #f28b82;
        --danger-soft: #8c1d18;
        --on-danger-soft: #f9dedc;
        --track: #33363b;
        --btn-bg: #282a2e;
        --state-hover: rgba(227, 227, 227, 0.08);
        --shadow: 0 24px 56px rgba(0, 0, 0, 0.62), 0 0 0 1px rgba(255, 255, 255, 0.06);
      }
      @media (prefers-color-scheme: dark) {
        :host(:not([data-theme="light"])) {
          --m3-surface: #131314;
          --bg: rgba(27, 28, 30, 0.99);
          --sub: #282a2e;
          --card-bg: #202225;
          --border: #3b3f46;
          --outline: #8e918f;
          --text: #e3e3e3;
          --muted: #c4c7c5;
          --accent: #a8c7fa;
          --m3-on-primary: #062e6f;
          --accent-soft: #0842a0;
          --m3-on-primary-container: #d3e3fd;
          --m3-secondary-container: #004a77;
          --m3-on-secondary-container: #c2e7ff;
          --ok: #6dd58c;
          --ok-bar: #34a853;
          --ok-soft: #0f5223;
          --on-ok-soft: #c4eed0;
          --warn: #fdd663;
          --warn-bar: #fbbc04;
          --warn-soft: #563800;
          --on-warn-soft: #feefc3;
          --danger: #f2b8b5;
          --danger-bar: #f28b82;
          --danger-soft: #8c1d18;
          --on-danger-soft: #f9dedc;
          --track: #33363b;
          --btn-bg: #282a2e;
          --state-hover: rgba(227, 227, 227, 0.08);
          --shadow: 0 24px 56px rgba(0, 0, 0, 0.62), 0 0 0 1px rgba(255, 255, 255, 0.06);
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
        padding: 20px 24px 12px;
        border-bottom: none;
      }
      :host([data-mode="embedded"][data-external-close="1"]) .head {
        padding-right: 52px;
      }
      :host([data-mode="embedded"]:not([data-show-embedded-close="1"])) .close-btn {
        display: none;
      }
      :host([data-mode="embedded"]) .tabs {
        margin: 0 24px;
        border-radius: 999px;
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
        background: rgba(15, 23, 42, 0.42);
        backdrop-filter: blur(5px);
      }
      :host([data-mode="modal"]) .panel {
        width: min(560px, calc(100vw - 32px));
        max-height: min(660px, 86vh);
        background: var(--bg);
        border: 1px solid var(--border);
        border-radius: 28px;
        box-shadow: var(--shadow);
        backdrop-filter: blur(18px);
        animation: modalIn 0.16s var(--m3-ease);
      }
      @keyframes modalIn {
        from { opacity: 0; transform: translateY(8px) scale(0.985); }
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
        padding: 18px 20px 10px;
        flex-shrink: 0;
      }
      .head-text { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
      .head-title { font-size: 17px; font-weight: 700; letter-spacing: -0.015em; display: flex; align-items: center; gap: 8px; }
      .head-sub { font-size: 12px; color: var(--muted); }
      .close-btn {
        border: none;
        background: transparent;
        color: var(--muted);
        font-size: 18px;
        width: 32px;
        height: 32px;
        border-radius: 999px;
        cursor: pointer;
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        transition: background-color 0.15s var(--m3-ease), color 0.15s var(--m3-ease);
      }
      .close-btn:hover { background: var(--sub); color: var(--text); }

      /* M3 Segmented Pill Tabs */
      .tabs {
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 4px;
        padding: 4px;
        margin: 6px 20px 0;
        background: var(--sub);
        border-radius: 999px;
        flex-shrink: 0;
      }
      .tab-btn {
        border: none;
        background: transparent;
        color: var(--muted);
        height: 32px;
        padding: 0 10px;
        border-radius: 999px;
        font-family: var(--font-ui);
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        transition: background-color 0.16s var(--m3-ease), color 0.16s var(--m3-ease);
      }
      .tab-btn:hover { color: var(--text); background: var(--state-hover); }
      .tab-btn.active {
        background: var(--m3-secondary-container);
        color: var(--m3-on-secondary-container);
        font-weight: 600;
      }

      .toast {
        margin: 10px 20px 0;
        padding: 8px 13px;
        border-radius: 14px;
        font-size: 12px;
        font-weight: 500;
        background: var(--accent-soft);
        color: var(--m3-on-primary-container);
        display: none;
        flex-shrink: 0;
      }
      .toast.show { display: block; }
      .toast.err { background: var(--danger-soft); color: var(--on-danger-soft); }

      .body {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        padding: 14px 20px 18px;
      }
      .body::-webkit-scrollbar { width: 6px; }
      .body::-webkit-scrollbar-thumb { background: var(--border); border-radius: 999px; }
      .body::-webkit-scrollbar-track { background: transparent; }
      .tab-pane { display: none; flex-direction: column; gap: 13px; }
      .tab-pane.active { display: flex; }

      /* M3 Tonal Grouped Card */
      .card {
        border: none;
        border-radius: 18px;
        background: var(--card-bg);
        padding: 4px 16px;
      }
      .row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 14px;
        padding: 12px 0;
        border-bottom: 1px solid var(--border);
      }
      .row:last-child { border-bottom: none; }
      .row-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .row-title { font-size: 13px; font-weight: 600; }
      .row-desc { font-size: 11.5px; color: var(--muted); line-height: 1.45; }

      /* Authentic M3 Switch */
      .switch { position: relative; width: 46px; height: 26px; flex-shrink: 0; }
      .switch input { opacity: 0; width: 0; height: 0; }
      .slider-knob {
        position: absolute;
        inset: 0;
        background: var(--track);
        border: 2px solid var(--outline);
        border-radius: 999px;
        cursor: pointer;
        transition: background-color 0.2s var(--m3-ease), border-color 0.2s var(--m3-ease);
      }
      .slider-knob::before {
        content: "";
        position: absolute;
        width: 14px;
        height: 14px;
        left: 4px;
        top: 50%;
        transform: translateY(-50%);
        border-radius: 50%;
        background: var(--outline);
        transition: all 0.2s var(--m3-ease);
      }
      .switch input:checked + .slider-knob {
        background: var(--accent);
        border-color: var(--accent);
      }
      .switch input:checked + .slider-knob::before {
        width: 18px;
        height: 18px;
        left: 22px;
        background: var(--m3-on-primary);
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22);
      }

      /* M3 Segmented Group */
      .seg-group {
        display: inline-flex;
        background: var(--sub);
        padding: 3px;
        border-radius: 999px;
        gap: 3px;
        flex-shrink: 0;
      }
      .seg-btn {
        border: none;
        background: transparent;
        color: var(--muted);
        font-family: var(--font-ui);
        font-size: 12px;
        font-weight: 500;
        padding: 5px 11px;
        border-radius: 999px;
        cursor: pointer;
        transition: all 0.15s var(--m3-ease);
      }
      .seg-btn:hover { color: var(--text); background: var(--state-hover); }
      .seg-btn.active {
        background: var(--m3-secondary-container);
        color: var(--m3-on-secondary-container);
        font-weight: 600;
      }

      /* M3 Slider */
      .range-ctrl { display: flex; align-items: center; gap: 11px; min-width: 176px; }
      .range-ctrl input[type="range"] {
        flex: 1;
        -webkit-appearance: none;
        appearance: none;
        height: 6px;
        border-radius: 999px;
        background: var(--track);
        outline: none;
        cursor: pointer;
      }
      .range-ctrl input[type="range"]::-webkit-slider-thumb {
        -webkit-appearance: none;
        appearance: none;
        width: 17px;
        height: 17px;
        border-radius: 50%;
        background: var(--accent);
        border: 2.5px solid var(--card-bg);
        box-shadow: 0 1px 4px rgba(0, 0, 0, 0.24);
        cursor: pointer;
        transition: transform 0.14s var(--m3-ease);
      }
      .range-ctrl input[type="range"]::-webkit-slider-thumb:hover { transform: scale(1.12); }
      .range-val { font-family: var(--font-num); font-size: 12px; font-weight: 700; min-width: 44px; text-align: right; font-variant-numeric: tabular-nums; }

      .session-card {
        padding: 14px 16px;
        border-radius: 18px;
        background: var(--ok-soft);
        color: var(--on-ok-soft);
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .session-card .acc-sub { color: var(--on-ok-soft); opacity: 0.82; }
      .session-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .session-email { font-size: 13.5px; font-weight: 700; word-break: break-all; }
      .session-badges { display: flex; flex-wrap: wrap; gap: 5px; }
      .src-tag {
        font-size: 10.5px;
        font-weight: 500;
        padding: 2px 9px;
        border-radius: 999px;
        background: var(--m3-surface);
        color: var(--muted);
      }

      .acc-card {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 12px 14px;
        background: var(--card-bg);
        border: 1.5px solid transparent;
        border-radius: 18px;
      }
      .acc-card.active { border-color: var(--ok-bar); }
      .acc-name { font-size: 13px; font-weight: 700; }
      .acc-sub { font-size: 11.5px; color: var(--muted); margin-top: 2px; }
      .acc-input {
        flex: 1;
        min-width: 0;
        height: 34px;
        padding: 0 12px;
        border-radius: 12px;
        border: 1px solid var(--border);
        background: var(--m3-surface);
        color: var(--text);
        font-size: 12px;
        outline: none;
        transition: border-color 0.15s var(--m3-ease);
      }
      .acc-input:focus { border-color: var(--accent); }

      /* M3 Pill Buttons */
      .btn {
        border: none;
        background: var(--m3-secondary-container);
        color: var(--m3-on-secondary-container);
        border-radius: 999px;
        height: 30px;
        padding: 0 13px;
        font-family: var(--font-ui);
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        transition: filter 0.14s var(--m3-ease), transform 0.12s var(--m3-ease);
      }
      .btn.primary { background: var(--accent); color: var(--m3-on-primary); }
      .btn:hover { filter: brightness(0.96); }
      .btn:active { transform: scale(0.98); }

      .foot {
        padding: 10px 20px;
        border-top: 1px solid var(--border);
        background: transparent;
        font-size: 11.5px;
        color: var(--muted);
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-shrink: 0;
      }

      /* Token Usage Tab Styles (M3) */
      .usage-head-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
      }
      .usage-kpi-grid {
        display: grid;
        grid-template-columns: repeat(2, 1fr);
        gap: 10px;
      }
      .usage-kpi {
        padding: 13px 15px;
        border-radius: 18px;
        background: var(--card-bg);
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .usage-kpi.primary {
        background: var(--accent-soft);
        color: var(--m3-on-primary-container);
      }
      .usage-kpi.primary .usage-kpi-lbl,
      .usage-kpi.primary .usage-kpi-sub {
        color: var(--m3-on-primary-container);
        opacity: 0.8;
      }
      .usage-kpi-lbl { font-size: 11.5px; color: var(--muted); }
      .usage-kpi-val {
        font-family: var(--font-num);
        font-size: 20px;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
        letter-spacing: -0.02em;
      }
      .usage-kpi-sub { font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
      .usage-quick-strip {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
        font-size: 11.5px;
        color: var(--muted);
        font-variant-numeric: tabular-nums;
        padding: 0 2px;
      }
      .usage-quick-strip strong { color: var(--text); font-family: var(--font-num); }
      .usage-chart-card {
        border-radius: 18px;
        background: var(--card-bg);
        padding: 14px 16px;
      }
      .usage-chart-title {
        font-size: 12.5px;
        font-weight: 600;
        margin-bottom: 11px;
        display: flex;
        align-items: center;
        justify-content: space-between;
      }
      .bar-chart {
        display: flex;
        align-items: flex-end;
        gap: 6px;
        height: 92px;
        padding-top: 6px;
      }
      .bar-col {
        flex: 1;
        min-width: 0;
        height: 100%;
        display: flex;
        flex-direction: column;
        justify-content: flex-end;
        align-items: center;
        gap: 5px;
      }
      .bar-fill {
        width: 100%;
        max-width: 24px;
        min-height: 3px;
        border-radius: 7px 7px 2px 2px;
        background: var(--accent);
        opacity: 0.85;
        transition: height 0.2s var(--m3-ease), opacity 0.14s var(--m3-ease);
      }
      .bar-col:hover .bar-fill { opacity: 1; }
      .bar-fill.zero { background: var(--track); opacity: 0.5; }
      .bar-lbl {
        font-family: var(--font-num);
        font-size: 9.5px;
        color: var(--muted);
        white-space: nowrap;
      }
      .m-model-list { display: flex; flex-direction: column; gap: 10px; }
      .m-model-item { display: flex; flex-direction: column; gap: 5px; }
      .m-model-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 12.5px;
      }
      .m-model-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .m-model-num { font-family: var(--font-num); font-weight: 700; font-variant-numeric: tabular-nums; flex-shrink: 0; }
      .m-model-track { height: 8px; border-radius: 999px; background: var(--track); overflow: hidden; }
      .m-model-bar { height: 100%; border-radius: 999px; background: var(--accent); transition: width 0.24s var(--m3-ease); }
      .m-model-sub { font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
      .m-cache-card {
        border-radius: 18px;
        background: var(--card-bg);
        padding: 14px 16px;
        display: flex;
        flex-direction: column;
        gap: 9px;
      }
      .m-cache-card.has-anom { box-shadow: inset 0 0 0 1px rgba(242, 153, 0, 0.35); }
      .m-cache-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
      .m-cache-big {
        font-family: var(--font-num);
        font-size: 20px;
        font-weight: 700;
        color: var(--ok);
        font-variant-numeric: tabular-nums;
      }
      .m-cache-big.warn { color: var(--warn); }
      .m-cache-big.danger { color: var(--danger); }
      .m-cache-big.cold { color: var(--muted); }
      .m-anom-badge {
        font-size: 11px;
        font-weight: 600;
        padding: 3px 10px;
        border-radius: 999px;
        background: var(--ok-soft);
        color: var(--on-ok-soft);
      }
      .m-anom-badge.warn { background: var(--warn-soft); color: var(--on-warn-soft); }
      .m-anom-badge.danger { background: var(--danger-soft); color: var(--on-danger-soft); }
      .m-anom-stats {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
        font-size: 11.5px;
        color: var(--muted);
        font-variant-numeric: tabular-nums;
      }
      .m-anom-stats strong { color: var(--text); font-family: var(--font-num); }
      .m-anom-list { display: flex; flex-direction: column; gap: 7px; padding-top: 7px; border-top: 1px solid var(--border); }
      .m-anom-item {
        padding: 11px 13px;
        border-radius: 16px;
        background: var(--card-bg);
        border: 1.5px solid transparent;
        display: flex;
        flex-direction: column;
        gap: 5px;
        font-size: 11.5px;
        cursor: pointer;
        transition: border-color 0.15s var(--m3-ease), background-color 0.15s var(--m3-ease);
      }
      .m-anom-item:hover { border-color: var(--border); }
      .m-anom-item.expanded { border-color: var(--accent); background: var(--m3-surface); }
      .m-anom-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .m-anom-kind {
        font-size: 10.5px;
        font-weight: 700;
        padding: 2px 8px;
        border-radius: 999px;
        background: var(--warn-soft);
        color: var(--on-warn-soft);
        flex-shrink: 0;
      }
      .m-anom-kind.cleared { background: var(--danger-soft); color: var(--on-danger-soft); }
      .m-anom-sub { font-family: var(--font-num); font-size: 11px; color: var(--muted); display: flex; justify-content: space-between; gap: 8px; }
      .m-anom-detail {
        margin-top: 6px;
        padding-top: 8px;
        border-top: 1px solid var(--border);
        display: flex;
        flex-direction: column;
        gap: 6px;
        font-size: 11.5px;
        line-height: 1.48;
      }
      .m-anom-grid {
        display: grid;
        grid-template-columns: repeat(2, 1fr);
        gap: 6px;
        font-family: var(--font-num);
        font-size: 11px;
        color: var(--muted);
      }
      .m-anom-grid strong { color: var(--text); }
      .m-subview-bar {
        display: grid;
        grid-template-columns: repeat(2, 1fr);
        gap: 4px;
        padding: 4px;
        border-radius: 999px;
        background: var(--sub);
      }
      .m-subview-btn {
        border: none;
        background: transparent;
        color: var(--muted);
        border-radius: 999px;
        height: 28px;
        padding: 0 10px;
        font-family: var(--font-ui);
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        transition: all 0.15s var(--m3-ease);
      }
      .m-subview-btn:hover { color: var(--text); }
      .m-subview-btn.active {
        background: var(--m3-secondary-container);
        color: var(--m3-on-secondary-container);
        font-weight: 600;
      }
      .m-filter-row {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        align-items: center;
      }
      .m-filter-chip {
        border: 1px solid var(--border);
        background: transparent;
        color: var(--muted);
        border-radius: 8px;
        padding: 4px 10px;
        font-family: var(--font-ui);
        font-size: 11.5px;
        cursor: pointer;
        transition: all 0.14s var(--m3-ease);
      }
      .m-filter-chip:hover { color: var(--text); background: var(--state-hover); }
      .m-filter-chip.active {
        background: var(--m3-secondary-container);
        border-color: transparent;
        color: var(--m3-on-secondary-container);
        font-weight: 600;
      }
      .m-link-btn {
        border: none;
        background: transparent;
        color: var(--accent);
        font-family: var(--font-ui);
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        padding: 0;
      }
      .m-link-btn:hover { text-decoration: underline; }

      /* Enhanced Accounts Tab (M3) */
      .m-notice {
        padding: 11px 14px;
        border-radius: 16px;
        background: var(--accent-soft);
        color: var(--m3-on-primary-container);
        font-size: 12px;
        line-height: 1.48;
      }
      .m-confirm-box {
        padding: 12px 14px;
        border-radius: 16px;
        background: var(--warn-soft);
        color: var(--on-warn-soft);
        font-size: 12px;
        line-height: 1.48;
        display: none;
      }
      .m-confirm-box.show { display: block; }
      .m-acc-quotas { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
      .m-qchip {
        font-family: var(--font-num);
        font-size: 10.5px;
        padding: 2px 8px;
        border-radius: 8px;
        background: var(--m3-surface);
        color: var(--muted);
        font-variant-numeric: tabular-nums;
      }
      .m-qchip strong { color: var(--text); }
      .upd-badge {
        display: inline-flex;
        align-items: center;
        font-family: var(--font-num);
        font-size: 11px;
        font-weight: 600;
        padding: 2px 9px;
        margin-left: 7px;
        border-radius: 999px;
        background: var(--sub);
        color: var(--muted);
      }
      .upd-badge.has-update {
        background: var(--accent-soft);
        color: var(--m3-on-primary-container);
      }
      .upd-badge.up-to-date {
        background: var(--ok-soft);
        color: var(--on-ok-soft);
      }
      .upd-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
        justify-content: flex-end;
      }
      .btn-link {
        display: inline-flex;
        align-items: center;
        text-decoration: none;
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
          <button type="button" class="tab-btn" data-tab="usage">Token 用量</button>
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
              <div class="row">
                <div class="row-info">
                  <span class="row-title">左侧栏运行中任务 Loading</span>
                  <span class="row-desc">在左侧正在执行或等待确认的任务行显示加载指示与高亮条</span>
                </div>
                <label class="switch"><input type="checkbox" id="sShowSidebarLoading" /><span class="slider-knob"></span></label>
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
            <div class="card">
              <div class="row">
                <div class="row-info">
                  <span class="row-title">版本与更新<span class="upd-badge" id="mUpdateBadge">v--</span></span>
                  <span class="row-desc" id="mUpdateStatus">通过 GitHub Releases 自动检查新版本</span>
                  <span class="row-desc" id="mUpdateNotes" style="display:none;margin-top:2px;"></span>
                </div>
                <div class="upd-actions">
                  <button type="button" class="btn" id="mCheckUpdateBtn">检查更新</button>
                  <button type="button" class="btn primary" id="mInstallUpdateBtn" style="display:none;">一键升级</button>
                  <a class="btn btn-link" id="mOpenReleaseLink" href="https://github.com/zhyx01/agy-gauge/releases" target="_blank" rel="noopener noreferrer">Releases</a>
                  <button type="button" class="btn" id="mDismissUpdateBtn" style="display:none;">忽略</button>
                </div>
              </div>
              <div class="row">
                <div class="row-info">
                  <span class="row-title">自动检查 GitHub Release 更新</span>
                  <span class="row-desc">启动后与每 6 小时检查一次；其他设备推送发布后自动提醒</span>
                </div>
                <label class="switch"><input type="checkbox" id="sAutoCheckUpdates" /><span class="slider-knob"></span></label>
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

          <!-- Tab 3: Token Usage -->
          <div class="tab-pane" id="tab-usage">
            <div class="usage-head-bar">
              <div class="seg-group" id="mUsageRangeGroup">
                <button type="button" class="seg-btn" id="mRangeToday" data-usage-range="today">今日</button>
                <button type="button" class="seg-btn" id="mRange7d" data-usage-range="7d">近 7 天</button>
                <button type="button" class="seg-btn" id="mRange30d" data-usage-range="30d">近 30 天</button>
                <button type="button" class="seg-btn active" id="mRangeAll" data-usage-range="all">全部累计</button>
              </div>
              <button type="button" class="btn" id="mUsageRefreshBtn">↻ 刷新统计</button>
            </div>
            <div id="mUsageContent">
              <div class="row-desc">正在读取本地 Antigravity 会话数据库统计 Token 消耗...</div>
            </div>
          </div>

          <!-- Tab 4: Accounts -->
          <div class="tab-pane" id="tab-accounts">
            <div id="mAccNoticeBox"></div>
            <div id="mCurrentSessionBox"></div>
            <div class="card">
              <div class="row">
                <div class="row-info">
                  <span class="row-title">切号后安全退出并自动重启</span>
                  <span class="row-desc">先等待进程完全退出再替换系统凭据，避免旧会话覆写</span>
                </div>
                <label class="switch"><input type="checkbox" id="sAutoRestart" /><span class="slider-knob"></span></label>
              </div>
            </div>
            <div style="display:flex;flex-direction:column;gap:8px;">
              <span style="font-size:12px;color:var(--muted);font-weight:600;">Google Pro 账号池（AES-256-GCM 加密 · 仅操作登录槽位，不影响插件 OAuth）</span>
              <div style="display:flex;gap:6px;align-items:center;">
                <input type="text" id="mAccLabelInput" class="acc-input" placeholder="账号简称（可选，如 备用 Pro）" maxlength="32" />
                <button type="button" class="btn" id="mCaptureAccBtn">保存当前</button>
                <button type="button" class="btn primary" id="mPrepareAddBtn">+ 添加新账号</button>
              </div>
              <div class="m-confirm-box" id="mAddConfirmBox">
                <div><strong>添加第 2 个 Pro 账号：</strong>系统将先加密备份当前账号凭据，随后安全关闭并重启 Antigravity 至登录页；登录新账号后会自动入池，之后即可一键互切。</div>
                <div style="display:flex;justify-content:flex-end;gap:6px;margin-top:8px;">
                  <button type="button" class="btn" id="mCancelAddBtn">取消</button>
                  <button type="button" class="btn primary" id="mConfirmAddBtn">确认备份并重启登录</button>
                </div>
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
    const sSidebarLoading = $m('sShowSidebarLoading');
    if (sSidebarLoading) sSidebarLoading.checked = s.showSidebarLoading !== false;
    $m('sAutoRestart').checked = s.autoRestartOnSwitch !== false;
    const autoCheckEl = $m('sAutoCheckUpdates');
    if (autoCheckEl) autoCheckEl.checked = s.autoCheckUpdates !== false;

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
    renderUpdateSection();
  }

  function renderUpdateSection() {
    const badgeEl = $m('mUpdateBadge');
    const statusEl = $m('mUpdateStatus');
    const notesEl = $m('mUpdateNotes');
    const checkBtn = $m('mCheckUpdateBtn');
    const installBtn = $m('mInstallUpdateBtn');
    const dismissBtn = $m('mDismissUpdateBtn');
    const linkEl = $m('mOpenReleaseLink');
    if (!badgeEl || !statusEl) return;

    const u = state.update;
    const cur = u?.currentVersion || '0.3.0';
    const hasUpdate = Boolean(u?.hasUpdate && u?.latestRelease);
    const latest = u?.latestRelease || null;

    badgeEl.textContent = `v${cur}`;
    badgeEl.className = `upd-badge${hasUpdate ? ' has-update' : u && u.status !== 'error' ? ' up-to-date' : ''}`;

    if (hasUpdate) {
      const modeHint = u.canSelfInstall === false ? '源码运行请使用本地更新' : '支持一键升级';
      statusEl.textContent = `发现新版本 v${latest.version}${u.dismissed ? '（已忽略）' : ''} · ${modeHint}`;
    } else if (u?.status === 'no-release') {
      statusEl.textContent = `当前 v${cur} · 仓库暂未发布 GitHub Release`;
    } else if (u?.status === 'error') {
      statusEl.textContent = `当前 v${cur} · 检查失败：${u.error || '请检查网络或代理'}`;
    } else if (u?.lastCheckedAt) {
      const d = new Date(u.lastCheckedAt);
      const tStr = Number.isFinite(d.getTime()) ? d.toTimeString().slice(0, 8) : '';
      statusEl.textContent = `当前已是最新版本${tStr ? `（最近检查 ${tStr}）` : ''}`;
    } else {
      statusEl.textContent = '通过 GitHub Releases 检测其他设备可用更新';
    }

    if (notesEl) {
      if (hasUpdate && latest?.summaryLine) {
        notesEl.textContent = `更新要点：${latest.summaryLine}`;
        notesEl.style.display = 'block';
      } else {
        notesEl.textContent = '';
        notesEl.style.display = 'none';
      }
    }

    if (checkBtn) {
      const busy = Boolean(state.checkingUpdate || u?.checking);
      checkBtn.disabled = busy;
      checkBtn.textContent = busy ? '检查中...' : '检查更新';
    }
    if (installBtn) {
      const canInstall = Boolean(hasUpdate && u?.canSelfInstall !== false);
      installBtn.style.display = canInstall ? '' : 'none';
      const busy = Boolean(state.installingUpdate || u?.installing);
      installBtn.disabled = busy;
      installBtn.textContent = busy ? '升级中...' : `升级至 v${latest?.version || ''}`;
    }
    if (dismissBtn) {
      dismissBtn.style.display = hasUpdate && !u?.dismissed ? '' : 'none';
    }
    if (linkEl) {
      linkEl.setAttribute(
        'href',
        (hasUpdate && latest?.htmlUrl) || u?.repoUrl || 'https://github.com/zhyx01/agy-gauge/releases',
      );
    }
  }

  async function checkUpdateFlow() {
    if (state.checkingUpdate) return;
    state.checkingUpdate = true;
    renderUpdateSection();
    try {
      const res = await fetch(buildApiUrl('/api/update/check', { refresh: '1' }));
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      state.update = data;
      if (data.hasUpdate && data.latestRelease) {
        showToast(`发现新版本 v${data.latestRelease.version}`);
      } else if (data.status === 'no-release') {
        showToast('仓库暂未发布 GitHub Release');
      } else if (data.status === 'error') {
        showToast(`检查更新失败：${data.error || '网络异常'}`, true);
      } else {
        showToast(`当前 v${data.currentVersion || ''} 已是最新版本`);
      }
      window.dispatchEvent(new CustomEvent('agy-gauge:refresh'));
    } catch (err) {
      showToast(`检查更新失败：${err.message}`, true);
    } finally {
      state.checkingUpdate = false;
      renderUpdateSection();
    }
  }

  async function installUpdateFlow() {
    if (state.installingUpdate) return;
    state.installingUpdate = true;
    renderUpdateSection();
    try {
      const res = await fetch(buildApiUrl('/api/update/install'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      state.update = data;
      showToast(data.message || '升级完成，正在热重启插件生效...');
      setTimeout(() => {
        loadData();
        window.dispatchEvent(new CustomEvent('agy-gauge:refresh'));
      }, 2500);
    } catch (err) {
      showToast(`一键升级失败：${err.message}`, true);
    } finally {
      state.installingUpdate = false;
      renderUpdateSection();
    }
  }

  async function dismissUpdateFlow() {
    const version = state.update?.latestRelease?.version || '';
    try {
      const res = await fetch(buildApiUrl('/api/update/dismiss'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      state.update = data;
      renderUpdateSection();
      showToast('已忽略此版本更新提醒');
      window.dispatchEvent(new CustomEvent('agy-gauge:refresh'));
    } catch (err) {
      showToast(`忽略失败：${err.message}`, true);
    }
  }

  function renderUsagePanel() {
    const content = $m('mUsageContent');
    if (!content) return;
    for (const [key, id] of [
      ['today', 'mRangeToday'],
      ['7d', 'mRange7d'],
      ['30d', 'mRange30d'],
      ['all', 'mRangeAll'],
    ]) {
      const btn = $m(id);
      if (btn) btn.classList.toggle('active', key === state.usageRange);
    }

    const u = state.usageData;
    if (!u) {
      content.innerHTML = state.usageLoading
        ? '<div class="row-desc">正在读取本地 Antigravity 会话数据库统计 Token 消耗...</div>'
        : '<div class="row-desc">暂无 Token 用量记录，点击「↻ 刷新统计」重新扫描。</div>';
      return;
    }

    if (u.sqliteAvailable === false) {
      content.innerHTML = '<div class="row-desc">当前 Node.js 版本未提供内置 node:sqlite，暂无法读取历史会话 Token 数据。</div>';
      return;
    }

    const t = u.totals || {};
    const anom = u.cacheAnomalies || {
      totalCount: 0,
      evaluatedTurns: 0,
      anomalyRate: 0,
      clearedCount: 0,
      droppedCount: 0,
      missedCount: 0,
      wastedInputTokens: 0,
      recent: [],
    };
    const qr = u.quickRanges || {};
    const totalTok = Number(t.totalTokens || 0);
    const inputShare = totalTok > 0 ? `${((Number(t.inputTokens || 0) / totalTok) * 100).toFixed(1)}%` : '0%';
    const hasHit = t.cacheHitRate !== null && t.cacheHitRate !== undefined && Number.isFinite(Number(t.cacheHitRate));
    const hitNum = hasHit ? Number(t.cacheHitRate) : null;
    const hitTone = !hasHit ? 'cold' : hitNum >= 70 ? '' : hitNum >= 40 ? 'warn' : 'danger';
    const hitRateStr = hasHit ? `总命中率 ${hitNum}%` : '暂无缓存命中';
    const anomCount = Number(anom.totalCount || 0);
    const anomBadgeClass = anomCount === 0 ? '' : anom.clearedCount > 0 || anomCount >= 5 ? 'danger' : 'warn';
    const anomBadgeText = anomCount === 0 ? '缓存健康 · 无异常' : `检测到 ${anomCount} 次异常 (${anom.anomalyRate || 0}%)`;
    const allAnoms = Array.isArray(anom.items) ? anom.items : Array.isArray(anom.recent) ? anom.recent : [];
    const days = Array.isArray(u.byDay) ? u.byDay : [];
    const maxDay = Math.max(1, ...days.map((d) => Number(d.totalTokens || 0)));
    const models = Array.isArray(u.byModel) ? u.byModel : [];

    const subViewBarHtml = `
      <div class="m-subview-bar">
        <button type="button" class="m-subview-btn${state.usageSubView === 'summary' ? ' active' : ''}" data-m-usage-subview="summary">用量统计</button>
        <button type="button" class="m-subview-btn${state.usageSubView === 'anomalies' ? ' active' : ''}" data-m-usage-subview="anomalies">缓存异常 (${anomCount})</button>
      </div>
    `;

    const bindModalUsageHandlers = () => {
      content.querySelectorAll('[data-m-usage-subview]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.usageSubView = btn.getAttribute('data-m-usage-subview') || 'summary';
          renderUsagePanel();
        });
      });
      content.querySelectorAll('[data-m-open-anomalies]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const targetModel = btn.getAttribute('data-m-open-model') || 'all';
          state.usageSubView = 'anomalies';
          state.anomalyKindFilter = 'all';
          state.anomalyModelFilter = targetModel;
          renderUsagePanel();
        });
      });
      content.querySelectorAll('[data-m-anom-kind]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.anomalyKindFilter = btn.getAttribute('data-m-anom-kind') || 'all';
          renderUsagePanel();
        });
      });
      content.querySelectorAll('[data-m-anom-model]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.anomalyModelFilter = btn.getAttribute('data-m-anom-model') || 'all';
          renderUsagePanel();
        });
      });
      content.querySelectorAll('[data-m-anom-toggle]').forEach((item) => {
        item.addEventListener('click', (e) => {
          if (e.target && typeof e.target.closest === 'function' && e.target.closest('[data-m-copy-conv]')) return;
          const id = item.getAttribute('data-m-anom-toggle') || '';
          state.expandedAnomalyId = state.expandedAnomalyId === id ? '' : id;
          renderUsagePanel();
        });
      });
      content.querySelectorAll('[data-m-copy-conv]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const cid = btn.getAttribute('data-m-copy-conv') || '';
          try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
              await navigator.clipboard.writeText(cid);
              showToast('已复制会话 ID');
            }
          } catch {
            showToast('复制失败', true);
          }
        });
      });
    };

    if (state.usageSubView === 'anomalies') {
      const anomModels = Array.from(new Set(allAnoms.map((a) => a.model).filter(Boolean)));
      if (state.anomalyModelFilter !== 'all' && !anomModels.includes(state.anomalyModelFilter)) {
        state.anomalyModelFilter = 'all';
      }
      const filteredAnoms = allAnoms.filter((a) => {
        if (state.anomalyKindFilter !== 'all' && a.kind !== state.anomalyKindFilter) return false;
        if (state.anomalyModelFilter !== 'all' && a.model !== state.anomalyModelFilter) return false;
        return true;
      });

      const modelFilterHtml =
        anomModels.length > 1
          ? `<div class="m-filter-row">
              <span class="row-desc">模型：</span>
              <button type="button" class="m-filter-chip${state.anomalyModelFilter === 'all' ? ' active' : ''}" data-m-anom-model="all">全部模型</button>
              ${anomModels
                .map((mk) => {
                  const sample = allAnoms.find((a) => a.model === mk);
                  return `<button type="button" class="m-filter-chip${state.anomalyModelFilter === mk ? ' active' : ''}" data-m-anom-model="${escapeHtml(mk)}">${escapeHtml(sample?.displayName || mk)}</button>`;
                })
                .join('')}
            </div>`
          : '';

      const listHtml =
        filteredAnoms.length > 0
          ? `<div style="display:flex;flex-direction:column;gap:7px;">
              ${filteredAnoms
                .map((a) => {
                  const isExp = state.expandedAnomalyId === a.id;
                  return `
                    <div class="m-anom-item${isExp ? ' expanded' : ''}" data-m-anom-toggle="${escapeHtml(a.id)}">
                      <div class="m-anom-top">
                        <span class="m-anom-kind ${a.kind === 'cleared' ? 'cleared' : ''}">${escapeHtml(a.kindLabel || a.kind)}</span>
                        <span style="font-weight:600;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(a.model)}">${escapeHtml(a.displayName || a.model)}</span>
                        <span class="row-desc" style="font-family:var(--font-num);flex-shrink:0;">${escapeHtml(a.timeLabel || '')}</span>
                      </div>
                      <div class="m-anom-sub">
                        <span>命中率 ${a.prevHit}% → ${a.curHit}% · 间隔 ${a.gapSec}s · 额外新输入 +${formatK(a.extraInputTokens || 0)}</span>
                        <span>${isExp ? '收起 ▴' : '详情 ▾'}</span>
                      </div>
                      ${
                        isExp
                          ? `<div class="m-anom-detail">
                              <div><strong>诊断原因：</strong>${escapeHtml(a.reason || '3 分钟热窗内缓存异常')}</div>
                              <div class="m-anom-grid">
                                <span>上轮缓存读取：<strong>${formatK(a.prevCacheTokens || 0)}</strong>（总入 ${formatK(a.prevTotalInputTokens || 0)}）</span>
                                <span>本轮缓存读取：<strong>${formatK(a.curCacheTokens || 0)}</strong>（总入 ${formatK(a.curTotalInputTokens || 0)}）</span>
                                <span>本轮新输入：<strong>${formatK(a.curInputTokens || 0)}</strong></span>
                                <span>本轮输出：<strong>${formatK(a.outputTokens || 0)}</strong></span>
                              </div>
                              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                                <span class="row-desc" style="font-family:var(--font-num);">会话 ID：${escapeHtml(a.conversationId || '-')}</span>
                                <button type="button" class="btn" style="padding:3px 8px;font-size:11px;" data-m-copy-conv="${escapeHtml(a.conversationId || '')}">复制会话 ID</button>
                              </div>
                            </div>`
                          : ''
                      }
                    </div>
                  `;
                })
                .join('')}
            </div>`
          : '<div class="row-desc" style="padding:14px 0;text-align:center;">当前筛选条件下无缓存异常记录。</div>';

      content.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:10px;">
          ${subViewBarHtml}
          <div class="usage-kpi-grid">
            <div class="usage-kpi">
              <span class="usage-kpi-lbl">异常总次数</span>
              <span class="usage-kpi-val" style="color:${anomCount > 0 ? 'var(--warn)' : 'var(--ok)'}">${anomCount}</span>
              <span class="usage-kpi-sub">异常率 ${anom.anomalyRate || 0}% · 评估 ${anom.evaluatedTurns || 0} 轮</span>
            </div>
            <div class="usage-kpi">
              <span class="usage-kpi-lbl">异常多耗新输入</span>
              <span class="usage-kpi-val">+${formatK(anom.wastedInputTokens || 0)}</span>
              <span class="usage-kpi-sub">总命中率 ${hasHit ? `${hitNum}%` : '--'}</span>
            </div>
          </div>
          <div class="m-filter-row">
            <span class="row-desc">类型：</span>
            <button type="button" class="m-filter-chip${state.anomalyKindFilter === 'all' ? ' active' : ''}" data-m-anom-kind="all">全部 (${anomCount})</button>
            <button type="button" class="m-filter-chip${state.anomalyKindFilter === 'cleared' ? ' active' : ''}" data-m-anom-kind="cleared">缓存清空 (${anom.clearedCount || 0})</button>
            <button type="button" class="m-filter-chip${state.anomalyKindFilter === 'dropped' ? ' active' : ''}" data-m-anom-kind="dropped">命中骤降 (${anom.droppedCount || 0})</button>
            <button type="button" class="m-filter-chip${state.anomalyKindFilter === 'missed' ? ' active' : ''}" data-m-anom-kind="missed">连续未命中 (${anom.missedCount || 0})</button>
          </div>
          ${modelFilterHtml}
          ${listHtml}
        </div>
      `;
      bindModalUsageHandlers();
      return;
    }

    const cacheHealthCardHtml = `
      <div class="m-cache-card${anomCount > 0 ? ' has-anom' : ''}">
        <div class="m-cache-head">
          <div>
            <div style="font-size:12px;font-weight:600;margin-bottom:2px;">总缓存命中与异常概览</div>
            <span class="m-cache-big ${hitTone}">${hasHit ? `${hitNum}%` : '--'}</span>
            <span class="row-desc" style="margin-left:8px;">缓存读取 ${formatK(t.cacheReadTokens || 0)} / 总输入 ${formatK(t.billedInputTokens || 0)}</span>
          </div>
          <span class="m-anom-badge ${anomBadgeClass}" style="cursor:pointer;" data-m-open-anomalies="1" title="点击单独查看缓存异常">${anomBadgeText}</span>
        </div>
        <div class="m-model-track">
          <div class="m-model-bar" style="width:${hasHit ? Math.min(100, Math.max(0, hitNum)) : 0}%;background:${hitTone === 'danger' ? 'var(--danger-bar)' : hitTone === 'warn' ? 'var(--warn-bar)' : 'var(--ok-bar)'}"></div>
        </div>
        <div class="m-anom-stats" style="justify-content:space-between;align-items:center;">
          <div style="display:flex;flex-wrap:wrap;gap:10px;">
            <span>热窗轮次 <strong>${anom.evaluatedTurns || 0}</strong></span>
            <span>清空 <strong>${anom.clearedCount || 0}</strong></span>
            <span>骤降 <strong>${anom.droppedCount || 0}</strong></span>
            <span>未命中 <strong>${anom.missedCount || 0}</strong></span>
            <span>多耗新输入 <strong>+${formatK(anom.wastedInputTokens || 0)}</strong></span>
          </div>
          ${
            anomCount > 0
              ? `<button type="button" class="m-link-btn" data-m-open-anomalies="1">单独查看全部 ${anomCount} 条异常 →</button>`
              : ''
          }
        </div>
      </div>
    `;

    const barsHtml =
      days.length > 0
        ? `
          <div class="usage-chart-card">
            <div class="usage-chart-title">
              <span>每日 Token 趋势（${days.length} 天）</span>
              <span class="row-desc">悬停柱条查看精确数值</span>
            </div>
            <div class="bar-chart">
              ${days
                .map((d) => {
                  const val = Number(d.totalTokens || 0);
                  const hPct = val > 0 ? Math.max(8, Math.round((val / maxDay) * 100)) : 4;
                  const tip = `${d.date} · 总计 ${formatK(val)} (输入 ${formatK(d.inputTokens || 0)} / 缓存 ${formatK(d.cacheReadTokens || 0)} / 输出 ${formatK(d.outputTokens || 0)} · ${d.requestCount || 0} 轮)`;
                  return `
                    <div class="bar-col" title="${escapeHtml(tip)}">
                      <div class="bar-fill${val <= 0 ? ' zero' : ''}" style="height:${hPct}%"></div>
                      <span class="bar-lbl">${escapeHtml(d.label || '')}</span>
                    </div>
                  `;
                })
                .join('')}
            </div>
          </div>
        `
        : '';

    const modelsHtml =
      models.length > 0
        ? `
          <div class="usage-chart-card">
            <div class="usage-chart-title">
              <span>按模型分布</span>
              <span class="row-desc">共 ${models.length} 个模型</span>
            </div>
            <div class="m-model-list">
              ${models
                .map((m) => {
                  const pct = Math.min(100, Math.max(2, Number(m.sharePercent || 0)));
                  const hit = m.cacheHitRate !== null && m.cacheHitRate !== undefined ? ` · 缓存命中 ${m.cacheHitRate}%` : '';
                  const anomNote =
                    m.anomalyCount > 0
                      ? ` · <button type="button" class="m-link-btn" style="font-size:11px;color:var(--warn);" data-m-open-anomalies="1" data-m-open-model="${escapeHtml(m.model)}">异常 ${m.anomalyCount} 次 →</button>`
                      : '';
                  return `
                    <div class="m-model-item">
                      <div class="m-model-top">
                        <span class="m-model-name" title="${escapeHtml(m.model)}">${escapeHtml(m.displayName || m.model)}</span>
                        <span class="m-model-num">${formatK(m.totalTokens)} (${m.sharePercent}%)</span>
                      </div>
                      <div class="m-model-track"><div class="m-model-bar" style="width:${pct}%"></div></div>
                      <div class="m-model-sub">新输入 ${formatK(m.inputTokens)} · 缓存读取 ${formatK(m.cacheReadTokens)} · 输出 ${formatK(m.outputTokens)} · ${m.requestCount} 轮${hit}${anomNote}</div>
                    </div>
                  `;
                })
                .join('')}
            </div>
          </div>
        `
        : '<div class="row-desc">当前时间范围内没有模型调用记录。</div>';

    content.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:10px;">
        ${subViewBarHtml}
        <div class="usage-quick-strip">
          <span>今日 <strong>${formatK(qr.today?.totalTokens || 0)}</strong></span>
          <span>近7天 <strong>${formatK(qr['7d']?.totalTokens || 0)}</strong></span>
          <span>近30天 <strong>${formatK(qr['30d']?.totalTokens || 0)}</strong></span>
          <span>全部累计 <strong>${formatK(qr.all?.totalTokens || 0)}</strong></span>
        </div>
        <div class="usage-kpi-grid">
          <div class="usage-kpi primary" title="${totalTok.toLocaleString()} tokens">
            <span class="usage-kpi-lbl">总消耗 Token</span>
            <span class="usage-kpi-val">${formatK(totalTok)}</span>
            <span class="usage-kpi-sub">${t.requestCount || 0} 次请求 · ${t.conversationCount || 0} 个会话</span>
          </div>
          <div class="usage-kpi">
            <span class="usage-kpi-lbl">总缓存命中率</span>
            <span class="usage-kpi-val" style="color:${hitTone === 'danger' ? 'var(--danger)' : hitTone === 'warn' ? 'var(--warn)' : 'var(--ok)'}">${hasHit ? `${hitNum}%` : '--'}</span>
            <span class="usage-kpi-sub">缓存读 ${formatK(t.cacheReadTokens || 0)} · ${anomCount === 0 ? '无异常' : `异常 ${anomCount} 次`}</span>
          </div>
          <div class="usage-kpi">
            <span class="usage-kpi-lbl">新输入 Input</span>
            <span class="usage-kpi-val">${formatK(t.inputTokens || 0)}</span>
            <span class="usage-kpi-sub">占总消耗 ${inputShare}</span>
          </div>
          <div class="usage-kpi">
            <span class="usage-kpi-lbl">输出 Output</span>
            <span class="usage-kpi-val">${formatK(t.outputTokens || 0)}</span>
            <span class="usage-kpi-sub">含思考 ${formatK(t.thinkingTokens || 0)}</span>
          </div>
        </div>
        ${cacheHealthCardHtml}
        ${barsHtml}
        ${modelsHtml}
      </div>
    `;
    bindModalUsageHandlers();
  }

  async function loadUsageData(bypassCache = false) {
    state.usageLoading = true;
    if (!state.usageData) renderUsagePanel();
    try {
      const extra = { range: state.usageRange };
      if (bypassCache) extra.refresh = '1';
      const res = await fetch(buildApiUrl('/api/usage', extra));
      if (!res.ok) return;
      state.usageData = await res.json();
    } catch {
      // ignore transient error
    } finally {
      state.usageLoading = false;
      renderUsagePanel();
    }
  }

  function renderModalAccountQuotaChips(acc, isActive) {
    const q = acc.lastQuota;
    if (!q) return '';
    const now = Date.now();
    const groups = Array.isArray(q.groups) && q.groups.length > 0 ? q.groups : null;
    if (!groups) {
      const wText = q.weeklyPercent !== null && q.weeklyPercent !== undefined ? ` · 7D ${q.weeklyPercent}%` : '';
      return `<div class="m-acc-quotas"><span class="m-qchip">5H <strong>${q.fiveHourPercent}%</strong>${wText}</span></div>`;
    }
    const chips = groups
      .slice(0, 2)
      .map((g) => {
        const shortName = /claude|gpt/i.test(g.group || '') ? 'Claude/GPT' : /gemini/i.test(g.group || '') ? 'Gemini' : g.group;
        const reset5 = !isActive && g.fiveHourResetTime && Date.parse(g.fiveHourResetTime) <= now && g.fiveHourPercent < 100;
        const reset7 = !isActive && g.weeklyResetTime && Date.parse(g.weeklyResetTime) <= now && g.weeklyPercent < 100;
        const p5 = g.fiveHourPercent !== null && g.fiveHourPercent !== undefined ? (reset5 ? '≈100%' : `${g.fiveHourPercent}%`) : '--';
        const p7 = g.weeklyPercent !== null && g.weeklyPercent !== undefined ? (reset7 ? '≈100%' : `${g.weeklyPercent}%`) : '--';
        const cd7 = !reset7 && g.weeklyResetTime ? ` · ${formatCompactReset(g.weeklyResetTime)}` : '';
        return `<span class="m-qchip">${escapeHtml(shortName)} 5H <strong>${p5}</strong> · 7D <strong>${p7}</strong>${escapeHtml(cd7)}</span>`;
      })
      .join('');
    return `<div class="m-acc-quotas">${chips}</div>`;
  }

  function renderAccounts() {
    const noticeBox = $m('mAccNoticeBox');
    if (noticeBox) {
      const msgs = [];
      if (state.accounts?.switchNotice) {
        msgs.push(`<div class="m-notice">${escapeHtml(state.accounts.switchNotice)}</div>`);
      }
      if (state.accounts?.pendingAdd) {
        msgs.push('<div class="m-notice">等待新账号登录：请在 Antigravity 登录第 2 个 Google Pro 账号，登录完成后将自动捕获入池。</div>');
      }
      noticeBox.innerHTML = msgs.join('');
    }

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
      const isEditing = state.editingAccountId === acc.id;
      const card = document.createElement('div');
      card.className = `acc-card${isActive ? ' active' : ''}`;
      card.innerHTML = `
        <div style="min-width:0;flex:1;">
          <div class="acc-name">${escapeHtml(acc.label)} ${isActive ? '<span style="color:var(--ok);font-size:11px;">● 当前生效</span>' : ''}</div>
          <div class="acc-sub">${escapeHtml(acc.email)} · ${escapeHtml(acc.planName || 'Google AI Pro')}</div>
          ${renderModalAccountQuotaChips(acc, isActive)}
          ${
            isEditing
              ? `<div style="display:flex;gap:5px;margin-top:6px;">
                   <input type="text" class="acc-input" style="height:26px;" data-m-rename-input="${escapeHtml(acc.id)}" value="${escapeHtml(acc.label)}" maxlength="32" />
                   <button type="button" class="btn primary" style="padding:3px 8px;" data-m-rename-save="${escapeHtml(acc.id)}">保存</button>
                   <button type="button" class="btn" style="padding:3px 8px;" data-m-rename-cancel="1">取消</button>
                 </div>`
              : ''
          }
        </div>
        <div style="display:flex;gap:5px;flex-shrink:0;">
          ${isActive ? '' : `<button type="button" class="btn primary" data-sw="${escapeHtml(acc.id)}">切换</button>`}
          <button type="button" class="btn" data-m-rename="${escapeHtml(acc.id)}">备注</button>
          <button type="button" class="btn" data-rm="${escapeHtml(acc.id)}">删除</button>
        </div>
      `;
      wrap.appendChild(card);
    }

    wrap.querySelectorAll('[data-m-rename]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-m-rename');
        state.editingAccountId = state.editingAccountId === id ? '' : id;
        renderAccounts();
      });
    });

    wrap.querySelectorAll('[data-m-rename-cancel]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.editingAccountId = '';
        renderAccounts();
      });
    });

    wrap.querySelectorAll('[data-m-rename-save]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-m-rename-save');
        const input = wrap.querySelector(`[data-m-rename-input="${id}"]`);
        const label = input ? input.value.trim() : '';
        if (!label) return;
        try {
          const res = await fetch(buildApiUrl('/api/accounts/rename'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, label }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          state.editingAccountId = '';
          showToast('已更新账号简称');
          await loadData();
          window.dispatchEvent(new CustomEvent('agy-gauge:refresh'));
        } catch (err) {
          showToast(`更新失败：${err.message}`, true);
        }
      });
    });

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
        btn.textContent = '保存当前';
      }
    }
  }

  async function prepareAddAccountFlow() {
    const confirmBtn = $m('mConfirmAddBtn');
    const confirmBox = $m('mAddConfirmBox');
    const input = $m('mAccLabelInput');
    const label = (input && input.value.trim()) || '';
    if (confirmBtn) {
      confirmBtn.disabled = true;
      confirmBtn.textContent = '备份并重启中...';
    }
    try {
      const res = await fetch(buildApiUrl('/api/accounts/prepare-add'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label,
          restartDesktop: Boolean(state.settings?.autoRestartOnSwitch !== false),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (input) input.value = '';
      state.addConfirmOpen = false;
      if (confirmBox) confirmBox.classList.remove('show');
      showToast(data.message || '已备份当前账号，准备登录新账号');
      await loadData();
      window.dispatchEvent(new CustomEvent('agy-gauge:refresh'));
    } catch (err) {
      showToast(`添加准备失败：${err.message}`, true);
    } finally {
      if (confirmBtn) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = '确认备份并重启登录';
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
      state.update = data.update || null;
      state.cdp = data.cdp;
      renderForm();
      renderAccounts();
      if (state.activeTab === 'usage') {
        loadUsageData(false);
      }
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
    if (tabName === 'usage') {
      loadUsageData(false);
    }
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
  const sShowSidebarLoading = $m('sShowSidebarLoading');
  if (sShowSidebarLoading) {
    sShowSidebarLoading.addEventListener('change', (e) => savePatch({ showSidebarLoading: e.target.checked }));
  }
  $m('sAutoRestart').addEventListener('change', (e) => savePatch({ autoRestartOnSwitch: e.target.checked }));
  const sAutoCheckUpdates = $m('sAutoCheckUpdates');
  if (sAutoCheckUpdates) {
    sAutoCheckUpdates.addEventListener('change', (e) => savePatch({ autoCheckUpdates: e.target.checked }));
  }
  const mCheckUpdateBtn = $m('mCheckUpdateBtn');
  if (mCheckUpdateBtn) mCheckUpdateBtn.addEventListener('click', () => checkUpdateFlow());
  const mInstallUpdateBtn = $m('mInstallUpdateBtn');
  if (mInstallUpdateBtn) mInstallUpdateBtn.addEventListener('click', () => installUpdateFlow());
  const mDismissUpdateBtn = $m('mDismissUpdateBtn');
  if (mDismissUpdateBtn) mDismissUpdateBtn.addEventListener('click', () => dismissUpdateFlow());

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

  const mPrepareAddBtn = $m('mPrepareAddBtn');
  const mAddConfirmBox = $m('mAddConfirmBox');
  const mCancelAddBtn = $m('mCancelAddBtn');
  const mConfirmAddBtn = $m('mConfirmAddBtn');
  if (mPrepareAddBtn && mAddConfirmBox) {
    mPrepareAddBtn.addEventListener('click', () => {
      state.addConfirmOpen = !state.addConfirmOpen;
      mAddConfirmBox.classList.toggle('show', state.addConfirmOpen);
    });
  }
  if (mCancelAddBtn && mAddConfirmBox) {
    mCancelAddBtn.addEventListener('click', () => {
      state.addConfirmOpen = false;
      mAddConfirmBox.classList.remove('show');
    });
  }
  if (mConfirmAddBtn) {
    mConfirmAddBtn.addEventListener('click', () => prepareAddAccountFlow());
  }

  for (const [rangeKey, id] of [
    ['today', 'mRangeToday'],
    ['7d', 'mRange7d'],
    ['30d', 'mRange30d'],
    ['all', 'mRangeAll'],
  ]) {
    const btn = $m(id);
    if (btn) {
      btn.addEventListener('click', () => {
        if (state.usageRange === rangeKey && state.usageData) return;
        state.usageRange = rangeKey;
        renderUsagePanel();
        loadUsageData(false);
      });
    }
  }
  const mUsageRefreshBtn = $m('mUsageRefreshBtn');
  if (mUsageRefreshBtn) {
    mUsageRefreshBtn.addEventListener('click', () => loadUsageData(true));
  }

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
