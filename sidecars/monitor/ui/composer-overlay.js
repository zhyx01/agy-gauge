(() => {
  if (window.__AGY_GAUGE_LOADED__) return;
  window.__AGY_GAUGE_LOADED__ = true;

  const initialCfg = window.__AGY_GAUGE_CONFIG__ || {};
  let apiBase = initialCfg.apiBaseUrl || window.location.origin;
  let uiToken = initialCfg.uiToken || new URLSearchParams(window.location.search).get('token') || '';

  const state = {
    open: false,
    forceMock: false,
    snapshot: null,
    settings: {
      contextWarnTokens: 80_000,
      contextDangerTokens: 120_000,
      contextWarnPercent: 60,
      contextDangerPercent: 85,
      compactionLinePercent: 97,
      quotaWarnPercent: 30,
      quotaDangerPercent: 15,
      pollIntervalSeconds: 5,
      showComposerPill: true,
      showQuotaSegment: true,
      showContextSegment: true,
      showCacheSegment: true,
      autoRestartOnSwitch: true,
      themeMode: 'system',
    },
    cacheHitRate: null,
    lastPathname: window.location.pathname || '',
    pollTimer: null,
    tickTimer: null,
    saveDebounceTimer: null,
    toastTimer: null,
    mountDebounceTimer: null,
    destroyed: false,
    mountedToolbar: null,
    mountedComposerCard: null,
    savedToolbarPosition: null,
    resizeObserver: null,
    lastMeasuredPillWidth: 0,
  };

  function buildApiUrl(pathname, extra = {}) {
    const params = new URLSearchParams(extra);
    if (uiToken) params.set('token', uiToken);
    if (state.forceMock) params.set('mock', '1');
    const pathMatch = /^\/c\/([^/?#]+)/.exec(window.location.pathname || '');
    const convId =
      new URLSearchParams(window.location.search).get('conversationId') ||
      (pathMatch ? decodeURIComponent(pathMatch[1]) : '');
    if (convId) params.set('conversationId', convId);
    const qs = params.toString();
    return `${apiBase}${pathname}${qs ? `?${qs}` : ''}`;
  }

  function formatK(n) {
    if (!Number.isFinite(n)) return '0';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 1_000) {
      const k = n / 1_000;
      return k >= 100 ? `${Math.round(k)}K` : `${Number(k.toFixed(1))}K`;
    }
    return String(Math.round(n));
  }

  function formatReset(sec, pct = null) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) {
      return pct !== null && pct !== undefined && Number(pct) >= 99.5 ? '已满额' : '重置时间未知';
    }
    if (sec <= 0) return '即将重置';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return `${d}天${h}小时后重置`;
    if (h > 0) return `${h}小时${m}分后重置`;
    return `${m}分钟后重置`;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  const pillHost = document.createElement('span');
  pillHost.id = 'agy-gauge-pill-host';
  pillHost.style.cssText = 'display:inline-flex;align-items:center;vertical-align:middle;margin:0 auto;flex-shrink:0;';
  const pillShadow = pillHost.attachShadow({ mode: 'open' });

  pillShadow.innerHTML = `
    <style>
      :host {
        --font-ui: var(--font-sans, "Google Sans Flex", "Google Sans", "Google Sans Text", "Inter", "Segoe UI Variable", "Microsoft YaHei UI", sans-serif);
        --font-num: var(--font-mono, "Google Sans Code", "JetBrains Mono", "Cascadia Code", "Consolas", ui-monospace, monospace);
        --pill-bg: rgba(244, 246, 250, 0.9);
        --pill-border: rgba(185, 195, 212, 0.65);
        --pill-active-border: rgba(59, 130, 246, 0.72);
        --pill-active-bg: rgba(239, 246, 255, 0.96);
        --pill-text: #1e293b;
        --pill-muted: #64748b;
        --pill-div: rgba(148, 163, 184, 0.42);
        --pill-sub-div: rgba(148, 163, 184, 0.28);
        --ring-track: rgba(148, 163, 184, 0.36);
        --ok: #10b981;
        --warn: #f59e0b;
        --danger: #ef4444;
        --cold: #94a3b8;
        font-family: var(--font-ui);
        -webkit-font-smoothing: antialiased;
        text-rendering: optimizeLegibility;
      }
      @media (prefers-color-scheme: dark) {
        :host(:not([data-theme="light"])) {
          --pill-bg: rgba(28, 33, 46, 0.9);
          --pill-border: rgba(71, 85, 105, 0.58);
          --pill-active-border: rgba(96, 165, 250, 0.8);
          --pill-active-bg: rgba(30, 41, 59, 0.96);
          --pill-text: #f1f5f9;
          --pill-muted: #94a3b8;
          --pill-div: rgba(100, 116, 139, 0.48);
          --pill-sub-div: rgba(100, 116, 139, 0.32);
          --ring-track: rgba(148, 163, 184, 0.28);
        }
      }
      :host([data-theme="dark"]) {
        --pill-bg: rgba(28, 33, 46, 0.9);
        --pill-border: rgba(71, 85, 105, 0.58);
        --pill-active-border: rgba(96, 165, 250, 0.8);
        --pill-active-bg: rgba(30, 41, 59, 0.96);
        --pill-text: #f1f5f9;
        --pill-muted: #94a3b8;
        --pill-div: rgba(100, 116, 139, 0.48);
        --pill-sub-div: rgba(100, 116, 139, 0.32);
        --ring-track: rgba(148, 163, 184, 0.28);
      }
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        height: 26px;
        padding: 0 11px;
        border-radius: 999px;
        background: var(--pill-bg);
        border: 1px solid var(--pill-border);
        color: var(--pill-text);
        font-family: var(--font-ui);
        font-size: 11.5px;
        font-weight: 500;
        letter-spacing: -0.01em;
        line-height: 1;
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
        backdrop-filter: blur(8px);
        transition: border-color 0.15s ease, background-color 0.15s ease, box-shadow 0.15s ease;
      }
      .pill:hover { border-color: var(--pill-active-border); }
      .pill.active {
        border-color: var(--pill-active-border);
        background: var(--pill-active-bg);
        box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.14);
      }
      .seg { display: inline-flex; align-items: center; gap: 5px; }
      .quota-group { display: inline-flex; align-items: center; gap: 7px; }
      .sub-seg { display: inline-flex; align-items: center; gap: 4px; }
      .sub-div { width: 1px; height: 9px; background: var(--pill-sub-div); }
      .div { width: 1px; height: 11px; background: var(--pill-div); }
      .lbl {
        font-family: var(--font-num);
        font-size: 10.5px;
        font-weight: 600;
        letter-spacing: 0.02em;
        color: var(--pill-muted);
      }
      .lbl-cn {
        font-family: var(--font-ui);
        font-size: 11px;
        font-weight: 500;
        color: var(--pill-muted);
      }
      .val {
        font-family: var(--font-num);
        font-size: 11.5px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        letter-spacing: -0.02em;
        color: var(--pill-text);
      }
      .dot { width: 6.5px; height: 6.5px; border-radius: 50%; background: var(--ok); flex-shrink: 0; }
      .dot.warn { background: var(--warn); }
      .dot.danger { background: var(--danger); }
      .dot.cold { background: var(--cold); }
      .ctx-ring {
        width: 14px;
        height: 14px;
        display: block;
        flex-shrink: 0;
        transform: rotate(-90deg);
      }
      .ctx-ring-track {
        fill: none;
        stroke: var(--ring-track);
        stroke-width: 2.3;
      }
      .ctx-ring-arc {
        fill: none;
        stroke: var(--ok);
        stroke-width: 2.3;
        stroke-linecap: round;
        transition: stroke-dashoffset 0.18s ease, stroke 0.18s ease;
      }
      .ctx-ring-arc.warn { stroke: var(--warn); }
      .ctx-ring-arc.danger { stroke: var(--danger); }
      .ctx-ring-arc.empty { stroke: transparent; }
      .hidden { display: none !important; }
    </style>
    <button type="button" class="pill" id="pillBtn" title="点击展开 agy-gauge 详情">
      <span class="quota-group" id="qSeg">
        <span class="sub-seg" id="q5hSeg"><span class="dot cold" id="q5hDot"></span><span class="lbl">5H</span><span class="val" id="q5hVal">--</span></span>
        <span class="sub-div" id="qSubDiv"></span>
        <span class="sub-seg" id="q7dSeg"><span class="dot cold" id="q7dDot"></span><span class="lbl">7D</span><span class="val" id="q7dVal">--</span></span>
      </span>
      <span class="div" id="div1"></span>
      <span class="seg" id="cSeg" title="上下文 --">
        <svg class="ctx-ring" viewBox="0 0 18 18" aria-hidden="true">
          <circle class="ctx-ring-track" cx="9" cy="9" r="6.5"></circle>
          <circle class="ctx-ring-arc empty" id="cRingArc" cx="9" cy="9" r="6.5" stroke-dasharray="40.84" stroke-dashoffset="40.84"></circle>
        </svg>
      </span>
      <span class="div" id="div2"></span>
      <span class="seg" id="tSeg"><span class="dot cold" id="tDot"></span><span class="lbl-cn">命中</span><span class="val" id="tHitVal">--</span></span>
    </button>
  `;

  const popHost = document.createElement('div');
  popHost.id = 'agy-gauge-popover-host';
  popHost.style.cssText = 'position:fixed;z-index:2147483640;pointer-events:none;left:0;top:0;';
  const popShadow = popHost.attachShadow({ mode: 'open' });

  popShadow.innerHTML = `
    <style>
      :host {
        --font-ui: var(--font-sans, "Google Sans Flex", "Google Sans", "Google Sans Text", "Inter", "Segoe UI Variable", "Microsoft YaHei UI", sans-serif);
        --font-num: var(--font-mono, "Google Sans Code", "JetBrains Mono", "Cascadia Code", "Consolas", ui-monospace, monospace);
        --bg: rgba(255, 255, 255, 0.97);
        --border: rgba(203, 213, 225, 0.85);
        --divider: rgba(226, 232, 240, 0.9);
        --text: #0f172a;
        --muted: #64748b;
        --track: #e2e8f0;
        --ok: #10b981;
        --ok-bg: rgba(16, 185, 129, 0.14);
        --warn: #f59e0b;
        --warn-bg: rgba(245, 158, 11, 0.16);
        --danger: #ef4444;
        --danger-bg: rgba(239, 68, 68, 0.15);
        --accent: #3b82f6;
        --btn-bg: #f1f5f9;
        --btn-border: #cbd5e1;
        --card-sub: #f8fafc;
        --shadow: 0 14px 36px rgba(15, 23, 42, 0.14), 0 2px 8px rgba(15, 23, 42, 0.06);
        font-family: var(--font-ui);
        -webkit-font-smoothing: antialiased;
        text-rendering: optimizeLegibility;
      }
      @media (prefers-color-scheme: dark) {
        :host(:not([data-theme="light"])) {
          --bg: rgba(22, 26, 36, 0.97);
          --border: rgba(51, 65, 85, 0.9);
          --divider: rgba(51, 65, 85, 0.7);
          --text: #f1f5f9;
          --muted: #94a3b8;
          --track: #2b3347;
          --btn-bg: #252c3f;
          --btn-border: #3b4661;
          --card-sub: #1c2231;
          --shadow: 0 18px 40px rgba(0, 0, 0, 0.48);
        }
      }
      :host([data-theme="dark"]) {
        --bg: rgba(22, 26, 36, 0.97);
        --border: rgba(51, 65, 85, 0.9);
        --divider: rgba(51, 65, 85, 0.7);
        --text: #f1f5f9;
        --muted: #94a3b8;
        --track: #2b3347;
        --btn-bg: #252c3f;
        --btn-border: #3b4661;
        --card-sub: #1c2231;
        --shadow: 0 18px 40px rgba(0, 0, 0, 0.48);
      }
      .popover {
        position: fixed;
        width: 360px;
        max-height: 82vh;
        overflow-y: auto;
        background: var(--bg);
        border: 1px solid var(--border);
        border-radius: 14px;
        box-shadow: var(--shadow);
        color: var(--text);
        backdrop-filter: blur(16px);
        pointer-events: auto;
        opacity: 0;
        transform: translateY(6px);
        transition: opacity 0.14s ease, transform 0.14s ease;
        display: none;
      }
      .popover.open { display: block; opacity: 1; transform: translateY(0); }
      .caret {
        position: absolute;
        bottom: -7px;
        left: 50%;
        width: 12px;
        height: 12px;
        background: var(--bg);
        border-right: 1px solid var(--border);
        border-bottom: 1px solid var(--border);
        transform: translateX(-50%) rotate(45deg);
      }
      .head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 12px 15px 10px;
        border-bottom: 1px solid var(--divider);
      }
      .head-left { display: flex; align-items: center; gap: 8px; }
      .head-actions { display: flex; align-items: center; gap: 2px; }
      .title { font-size: 14px; font-weight: 700; letter-spacing: -0.01em; }
      .badge {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 11px;
        font-weight: 600;
        padding: 2px 8px;
        border-radius: 999px;
        background: var(--ok-bg);
        color: var(--ok);
      }
      .badge.mock { background: rgba(59, 130, 246, 0.14); color: var(--accent); }
      .badge-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
      .updated-at { font-family: var(--font-num); font-size: 10.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
      .icon-btn {
        border: none;
        background: transparent;
        color: var(--muted);
        cursor: pointer;
        width: 26px;
        height: 26px;
        border-radius: 6px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 15px;
      }
      .icon-btn:hover { background: var(--btn-bg); color: var(--text); }
      .toast {
        margin: 8px 15px 0;
        padding: 6px 10px;
        border-radius: 8px;
        font-size: 11px;
        background: rgba(59, 130, 246, 0.12);
        color: var(--accent);
        display: none;
      }
      .toast.show { display: block; }
      .toast.err { background: var(--danger-bg); color: var(--danger); }

      .section { padding: 11px 15px; border-bottom: 1px solid var(--divider); }
      .section:last-of-type { border-bottom: none; }
      .sec-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
      .sec-label { font-size: 11px; font-weight: 600; color: var(--muted); }
      .quota-list { display: flex; flex-direction: column; gap: 10px; }
      .q-group { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; border-radius: 10px; background: var(--card-sub); border: 1px solid var(--divider); }
      .q-row { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 2px; }
      .q-name { font-size: 12.5px; font-weight: 700; }
      .q-pct { font-family: var(--font-num); font-size: 12px; font-weight: 700; font-variant-numeric: tabular-nums; }
      .q-win { display: flex; flex-direction: column; gap: 3px; }
      .q-win-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 11px; }
      .q-win-left { display: flex; align-items: center; gap: 5px; }
      .q-tag {
        display: inline-flex; align-items: center; justify-content: center;
        min-width: 24px; padding: 1px 5px; border-radius: 5px;
        font-family: var(--font-num);
        font-size: 10px; font-weight: 700; letter-spacing: 0.02em;
        background: var(--btn-bg); color: var(--text); border: 1px solid var(--divider);
      }
      .q-tag.w7d { color: var(--accent); border-color: rgba(59, 130, 246, 0.35); background: rgba(59, 130, 246, 0.08); }
      .q-reset { font-size: 10.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
      .q-sub { font-size: 11px; color: var(--muted); margin-top: 4px; }
      .track { position: relative; height: 6px; border-radius: 999px; background: var(--track); }
      .fill { height: 100%; border-radius: 999px; background: var(--ok); transition: width 0.2s ease, background-color 0.2s ease; }
      .fill.warn { background: var(--warn); }
      .fill.danger { background: var(--danger); }
      .acc-save-bar { display: flex; align-items: center; gap: 6px; margin-bottom: 7px; }
      .acc-input {
        flex: 1; min-width: 0; height: 26px; padding: 0 8px; border-radius: 6px;
        border: 1px solid var(--btn-border); background: var(--card-sub); color: var(--text);
        font-size: 11.5px; outline: none;
      }
      .acc-input:focus { border-color: var(--accent); }
      .acc-hint { font-size: 10.5px; color: var(--muted); margin-top: 6px; line-height: 1.4; }

      .ctx-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 7px; }
      .ctx-val { font-family: var(--font-num); font-size: 16px; font-weight: 700; font-variant-numeric: tabular-nums; }
      .ctx-limit { font-family: var(--font-num); font-size: 12px; font-weight: 500; color: var(--muted); }
      .ctx-pill { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: var(--ok-bg); color: var(--ok); }
      .ctx-pill.warn { background: var(--warn-bg); color: var(--warn); }
      .ctx-pill.danger { background: var(--danger-bg); color: var(--danger); }

      .ctx-track-wrap { position: relative; padding-bottom: 18px; margin-bottom: 4px; }
      .tick { position: absolute; top: -2px; transform: translateX(-50%); display: flex; flex-direction: column; align-items: center; pointer-events: none; }
      .tick-line { width: 2px; height: 11px; border-radius: 1px; }
      .tick-label { font-size: 10px; font-weight: 600; margin-top: 2px; white-space: nowrap; }
      .tick.warn .tick-line { background: var(--warn); }
      .tick.warn .tick-label { color: var(--warn); }
      .tick.danger .tick-line { background: var(--danger); }
      .tick.danger .tick-label { color: var(--danger); }

      .slider-row { display: grid; grid-template-columns: 64px 1fr 44px; align-items: center; gap: 10px; margin-top: 7px; font-size: 12px; }
      .slider-label { color: var(--text); font-weight: 500; }
      .slider-val { text-align: right; color: var(--muted); font-family: var(--font-num); font-variant-numeric: tabular-nums; font-weight: 600; }
      input[type="range"] { -webkit-appearance: none; appearance: none; width: 100%; height: 4px; border-radius: 999px; background: var(--track); outline: none; }
      input[type="range"]::-webkit-slider-thumb {
        -webkit-appearance: none;
        appearance: none;
        width: 14px;
        height: 14px;
        border-radius: 50%;
        background: #ffffff;
        border: 1.5px solid #94a3b8;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2);
        cursor: pointer;
      }

      .acc-list { display: flex; flex-direction: column; gap: 6px; }
      .acc-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 7px 9px;
        border-radius: 9px;
        background: var(--card-sub);
        border: 1px solid var(--divider);
      }
      .acc-item.active { border-color: rgba(16, 185, 129, 0.55); }
      .acc-info { min-width: 0; flex: 1; }
      .acc-name-row { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; }
      .acc-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--track); flex-shrink: 0; }
      .acc-item.active .acc-dot { background: var(--ok); }
      .acc-meta { font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .acc-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
      .mini-btn {
        border: 1px solid var(--btn-border);
        background: var(--btn-bg);
        color: var(--text);
        border-radius: 6px;
        padding: 3px 8px;
        font-size: 11px;
        font-weight: 500;
        cursor: pointer;
      }
      .mini-btn:hover { filter: brightness(0.95); }
      .mini-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
      .mini-btn.del { padding: 3px 6px; color: var(--muted); }
      .mini-btn.del:hover { color: var(--danger); }
      .restart-opt {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-top: 7px;
        font-size: 11px;
        color: var(--muted);
        cursor: pointer;
        user-select: none;
      }

      .cache-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
      .cache-left { display: flex; flex-direction: column; gap: 3px; width: 100%; }
      .cache-line { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
      .cache-title { font-size: 13px; font-weight: 600; }
      .cache-rate { font-family: var(--font-num); font-size: 14px; font-weight: 700; color: var(--ok); font-variant-numeric: tabular-nums; }
      .cache-rate.warn { color: var(--warn); }
      .cache-rate.cold { color: var(--muted); }
      .cache-hit { font-size: 11px; color: var(--muted); }
    </style>
    <div class="popover" id="popoverCard" role="dialog" aria-label="agy-gauge">
      <div class="head">
        <div class="head-left">
          <span class="title">agy-gauge</span>
          <span class="badge" id="popBadge"><span class="badge-dot"></span><span id="popBadgeText">实时</span></span>
          <span class="updated-at" id="popUpdatedAt"></span>
        </div>
        <div class="head-actions">
          <button type="button" class="icon-btn" id="popSettingsBtn" title="在设置中打开 agy-gauge">⚙</button>
          <button type="button" class="icon-btn" id="popRefreshBtn" title="立即刷新">↻</button>
        </div>
      </div>
      <div class="toast" id="popToast"></div>
      <div class="section">
        <div class="sec-head"><span class="sec-label">5H / 7D 模型额度</span></div>
        <div class="quota-list" id="popQuotaList"></div>
      </div>
      <div class="section">
        <div class="sec-head"><span class="sec-label">上下文水位与阈值</span></div>
        <div class="ctx-head">
          <div><span class="ctx-val" id="popCtxVal">0</span> <span class="ctx-limit">/ <span id="popCtxLimit">200K</span></span></div>
          <span class="ctx-pill" id="popCtxPill">正常</span>
        </div>
        <div class="ctx-track-wrap">
          <div class="track"><div class="fill" id="popCtxBar" style="width:0%"></div></div>
          <div class="tick warn" id="tickWarn"><div class="tick-line"></div><div class="tick-label" id="tickWarnLabel">80K</div></div>
          <div class="tick danger" id="tickDanger"><div class="tick-line"></div><div class="tick-label" id="tickDangerLabel">120K</div></div>
        </div>
        <div class="slider-row">
          <span class="slider-label">预警阈值</span>
          <input type="range" id="warnSlider" min="20000" max="180000" step="5000" value="80000" />
          <span class="slider-val" id="warnSliderVal">80K</span>
        </div>
        <div class="slider-row">
          <span class="slider-label">危险阈值</span>
          <input type="range" id="dangerSlider" min="40000" max="195000" step="5000" value="120000" />
          <span class="slider-val" id="dangerSliderVal">120K</span>
        </div>
      </div>
      <div class="section">
        <div class="sec-head">
          <span class="sec-label">多账号切换</span>
        </div>
        <div class="acc-save-bar">
          <input type="text" class="acc-input" id="accLabelInput" placeholder="账号简称（可选，默认邮箱前缀）" maxlength="32" />
          <button type="button" class="mini-btn primary" id="captureAccBtn">+ 保存当前</button>
        </div>
        <div class="acc-list" id="popAccList"></div>
        <label class="restart-opt">
          <input type="checkbox" id="autoRestartCheck" checked />
          <span>切换后自动重启 Antigravity 使新账号立即生效</span>
        </label>
        <div class="acc-hint">提示：保存当前账号后，在客户端退出登录第 2 个账号再点「+ 保存当前」即可一键切换。</div>
      </div>
      <div class="section">
        <div class="cache-row">
          <div class="cache-left">
            <div class="cache-line">
              <span class="cache-title">Prompt Cache</span>
              <span class="cache-rate cold" id="popCacheRate">--</span>
            </div>
            <div class="cache-hit" id="popCacheHit">命中率 --（等待对话）</div>
          </div>
        </div>
      </div>
      <div class="caret" id="popCaret"></div>
    </div>
  `;

  document.body.appendChild(popHost);

  const $p = (id) => pillShadow.getElementById(id);
  const $o = (id) => popShadow.getElementById(id);

  function applyDisplaySettings() {
    const s = state.settings;
    const showPill = s.showComposerPill !== false;
    const showQ = s.showQuotaSegment !== false;
    const showC = s.showContextSegment !== false;
    const showT = s.showCacheSegment !== false;
    const hasAnySeg = showQ || showC || showT;
    const visible = showPill && hasAnySeg;

    pillHost.style.display = visible ? 'inline-flex' : 'none';
    const belowBar = document.getElementById('agy-gauge-below-bar');
    if (belowBar) {
      belowBar.style.display = visible && pillHost.parentElement === belowBar ? 'flex' : 'none';
    }
    if (!visible && state.open) {
      setOpen(false);
    }

    $p('qSeg').classList.toggle('hidden', !showQ);
    $p('cSeg').classList.toggle('hidden', !showC);
    $p('tSeg').classList.toggle('hidden', !showT);
    $p('div1').classList.toggle('hidden', !(showQ && (showC || showT)));
    $p('div2').classList.toggle('hidden', !(showC && showT));

    const theme = s.themeMode || 'system';
    if (theme === 'light' || theme === 'dark') {
      pillHost.setAttribute('data-theme', theme);
      popHost.setAttribute('data-theme', theme);
    } else {
      pillHost.removeAttribute('data-theme');
      popHost.removeAttribute('data-theme');
    }

    $o('autoRestartCheck').checked = s.autoRestartOnSwitch !== false;
    if (visible) syncPillCenterPosition();
  }

  function showToast(msg, isError = false) {
    const el = $o('popToast');
    el.textContent = msg;
    el.className = `toast show${isError ? ' err' : ''}`;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.className = 'toast';
    }, 3500);
  }

  function positionPopover() {
    const card = $o('popoverCard');
    const caret = $o('popCaret');
    const rect = pillHost.getBoundingClientRect();
    const cardW = 360;
    const margin = 12;

    let left = rect.left + rect.width / 2 - cardW / 2;
    left = Math.max(margin, Math.min(window.innerWidth - cardW - margin, left));

    const bottomOffset = window.innerHeight - rect.top + 12;
    card.style.left = `${Math.round(left)}px`;
    card.style.bottom = `${Math.round(Math.max(margin, bottomOffset))}px`;

    const caretX = Math.max(24, Math.min(cardW - 24, rect.left + rect.width / 2 - left));
    caret.style.left = `${Math.round(caretX)}px`;
  }

  function setOpen(next) {
    state.open = next;
    $p('pillBtn').classList.toggle('active', next);
    const card = $o('popoverCard');
    card.classList.toggle('open', next);
    if (next) positionPopover();
  }

  function evaluateContextLevel(tokens, limit, settings) {
    const pct = limit > 0 ? (tokens / limit) * 100 : 0;
    if (pct >= settings.compactionLinePercent) return { level: 'danger', label: '逼近压缩线' };
    if (tokens >= settings.contextDangerTokens || pct >= settings.contextDangerPercent) {
      return { level: 'danger', label: '危险水位' };
    }
    if (tokens >= settings.contextWarnTokens || pct >= settings.contextWarnPercent) {
      return { level: 'warn', label: '水位偏高' };
    }
    return { level: 'ok', label: '正常' };
  }

  function renderCacheHit() {
    if (state.destroyed) return;
    const hasHit =
      state.cacheHitRate !== null &&
      state.cacheHitRate !== undefined &&
      Number.isFinite(Number(state.cacheHitRate));
    const rounded = hasHit ? Math.round(Number(state.cacheHitRate)) : null;

    $p('tHitVal').textContent = hasHit ? `${rounded}%` : '--';
    const popRate = $o('popCacheRate');
    if (popRate) popRate.textContent = hasHit ? `${rounded}%` : '--';

    const tDot = $p('tDot');
    tDot.className = 'dot';
    if (popRate) popRate.className = 'cache-rate';

    if (hasHit && rounded >= 50) {
      // healthy green
    } else if (hasHit && rounded > 0) {
      tDot.classList.add('warn');
      if (popRate) popRate.classList.add('warn');
    } else {
      tDot.classList.add('cold');
      if (popRate) popRate.classList.add('cold');
    }
  }

  function watchRouteChange() {
    if (state.destroyed) return;
    const currentPath = window.location.pathname || '';
    if (currentPath !== state.lastPathname) {
      state.lastPathname = currentPath;
      fetchStatus(false);
    }
  }

  const CTX_RING_CIRC = 2 * Math.PI * 6.5;

  function renderContextVisuals() {
    if (!state.snapshot) return;
    const ctx = state.snapshot.context;
    const s = state.settings;
    const limit = ctx.contextLimit || 200_000;
    const tokens = ctx.currentTokens || 0;
    const pct = limit > 0 ? Math.min(100, Math.max(0, (tokens / limit) * 100)) : 0;
    const evalRes = evaluateContextLevel(tokens, limit, s);

    const cSeg = $p('cSeg');
    if (cSeg) {
      cSeg.setAttribute('title', `上下文 ${formatK(tokens)} / ${formatK(limit)} (${Math.round(pct)}%) · ${evalRes.label}`);
    }
    const cRingArc = $p('cRingArc');
    if (cRingArc) {
      const visualPct = tokens > 0 ? Math.max(4, pct) : 0;
      const offset = CTX_RING_CIRC * (1 - visualPct / 100);
      cRingArc.setAttribute('stroke-dasharray', CTX_RING_CIRC.toFixed(2));
      cRingArc.setAttribute('stroke-dashoffset', offset.toFixed(2));
      let arcClass = 'ctx-ring-arc';
      if (tokens <= 0) arcClass += ' empty';
      else if (evalRes.level === 'danger') arcClass += ' danger';
      else if (evalRes.level === 'warn') arcClass += ' warn';
      cRingArc.setAttribute('class', arcClass);
    }

    $o('popCtxVal').textContent = formatK(tokens);
    $o('popCtxLimit').textContent = formatK(limit);
    const pill = $o('popCtxPill');
    pill.textContent = evalRes.label;
    pill.className = `ctx-pill${evalRes.level === 'ok' ? '' : ` ${evalRes.level}`}`;

    const bar = $o('popCtxBar');
    bar.style.width = `${pct.toFixed(1)}%`;
    bar.className = `fill${evalRes.level === 'ok' ? '' : ` ${evalRes.level}`}`;

    const warnPct = Math.min(95, (s.contextWarnTokens / limit) * 100);
    const dangerPct = Math.min(98, (s.contextDangerTokens / limit) * 100);
    $o('tickWarn').style.left = `${warnPct.toFixed(1)}%`;
    $o('tickWarnLabel').textContent = formatK(s.contextWarnTokens);
    $o('tickDanger').style.left = `${dangerPct.toFixed(1)}%`;
    $o('tickDangerLabel').textContent = formatK(s.contextDangerTokens);

    $o('warnSlider').max = String(Math.max(180_000, Math.round(limit * 0.9)));
    $o('dangerSlider').max = String(Math.max(195_000, Math.round(limit * 0.96)));
    $o('warnSlider').value = String(s.contextWarnTokens);
    $o('dangerSlider').value = String(s.contextDangerTokens);
    $o('warnSliderVal').textContent = formatK(s.contextWarnTokens);
    $o('dangerSliderVal').textContent = formatK(s.contextDangerTokens);
  }

  function renderAccounts(accountsData) {
    const listEl = $o('popAccList');
    const items = (accountsData && accountsData.accounts) || [];
    const activeId = accountsData && accountsData.activeAccountId;
    const session = accountsData && accountsData.currentSession;

    listEl.innerHTML = '';

    if (items.length === 0) {
      if (session && (session.email || session.hasCredentials)) {
        const row = document.createElement('div');
        row.className = 'acc-item active';
        row.innerHTML = `
          <div class="acc-info">
            <div class="acc-name-row">
              <span class="acc-dot"></span>
              <span>当前：${escapeHtml(session.email || '本地登录账号')}</span>
            </div>
            <div class="acc-meta">已识别凭据：${escapeHtml((session.sources || []).join(' / ') || '本机')}</div>
          </div>
          <button type="button" class="mini-btn primary" id="inlineQuickSave">入池</button>
        `;
        listEl.appendChild(row);
        row.querySelector('#inlineQuickSave').addEventListener('click', () => $o('captureAccBtn').click());
      } else {
        listEl.innerHTML =
          '<div class="q-sub">尚未保存账号。点击右上角「+ 保存当前」即可保存当前登录凭据。</div>';
      }
      return;
    }

    for (const acc of items) {
      const isActive = acc.id === activeId;
      const q = acc.lastQuota;
      const quotaTag = q
        ? `5H ${q.fiveHourPercent}%${q.weeklyPercent !== null && q.weeklyPercent !== undefined ? ` · 7D ${q.weeklyPercent}%` : ''}`
        : acc.planName || '已保存';

      const row = document.createElement('div');
      row.className = `acc-item${isActive ? ' active' : ''}`;
      row.innerHTML = `
        <div class="acc-info">
          <div class="acc-name-row">
            <span class="acc-dot"></span>
            <span>${escapeHtml(acc.label)}</span>
          </div>
          <div class="acc-meta">${escapeHtml(acc.email)} · ${escapeHtml(quotaTag)}</div>
        </div>
        <div class="acc-actions">
          ${
            isActive
              ? '<span class="mini-btn">当前</span>'
              : `<button type="button" class="mini-btn primary" data-switch="${escapeHtml(acc.id)}">切换</button>`
          }
          <button type="button" class="mini-btn del" data-del="${escapeHtml(acc.id)}" title="删除此账号快照">×</button>
        </div>
      `;
      listEl.appendChild(row);
    }

    listEl.querySelectorAll('[data-switch]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-switch');
        btn.disabled = true;
        btn.textContent = '切换中...';
        try {
          const res = await fetch(buildApiUrl('/api/accounts/switch'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id,
              restartDesktop: Boolean($o('autoRestartCheck').checked),
            }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          showToast(data.message || '账号已切换');
          fetchStatus(true);
        } catch (err) {
          showToast(`切换失败：${err.message}`, true);
          btn.disabled = false;
          btn.textContent = '切换';
        }
      });
    });

    listEl.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-del');
        try {
          const res = await fetch(buildApiUrl('/api/accounts/delete'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id }),
          });
          if (res.ok) {
            showToast('已移除该账号快照');
            fetchStatus(true);
          }
        } catch (err) {
          showToast(`删除失败：${err.message}`, true);
        }
      });
    });
  }

  function renderAll(data) {
    state.snapshot = data;
    state.settings = { ...state.settings, ...(data.settings || {}) };
    applyDisplaySettings();

    const badge = $o('popBadge');
    const badgeText = $o('popBadgeText');
    if (data.mode === 'live') {
      badge.className = 'badge';
      badgeText.textContent = '实时';
    } else {
      badge.className = 'badge mock';
      badgeText.textContent = '预览';
    }
    const updatedEl = $o('popUpdatedAt');
    if (updatedEl) {
      const now = new Date();
      updatedEl.textContent = now.toTimeString().slice(0, 8);
    }

    const levelClass = (val) => {
      if (val <= state.settings.quotaDangerPercent) return 'danger';
      if (val <= state.settings.quotaWarnPercent) return 'warn';
      return '';
    };

    const setQuotaDot = (dotEl, hasVal, val) => {
      dotEl.className = 'dot';
      if (!hasVal || !Number.isFinite(val)) {
        dotEl.classList.add('cold');
        return;
      }
      const cls = levelClass(val);
      if (cls) dotEl.classList.add(cls);
    };

    const buckets = (data.quota && data.quota.buckets) || [];
    const primary = buckets[0];
    if (primary) {
      const hasFiveH =
        (primary.fiveHourPercent !== null && primary.fiveHourPercent !== undefined) ||
        (primary.remainingPercent !== null && primary.remainingPercent !== undefined);
      const hasSevenD = primary.weeklyPercent !== null && primary.weeklyPercent !== undefined;
      const fiveH = hasFiveH
        ? Number(primary.fiveHourPercent ?? primary.remainingPercent)
        : null;
      const sevenD = hasSevenD ? Number(primary.weeklyPercent) : null;

      $p('q5hVal').textContent = hasFiveH && Number.isFinite(fiveH) ? `${Math.round(fiveH)}%` : '--';
      setQuotaDot($p('q5hDot'), hasFiveH, fiveH);

      $p('q7dVal').textContent = hasSevenD && Number.isFinite(sevenD) ? `${Math.round(sevenD)}%` : '--';
      setQuotaDot($p('q7dDot'), hasSevenD, sevenD);
    } else {
      $p('q5hVal').textContent = '--';
      setQuotaDot($p('q5hDot'), false, null);
      $p('q7dVal').textContent = '--';
      setQuotaDot($p('q7dDot'), false, null);
    }

    const qList = $o('popQuotaList');
    if (buckets.length === 0) {
      qList.innerHTML = '<div class="q-sub">暂无配额数据，请确认已登录 Antigravity</div>';
    } else {
      qList.innerHTML = buckets
        .map((b) => {
          const has5h = b.fiveHourPercent !== null && b.fiveHourPercent !== undefined;
          const has7d = b.weeklyPercent !== null && b.weeklyPercent !== undefined;
          const pct5h = has5h ? Math.round(Number(b.fiveHourPercent)) : null;
          const pct7d = has7d ? Math.round(Number(b.weeklyPercent)) : null;
          const sec5h = b.fiveHourSecondsUntilReset ?? (b.windowType === '5H' ? b.secondsUntilReset : null);
          const sec7d = b.weeklySecondsUntilReset ?? (b.windowType === '7D' ? b.secondsUntilReset : null);

          const row5h = has5h
            ? `
              <div class="q-win">
                <div class="q-win-head">
                  <span class="q-win-left"><span class="q-tag">5H</span><span class="q-pct">${pct5h}%</span></span>
                  <span class="q-reset">${escapeHtml(formatReset(sec5h, pct5h))}</span>
                </div>
                <div class="track"><div class="fill ${levelClass(pct5h)}" style="width:${Math.min(100, Math.max(0, pct5h))}%"></div></div>
              </div>
            `
            : '';

          const row7d = has7d
            ? `
              <div class="q-win">
                <div class="q-win-head">
                  <span class="q-win-left"><span class="q-tag w7d">7D</span><span class="q-pct">${pct7d}%</span></span>
                  <span class="q-reset">${escapeHtml(formatReset(sec7d, pct7d))}</span>
                </div>
                <div class="track"><div class="fill ${levelClass(pct7d)}" style="width:${Math.min(100, Math.max(0, pct7d))}%"></div></div>
              </div>
            `
            : '<div class="q-sub">7D 周额度同步中...（点击右上角 ↻ 立即刷新）</div>';

          return `
            <div class="q-group">
              <div class="q-row">
                <span class="q-name">${escapeHtml(b.group)}</span>
              </div>
              ${row5h}
              ${row7d}
            </div>
          `;
        })
        .join('');
    }

    if (data.context) {
      const c = data.context;
      const latestRate = c.latestCacheHitRate ?? c.cacheHitRate;
      const cumRate = c.cumulativeCacheHitRate;
      state.cacheHitRate = latestRate !== null && latestRate !== undefined ? Number(latestRate) : null;

      if (latestRate !== null && latestRate !== undefined) {
        const readStr = formatK(c.cacheReadTokens || 0);
        const inputStr = formatK(c.inputTokens || 0);
        const cumPart =
          cumRate !== null && cumRate !== undefined && Math.abs(Number(cumRate) - Number(latestRate)) >= 0.5
            ? ` · 累计 ${cumRate}%`
            : '';
        $o('popCacheHit').textContent = `本轮命中 ${latestRate}%（读 ${readStr} / 新 ${inputStr}）${cumPart}`;
      } else {
        $o('popCacheHit').textContent = '命中率 --（等待对话）';
      }
    }
    renderContextVisuals();
    renderAccounts(data.accounts);
    renderCacheHit();
    syncPillCenterPosition();
    if (state.open) positionPopover();
  }

  async function fetchStatus(bypassCache = false) {
    if (state.destroyed) return;
    let nextInterval = state.settings.pollIntervalSeconds || 5;
    try {
      const res = await fetch(buildApiUrl('/api/status', bypassCache ? { refresh: '1' } : {}));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (state.destroyed) return;
      renderAll(data);
      nextInterval = (data.settings && data.settings.pollIntervalSeconds) || 5;
    } catch {
      nextInterval = Math.min(10, state.settings.pollIntervalSeconds || 5);
    } finally {
      if (!state.destroyed) schedulePoll(nextInterval);
    }
  }

  function schedulePoll(sec) {
    if (state.pollTimer) clearTimeout(state.pollTimer);
    if (state.destroyed) return;
    state.pollTimer = setTimeout(() => fetchStatus(false), Math.max(3, sec) * 1000);
  }

  function persistSettingsDebounced(patch) {
    if (state.saveDebounceTimer) clearTimeout(state.saveDebounceTimer);
    state.saveDebounceTimer = setTimeout(async () => {
      try {
        await fetch(buildApiUrl('/api/settings'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        });
      } catch {
        // ignore transient save errors
      }
    }, 200);
  }

  $p('pillBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(!state.open);
  });

  $o('popSettingsBtn').addEventListener('click', () => {
    setOpen(false);
    if (window.__AGY_GAUGE_SETTINGS__ && typeof window.__AGY_GAUGE_SETTINGS__.open === 'function') {
      window.__AGY_GAUGE_SETTINGS__.open();
    }
  });

  $o('popRefreshBtn').addEventListener('click', () => fetchStatus(true));

  $o('autoRestartCheck').addEventListener('change', (e) => {
    const checked = Boolean(e.target.checked);
    state.settings.autoRestartOnSwitch = checked;
    persistSettingsDebounced({ autoRestartOnSwitch: checked });
  });

  $o('captureAccBtn').addEventListener('click', async () => {
    const btn = $o('captureAccBtn');
    const input = $o('accLabelInput');
    const defaultLabel = state.snapshot?.accounts?.currentSession?.email
      ? state.snapshot.accounts.currentSession.email.split('@')[0]
      : '';
    const label = (input && input.value.trim()) || defaultLabel;
    btn.disabled = true;
    btn.textContent = '保存中...';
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
      fetchStatus(true);
    } catch (err) {
      showToast(`保存失败：${err.message}`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '+ 保存当前';
    }
  });

  $o('warnSlider').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    state.settings.contextWarnTokens = val;
    if (state.settings.contextDangerTokens <= val) {
      state.settings.contextDangerTokens = val + 15_000;
    }
    renderContextVisuals();
    persistSettingsDebounced({
      contextWarnTokens: state.settings.contextWarnTokens,
      contextDangerTokens: state.settings.contextDangerTokens,
    });
  });

  $o('dangerSlider').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    state.settings.contextDangerTokens = val;
    if (state.settings.contextWarnTokens >= val) {
      state.settings.contextWarnTokens = Math.max(20_000, val - 15_000);
    }
    renderContextVisuals();
    persistSettingsDebounced({
      contextWarnTokens: state.settings.contextWarnTokens,
      contextDangerTokens: state.settings.contextDangerTokens,
    });
  });

  const onSettingsUpdated = (e) => {
    if (e.detail && typeof e.detail === 'object') {
      state.settings = { ...state.settings, ...e.detail };
      applyDisplaySettings();
      renderContextVisuals();
      renderCacheHit();
      schedulePoll(state.settings.pollIntervalSeconds || 5);
    }
  };
  const onRefreshEvent = () => fetchStatus(true);
  const onPopState = () => fetchStatus(false);
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') fetchStatus(false);
  };

  window.addEventListener('agy-gauge:settings-updated', onSettingsUpdated);
  window.addEventListener('agy-gauge:refresh', onRefreshEvent);
  window.addEventListener('popstate', onPopState);
  document.addEventListener('visibilitychange', onVisibilityChange);

  document.addEventListener('click', (e) => {
    if (!state.open) return;
    const path = e.composedPath ? e.composedPath() : [];
    if (path.includes(pillHost) || path.includes(popHost)) return;
    setOpen(false);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.open) setOpen(false);
  });

  window.addEventListener('resize', () => {
    syncPillCenterPosition();
    if (state.open) positionPopover();
  });

  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  /**
   * Locate Antigravity's chat composer bottom toolbar (inside the input card, below the text area),
   * or the composer container itself so the pill mounts strictly inside the bottom toolbar or directly below it.
   */
  function findComposerMountTarget() {
    const explicit = document.querySelector('[data-agy-quota-slot]');
    if (explicit && isVisible(explicit)) {
      return { container: explicit, mode: 'slot' };
    }

    const inputs = Array.from(
      document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"], [data-lexical-editor="true"]'),
    ).filter((el) => {
      if (!isVisible(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 180 && r.height >= 16 && r.bottom > window.innerHeight * 0.35;
    });

    if (inputs.length === 0) return null;
    // Pick the lowest visible editor (active chat composer)
    inputs.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
    const activeInput = inputs[0];
    const inputRect = activeInput.getBoundingClientRect();

    let bestToolbar = null;
    let bestComposerCard = null;
    let node = activeInput.parentElement;

    for (let depth = 0; depth < 12 && node && node !== document.body; depth += 1) {
      const boxRect = node.getBoundingClientRect();
      if (boxRect.width >= 340 && boxRect.height >= 64 && boxRect.height <= 460) {
        if (!bestComposerCard && boxRect.bottom >= inputRect.bottom + 18) {
          bestComposerCard = node;
        }

        const candidates = Array.from(node.querySelectorAll('div, footer, section')).filter((el) => {
          if (el.contains(activeInput) || activeInput.contains(el)) return false;
          const r = el.getBoundingClientRect();
          if (r.width < boxRect.width * 0.65 || r.height < 24 || r.height > 64) return false;
          if (r.top < inputRect.bottom - 14) return false;
          const st = window.getComputedStyle(el);
          if (!st.display.includes('flex') && !st.display.includes('grid')) return false;

          const controls = Array.from(el.querySelectorAll('button, [role="button"]')).filter(isVisible);
          if (controls.length < 2) return false;
          let minL = Infinity;
          let maxR = -Infinity;
          for (const c of controls) {
            const cr = c.getBoundingClientRect();
            if (cr.left < minL) minL = cr.left;
            if (cr.right > maxR) maxR = cr.right;
          }
          return minL < r.left + r.width * 0.45 && maxR > r.left + r.width * 0.55;
        });

        if (candidates.length > 0) {
          // Prefer the deepest/most specific toolbar row
          candidates.sort((a, b) => {
            const aRect = a.getBoundingClientRect();
            const bRect = b.getBoundingClientRect();
            return aRect.height - bRect.height || bRect.bottom - aRect.bottom;
          });
          bestToolbar = candidates[0];
          break;
        }
      }
      node = node.parentElement;
    }

    if (bestToolbar) {
      return {
        container: bestToolbar,
        composerCard: bestComposerCard || bestToolbar.parentElement,
        mode: 'toolbar',
      };
    }
    if (bestComposerCard) {
      return { container: bestComposerCard, composerCard: bestComposerCard, mode: 'below-composer' };
    }
    return null;
  }

  function restoreToolbarPosition() {
    if (state.mountedToolbar && state.savedToolbarPosition !== null) {
      state.mountedToolbar.style.position = state.savedToolbarPosition;
      state.savedToolbarPosition = null;
    }
  }

  function disconnectResizeObserver() {
    if (state.resizeObserver) {
      try { state.resizeObserver.disconnect(); } catch {}
      state.resizeObserver = null;
    }
  }

  function attachResizeObserver(toolbar, composerCard) {
    disconnectResizeObserver();
    if (typeof ResizeObserver !== 'function') return;
    state.resizeObserver = new ResizeObserver(() => {
      if (!state.destroyed) {
        syncPillCenterPosition();
        if (state.open) positionPopover();
      }
    });
    if (toolbar) state.resizeObserver.observe(toolbar);
    if (composerCard && composerCard !== toolbar) state.resizeObserver.observe(composerCard);
  }

  function ensureBelowBar(anchorCard) {
    let bar = document.getElementById('agy-gauge-below-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'agy-gauge-below-bar';
      bar.style.cssText = 'display:flex;justify-content:center;align-items:center;padding:6px 0 2px;width:100%;';
    }
    if (anchorCard && anchorCard.nextElementSibling !== bar) {
      anchorCard.insertAdjacentElement('afterend', bar);
    }
    return bar;
  }

  function syncPillCenterPosition() {
    if (state.destroyed) return;
    const tb = state.mountedToolbar;
    if (!tb || !tb.isConnected) return;
    if (pillHost.style.display === 'none') {
      const belowBar = document.getElementById('agy-gauge-below-bar');
      if (belowBar) belowBar.style.display = 'none';
      return;
    }

    const card =
      state.mountedComposerCard && state.mountedComposerCard.isConnected
        ? state.mountedComposerCard
        : tb;
    const tbRect = tb.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    if (tbRect.width <= 0) return;

    const pillRect = pillHost.getBoundingClientRect();
    const pillW = Math.max(
      140,
      pillRect.width || ($p('pillBtn') && $p('pillBtn').offsetWidth) || state.lastMeasuredPillWidth || 260,
    );
    if (pillRect.width > 0) state.lastMeasuredPillWidth = pillRect.width;

    const targetCenterX = cardRect.left + cardRect.width / 2;
    const nativeControls = Array.from(
      tb.querySelectorAll('button, [role="button"], a, input, select'),
    ).filter((el) => !pillHost.contains(el) && el !== pillHost && isVisible(el));

    let leftBound = tbRect.left + 8;
    let rightBound = tbRect.right - 8;
    for (const ctrl of nativeControls) {
      const cr = ctrl.getBoundingClientRect();
      const ctrlCenter = cr.left + cr.width / 2;
      if (ctrlCenter < targetCenterX) {
        if (cr.right > leftBound) leftBound = cr.right;
      } else if (cr.left < rightBound) {
        rightBound = cr.left;
      }
    }

    const guardMargin = 8;
    const fitsExactCenter =
      targetCenterX - pillW / 2 >= leftBound + guardMargin &&
      targetCenterX + pillW / 2 <= rightBound - guardMargin;
    const fitsGapCenter = rightBound - leftBound >= pillW + guardMargin * 2;

    if (fitsExactCenter || fitsGapCenter) {
      const tbPos = window.getComputedStyle ? window.getComputedStyle(tb).position : tb.style.position;
      if (!tbPos || tbPos === 'static') {
        if (state.savedToolbarPosition === null) state.savedToolbarPosition = tb.style.position || '';
        tb.style.position = 'relative';
      }
      if (pillHost.parentElement !== tb) {
        tb.appendChild(pillHost);
      }
      const belowBar = document.getElementById('agy-gauge-below-bar');
      if (belowBar) belowBar.style.display = 'none';

      let leftCss = '50%';
      if (fitsExactCenter) {
        const offsetWithinTb = targetCenterX - tbRect.left;
        if (Math.abs(offsetWithinTb - tbRect.width / 2) > 2) {
          leftCss = `${Math.round(offsetWithinTb)}px`;
        }
        pillHost.setAttribute('data-layout', 'toolbar-centered');
      } else {
        const gapCenterWithinTb = (leftBound + rightBound) / 2 - tbRect.left;
        leftCss = `${Math.round(gapCenterWithinTb)}px`;
        pillHost.setAttribute('data-layout', 'toolbar-gap');
      }

      pillHost.style.cssText =
        `position:absolute;left:${leftCss};top:50%;transform:translate(-50%,-50%);z-index:2;` +
        'display:inline-flex;align-items:center;margin:0;flex-shrink:0;';
      return;
    }

    // Toolbar too narrow: fall back to a centered row directly under the composer card
    const bar = ensureBelowBar(card);
    bar.style.display = 'flex';
    if (pillHost.parentElement !== bar) {
      bar.appendChild(pillHost);
    }
    pillHost.setAttribute('data-layout', 'below-composer');
    pillHost.style.cssText = 'display:inline-flex;align-items:center;vertical-align:middle;margin:0;flex-shrink:0;';
  }

  function mountPill() {
    const target = findComposerMountTarget();
    if (!target || !target.container) return;

    if (target.mode === 'slot') {
      restoreToolbarPosition();
      disconnectResizeObserver();
      state.mountedToolbar = null;
      state.mountedComposerCard = target.composerCard || null;
      if (pillHost.parentElement !== target.container) {
        pillHost.style.cssText = 'display:inline-flex;align-items:center;vertical-align:middle;margin:0 auto;flex-shrink:0;';
        pillHost.setAttribute('data-layout', 'slot');
        target.container.appendChild(pillHost);
      }
      applyDisplaySettings();
      return;
    }

    if (target.mode === 'toolbar') {
      const toolbarChanged = state.mountedToolbar !== target.container;
      if (toolbarChanged) {
        restoreToolbarPosition();
        state.mountedToolbar = target.container;
        state.mountedComposerCard = target.composerCard || target.container.parentElement;
        attachResizeObserver(state.mountedToolbar, state.mountedComposerCard);
      } else if (target.composerCard) {
        state.mountedComposerCard = target.composerCard;
      }
      if (!pillHost.isConnected) {
        target.container.appendChild(pillHost);
      }
      applyDisplaySettings();
      syncPillCenterPosition();
      return;
    }

    if (target.mode === 'below-composer') {
      restoreToolbarPosition();
      disconnectResizeObserver();
      state.mountedToolbar = null;
      state.mountedComposerCard = target.container;
      const bar = ensureBelowBar(target.container);
      bar.style.display = 'flex';
      if (pillHost.parentElement !== bar) {
        pillHost.style.cssText = 'display:inline-flex;align-items:center;vertical-align:middle;margin:0;flex-shrink:0;';
        pillHost.setAttribute('data-layout', 'below-composer');
        bar.appendChild(pillHost);
      }
      applyDisplaySettings();
    }
  }

  function scheduleMount() {
    if (state.destroyed) return;
    if (state.mountDebounceTimer) clearTimeout(state.mountDebounceTimer);
    state.mountDebounceTimer = setTimeout(() => mountPill(), 180);
  }

  mountPill();
  applyDisplaySettings();
  const observer = new MutationObserver(() => scheduleMount());
  observer.observe(document.documentElement, { childList: true, subtree: true });

  state.tickTimer = setInterval(watchRouteChange, 1000);
  fetchStatus(false);

  window.__AGY_GAUGE_RECONNECT__ = (nextCfg) => {
    if (!nextCfg || typeof nextCfg !== 'object') return;
    if (nextCfg.apiBaseUrl) apiBase = nextCfg.apiBaseUrl;
    if (typeof nextCfg.uiToken === 'string') uiToken = nextCfg.uiToken;
    window.dispatchEvent(new CustomEvent('agy-gauge:reconnect', { detail: { apiBaseUrl: apiBase, uiToken } }));
    fetchStatus(true);
  };

  window.__AGY_GAUGE_OVERLAY__ = {
    syncLayout: syncPillCenterPosition,
    remount: mountPill,
    renderAll,
  };

  window.__AGY_GAUGE_DESTROY__ = () => {
    state.destroyed = true;
    if (state.pollTimer) clearTimeout(state.pollTimer);
    if (state.tickTimer) clearInterval(state.tickTimer);
    if (state.mountDebounceTimer) clearTimeout(state.mountDebounceTimer);
    if (state.saveDebounceTimer) clearTimeout(state.saveDebounceTimer);
    if (state.toastTimer) clearTimeout(state.toastTimer);
    observer.disconnect();
    disconnectResizeObserver();
    restoreToolbarPosition();
    window.removeEventListener('agy-gauge:settings-updated', onSettingsUpdated);
    window.removeEventListener('agy-gauge:refresh', onRefreshEvent);
    window.removeEventListener('popstate', onPopState);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    pillHost.remove();
    popHost.remove();
    const belowBar = document.getElementById('agy-gauge-below-bar');
    if (belowBar) belowBar.remove();
    window.__AGY_GAUGE_OVERLAY__ = null;
    if (window.__AGY_GAUGE_SETTINGS__ && typeof window.__AGY_GAUGE_SETTINGS__.destroy === 'function') {
      window.__AGY_GAUGE_SETTINGS__.destroy();
    }
  };
})();
