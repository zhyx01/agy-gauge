(() => {
  if (window.__AGY_GAUGE_LOADED__) return;
  window.__AGY_GAUGE_LOADED__ = true;

  const initialCfg = window.__AGY_GAUGE_CONFIG__ || {};
  let apiBase = initialCfg.apiBaseUrl || window.location.origin;
  let uiToken = initialCfg.uiToken || new URLSearchParams(window.location.search).get('token') || '';

  const state = {
    open: false,
    activeTab: 'overview', // 'overview' | 'usage' | 'accounts'
    usageRange: 'all', // 'today' | '7d' | '30d' | 'all'
    usageSubView: 'summary', // 'summary' | 'anomalies'
    anomalyKindFilter: 'all', // 'all' | 'cleared' | 'dropped' | 'missed'
    expandedAnomalyId: '',
    usageData: null,
    usageLoading: false,
    addConfirmOpen: false,
    editingAccountId: '',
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
    if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 1_000) {
      const k = n / 1_000;
      return k >= 100 ? `${Math.round(k)}K` : `${Number(k.toFixed(1))}K`;
    }
    return String(Math.round(n));
  }

  function formatResetClock(iso) {
    if (!iso) return '';
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return '';
    const d = new Date(ts);
    const pad = (v) => String(v).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function formatReset(sec, pct = null, isoTime = null) {
    let effectiveSec = sec;
    if (isoTime) {
      const ts = Date.parse(isoTime);
      if (Number.isFinite(ts)) {
        effectiveSec = Math.max(0, Math.round((ts - Date.now()) / 1000));
      }
    }
    if (effectiveSec === null || effectiveSec === undefined || !Number.isFinite(effectiveSec)) {
      return pct !== null && pct !== undefined && Number(pct) >= 99.5 ? '已满额' : '重置时间未知';
    }
    if (effectiveSec <= 0) return '即将重置';
    const d = Math.floor(effectiveSec / 86400);
    const h = Math.floor((effectiveSec % 86400) / 3600);
    const m = Math.floor((effectiveSec % 3600) / 60);
    const clock = formatResetClock(isoTime);
    const clockPart = clock ? ` · ${clock}` : '';
    if (d > 0) return `${d}天${h}小时后重置${clockPart}`;
    if (h > 0) return `${h}小时${m}分后重置${clockPart}`;
    return `${Math.max(1, m)}分钟后重置${clockPart}`;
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
        --m3-ease: cubic-bezier(0.22, 1, 0.36, 1);
        --track-bg: #eef2f8;
        --track-border: rgba(11, 31, 68, 0.08);
        --track-inset: inset 0 1px 2px rgba(11, 31, 68, 0.05);
        --pod-bg: #ffffff;
        --pod-border: rgba(11, 31, 68, 0.055);
        --pod-shadow: 0 1px 2.5px rgba(11, 31, 68, 0.065), 0 0.5px 1px rgba(11, 31, 68, 0.035);
        --pill-active-border: #0b57d0;
        --pill-active-ring: rgba(11, 87, 208, 0.15);
        --pill-text: #1f2328;
        --pill-muted: #5b616a;
        --pill-subtle: #8a9099;
        --warn-soft: #feefc3;
        --warn-text: #623400;
        --danger-soft: #fadad8;
        --danger-text: #731611;
        --ok: #26a152;
        --warn: #ea8600;
        --danger: #e03e36;
        --cold: #8a9099;
        --primary: #0b57d0;
        --primary-ring: rgba(11, 87, 208, 0.22);
        --rgb-ok: 34, 158, 82;
        --rgb-teal: 22, 152, 168;
        --rgb-warn: 232, 134, 0;
        --rgb-danger: 222, 58, 48;
        --rgb-blue: 24, 114, 232;
        --rgb-cold: 138, 144, 153;
        --ring-track-a: 0.14;
        --ring-depleted-a: 0.24;
        font-family: var(--font-ui);
        -webkit-font-smoothing: antialiased;
        text-rendering: optimizeLegibility;
      }
      @media (prefers-color-scheme: dark) {
        :host(:not([data-theme="light"])) {
          --track-bg: rgba(16, 17, 21, 0.94);
          --track-border: rgba(255, 255, 255, 0.1);
          --track-inset: inset 0 1px 2px rgba(0, 0, 0, 0.45);
          --pod-bg: #252830;
          --pod-border: rgba(255, 255, 255, 0.075);
          --pod-shadow: 0 1px 4px rgba(0, 0, 0, 0.34), inset 0 0.5px 0 rgba(255, 255, 255, 0.09);
          --pill-active-border: #a8c7fa;
          --pill-active-ring: rgba(168, 199, 250, 0.22);
          --pill-text: #eef1f5;
          --pill-muted: #a4aab3;
          --pill-subtle: #7d838e;
          --warn-soft: #543700;
          --warn-text: #feefc3;
          --danger-soft: #6b1915;
          --danger-text: #f9dedc;
          --ok: #3cd070;
          --warn: #ffa726;
          --danger: #ff5c52;
          --cold: #7d838e;
          --primary: #a8c7fa;
          --primary-ring: rgba(168, 199, 250, 0.26);
          --rgb-ok: 62, 212, 114;
          --rgb-teal: 76, 204, 224;
          --rgb-warn: 255, 168, 42;
          --rgb-danger: 255, 94, 84;
          --rgb-blue: 126, 176, 250;
          --rgb-cold: 142, 148, 158;
          --ring-track-a: 0.18;
          --ring-depleted-a: 0.3;
        }
      }
      :host([data-theme="dark"]) {
        --track-bg: rgba(16, 17, 21, 0.94);
        --track-border: rgba(255, 255, 255, 0.1);
        --track-inset: inset 0 1px 2px rgba(0, 0, 0, 0.45);
        --pod-bg: #252830;
        --pod-border: rgba(255, 255, 255, 0.075);
        --pod-shadow: 0 1px 4px rgba(0, 0, 0, 0.34), inset 0 0.5px 0 rgba(255, 255, 255, 0.09);
        --pill-active-border: #a8c7fa;
        --pill-active-ring: rgba(168, 199, 250, 0.22);
        --pill-text: #eef1f5;
        --pill-muted: #a4aab3;
        --pill-subtle: #7d838e;
        --warn-soft: #543700;
        --warn-text: #feefc3;
        --danger-soft: #6b1915;
        --danger-text: #f9dedc;
        --ok: #3cd070;
        --warn: #ffa726;
        --danger: #ff5c52;
        --cold: #7d838e;
        --primary: #a8c7fa;
        --primary-ring: rgba(168, 199, 250, 0.26);
        --rgb-ok: 62, 212, 114;
        --rgb-teal: 76, 204, 224;
        --rgb-warn: 255, 168, 42;
        --rgb-danger: 255, 94, 84;
        --rgb-blue: 126, 176, 250;
        --rgb-cold: 142, 148, 158;
        --ring-track-a: 0.18;
        --ring-depleted-a: 0.3;
      }
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        height: 30px;
        padding: 3px;
        border-radius: 999px;
        background: var(--track-bg);
        border: 1px solid var(--track-border);
        box-shadow: var(--track-inset);
        color: var(--pill-text);
        font-family: var(--font-ui);
        font-size: 11.5px;
        font-weight: 500;
        line-height: 1;
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
        backdrop-filter: blur(12px);
        transition: border-color 0.16s var(--m3-ease), box-shadow 0.16s var(--m3-ease);
      }
      .pill:hover {
        border-color: var(--pill-active-border);
        box-shadow: var(--track-inset), 0 0 0 2.5px var(--pill-active-ring);
      }
      .pill.active {
        border-color: var(--pill-active-border);
        box-shadow: var(--track-inset), 0 0 0 3px var(--pill-active-ring);
      }
      .quota-group { display: inline-flex; align-items: center; gap: 3px; }
      .u-pod {
        height: 22px;
        padding: 0 8.5px 0 6.5px;
        border-radius: 999px;
        background: var(--pod-bg);
        border: 0.5px solid var(--pod-border);
        box-shadow: var(--pod-shadow);
        display: inline-flex;
        align-items: center;
        gap: 5px;
        color: var(--pill-text);
        transition: background-color 0.18s var(--m3-ease), color 0.18s var(--m3-ease), transform 0.14s var(--m3-ease);
      }
      .u-pod:hover { transform: translateY(-0.5px); }
      .u-pod.warn {
        background: var(--warn-soft);
        color: var(--warn-text);
        border-color: transparent;
        box-shadow: none;
      }
      .u-pod.danger {
        background: var(--danger-soft);
        color: var(--danger-text);
        border-color: transparent;
        box-shadow: none;
      }
      .u-pod-gap { width: 2px; height: 10px; flex-shrink: 0; }
      .u-bg-zone {
        height: 22px;
        padding: 0 7.5px 0 6px;
        border-radius: 999px;
        display: inline-flex;
        align-items: center;
        gap: 4.5px;
        color: var(--pill-text);
      }
      .u-metric {
        display: inline-flex;
        align-items: baseline;
        gap: 3.5px;
        line-height: 1;
      }
      .u-num-wrap {
        display: inline-flex;
        align-items: baseline;
        line-height: 1;
      }
      .u-lbl {
        font-family: var(--font-ui);
        font-size: 10.5px;
        font-weight: 500;
        letter-spacing: 0.01em;
        color: var(--pill-subtle);
      }
      .u-pod.warn .u-lbl,
      .u-pod.danger .u-lbl {
        color: inherit;
        opacity: 0.68;
      }
      .u-val {
        font-family: var(--font-ui);
        font-size: 11.5px;
        font-weight: 650;
        font-variant-numeric: tabular-nums;
        letter-spacing: -0.02em;
        color: inherit;
      }
      .u-unit {
        font-family: var(--font-ui);
        font-size: 9.5px;
        font-weight: 500;
        opacity: 0.56;
        margin-left: 0.5px;
      }
      .u-hit-val { font-size: 11px; }
      .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--ok); opacity: 0.9; flex-shrink: 0; }
      .dot.warn { background: var(--warn); }
      .dot.danger { background: var(--danger); }
      .dot.cold { background: var(--cold); opacity: 0.65; }
      .c-ring {
        width: 14px;
        height: 14px;
        border-radius: 50%;
        flex-shrink: 0;
        display: inline-block;
        background: rgba(var(--rgb-cold), var(--ring-track-a));
        -webkit-mask: radial-gradient(
          farthest-side,
          transparent calc(100% - 2.7px),
          rgba(0, 0, 0, 0.95) calc(100% - 2.0px),
          rgba(0, 0, 0, 0.95) calc(100% - 0.55px),
          transparent 100%
        );
        mask: radial-gradient(
          farthest-side,
          transparent calc(100% - 2.7px),
          rgba(0, 0, 0, 0.95) calc(100% - 2.0px),
          rgba(0, 0, 0, 0.95) calc(100% - 0.55px),
          transparent 100%
        );
      }
      .update-dot {
        width: 6.5px;
        height: 6.5px;
        border-radius: 50%;
        background: var(--primary);
        box-shadow: 0 0 0 2.5px var(--primary-ring);
        margin-right: 3px;
        flex-shrink: 0;
      }
      .hidden { display: none !important; }
    </style>
    <button type="button" class="pill" id="pillBtn" title="点击展开 agy-gauge 详情">
      <span class="quota-group" id="qSeg">
        <span class="u-pod" id="q5hSeg" data-hover-kind="q5h" title="5h 剩余 --">
          <span class="c-ring" id="q5hRing" aria-hidden="true"></span>
          <span class="u-metric"><span class="u-lbl">5h</span><span class="u-num-wrap"><span class="u-val" id="q5hRingNum">--</span><span class="u-unit hidden" id="q5hUnit">%</span></span></span>
        </span>
        <span class="u-pod" id="q7dSeg" data-hover-kind="q7d" title="7d 剩余 --">
          <span class="c-ring" id="q7dRing" aria-hidden="true"></span>
          <span class="u-metric"><span class="u-lbl">7d</span><span class="u-num-wrap"><span class="u-val" id="q7dRingNum">--</span><span class="u-unit hidden" id="q7dUnit">%</span></span></span>
        </span>
      </span>
      <span class="u-pod-gap" id="div1"></span>
      <span class="u-pod" id="cSeg" data-hover-kind="ctx" title="上下文 --">
        <span class="c-ring" id="cRing" aria-hidden="true"></span>
        <span class="u-metric"><span class="u-lbl">ctx</span><span class="u-num-wrap"><span class="u-val" id="cRingNum">0</span><span class="u-unit" id="cUnit">%</span></span></span>
      </span>
      <span class="u-pod-gap" id="div2"></span>
      <span class="u-bg-zone" id="tSeg" data-hover-kind="cache" title="缓存命中 --"><span class="dot cold" id="tDot"></span><span class="u-val u-hit-val" id="tHitVal">--</span></span>
      <span class="update-dot hidden" id="pillUpdateDot" title="发现新版本"></span>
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
        --m3-ease: cubic-bezier(0.2, 0, 0, 1);
        --m3-surface: #ffffff;
        --bg: rgba(248, 250, 253, 0.98);
        --card-sub: #f0f4f9;
        --m3-surface-high: #e9eef6;
        --track: #dde3ea;
        --border: #d3dbe5;
        --divider: rgba(211, 219, 229, 0.78);
        --text: #1f1f1f;
        --muted: #444746;
        --accent: #0b57d0;
        --m3-on-primary: #ffffff;
        --m3-primary-container: #d3e3fd;
        --m3-on-primary-container: #041e49;
        --m3-secondary-container: #c2e7ff;
        --m3-on-secondary-container: #001d35;
        --ok: #146c2e;
        --ok-bar: #1e8e3e;
        --ok-bg: #c4eed0;
        --on-ok-bg: #072711;
        --warn: #b06000;
        --warn-bar: #f29900;
        --warn-bg: #feefc3;
        --on-warn-bg: #3f2300;
        --danger: #b3261e;
        --danger-bar: #d93025;
        --danger-bg: #f9dedc;
        --on-danger-bg: #410e0b;
        --btn-bg: #e9eef6;
        --btn-border: #c4c7c5;
        --state-hover: rgba(31, 31, 31, 0.06);
        --shadow: 0 12px 32px rgba(11, 31, 68, 0.14), 0 2px 6px rgba(11, 31, 68, 0.06);
        font-family: var(--font-ui);
        -webkit-font-smoothing: antialiased;
        text-rendering: optimizeLegibility;
      }
      @media (prefers-color-scheme: dark) {
        :host(:not([data-theme="light"])) {
          --m3-surface: #131314;
          --bg: rgba(27, 28, 30, 0.98);
          --card-sub: #202225;
          --m3-surface-high: #282a2e;
          --track: #33363b;
          --border: #3b3f46;
          --divider: rgba(68, 71, 70, 0.72);
          --text: #e3e3e3;
          --muted: #c4c7c5;
          --accent: #a8c7fa;
          --m3-on-primary: #062e6f;
          --m3-primary-container: #0842a0;
          --m3-on-primary-container: #d3e3fd;
          --m3-secondary-container: #004a77;
          --m3-on-secondary-container: #c2e7ff;
          --ok: #6dd58c;
          --ok-bar: #34a853;
          --ok-bg: #0f5223;
          --on-ok-bg: #c4eed0;
          --warn: #fdd663;
          --warn-bar: #fbbc04;
          --warn-bg: #563800;
          --on-warn-bg: #feefc3;
          --danger: #f2b8b5;
          --danger-bar: #f28b82;
          --danger-bg: #8c1d18;
          --on-danger-bg: #f9dedc;
          --btn-bg: #282a2e;
          --btn-border: #444746;
          --state-hover: rgba(227, 227, 227, 0.08);
          --shadow: 0 18px 44px rgba(0, 0, 0, 0.58), 0 0 0 1px rgba(255, 255, 255, 0.06);
        }
      }
      :host([data-theme="dark"]) {
        --m3-surface: #131314;
        --bg: rgba(27, 28, 30, 0.98);
        --card-sub: #202225;
        --m3-surface-high: #282a2e;
        --track: #33363b;
        --border: #3b3f46;
        --divider: rgba(68, 71, 70, 0.72);
        --text: #e3e3e3;
        --muted: #c4c7c5;
        --accent: #a8c7fa;
        --m3-on-primary: #062e6f;
        --m3-primary-container: #0842a0;
        --m3-on-primary-container: #d3e3fd;
        --m3-secondary-container: #004a77;
        --m3-on-secondary-container: #c2e7ff;
        --ok: #6dd58c;
        --ok-bar: #34a853;
        --ok-bg: #0f5223;
        --on-ok-bg: #c4eed0;
        --warn: #fdd663;
        --warn-bar: #fbbc04;
        --warn-bg: #563800;
        --on-warn-bg: #feefc3;
        --danger: #f2b8b5;
        --danger-bar: #f28b82;
        --danger-bg: #8c1d18;
        --on-danger-bg: #f9dedc;
        --btn-bg: #282a2e;
        --btn-border: #444746;
        --state-hover: rgba(227, 227, 227, 0.08);
        --shadow: 0 18px 44px rgba(0, 0, 0, 0.58), 0 0 0 1px rgba(255, 255, 255, 0.06);
      }
      .popover {
        position: fixed;
        width: 388px;
        max-height: 82vh;
        overflow-y: auto;
        background: var(--bg);
        border: 1px solid var(--border);
        border-radius: 26px;
        box-shadow: var(--shadow);
        color: var(--text);
        backdrop-filter: blur(18px);
        pointer-events: auto;
        opacity: 0;
        transform: translateY(8px) scale(0.985);
        transition: opacity 0.16s var(--m3-ease), transform 0.16s var(--m3-ease);
        display: none;
      }
      .popover.open { display: block; opacity: 1; transform: translateY(0) scale(1); }
      .popover::-webkit-scrollbar { width: 6px; }
      .popover::-webkit-scrollbar-thumb { background: var(--border); border-radius: 999px; }
      .popover::-webkit-scrollbar-track { background: transparent; }
      .hover-tip {
        position: fixed;
        z-index: 2147483641;
        padding: 7px 12px;
        border-radius: 12px;
        background: var(--bg);
        border: 1px solid var(--border);
        box-shadow: var(--shadow);
        color: var(--text);
        font-family: var(--font-ui);
        font-size: 11px;
        font-weight: 500;
        line-height: 1.4;
        white-space: nowrap;
        pointer-events: none;
        transform: translate(-50%, 0);
        opacity: 0;
        backdrop-filter: blur(18px);
        transition: opacity 0.13s var(--m3-ease);
        display: none;
      }
      .hover-tip.rich {
        width: 288px;
        padding: 12px 14px;
        border-radius: 18px;
        white-space: normal;
      }
      .hover-tip.show { display: block; opacity: 1; }
      .ht-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 8px;
      }
      .ht-title { font-size: 12px; font-weight: 700; color: var(--text); }
      .ht-pill {
        font-size: 10px;
        font-weight: 600;
        padding: 2px 8px;
        border-radius: 999px;
        background: var(--m3-primary-container);
        color: var(--m3-on-primary-container);
      }
      .ht-pill.warn { background: var(--warn-bg); color: var(--on-warn-bg); }
      .ht-pill.danger { background: var(--danger-bg); color: var(--on-danger-bg); }
      .ht-list { display: flex; flex-direction: column; gap: 7px; }
      .ht-card {
        padding: 8px 10px;
        border-radius: 13px;
        background: var(--card-sub);
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      .ht-card.active { box-shadow: inset 0 0 0 1px var(--accent); }
      .ht-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        font-size: 11px;
      }
      .ht-name { font-weight: 600; color: var(--text); }
      .ht-nums { font-family: var(--font-num); font-size: 11px; color: var(--muted); }
      .ht-focus { color: var(--accent); font-weight: 700; }
      .ht-bar-track { height: 5px; border-radius: 999px; background: var(--track); overflow: hidden; }
      .ht-bar-fill { height: 100%; border-radius: 999px; background: var(--ok-bar); }
      .ht-bar-fill.warn { background: var(--warn-bar); }
      .ht-bar-fill.danger { background: var(--danger-bar); }
      .ht-bar-fill.blue { background: var(--accent); }
      .ht-sub { font-family: var(--font-num); font-size: 10px; color: var(--muted); }
      .ht-big { font-family: var(--font-num); font-size: 15px; font-weight: 700; color: var(--text); margin-bottom: 6px; }
      .ht-big span { font-size: 11px; font-weight: 500; color: var(--muted); }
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
        padding: 15px 17px 10px;
      }
      .head-left { display: flex; align-items: center; gap: 9px; }
      .head-actions { display: flex; align-items: center; gap: 4px; }
      .title { font-size: 15px; font-weight: 700; letter-spacing: -0.015em; }
      .badge {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        font-size: 11px;
        font-weight: 600;
        padding: 3px 9px;
        border-radius: 999px;
        background: var(--ok-bg);
        color: var(--on-ok-bg);
      }
      .badge.mock { background: var(--m3-primary-container); color: var(--m3-on-primary-container); }
      .badge-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--ok-bar); }
      .badge.mock .badge-dot { background: var(--accent); }
      .updated-at { font-family: var(--font-num); font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
      .icon-btn {
        border: none;
        background: transparent;
        color: var(--muted);
        cursor: pointer;
        width: 30px;
        height: 30px;
        border-radius: 999px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 15px;
        transition: background-color 0.15s var(--m3-ease), color 0.15s var(--m3-ease);
      }
      .icon-btn:hover { background: var(--m3-surface-high); color: var(--text); }
      .toast {
        margin: 0 16px 10px;
        padding: 8px 12px;
        border-radius: 14px;
        font-size: 11.5px;
        font-weight: 500;
        background: var(--m3-primary-container);
        color: var(--m3-on-primary-container);
        display: none;
      }
      .toast.show { display: block; }
      .toast.err { background: var(--danger-bg); color: var(--on-danger-bg); }
      .update-banner {
        display: none;
        margin: 0 16px 10px;
        padding: 11px 13px;
        border-radius: 18px;
        background: var(--m3-primary-container);
        color: var(--m3-on-primary-container);
        font-size: 11.5px;
        line-height: 1.4;
      }
      .update-banner.show { display: block; }
      .update-banner-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 3px;
      }
      .update-banner-title { font-weight: 700; color: var(--m3-on-primary-container); }
      .update-banner .updated-at { color: var(--m3-on-primary-container); opacity: 0.78; }
      .update-banner-notes {
        color: var(--m3-on-primary-container);
        opacity: 0.86;
        font-size: 11px;
        margin-bottom: 8px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .update-banner-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .update-link {
        font-size: 11.5px;
        color: var(--m3-on-primary-container);
        text-decoration: none;
        font-weight: 600;
        padding: 3px 8px;
        border-radius: 999px;
      }
      .update-link:hover { background: var(--state-hover); }

      .section { padding: 12px 16px; border-bottom: none; }
      .section + .section { padding-top: 2px; }
      .sec-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; padding: 0 2px; }
      .sec-label { font-size: 11.5px; font-weight: 600; color: var(--muted); }
      .quota-list { display: flex; flex-direction: column; gap: 10px; }
      .q-group {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 12px 14px;
        border-radius: 18px;
        background: var(--card-sub);
      }
      .q-row { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 0; }
      .q-name { font-size: 13px; font-weight: 700; letter-spacing: -0.01em; }
      .q-pct { font-family: var(--font-num); font-size: 12px; font-weight: 700; font-variant-numeric: tabular-nums; }
      .q-win { display: flex; flex-direction: column; gap: 5px; }
      .q-win-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 11.5px; }
      .q-win-left { display: flex; align-items: center; gap: 6px; }
      .q-tag {
        display: inline-flex; align-items: center; justify-content: center;
        min-width: 26px; height: 20px; padding: 0 6px; border-radius: 6px;
        font-family: var(--font-num);
        font-size: 10px; font-weight: 700; letter-spacing: 0.02em;
        background: var(--m3-surface-high); color: var(--text);
      }
      .q-tag.w7d { color: var(--m3-on-primary-container); background: var(--m3-primary-container); }
      .q-reset { font-size: 10.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
      .q-sub { font-size: 11.5px; color: var(--muted); margin-top: 4px; }
      .track { position: relative; height: 8px; border-radius: 999px; background: var(--track); overflow: hidden; }
      .fill { height: 100%; border-radius: 999px; background: var(--ok-bar); transition: width 0.24s var(--m3-ease), background-color 0.2s var(--m3-ease); }
      .fill.warn { background: var(--warn-bar); }
      .fill.danger { background: var(--danger-bar); }
      .acc-save-bar { display: flex; align-items: center; gap: 7px; margin-bottom: 10px; }
      .acc-input {
        flex: 1; min-width: 0; height: 32px; padding: 0 11px; border-radius: 12px;
        border: 1px solid var(--border); background: var(--m3-surface); color: var(--text);
        font-size: 11.5px; outline: none;
        transition: border-color 0.15s var(--m3-ease);
      }
      .acc-input:focus { border-color: var(--accent); }
      .acc-hint { font-size: 11px; color: var(--muted); margin-top: 6px; line-height: 1.45; }

      .ctx-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 9px; }
      .ctx-val { font-family: var(--font-num); font-size: 18px; font-weight: 700; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
      .ctx-limit { font-family: var(--font-num); font-size: 12px; font-weight: 500; color: var(--muted); }
      .ctx-pill { font-size: 11px; font-weight: 600; padding: 3px 10px; border-radius: 999px; background: var(--ok-bg); color: var(--on-ok-bg); }
      .ctx-pill.warn { background: var(--warn-bg); color: var(--on-warn-bg); }
      .ctx-pill.danger { background: var(--danger-bg); color: var(--on-danger-bg); }

      .ctx-track-wrap { position: relative; padding-bottom: 18px; margin-bottom: 4px; }
      .tick { position: absolute; top: -3px; transform: translateX(-50%); display: flex; flex-direction: column; align-items: center; pointer-events: none; }
      .tick-line { width: 2px; height: 14px; border-radius: 999px; }
      .tick-label { font-family: var(--font-num); font-size: 10px; font-weight: 600; margin-top: 2px; white-space: nowrap; }
      .tick.warn .tick-line { background: var(--warn-bar); }
      .tick.warn .tick-label { color: var(--warn); }
      .tick.danger .tick-line { background: var(--danger-bar); }
      .tick.danger .tick-label { color: var(--danger); }

      .slider-row { display: grid; grid-template-columns: 60px 1fr 44px; align-items: center; gap: 10px; margin-top: 8px; font-size: 12px; }
      .slider-label { color: var(--muted); font-weight: 500; }
      .slider-val { text-align: right; color: var(--text); font-family: var(--font-num); font-variant-numeric: tabular-nums; font-weight: 600; }
      input[type="range"] { -webkit-appearance: none; appearance: none; width: 100%; height: 6px; border-radius: 999px; background: var(--track); outline: none; cursor: pointer; }
      input[type="range"]::-webkit-slider-thumb {
        -webkit-appearance: none;
        appearance: none;
        width: 16px;
        height: 16px;
        border-radius: 50%;
        background: var(--accent);
        border: 2.5px solid var(--bg);
        box-shadow: 0 1px 4px rgba(0, 0, 0, 0.24);
        cursor: pointer;
        transition: transform 0.14s var(--m3-ease);
      }
      input[type="range"]::-webkit-slider-thumb:hover { transform: scale(1.12); }

      .acc-list { display: flex; flex-direction: column; gap: 8px; }
      .acc-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 11px 13px;
        border-radius: 16px;
        background: var(--card-sub);
        border: 1.5px solid transparent;
      }
      .acc-item.active { border-color: var(--ok-bar); }
      .acc-info { min-width: 0; flex: 1; }
      .acc-name-row { display: flex; align-items: center; gap: 6px; font-size: 12.5px; font-weight: 700; }
      .acc-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--track); flex-shrink: 0; }
      .acc-item.active .acc-dot { background: var(--ok-bar); }
      .acc-meta { font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 2px; }
      .acc-actions { display: flex; align-items: center; gap: 5px; flex-shrink: 0; }
      .mini-btn {
        border: none;
        background: var(--m3-secondary-container);
        color: var(--m3-on-secondary-container);
        border-radius: 999px;
        padding: 5px 11px;
        font-family: var(--font-ui);
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        transition: filter 0.14s var(--m3-ease), background-color 0.14s var(--m3-ease);
      }
      .mini-btn:hover { filter: brightness(0.95); }
      .mini-btn.primary { background: var(--accent); color: var(--m3-on-primary); }
      .mini-btn.del { background: transparent; padding: 4px 7px; color: var(--muted); }
      .mini-btn.del:hover { background: var(--state-hover); color: var(--danger); }
      .restart-opt {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-top: 10px;
        padding: 9px 12px;
        border-radius: 14px;
        background: var(--card-sub);
        font-size: 11.5px;
        color: var(--muted);
        cursor: pointer;
        user-select: none;
      }
      .restart-opt input { accent-color: var(--accent); }

      .cache-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 12px 14px;
        border-radius: 18px;
        background: var(--card-sub);
      }
      .cache-left { display: flex; flex-direction: column; gap: 3px; width: 100%; }
      .cache-line { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
      .cache-title { font-size: 13px; font-weight: 600; }
      .cache-rate { font-family: var(--font-num); font-size: 16px; font-weight: 700; color: var(--ok); font-variant-numeric: tabular-nums; }
      .cache-rate.warn { color: var(--warn); }
      .cache-rate.cold { color: var(--muted); }
      .cache-hit { font-size: 11.5px; color: var(--muted); }

      /* M3 Segmented Pill Tab Navigation */
      .pop-tabs {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 4px;
        padding: 4px;
        margin: 0 16px 4px;
        border-radius: 999px;
        background: var(--m3-surface-high);
      }
      .pop-tab-btn {
        border: none;
        background: transparent;
        color: var(--muted);
        height: 30px;
        padding: 0 8px;
        border-radius: 999px;
        font-family: var(--font-ui);
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        transition: background-color 0.16s var(--m3-ease), color 0.16s var(--m3-ease);
      }
      .pop-tab-btn:hover { color: var(--text); background: var(--state-hover); }
      .pop-tab-btn.active {
        background: var(--m3-secondary-container);
        color: var(--m3-on-secondary-container);
        font-weight: 600;
      }
      .pop-pane { display: none; }
      .pop-pane.active { display: block; }

      /* Token Usage Tab Styles (M3) */
      .range-bar {
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 6px;
        margin-bottom: 10px;
      }
      .range-btn {
        border: 1px solid var(--border);
        background: transparent;
        color: var(--muted);
        border-radius: 8px;
        height: 28px;
        padding: 0;
        font-family: var(--font-ui);
        font-size: 11.5px;
        font-weight: 500;
        cursor: pointer;
        transition: all 0.15s var(--m3-ease);
      }
      .range-btn:hover { color: var(--text); background: var(--state-hover); }
      .range-btn.active {
        background: var(--m3-secondary-container);
        border-color: transparent;
        color: var(--m3-on-secondary-container);
        font-weight: 600;
      }
      .usage-hero {
        padding: 13px 14px;
        border-radius: 18px;
        background: var(--card-sub);
        margin-bottom: 10px;
      }
      .usage-hero-top {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 10px;
      }
      .usage-big {
        font-family: var(--font-num);
        font-size: 22px;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
        letter-spacing: -0.02em;
      }
      .usage-meta {
        font-size: 11px;
        color: var(--muted);
        font-variant-numeric: tabular-nums;
      }
      .usage-grid {
        display: grid;
        grid-template-columns: repeat(2, 1fr);
        gap: 7px;
      }
      .usage-cell {
        padding: 8px 10px;
        border-radius: 12px;
        background: var(--m3-surface);
      }
      .usage-cell-lbl { font-size: 10.5px; color: var(--muted); display: block; margin-bottom: 2px; }
      .usage-cell-val {
        font-family: var(--font-num);
        font-size: 12.5px;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
      }
      .usage-sub-title {
        font-size: 11.5px;
        font-weight: 600;
        color: var(--muted);
        margin: 12px 2px 7px;
        display: flex;
        align-items: center;
        justify-content: space-between;
      }
      .day-bars {
        display: flex;
        align-items: flex-end;
        gap: 6px;
        height: 70px;
        padding: 10px 12px 6px;
        border-radius: 18px;
        background: var(--card-sub);
      }
      .day-col {
        flex: 1;
        min-width: 0;
        height: 100%;
        display: flex;
        flex-direction: column;
        justify-content: flex-end;
        align-items: center;
        gap: 4px;
      }
      .day-bar {
        width: 100%;
        max-width: 20px;
        min-height: 3px;
        border-radius: 6px 6px 2px 2px;
        background: var(--accent);
        opacity: 0.85;
        transition: height 0.2s var(--m3-ease), opacity 0.14s var(--m3-ease);
      }
      .day-col:hover .day-bar { opacity: 1; }
      .day-bar.zero { background: var(--track); opacity: 0.55; }
      .day-lbl {
        font-family: var(--font-num);
        font-size: 9.5px;
        color: var(--muted);
        line-height: 1;
        white-space: nowrap;
      }
      .model-list { display: flex; flex-direction: column; gap: 7px; }
      .model-item {
        padding: 10px 12px;
        border-radius: 16px;
        background: var(--card-sub);
      }
      .model-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        font-size: 12px;
        margin-bottom: 5px;
      }
      .model-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .model-val { font-family: var(--font-num); font-weight: 600; font-variant-numeric: tabular-nums; flex-shrink: 0; }
      .model-sub { font-size: 10.5px; color: var(--muted); margin-top: 5px; font-variant-numeric: tabular-nums; }
      .cache-health-card {
        padding: 12px 14px;
        border-radius: 18px;
        background: var(--card-sub);
        margin-bottom: 10px;
      }
      .cache-health-card.has-anom {
        box-shadow: inset 0 0 0 1px rgba(242, 153, 0, 0.35);
      }
      .cache-health-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 7px;
      }
      .cache-health-rate {
        font-family: var(--font-num);
        font-size: 17px;
        font-weight: 700;
        color: var(--ok);
        font-variant-numeric: tabular-nums;
      }
      .cache-health-rate.warn { color: var(--warn); }
      .cache-health-rate.danger { color: var(--danger); }
      .cache-health-rate.cold { color: var(--muted); }
      .anom-pill {
        font-size: 10.5px;
        font-weight: 600;
        padding: 3px 9px;
        border-radius: 999px;
        background: var(--ok-bg);
        color: var(--on-ok-bg);
      }
      .anom-pill.warn { background: var(--warn-bg); color: var(--on-warn-bg); }
      .anom-pill.danger { background: var(--danger-bg); color: var(--on-danger-bg); }
      .anom-summary {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 7px;
        font-size: 11px;
        color: var(--muted);
        font-variant-numeric: tabular-nums;
      }
      .anom-list {
        display: flex;
        flex-direction: column;
        gap: 7px;
        margin-top: 8px;
        padding-top: 8px;
        border-top: 1px solid var(--divider);
      }
      .anom-row {
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 10px 12px;
        border-radius: 16px;
        background: var(--card-sub);
        border: 1.5px solid transparent;
        font-size: 11px;
        cursor: pointer;
        transition: border-color 0.15s var(--m3-ease), background-color 0.15s var(--m3-ease);
      }
      .anom-row:hover { border-color: var(--border); }
      .anom-row.expanded { border-color: var(--accent); background: var(--m3-surface); }
      .anom-row-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
      }
      .anom-tag {
        font-size: 10px;
        font-weight: 700;
        padding: 2px 7px;
        border-radius: 999px;
        background: var(--warn-bg);
        color: var(--on-warn-bg);
        flex-shrink: 0;
      }
      .anom-tag.cleared { background: var(--danger-bg); color: var(--on-danger-bg); }
      .anom-model { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
      .anom-time { font-family: var(--font-num); color: var(--muted); font-size: 10.5px; flex-shrink: 0; }
      .anom-row-sub { color: var(--muted); font-family: var(--font-num); font-size: 10.5px; display: flex; justify-content: space-between; align-items: center; gap: 6px; }
      .anom-detail {
        margin-top: 6px;
        padding-top: 7px;
        border-top: 1px solid var(--divider);
        display: flex;
        flex-direction: column;
        gap: 6px;
        font-size: 11px;
        color: var(--text);
        line-height: 1.48;
      }
      .anom-detail-grid {
        display: grid;
        grid-template-columns: repeat(2, 1fr);
        gap: 5px;
        font-family: var(--font-num);
        font-size: 10.5px;
        color: var(--muted);
      }
      .anom-detail-grid strong { color: var(--text); }
      .anom-detail-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        font-size: 10.5px;
        color: var(--muted);
      }
      .usage-subview-bar {
        display: grid;
        grid-template-columns: repeat(2, 1fr);
        gap: 4px;
        margin-bottom: 10px;
        padding: 3px;
        border-radius: 999px;
        background: var(--m3-surface-high);
      }
      .subview-btn {
        border: none;
        background: transparent;
        color: var(--muted);
        border-radius: 999px;
        height: 26px;
        padding: 0 8px;
        font-family: var(--font-ui);
        font-size: 11.5px;
        font-weight: 500;
        cursor: pointer;
        transition: all 0.15s var(--m3-ease);
      }
      .subview-btn:hover { color: var(--text); }
      .subview-btn.active {
        background: var(--m3-secondary-container);
        color: var(--m3-on-secondary-container);
        font-weight: 600;
      }
      .anom-filter-bar {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
        margin-bottom: 8px;
      }
      .filter-chip {
        border: 1px solid var(--border);
        background: transparent;
        color: var(--muted);
        border-radius: 8px;
        padding: 3px 9px;
        font-family: var(--font-ui);
        font-size: 11px;
        cursor: pointer;
        transition: all 0.14s var(--m3-ease);
      }
      .filter-chip:hover { color: var(--text); background: var(--state-hover); }
      .filter-chip.active {
        background: var(--m3-secondary-container);
        border-color: transparent;
        color: var(--m3-on-secondary-container);
        font-weight: 600;
      }
      .anom-link-btn {
        border: none;
        background: transparent;
        color: var(--accent);
        font-family: var(--font-ui);
        font-size: 11.5px;
        font-weight: 600;
        cursor: pointer;
        padding: 0;
      }
      .anom-link-btn:hover { text-decoration: underline; }
      .model-anom-badge { color: var(--warn); font-weight: 600; cursor: pointer; }
      .model-anom-badge:hover { text-decoration: underline; }

      /* Enhanced Multi-Account Tab Styles (M3) */
      .acc-notice {
        padding: 9px 12px;
        border-radius: 14px;
        background: var(--m3-primary-container);
        color: var(--m3-on-primary-container);
        font-size: 11.5px;
        line-height: 1.45;
        margin-bottom: 9px;
      }
      .acc-confirm-box {
        padding: 10px 12px;
        border-radius: 16px;
        background: var(--warn-bg);
        color: var(--on-warn-bg);
        font-size: 11.5px;
        line-height: 1.45;
        margin-bottom: 9px;
        display: none;
      }
      .acc-confirm-box.show { display: block; }
      .acc-confirm-actions { display: flex; gap: 6px; justify-content: flex-end; margin-top: 8px; }
      .acc-quotas { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
      .acc-qchip {
        font-family: var(--font-num);
        font-size: 10.5px;
        padding: 2px 8px;
        border-radius: 8px;
        background: var(--m3-surface);
        color: var(--muted);
        font-variant-numeric: tabular-nums;
      }
      .acc-qchip strong { color: var(--text); }
      .acc-edit-row { display: flex; align-items: center; gap: 5px; margin-top: 6px; }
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
      <div class="update-banner" id="popUpdateBanner">
        <div class="update-banner-top">
          <span class="update-banner-title" id="popUpdateTitle">发现新版本</span>
          <span class="updated-at" id="popUpdateVer"></span>
        </div>
        <div class="update-banner-notes" id="popUpdateNotes"></div>
        <div class="update-banner-actions">
          <button type="button" class="mini-btn primary" id="popUpdateInstallBtn">立即升级</button>
          <a class="update-link" id="popUpdateLink" href="#" target="_blank" rel="noopener noreferrer">查看更新日志</a>
          <button type="button" class="mini-btn" id="popUpdateDismissBtn">忽略</button>
        </div>
      </div>
      <div class="pop-tabs" role="tablist">
        <button type="button" class="pop-tab-btn active" id="popTabOverview" data-pop-tab="overview">总览</button>
        <button type="button" class="pop-tab-btn" id="popTabUsage" data-pop-tab="usage">Token 用量</button>
        <button type="button" class="pop-tab-btn" id="popTabAccounts" data-pop-tab="accounts">多账号</button>
      </div>
      <div class="toast" id="popToast"></div>

      <!-- Pane 1: Overview (5H/7D Quota + Context + Prompt Cache) -->
      <div class="pop-pane active" id="popPaneOverview" data-pop-pane="overview">
        <div class="section">
          <div class="sec-head"><span class="sec-label">5H / 7D 模型额度</span></div>
          <div class="quota-list" id="popQuotaList"></div>
        </div>
        <div class="section">
          <div class="q-group">
            <div class="sec-head" style="margin-bottom:4px;"><span class="sec-label">上下文水位与阈值</span></div>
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
      </div>

      <!-- Pane 2: Token Usage Analytics -->
      <div class="pop-pane" id="popPaneUsage" data-pop-pane="usage">
        <div class="section">
          <div class="range-bar">
            <button type="button" class="range-btn" id="popRangeToday" data-usage-range="today">今日</button>
            <button type="button" class="range-btn" id="popRange7d" data-usage-range="7d">近7天</button>
            <button type="button" class="range-btn" id="popRange30d" data-usage-range="30d">近30天</button>
            <button type="button" class="range-btn active" id="popRangeAll" data-usage-range="all">全部</button>
          </div>
          <div id="popUsageBody"><div class="q-sub">正在统计本地会话 Token 用量...</div></div>
        </div>
      </div>

      <!-- Pane 3: Multi-Account Quick Switch -->
      <div class="pop-pane" id="popPaneAccounts" data-pop-pane="accounts">
        <div class="section">
          <div class="sec-head">
            <span class="sec-label">Google Pro 多账号快切</span>
            <button type="button" class="mini-btn" id="captureAccBtn" title="保存或更新当前登录账号快照">保存当前</button>
          </div>
          <div id="popAccNotice"></div>
          <div class="acc-save-bar">
            <input type="text" class="acc-input" id="accLabelInput" placeholder="账号简称（可选，如 备用 Pro）" maxlength="32" />
            <button type="button" class="mini-btn primary" id="prepareAddAccBtn">+ 添加新账号</button>
          </div>
          <div class="acc-confirm-box" id="addConfirmBox">
            <div>将先加密备份当前账号凭据，随后安全退出并重启 Antigravity 至登录页；登录第 2 个 Google Pro 账号后将自动入池。</div>
            <div class="acc-confirm-actions">
              <button type="button" class="mini-btn" id="cancelAddAccBtn">取消</button>
              <button type="button" class="mini-btn primary" id="confirmAddAccBtn">确认并重启登录</button>
            </div>
          </div>
          <div class="acc-list" id="popAccList"></div>
          <label class="restart-opt">
            <input type="checkbox" id="autoRestartCheck" checked />
            <span>切换后退出进程再写凭据并自动重启（推荐）</span>
          </label>
        </div>
      </div>
      <div class="caret" id="popCaret"></div>
    </div>
    <div class="hover-tip" id="hoverTip" role="tooltip"></div>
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
    const cardW = 388;
    const margin = 12;

    let left = rect.left + rect.width / 2 - cardW / 2;
    left = Math.max(margin, Math.min(window.innerWidth - cardW - margin, left));

    const bottomOffset = window.innerHeight - rect.top + 12;
    card.style.left = `${Math.round(left)}px`;
    card.style.bottom = `${Math.round(Math.max(margin, bottomOffset))}px`;

    const caretX = Math.max(24, Math.min(cardW - 24, rect.left + rect.width / 2 - left));
    caret.style.left = `${Math.round(caretX)}px`;
  }

  function switchPopTab(tabName) {
    if (!tabName) return;
    state.activeTab = tabName;
    const tabMap = [
      ['overview', 'popTabOverview', 'popPaneOverview'],
      ['usage', 'popTabUsage', 'popPaneUsage'],
      ['accounts', 'popTabAccounts', 'popPaneAccounts'],
    ];
    for (const [key, btnId, paneId] of tabMap) {
      const btn = $o(btnId);
      const pane = $o(paneId);
      if (btn) btn.classList.toggle('active', key === tabName);
      if (pane) pane.classList.toggle('active', key === tabName);
    }
    if (tabName === 'usage') {
      fetchUsage(false);
    }
    if (state.open) positionPopover();
  }

  function selectPrimaryQuotaBucket(buckets, activeModelName = '') {
    if (!Array.isArray(buckets) || buckets.length === 0) return null;
    const model = String(activeModelName || '').toLowerCase();
    if (model && /claude|gpt|opus|sonnet|haiku|o1|o3|o4|codex/.test(model)) {
      const hit = buckets.find(
        (b) => /claude|gpt|3p/i.test(String(b.group || '')) || b.family === 'claude' || b.family === 'openai',
      );
      if (hit) return hit;
    } else if (model && /gemini|neon|carbon|helium|hydrogen/.test(model)) {
      const hit = buckets.find((b) => /gemini/i.test(String(b.group || '')) || b.family === 'gemini');
      if (hit) return hit;
    }
    return buckets[0];
  }

  function buildRichHoverHtml(kind) {
    const data = state.snapshot;
    if (!data) return '';

    const lvlClass = (val) => {
      if (val <= state.settings.quotaDangerPercent) return 'danger';
      if (val <= state.settings.quotaWarnPercent) return 'warn';
      return '';
    };

    if (kind === 'q5h' || kind === 'q7d') {
      const buckets = (data.quota && data.quota.buckets) || [];
      if (buckets.length === 0) return '';
      const activeBucket = selectPrimaryQuotaBucket(buckets, data.context?.model);
      const focus5 = kind === 'q5h';
      const activeTag = activeBucket
        ? /claude|gpt/i.test(activeBucket.group || '')
          ? 'Claude'
          : /gemini/i.test(activeBucket.group || '')
            ? 'Gemini'
            : activeBucket.group
        : '';

      const cards = buckets
        .slice(0, 3)
        .map((b) => {
          const isAct = activeBucket && b === activeBucket;
          const has5 = b.fiveHourPercent !== null && b.fiveHourPercent !== undefined;
          const has7 = b.weeklyPercent !== null && b.weeklyPercent !== undefined;
          const p5 = has5 ? Math.round(Number(b.fiveHourPercent)) : null;
          const p7 = has7 ? Math.round(Number(b.weeklyPercent)) : null;
          const focusPct = focus5 ? p5 : p7;
          const focusReset = focus5
            ? formatReset(b.fiveHourSecondsUntilReset, p5, b.fiveHourResetTime)
            : formatReset(b.weeklySecondsUntilReset, p7, b.weeklyResetTime);
          const barW = focusPct !== null ? Math.max(0, Math.min(100, focusPct)) : 0;
          const barCls = focusPct !== null ? lvlClass(focusPct) : '';
          return `
            <div class="ht-card${isAct ? ' active' : ''}">
              <div class="ht-row">
                <span class="ht-name">${escapeHtml(b.group || 'Models')}</span>
                <span class="ht-nums"><span class="${focus5 ? 'ht-focus' : ''}">5h ${p5 !== null ? `${p5}%` : '--'}</span> · <span class="${!focus5 ? 'ht-focus' : ''}">7d ${p7 !== null ? `${p7}%` : '--'}</span></span>
              </div>
              <div class="ht-bar-track"><div class="ht-bar-fill ${barCls}" style="width:${barW}%"></div></div>
              <div class="ht-sub">${escapeHtml(focusReset)}</div>
            </div>
          `;
        })
        .join('');

      return `
        <div class="ht-head">
          <span class="ht-title">${focus5 ? '5 小时窗口' : '7 天周窗口'} · 全模型池</span>
          ${activeTag ? `<span class="ht-pill">当前: ${escapeHtml(activeTag)}</span>` : ''}
        </div>
        <div class="ht-list">${cards}</div>
      `;
    }

    if (kind === 'ctx' && data.context) {
      const ctx = data.context;
      const limit = ctx.contextLimit || 200_000;
      const tokens = ctx.currentTokens || 0;
      const pct = limit > 0 ? Math.min(100, Math.max(0, (tokens / limit) * 100)) : 0;
      const rPct = Math.round(pct);
      const evalRes = evaluateContextLevel(tokens, limit, state.settings);
      const pillCls = evalRes.level === 'ok' ? '' : evalRes.level;
      const barCls = evalRes.level === 'ok' ? 'blue' : evalRes.level;
      return `
        <div class="ht-head">
          <span class="ht-title">当前会话上下文（ctx）</span>
          <span class="ht-pill ${pillCls}">${escapeHtml(evalRes.label)}</span>
        </div>
        <div class="ht-big">${formatK(tokens)} <span>/ ${formatK(limit)} (${rPct}%)</span></div>
        <div class="ht-bar-track"><div class="ht-bar-fill ${barCls}" style="width:${pct.toFixed(1)}%"></div></div>
        <div class="ht-sub" style="margin-top:6px;">预警线 ${formatK(state.settings.contextWarnTokens)} · 危险线 ${formatK(state.settings.contextDangerTokens)}</div>
      `;
    }

    if (kind === 'cache' && data.context) {
      const c = data.context;
      const latestRate = c.latestCacheHitRate ?? c.cacheHitRate;
      const hasRate = latestRate !== null && latestRate !== undefined && Number.isFinite(Number(latestRate));
      const rateNum = hasRate ? Math.round(Number(latestRate)) : null;
      const detail = hasRate
        ? `本轮缓存读取 ${formatK(c.cacheReadTokens || 0)} · 新输入 ${formatK(c.inputTokens || 0)}${c.cumulativeCacheHitRate !== null && c.cumulativeCacheHitRate !== undefined ? ` · 累计 ${c.cumulativeCacheHitRate}%` : ''}`
        : '等待首轮对话生成缓存统计';
      return `
        <div class="ht-head" style="margin-bottom:4px;">
          <span class="ht-title">Prompt Cache 命中率</span>
          <span class="ht-pill ${hasRate && rateNum < 50 ? 'warn' : ''}">${hasRate ? `${rateNum}%` : '--'}</span>
        </div>
        <div class="ht-sub">${escapeHtml(detail)}</div>
      `;
    }

    return '';
  }

  function hideHoverTip() {
    const tip = $o('hoverTip');
    if (tip) {
      tip.classList.remove('show');
      tip.classList.remove('rich');
    }
  }

  function showHoverTip(anchorEl) {
    if (state.open || !anchorEl) return;
    const tip = $o('hoverTip');
    if (!tip) return;
    const rect = anchorEl.getBoundingClientRect ? anchorEl.getBoundingClientRect() : null;
    if (!rect || rect.width <= 0) return;

    const kind = anchorEl.getAttribute('data-hover-kind') || '';
    const richHtml = kind ? buildRichHoverHtml(kind) : '';
    if (richHtml) {
      tip.innerHTML = richHtml;
      tip.classList.add('rich');
    } else {
      const text = anchorEl.getAttribute('data-tip') || anchorEl.getAttribute('title') || '';
      if (!text) return;
      tip.textContent = text;
      tip.classList.remove('rich');
    }

    const halfW = richHtml ? 152 : 80;
    const centerX = Math.max(halfW, Math.min(window.innerWidth - halfW, rect.left + rect.width / 2));
    const bottomPx = Math.max(12, window.innerHeight - rect.top + 10);
    tip.style.left = `${Math.round(centerX)}px`;
    tip.style.bottom = `${Math.round(bottomPx)}px`;
    tip.classList.add('show');
  }

  function setOpen(next) {
    state.open = next;
    if (next) hideHoverTip();
    $p('pillBtn').classList.toggle('active', next);
    const card = $o('popoverCard');
    card.classList.toggle('open', next);
    if (next) {
      renderLiveClock();
      positionPopover();
      if (state.activeTab === 'usage') fetchUsage(false);
    }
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

  function renderLiveClock() {
    if (state.destroyed) return;
    const updatedEl = $o('popUpdatedAt');
    if (updatedEl) {
      const nowStr = new Date().toTimeString().slice(0, 8);
      if (updatedEl.textContent !== nowStr) {
        updatedEl.textContent = nowStr;
      }
    }
    if (!state.open) return;
    const qList = $o('popQuotaList');
    if (qList && typeof qList.querySelectorAll === 'function') {
      qList.querySelectorAll('[data-reset-iso]').forEach((el) => {
        const iso = el.getAttribute('data-reset-iso') || '';
        if (!iso) return;
        const pctRaw = el.getAttribute('data-reset-pct');
        const pct = pctRaw !== null && pctRaw !== '' ? Number(pctRaw) : null;
        const nextText = formatReset(null, pct, iso);
        if (el.textContent !== nextText) {
          el.textContent = nextText;
        }
      });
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

  /**
   * Builds a true angular conic-gradient background (Style A: feathered natural transition)
   * using theme-reactive RGB custom properties (--rgb-ok / --rgb-teal / --rgb-warn / --rgb-danger / --rgb-blue).
   */
  function buildConicRingBg(val, toneKey, { missing = false, depletedDanger = false } = {}) {
    if (missing) {
      return 'rgba(var(--rgb-cold), var(--ring-track-a))';
    }
    const c = `var(--rgb-${toneKey})`;
    if (val <= 0) {
      return depletedDanger
        ? 'rgba(var(--rgb-danger), var(--ring-depleted-a))'
        : `rgba(${c}, var(--ring-track-a))`;
    }
    if (val >= 99.5) {
      return `rgba(${c}, 0.9)`;
    }
    const deg = Math.max(12, (val / 100) * 360);
    const leadIn = Math.min(18, deg * 0.28);
    const solidEnd = Math.max(leadIn, deg - 10);
    const fadeOutEnd = Math.min(358, deg + 24);
    const track = `rgba(${c}, var(--ring-track-a))`;
    return `conic-gradient(from 0deg, rgba(${c}, 0.26) 0deg, rgba(${c}, 0.9) ${leadIn.toFixed(1)}deg, rgba(${c}, 0.92) ${solidEnd.toFixed(1)}deg, ${track} ${fadeOutEnd.toFixed(1)}deg, ${track} 360deg)`;
  }

  function setConicRing(ringEl, val, toneKey, opts = {}) {
    if (!ringEl) return;
    const bg = buildConicRingBg(val, toneKey, opts);
    ringEl.style.background = bg;
    ringEl.setAttribute('data-tone', opts.missing ? 'cold' : toneKey);
    ringEl.setAttribute('data-pct', opts.missing ? '' : String(Math.round(val)));
  }

  function setPodNum(numEl, unitEl, text, showUnit) {
    if (numEl) numEl.textContent = String(text);
    if (unitEl) unitEl.classList.toggle('hidden', !showUnit);
  }

  function renderContextVisuals() {
    if (!state.snapshot) return;
    const ctx = state.snapshot.context;
    const s = state.settings;
    const limit = ctx.contextLimit || 200_000;
    const tokens = ctx.currentTokens || 0;
    const pct = limit > 0 ? Math.min(100, Math.max(0, (tokens / limit) * 100)) : 0;
    const roundedPct = Math.round(pct);
    const evalRes = evaluateContextLevel(tokens, limit, s);

    const cSeg = $p('cSeg');
    if (cSeg) {
      const ctxTip = `上下文 ${formatK(tokens)} / ${formatK(limit)} (${roundedPct}%) · ${evalRes.label}`;
      cSeg.setAttribute('title', ctxTip);
      cSeg.setAttribute('data-tip', ctxTip);
      cSeg.className = `u-pod${evalRes.level === 'ok' ? '' : ` ${evalRes.level}`}${s.showContextSegment === false ? ' hidden' : ''}`;
    }
    const cTone = evalRes.level === 'danger' ? 'danger' : evalRes.level === 'warn' ? 'warn' : 'blue';
    setConicRing($p('cRing'), tokens <= 0 ? 0 : pct, cTone, { missing: false, depletedDanger: false });
    setPodNum($p('cRingNum'), $p('cUnit'), roundedPct, true);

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

  function renderUsageTab() {
    const body = $o('popUsageBody');
    if (!body) return;
    const rangeMap = [
      ['today', 'popRangeToday'],
      ['7d', 'popRange7d'],
      ['30d', 'popRange30d'],
      ['all', 'popRangeAll'],
    ];
    for (const [key, id] of rangeMap) {
      const btn = $o(id);
      if (btn) btn.classList.toggle('active', key === state.usageRange);
    }

    const u = state.usageData;
    if (!u) {
      body.innerHTML = state.usageLoading
        ? '<div class="q-sub">正在统计本地会话 Token 用量...</div>'
        : '<div class="q-sub">暂无 Token 用量记录，点击右上角 ↻ 刷新。</div>';
      return;
    }

    if (u.sqliteAvailable === false) {
      body.innerHTML = '<div class="q-sub">当前 Node 运行时不支持内置 SQLite，暂无法读取本地历史会话。</div>';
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
    const totalTok = Number(t.totalTokens || 0);
    const hasHit = t.cacheHitRate !== null && t.cacheHitRate !== undefined && Number.isFinite(Number(t.cacheHitRate));
    const hitNum = hasHit ? Number(t.cacheHitRate) : null;
    const hitRateClass = !hasHit ? 'cold' : hitNum >= 70 ? '' : hitNum >= 40 ? 'warn' : 'danger';
    const hitStr = hasHit ? ` · 命中 ${hitNum}%` : '';
    const anomCount = Number(anom.totalCount || 0);
    const anomPillClass = anomCount === 0 ? '' : anom.clearedCount > 0 || anomCount >= 5 ? 'danger' : 'warn';
    const anomPillText = anomCount === 0 ? '缓存健康 · 0 异常' : `缓存异常 ${anomCount} 次`;
    const allAnoms = Array.isArray(anom.items) ? anom.items : Array.isArray(anom.recent) ? anom.recent : [];

    const subViewBarHtml = `
      <div class="usage-subview-bar">
        <button type="button" class="subview-btn${state.usageSubView === 'summary' ? ' active' : ''}" data-usage-subview="summary">用量总览</button>
        <button type="button" class="subview-btn${state.usageSubView === 'anomalies' ? ' active' : ''}" data-usage-subview="anomalies">缓存异常 (${anomCount})</button>
      </div>
    `;

    const bindUsageHandlers = () => {
      body.querySelectorAll('[data-usage-subview]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.usageSubView = btn.getAttribute('data-usage-subview') || 'summary';
          renderUsageTab();
        });
      });
      body.querySelectorAll('[data-open-anomalies]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.usageSubView = 'anomalies';
          state.anomalyKindFilter = 'all';
          renderUsageTab();
        });
      });
      body.querySelectorAll('[data-anom-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.anomalyKindFilter = btn.getAttribute('data-anom-filter') || 'all';
          renderUsageTab();
        });
      });
      body.querySelectorAll('[data-anom-toggle]').forEach((row) => {
        row.addEventListener('click', (e) => {
          if (e.target && typeof e.target.closest === 'function' && e.target.closest('[data-copy-conv]')) return;
          const id = row.getAttribute('data-anom-toggle') || '';
          state.expandedAnomalyId = state.expandedAnomalyId === id ? '' : id;
          renderUsageTab();
        });
      });
      body.querySelectorAll('[data-copy-conv]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const cid = btn.getAttribute('data-copy-conv') || '';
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
      const filteredAnoms =
        state.anomalyKindFilter === 'all'
          ? allAnoms
          : allAnoms.filter((a) => a.kind === state.anomalyKindFilter);

      const listHtml =
        filteredAnoms.length > 0
          ? `<div class="anom-list" style="margin-top:0;padding-top:0;border-top:none;">
              ${filteredAnoms
                .map((a) => {
                  const isExp = state.expandedAnomalyId === a.id;
                  return `
                    <div class="anom-row${isExp ? ' expanded' : ''}" data-anom-toggle="${escapeHtml(a.id)}">
                      <div class="anom-row-top">
                        <span class="anom-tag ${a.kind === 'cleared' ? 'cleared' : ''}">${escapeHtml(a.kindLabel || a.kind)}</span>
                        <span class="anom-model" title="${escapeHtml(a.model)}">${escapeHtml(a.displayName || a.model)}</span>
                        <span class="anom-time">${escapeHtml(a.timeLabel || '')}</span>
                      </div>
                      <div class="anom-row-sub">
                        <span>命中 ${a.prevHit}% → ${a.curHit}% · 间隔 ${a.gapSec}s · 多耗 +${formatK(a.extraInputTokens || 0)}</span>
                        <span>${isExp ? '▴' : '▾'}</span>
                      </div>
                      ${
                        isExp
                          ? `<div class="anom-detail">
                              <div>${escapeHtml(a.reason || '热窗内缓存命中骤降')}</div>
                              <div class="anom-detail-grid">
                                <span>上轮缓存读：<strong>${formatK(a.prevCacheTokens || 0)}</strong></span>
                                <span>本轮缓存读：<strong>${formatK(a.curCacheTokens || 0)}</strong></span>
                                <span>本轮新输入：<strong>${formatK(a.curInputTokens || 0)}</strong></span>
                                <span>本轮输出：<strong>${formatK(a.outputTokens || 0)}</strong></span>
                              </div>
                              <div class="anom-detail-foot">
                                <span>会话：${escapeHtml(a.shortConversationId || a.conversationId || '-')}</span>
                                <button type="button" class="mini-btn" data-copy-conv="${escapeHtml(a.conversationId || '')}">复制会话 ID</button>
                              </div>
                            </div>`
                          : ''
                      }
                    </div>
                  `;
                })
                .join('')}
            </div>`
          : '<div class="q-sub" style="padding:12px 0;text-align:center;">当前筛选条件下无缓存异常记录。</div>';

      body.innerHTML = `
        ${subViewBarHtml}
        <div class="cache-health-card${anomCount > 0 ? ' has-anom' : ''}">
          <div class="cache-health-head" style="margin-bottom:4px;">
            <span class="sec-label">异常率 ${anom.anomalyRate || 0}%（评估 ${anom.evaluatedTurns || 0} 轮热窗）</span>
            <span class="anom-pill ${anomPillClass}">${anomPillText}</span>
          </div>
          <div class="anom-summary" style="margin-top:2px;">
            <span>总命中率 ${hasHit ? `${hitNum}%` : '--'}</span>
            <span>额外多耗新输入 +${formatK(anom.wastedInputTokens || 0)}</span>
          </div>
        </div>
        <div class="anom-filter-bar">
          <button type="button" class="filter-chip${state.anomalyKindFilter === 'all' ? ' active' : ''}" data-anom-filter="all">全部 (${anomCount})</button>
          <button type="button" class="filter-chip${state.anomalyKindFilter === 'cleared' ? ' active' : ''}" data-anom-filter="cleared">清空 (${anom.clearedCount || 0})</button>
          <button type="button" class="filter-chip${state.anomalyKindFilter === 'dropped' ? ' active' : ''}" data-anom-filter="dropped">骤降 (${anom.droppedCount || 0})</button>
          <button type="button" class="filter-chip${state.anomalyKindFilter === 'missed' ? ' active' : ''}" data-anom-filter="missed">未命中 (${anom.missedCount || 0})</button>
        </div>
        ${listHtml}
      `;
      bindUsageHandlers();
      return;
    }

    const cacheHealthHtml = `
      <div class="cache-health-card${anomCount > 0 ? ' has-anom' : ''}">
        <div class="cache-health-head">
          <div>
            <span class="sec-label" style="display:block;margin-bottom:2px;">总缓存命中率</span>
            <span class="cache-health-rate ${hitRateClass}">${hasHit ? `${hitNum}%` : '--'}</span>
            <span class="usage-meta" style="margin-left:6px;">读 ${formatK(t.cacheReadTokens || 0)} / 入 ${formatK(t.billedInputTokens || 0)}</span>
          </div>
          <span class="anom-pill ${anomPillClass}" style="cursor:pointer;" data-open-anomalies="1" title="点击单独查看缓存异常">${anomPillText}</span>
        </div>
        <div class="track"><div class="fill ${hitRateClass === 'danger' ? 'danger' : hitRateClass === 'warn' ? 'warn' : ''}" style="width:${hasHit ? Math.min(100, Math.max(0, hitNum)) : 0}%"></div></div>
        <div class="anom-summary" style="justify-content:space-between;align-items:center;">
          ${
            anomCount > 0
              ? `<span>清空 ${anom.clearedCount || 0} · 骤降 ${anom.droppedCount || 0} · 多耗 +${formatK(anom.wastedInputTokens || 0)}</span><button type="button" class="anom-link-btn" data-open-anomalies="1">查看明细 →</button>`
              : `<span>已检测 ${anom.evaluatedTurns || 0} 轮热窗连续对话，无异常</span>`
          }
        </div>
      </div>
    `;

    const qr = u.quickRanges || {};
    const days = (Array.isArray(u.byDay) ? u.byDay : []).slice(-7);
    const maxDay = Math.max(1, ...days.map((d) => Number(d.totalTokens || 0)));
    const models = (Array.isArray(u.byModel) ? u.byModel : []).slice(0, 6);

    const barsHtml =
      days.length > 0
        ? `
          <div class="usage-sub-title">
            <span>每日消耗趋势（近 ${days.length} 天）</span>
            <span class="usage-meta">今日 ${formatK(qr.today?.totalTokens || 0)}</span>
          </div>
          <div class="day-bars">
            ${days
              .map((d) => {
                const val = Number(d.totalTokens || 0);
                const hPct = val > 0 ? Math.max(10, Math.round((val / maxDay) * 100)) : 4;
                const tip = `${d.date}: ${formatK(val)} (${d.requestCount || 0} 次请求)`;
                return `
                  <div class="day-col" title="${escapeHtml(tip)}">
                    <div class="day-bar${val <= 0 ? ' zero' : ''}" style="height:${hPct}%"></div>
                    <span class="day-lbl">${escapeHtml(d.label || '')}</span>
                  </div>
                `;
              })
              .join('')}
          </div>
        `
        : '';

    const modelsHtml =
      models.length > 0
        ? `
          <div class="usage-sub-title"><span>按模型分布</span><span>${models.length} 项</span></div>
          <div class="model-list">
            ${models
              .map((m) => {
                const pct = Math.min(100, Math.max(2, Number(m.sharePercent || 0)));
                const hit = m.cacheHitRate !== null && m.cacheHitRate !== undefined ? ` · 命中 ${m.cacheHitRate}%` : '';
                const anomTag =
                  m.anomalyCount > 0
                    ? ` <span class="model-anom-badge" data-open-anomalies="1" title="查看异常明细">· 异常 ${m.anomalyCount}</span>`
                    : '';
                return `
                  <div class="model-item">
                    <div class="model-row">
                      <span class="model-name" title="${escapeHtml(m.model)}">${escapeHtml(m.displayName || m.model)}</span>
                      <span class="model-val">${formatK(m.totalTokens)} (${m.sharePercent}%)</span>
                    </div>
                    <div class="track"><div class="fill" style="width:${pct}%;background:var(--accent)"></div></div>
                    <div class="model-sub">入 ${formatK(m.inputTokens)} · 缓 ${formatK(m.cacheReadTokens)} · 出 ${formatK(m.outputTokens)}${hit}${anomTag}</div>
                  </div>
                `;
              })
              .join('')}
          </div>
        `
        : '<div class="q-sub" style="margin-top:8px;">该时间范围内暂无模型调用记录。</div>';

    body.innerHTML = `
      ${subViewBarHtml}
      <div class="usage-hero">
        <div class="usage-hero-top">
          <span class="usage-big" title="${totalTok.toLocaleString()} tokens">${formatK(totalTok)}</span>
          <span class="usage-meta">${t.requestCount || 0} 轮 · ${t.conversationCount || 0} 会话</span>
        </div>
        <div class="usage-grid">
          <div class="usage-cell">
            <span class="usage-cell-lbl">新输入 Input</span>
            <span class="usage-cell-val">${formatK(t.inputTokens || 0)}</span>
          </div>
          <div class="usage-cell">
            <span class="usage-cell-lbl">缓存读取${hitStr}</span>
            <span class="usage-cell-val">${formatK(t.cacheReadTokens || 0)}</span>
          </div>
          <div class="usage-cell">
            <span class="usage-cell-lbl">输出 Output</span>
            <span class="usage-cell-val">${formatK(t.outputTokens || 0)}</span>
          </div>
          <div class="usage-cell">
            <span class="usage-cell-lbl">思考 Thinking</span>
            <span class="usage-cell-val">${formatK(t.thinkingTokens || 0)}</span>
          </div>
        </div>
      </div>
      ${cacheHealthHtml}
      ${barsHtml}
      ${modelsHtml}
    `;
    bindUsageHandlers();
  }

  async function fetchUsage(bypassCache = false) {
    if (state.destroyed) return;
    state.usageLoading = true;
    if (!state.usageData) renderUsageTab();
    try {
      const extra = { range: state.usageRange };
      if (bypassCache) extra.refresh = '1';
      const res = await fetch(buildApiUrl('/api/usage', extra));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (state.destroyed) return;
      state.usageData = data;
    } catch {
      // keep previous usageData if transient error
    } finally {
      state.usageLoading = false;
      if (!state.destroyed) renderUsageTab();
    }
  }

  function renderAccountQuotaChips(acc, isActive) {
    const q = acc.lastQuota;
    if (!q) return '';
    const now = Date.now();
    const groups = Array.isArray(q.groups) && q.groups.length > 0 ? q.groups : null;
    if (!groups) {
      const wPart =
        q.weeklyPercent !== null && q.weeklyPercent !== undefined ? ` · 7D ${q.weeklyPercent}%` : '';
      return `<div class="acc-quotas"><span class="acc-qchip">5H <strong>${q.fiveHourPercent}%</strong>${wPart}</span></div>`;
    }
    const chips = groups
      .slice(0, 2)
      .map((g) => {
        const shortName = /claude|gpt/i.test(g.group || '') ? 'Claude' : /gemini/i.test(g.group || '') ? 'Gemini' : g.group;
        const reset5 = !isActive && g.fiveHourResetTime && Date.parse(g.fiveHourResetTime) <= now && g.fiveHourPercent < 100;
        const reset7 = !isActive && g.weeklyResetTime && Date.parse(g.weeklyResetTime) <= now && g.weeklyPercent < 100;
        const p5 = g.fiveHourPercent !== null && g.fiveHourPercent !== undefined ? (reset5 ? '≈100%' : `${g.fiveHourPercent}%`) : '--';
        const p7 = g.weeklyPercent !== null && g.weeklyPercent !== undefined ? (reset7 ? '≈100%' : `${g.weeklyPercent}%`) : '--';
        const cd7 = !reset7 && g.weeklyResetTime ? ` (${formatCompactReset(g.weeklyResetTime)})` : '';
        return `<span class="acc-qchip">${escapeHtml(shortName)} 5H <strong>${p5}</strong> · 7D <strong>${p7}</strong>${escapeHtml(cd7)}</span>`;
      })
      .join('');
    return `<div class="acc-quotas">${chips}</div>`;
  }

  function renderAccounts(accountsData) {
    const listEl = $o('popAccList');
    const noticeEl = $o('popAccNotice');
    if (!listEl) return;
    const items = (accountsData && accountsData.accounts) || [];
    const activeId = accountsData && accountsData.activeAccountId;
    const session = accountsData && accountsData.currentSession;

    if (noticeEl) {
      const notices = [];
      if (accountsData?.switchNotice) {
        notices.push(`<div class="acc-notice">${escapeHtml(accountsData.switchNotice)}</div>`);
      }
      if (accountsData?.pendingAdd) {
        notices.push('<div class="acc-notice">等待新账号登录：请在 Antigravity 登录第 2 个 Google Pro 账号，登录成功后会自动入池。</div>');
      }
      noticeEl.innerHTML = notices.join('');
    }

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
        const inlineBtn = row.querySelector('#inlineQuickSave');
        if (inlineBtn) inlineBtn.addEventListener('click', () => $o('captureAccBtn').click());
      } else {
        listEl.innerHTML =
          '<div class="q-sub">尚未保存账号。点击右上角「保存当前」即可保存当前登录凭据。</div>';
      }
      return;
    }

    for (const acc of items) {
      const isActive = acc.id === activeId;
      const isEditing = state.editingAccountId === acc.id;

      const row = document.createElement('div');
      row.className = `acc-item${isActive ? ' active' : ''}`;
      row.innerHTML = `
        <div class="acc-info">
          <div class="acc-name-row">
            <span class="acc-dot"></span>
            <span>${escapeHtml(acc.label)}</span>
          </div>
          <div class="acc-meta">${escapeHtml(acc.email)} · ${escapeHtml(acc.planName || 'Pro')}</div>
          ${renderAccountQuotaChips(acc, isActive)}
          ${
            isEditing
              ? `<div class="acc-edit-row">
                   <input type="text" class="acc-input" data-rename-input="${escapeHtml(acc.id)}" value="${escapeHtml(acc.label)}" maxlength="32" />
                   <button type="button" class="mini-btn primary" data-rename-save="${escapeHtml(acc.id)}">存</button>
                   <button type="button" class="mini-btn" data-rename-cancel="1">取消</button>
                 </div>`
              : ''
          }
        </div>
        <div class="acc-actions">
          ${
            isActive
              ? '<span class="mini-btn">当前</span>'
              : `<button type="button" class="mini-btn primary" data-switch="${escapeHtml(acc.id)}">切换</button>`
          }
          <button type="button" class="mini-btn del" data-rename="${escapeHtml(acc.id)}" title="编辑备注">✎</button>
          <button type="button" class="mini-btn del" data-del="${escapeHtml(acc.id)}" title="删除此账号快照">×</button>
        </div>
      `;
      listEl.appendChild(row);
    }

    listEl.querySelectorAll('[data-rename]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-rename');
        state.editingAccountId = state.editingAccountId === id ? '' : id;
        renderAccounts(state.snapshot?.accounts);
      });
    });

    listEl.querySelectorAll('[data-rename-cancel]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.editingAccountId = '';
        renderAccounts(state.snapshot?.accounts);
      });
    });

    listEl.querySelectorAll('[data-rename-save]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-rename-save');
        const input = listEl.querySelector(`[data-rename-input="${id}"]`);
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
          fetchStatus(true);
        } catch (err) {
          showToast(`更新失败：${err.message}`, true);
        }
      });
    });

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

  function renderUpdateNotice(update) {
    const showNotice = Boolean(update && update.hasUpdate && !update.dismissed && update.latestRelease);
    const dot = $p('pillUpdateDot');
    const banner = $o('popUpdateBanner');
    if (dot) {
      dot.classList.toggle('hidden', !showNotice);
      if (showNotice) {
        const tip = `发现新版本 v${update.latestRelease.version}（点击展开升级）`;
        dot.setAttribute('title', tip);
        dot.setAttribute('data-tip', tip);
      }
    }
    if (!banner) return;
    banner.classList.toggle('show', showNotice);
    if (!showNotice) return;

    const latest = update.latestRelease;
    const titleEl = $o('popUpdateTitle');
    const verEl = $o('popUpdateVer');
    const notesEl = $o('popUpdateNotes');
    const installBtn = $o('popUpdateInstallBtn');
    const linkEl = $o('popUpdateLink');

    if (titleEl) titleEl.textContent = `发现新版本 v${latest.version}`;
    if (verEl) verEl.textContent = `v${update.currentVersion || '--'} → v${latest.version}`;
    if (notesEl) {
      notesEl.textContent = latest.summaryLine || '点击立即升级以获取最新功能与修复';
    }
    if (installBtn) {
      installBtn.style.display = update.canSelfInstall === false ? 'none' : '';
      installBtn.disabled = Boolean(update.installing);
      installBtn.textContent = update.installing ? '升级中...' : '立即升级';
    }
    if (linkEl) {
      linkEl.setAttribute('href', latest.htmlUrl || update.repoUrl || '#');
    }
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
      const syncStr = new Date().toTimeString().slice(0, 8);
      updatedEl.setAttribute('title', `实时时钟 · 最近同步 ${syncStr}`);
    }
    renderLiveClock();

    const levelClass = (val) => {
      if (val <= state.settings.quotaDangerPercent) return 'danger';
      if (val <= state.settings.quotaWarnPercent) return 'warn';
      return '';
    };

    const setQuotaPod = (segEl, ringEl, numEl, unitEl, winLabel, is7d, hasVal, val, resetSec, resetIso, groupName = '') => {
      if (!hasVal || !Number.isFinite(val)) {
        setConicRing(ringEl, 0, 'cold', { missing: true });
        setPodNum(numEl, unitEl, '--', false);
        if (segEl) {
          segEl.className = 'u-pod';
          const fallbackTip = `${winLabel} 剩余 --`;
          segEl.setAttribute('title', fallbackTip);
          segEl.setAttribute('data-tip', fallbackTip);
        }
        return;
      }
      const clamped = Math.max(0, Math.min(100, val));
      const rounded = Math.round(clamped);
      const lvl = levelClass(clamped);
      const tone = lvl === 'danger' ? 'danger' : lvl === 'warn' ? 'warn' : is7d ? 'teal' : 'ok';
      setConicRing(ringEl, clamped, tone, { missing: false, depletedDanger: clamped <= 0 });
      setPodNum(numEl, unitEl, rounded, true);
      if (segEl) {
        segEl.className = `u-pod${lvl ? ` ${lvl}` : ''}`;
        const resetStr = formatReset(resetSec, rounded, resetIso);
        const grpPrefix = groupName ? `${groupName} · ` : '';
        const tip = `${grpPrefix}${winLabel} 剩余 ${rounded}% · ${resetStr}`;
        segEl.setAttribute('title', tip);
        segEl.setAttribute('data-tip', tip);
      }
    };

    const buckets = (data.quota && data.quota.buckets) || [];
    const primary = selectPrimaryQuotaBucket(buckets, data.context?.model);
    if (primary) {
      const hasFiveH =
        (primary.fiveHourPercent !== null && primary.fiveHourPercent !== undefined) ||
        (primary.remainingPercent !== null && primary.remainingPercent !== undefined);
      const hasSevenD = primary.weeklyPercent !== null && primary.weeklyPercent !== undefined;
      const fiveH = hasFiveH
        ? Number(primary.fiveHourPercent ?? primary.remainingPercent)
        : null;
      const sevenD = hasSevenD ? Number(primary.weeklyPercent) : null;
      const sec5h = primary.fiveHourSecondsUntilReset ?? (primary.windowType === '5H' ? primary.secondsUntilReset : null);
      const sec7d = primary.weeklySecondsUntilReset ?? (primary.windowType === '7D' ? primary.secondsUntilReset : null);

      setQuotaPod(
        $p('q5hSeg'),
        $p('q5hRing'),
        $p('q5hRingNum'),
        $p('q5hUnit'),
        '5h',
        false,
        hasFiveH,
        fiveH,
        sec5h,
        primary.fiveHourResetTime,
        primary.group || '',
      );
      setQuotaPod(
        $p('q7dSeg'),
        $p('q7dRing'),
        $p('q7dRingNum'),
        $p('q7dUnit'),
        '7d',
        true,
        hasSevenD,
        sevenD,
        sec7d,
        primary.weeklyResetTime,
        primary.group || '',
      );
    } else {
      setQuotaPod($p('q5hSeg'), $p('q5hRing'), $p('q5hRingNum'), $p('q5hUnit'), '5h', false, false, null, null, null);
      setQuotaPod($p('q7dSeg'), $p('q7dRing'), $p('q7dRingNum'), $p('q7dUnit'), '7d', true, false, null, null, null);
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

          const resetAttr5h = b.fiveHourResetTime
            ? ` data-reset-iso="${escapeHtml(b.fiveHourResetTime)}" data-reset-pct="${pct5h}"`
            : '';
          const resetAttr7d = b.weeklyResetTime
            ? ` data-reset-iso="${escapeHtml(b.weeklyResetTime)}" data-reset-pct="${pct7d}"`
            : '';

          const row5h = has5h
            ? `
              <div class="q-win">
                <div class="q-win-head">
                  <span class="q-win-left"><span class="q-tag">5H</span><span class="q-pct">${pct5h}%</span></span>
                  <span class="q-reset"${resetAttr5h}>${escapeHtml(formatReset(sec5h, pct5h, b.fiveHourResetTime))}</span>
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
                  <span class="q-reset"${resetAttr7d}>${escapeHtml(formatReset(sec7d, pct7d, b.weeklyResetTime))}</span>
                </div>
                <div class="track"><div class="fill ${levelClass(pct7d)}" style="width:${Math.min(100, Math.max(0, pct7d))}%"></div></div>
              </div>
            `
            : '<div class="q-sub">7D 周额度暂不可用（点击右上角 ↻ 重试）</div>';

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
        const hitLine = `本轮命中 ${latestRate}%（读 ${readStr} / 新 ${inputStr}）${cumPart}`;
        $o('popCacheHit').textContent = hitLine;
        const tSeg = $p('tSeg');
        if (tSeg) {
          tSeg.setAttribute('title', hitLine);
          tSeg.setAttribute('data-tip', hitLine);
        }
      } else {
        $o('popCacheHit').textContent = '命中率 --（等待对话）';
        const tSeg = $p('tSeg');
        if (tSeg) {
          tSeg.setAttribute('title', '缓存命中 --（等待对话）');
          tSeg.setAttribute('data-tip', '缓存命中 --（等待对话）');
        }
      }
    }
    renderContextVisuals();
    renderAccounts(data.accounts);
    renderUpdateNotice(data.update);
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
    hideHoverTip();
    setOpen(!state.open);
  });

  for (const segId of ['q5hSeg', 'q7dSeg', 'cSeg', 'tSeg', 'pillUpdateDot']) {
    const segEl = $p(segId);
    if (segEl) {
      segEl.addEventListener('mouseenter', () => showHoverTip(segEl));
      segEl.addEventListener('mouseleave', () => hideHoverTip());
    }
  }
  $p('pillBtn').addEventListener('mouseleave', () => hideHoverTip());

  const popUpdateInstallBtn = $o('popUpdateInstallBtn');
  if (popUpdateInstallBtn) {
    popUpdateInstallBtn.addEventListener('click', async () => {
      popUpdateInstallBtn.disabled = true;
      popUpdateInstallBtn.textContent = '升级中...';
      try {
        const res = await fetch(buildApiUrl('/api/update/install'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        showToast(data.message || '升级完成，正在热重启插件...');
        setTimeout(() => fetchStatus(true), 2500);
      } catch (err) {
        showToast(`升级失败：${err.message}`, true);
        popUpdateInstallBtn.disabled = false;
        popUpdateInstallBtn.textContent = '立即升级';
      }
    });
  }

  const popUpdateDismissBtn = $o('popUpdateDismissBtn');
  if (popUpdateDismissBtn) {
    popUpdateDismissBtn.addEventListener('click', async () => {
      const ver = state.snapshot?.update?.latestRelease?.version || '';
      try {
        const res = await fetch(buildApiUrl('/api/update/dismiss'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ version: ver }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        renderUpdateNotice({ ...(state.snapshot?.update || {}), ...data, dismissed: true });
        showToast('已忽略此版本更新提醒');
        syncPillCenterPosition();
      } catch (err) {
        showToast(`操作失败：${err.message}`, true);
      }
    });
  }

  $o('popSettingsBtn').addEventListener('click', () => {
    setOpen(false);
    if (window.__AGY_GAUGE_SETTINGS__ && typeof window.__AGY_GAUGE_SETTINGS__.open === 'function') {
      window.__AGY_GAUGE_SETTINGS__.open();
    }
  });

  $o('popRefreshBtn').addEventListener('click', () => {
    fetchStatus(true);
    if (state.activeTab === 'usage') fetchUsage(true);
  });

  for (const [tabKey, btnId] of [
    ['overview', 'popTabOverview'],
    ['usage', 'popTabUsage'],
    ['accounts', 'popTabAccounts'],
  ]) {
    const btn = $o(btnId);
    if (btn) btn.addEventListener('click', () => switchPopTab(tabKey));
  }

  for (const [rangeKey, btnId] of [
    ['today', 'popRangeToday'],
    ['7d', 'popRange7d'],
    ['30d', 'popRange30d'],
    ['all', 'popRangeAll'],
  ]) {
    const btn = $o(btnId);
    if (btn) {
      btn.addEventListener('click', () => {
        if (state.usageRange === rangeKey && state.usageData) return;
        state.usageRange = rangeKey;
        renderUsageTab();
        fetchUsage(false);
      });
    }
  }

  $o('autoRestartCheck').addEventListener('change', (e) => {
    const checked = Boolean(e.target.checked);
    state.settings.autoRestartOnSwitch = checked;
    persistSettingsDebounced({ autoRestartOnSwitch: checked });
  });

  const prepareAddBtn = $o('prepareAddAccBtn');
  const addConfirmBox = $o('addConfirmBox');
  const cancelAddBtn = $o('cancelAddAccBtn');
  const confirmAddBtn = $o('confirmAddAccBtn');
  if (prepareAddBtn && addConfirmBox) {
    prepareAddBtn.addEventListener('click', () => {
      state.addConfirmOpen = !state.addConfirmOpen;
      addConfirmBox.classList.toggle('show', state.addConfirmOpen);
    });
  }
  if (cancelAddBtn && addConfirmBox) {
    cancelAddBtn.addEventListener('click', () => {
      state.addConfirmOpen = false;
      addConfirmBox.classList.remove('show');
    });
  }
  if (confirmAddBtn) {
    confirmAddBtn.addEventListener('click', async () => {
      const input = $o('accLabelInput');
      const label = (input && input.value.trim()) || '';
      confirmAddBtn.disabled = true;
      confirmAddBtn.textContent = '备份并重启中...';
      try {
        const res = await fetch(buildApiUrl('/api/accounts/prepare-add'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            label,
            restartDesktop: Boolean($o('autoRestartCheck').checked),
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        if (input) input.value = '';
        state.addConfirmOpen = false;
        if (addConfirmBox) addConfirmBox.classList.remove('show');
        showToast(data.message || '已备份当前账号，准备登录新账号');
        fetchStatus(true);
      } catch (err) {
        showToast(`添加准备失败：${err.message}`, true);
      } finally {
        confirmAddBtn.disabled = false;
        confirmAddBtn.textContent = '确认并重启登录';
      }
    });
  }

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
      btn.textContent = '保存当前';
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
  renderLiveClock();
  const observer = new MutationObserver(() => scheduleMount());
  observer.observe(document.documentElement, { childList: true, subtree: true });

  state.tickTimer = setInterval(() => {
    watchRouteChange();
    renderLiveClock();
  }, 1000);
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
    switchTab: switchPopTab,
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
    if (window.__AGY_GAUGE_SIDEBAR__ && typeof window.__AGY_GAUGE_SIDEBAR__.destroy === 'function') {
      window.__AGY_GAUGE_SIDEBAR__.destroy();
    }
  };
})();
