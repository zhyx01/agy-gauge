(() => {
  if (window.__AGY_GAUGE_SIDEBAR__) return;

  const initialCfg = window.__AGY_GAUGE_CONFIG__ || {};
  let apiBase = initialCfg.apiBaseUrl || window.location.origin;
  let uiToken = initialCfg.uiToken || new URLSearchParams(window.location.search).get('token') || '';

  const STYLE_ID = 'agy-gauge-sidebar-loading-style';
  const OWNED_ATTR = 'data-agy-gauge-owned';
  const STATE_ATTR = 'data-agy-gauge-task-state';
  const THEME_ATTR = 'data-agy-gauge-sl-theme';
  const MODE_ATTR = 'data-agy-gauge-sl-pos';

  const STATIC_NAV_LABELS = new Set([
    'settings',
    'preferences',
    'plugins',
    'customizations',
    'skills',
    'mcp',
    'new chat',
    'new conversation',
    'new task',
    'search',
    'inbox',
    'home',
    'workspace',
    'workspaces',
    'automations',
    'automation',
    'schedule',
    'archived',
    'history',
    '设置',
    '偏好设置',
    '插件',
    '新对话',
    '新建对话',
    '搜索',
    '收件箱',
    '首页',
    '工作区',
    '自动化',
    '定时任务',
    '已归档',
  ]);

  const state = {
    enabled: true,
    themeMode: 'system', // 'system' | 'light' | 'dark'
    tasks: [], // [{ id, title, summary, state: 'running' | 'waiting' }]
    manualOverride: false,
    pollTimer: null,
    syncRafId: null,
    inflight: false,
    destroyed: false,
    decoratedRows: new Map(), // Element -> { savedPosition, savedPaddingRight, hadPosition, hadPaddingRight }
  };

  function buildApiUrl(pathname, extra = {}) {
    const params = new URLSearchParams(extra);
    if (uiToken) params.set('token', uiToken);
    const qs = params.toString();
    return `${apiBase}${pathname}${qs ? `?${qs}` : ''}`;
  }

  function detectHostTheme() {
    if (state.themeMode === 'dark' || state.themeMode === 'light') {
      return state.themeMode;
    }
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
    if (body && typeof window.getComputedStyle === 'function') {
      const bg = window.getComputedStyle(body).backgroundColor || '';
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
        return lum < 128 ? 'dark' : 'light';
      }
    }
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      return 'dark';
    }
    return 'light';
  }

  function ensureStyle() {
    let st = document.getElementById(STYLE_ID);
    if (st) return st;
    st = document.createElement('style');
    st.id = STYLE_ID;
    st.setAttribute(OWNED_ATTR, '1');
    st.textContent = `
      @keyframes agy-sl-spin {
        to { transform: rotate(360deg); }
      }
      @keyframes agy-sl-pulse {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.42; transform: scale(0.8); }
      }
      [${STATE_ATTR}="running"] {
        --agy-sl-primary: #0b57d0;
        --agy-sl-tint: rgba(11, 87, 208, 0.08);
        --agy-sl-tint-hover: rgba(11, 87, 208, 0.13);
        background-color: var(--agy-sl-tint) !important;
      }
      [${STATE_ATTR}="running"]:hover {
        background-color: var(--agy-sl-tint-hover) !important;
      }
      [${STATE_ATTR}="running"][${THEME_ATTR}="dark"] {
        --agy-sl-primary: #a8c7fa;
        --agy-sl-tint: rgba(168, 199, 250, 0.12);
        --agy-sl-tint-hover: rgba(168, 199, 250, 0.17);
      }
      [${STATE_ATTR}="waiting"] {
        --agy-sl-warn: #ea8600;
        --agy-sl-tint: rgba(234, 134, 0, 0.08);
        --agy-sl-tint-hover: rgba(234, 134, 0, 0.13);
        background-color: var(--agy-sl-tint) !important;
      }
      [${STATE_ATTR}="waiting"]:hover {
        background-color: var(--agy-sl-tint-hover) !important;
      }
      [${STATE_ATTR}="waiting"][${THEME_ATTR}="dark"] {
        --agy-sl-warn: #fdd663;
        --agy-sl-tint: rgba(253, 214, 99, 0.12);
        --agy-sl-tint-hover: rgba(253, 214, 99, 0.17);
      }
      .agy-sl-bar {
        position: absolute;
        left: 1px;
        top: 5px;
        bottom: 5px;
        width: 2.5px;
        border-radius: 999px;
        pointer-events: none;
        z-index: 1;
        background: var(--agy-sl-primary, #0b57d0);
        transition: opacity 0.18s ease, background-color 0.18s ease;
      }
      [${STATE_ATTR}="waiting"] > .agy-sl-bar {
        background: var(--agy-sl-warn, #ea8600);
      }
      .agy-sl-indicator {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 16px;
        height: 16px;
        flex-shrink: 0;
        margin-left: auto;
        padding-left: 4px;
        box-sizing: content-box;
        pointer-events: auto;
        color: var(--agy-sl-primary, #0b57d0);
      }
      .agy-sl-indicator[${MODE_ATTR}="overlay"] {
        position: absolute;
        right: 8px;
        top: 50%;
        transform: translateY(-50%);
        margin-left: 0;
        padding-left: 0;
        z-index: 2;
      }
      .agy-sl-indicator[data-state="waiting"] {
        color: var(--agy-sl-warn, #ea8600);
      }
      .agy-sl-spinner {
        width: 14px;
        height: 14px;
        display: block;
        animation: agy-sl-spin 0.85s linear infinite;
      }
      .agy-sl-wait-dot {
        width: 8px;
        height: 8px;
        border-radius: 999px;
        display: block;
        background: currentColor;
        animation: agy-sl-pulse 1.8s ease-in-out infinite;
      }
    `;
    (document.head || document.documentElement).appendChild(st);
    return st;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (typeof el.getBoundingClientRect !== 'function') return true;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function normalizeText(raw) {
    return String(raw || '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function stripTrailingMeta(text) {
    // Strip common compact relative-time badges such as "2m", "1h", "刚刚", "3分钟前", "12:30"
    return text
      .replace(/\s+(?:刚刚|刚才|今天|昨天|\d+\s*(?:秒|分钟|小时|天)前|\d+[smhdw]|\d{1,2}:\d{2})$/i, '')
      .replace(/[…\.]{1,3}$/, '')
      .trim();
  }

  function extractRowText(row) {
    if (!row) return '';
    let parts = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        if (node.nodeValue) parts.push(node.nodeValue);
        return;
      }
      if (node.nodeType !== 1) return;
      if (node.getAttribute && node.getAttribute(OWNED_ATTR) === '1') return;
      const tag = node.tagName ? node.tagName.toUpperCase() : '';
      if (tag === 'SVG' || tag === 'STYLE' || tag === 'SCRIPT') return;
      for (const ch of node.childNodes || []) {
        walk(ch);
      }
    };
    walk(row);
    return normalizeText(parts.join(' '));
  }

  function getActiveConversationIdFromUrl() {
    const pathname = window.location?.pathname || '';
    const m = /^\/c\/([^/?#]+)/.exec(pathname);
    if (m && m[1]) return decodeURIComponent(m[1]);
    try {
      const qsId = new URLSearchParams(window.location?.search || '').get('conversationId');
      if (qsId) return qsId;
    } catch {
      // ignore
    }
    return '';
  }

  function findSidebarContainers() {
    const explicit = Array.from(document.querySelectorAll('[data-agy-sidebar-list]')).filter(isVisible);
    if (explicit.length > 0) return explicit;

    const roots = [];
    const vh = window.innerHeight || 800;

    // 1. Anchor from native Settings button at bottom-left
    const settingsBtn =
      document.querySelector('[data-testid="settings-button"]') ||
      document.querySelector('[data-agy-native-settings-trigger]');
    if (settingsBtn && isVisible(settingsBtn)) {
      let node = settingsBtn.parentElement;
      let best = null;
      for (let depth = 0; depth < 12 && node && node !== document.body; depth += 1) {
        const r = node.getBoundingClientRect();
        if (r.left <= 60 && r.width >= 140 && r.width <= 480 && r.height >= Math.min(260, vh * 0.4)) {
          best = node;
        }
        if (r.width > 480) break;
        node = node.parentElement;
      }
      if (best) roots.push(best);
    }

    // 2. Fallback: left-docked <aside>, <nav>, [role="navigation"]
    const landmarks = Array.from(document.querySelectorAll('aside, nav, [role="navigation"]'));
    for (const el of landmarks) {
      if (!isVisible(el)) continue;
      if (el.closest && el.closest('[role="dialog"], [aria-modal="true"], [data-agy-gauge-owned="1"]')) continue;
      const r = el.getBoundingClientRect();
      if (r.left <= 60 && r.width >= 140 && r.width <= 480 && r.height >= 180) {
        roots.push(el);
      }
    }

    // Deduplicate nested containers (keep outermost left-sidebar container)
    return roots.filter((el, idx) => {
      for (let i = 0; i < roots.length; i += 1) {
        if (i === idx) continue;
        if (roots[i] === el && i < idx) return false;
        if (roots[i] !== el && roots[i].contains(el)) return false;
      }
      return true;
    });
  }

  function isInteractiveTaskCandidate(el) {
    if (!el || !el.isConnected) return false;
    if (el.getAttribute && el.getAttribute(OWNED_ATTR) === '1') return false;
    if (el.closest && el.closest(`[${OWNED_ATTR}="1"]`)) return false;
    if (el.closest && el.closest('[role="dialog"], [aria-modal="true"]')) return false;
    const tid = el.getAttribute ? el.getAttribute('data-testid') || '' : '';
    if (tid === 'settings-button') return false;
    if (!isVisible(el)) return false;

    if (typeof el.getBoundingClientRect === 'function') {
      const r = el.getBoundingClientRect();
      if (r.height < 18 || r.height > 96 || r.width < 70) return false;
    }

    const txt = extractRowText(el);
    if (!txt) return false;
    if (STATIC_NAV_LABELS.has(txt)) return false;
    return true;
  }

  function collectTaskRowCandidates(containers) {
    const rawSet = new Set();
    const selector = [
      '[data-agy-task-id]',
      '[data-conversation-id]',
      '[data-cascade-id]',
      'a[href*="/c/"]',
      'a',
      'button',
      '[role="button"]',
      '[role="listitem"]',
      '[role="treeitem"]',
      '[role="option"]',
      '[tabindex="0"]',
      'li',
    ].join(', ');

    for (const root of containers) {
      const nodes = root.querySelectorAll ? Array.from(root.querySelectorAll(selector)) : [];
      for (const el of nodes) {
        if (isInteractiveTaskCandidate(el)) {
          rawSet.add(el);
        }
      }
      // Also support React clickable <div> rows that omit semantic role/tabindex
      const divs = root.querySelectorAll ? Array.from(root.querySelectorAll('div')) : [];
      for (const div of divs) {
        if (rawSet.has(div) || !isInteractiveTaskCandidate(div)) continue;
        const cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(div) : null;
        if (cs && cs.cursor === 'pointer') {
          rawSet.add(div);
        }
      }
    }

    const list = Array.from(rawSet);
    // Prefer the innermost clickable/task row when a wrapper <li>/<div> contains a <button>/<a>
    return list.filter((el) => {
      const hasInnerRow = list.some((other) => other !== el && el.contains(other));
      return !hasInnerRow;
    });
  }

  function readCandidateIdHints(el) {
    const hints = [];
    let cur = el;
    for (let depth = 0; depth < 3 && cur && cur.getAttribute; depth += 1) {
      for (const attr of [
        'data-agy-task-id',
        'data-conversation-id',
        'data-cascade-id',
        'data-task-id',
        'data-id',
        'data-testid',
        'href',
        'id',
      ]) {
        const val = cur.getAttribute(attr);
        if (val) hints.push(String(val));
      }
      cur = cur.parentElement;
    }
    return hints;
  }

  function isRowActive(el) {
    if (!el) return false;
    let cur = el;
    for (let depth = 0; depth < 2 && cur && cur.getAttribute; depth += 1) {
      if (
        cur.getAttribute('aria-current') === 'page' ||
        cur.getAttribute('aria-selected') === 'true' ||
        cur.getAttribute('data-active') === 'true' ||
        cur.getAttribute('data-active') === '1' ||
        cur.getAttribute('data-state') === 'active' ||
        (cur.classList && cur.classList.contains('active'))
      ) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function scoreMatch(task, candidate, activeUrlId) {
    const taskId = String(task.id || '').trim();
    const hints = readCandidateIdHints(candidate);

    // Tier 1: Exact ID match via href or data-* attributes
    if (taskId) {
      for (const h of hints) {
        if (
          h === taskId ||
          h.includes(`/c/${taskId}`) ||
          h.includes(`conversationId=${taskId}`) ||
          h.includes(taskId)
        ) {
          return 100;
        }
      }
    }

    const rawRowText = extractRowText(candidate);
    const rowText = stripTrailingMeta(rawRowText);
    const titleNorm = stripTrailingMeta(normalizeText(task.title));
    const summaryNorm = stripTrailingMeta(normalizeText(task.summary));

    let textScore = 0;
    if (titleNorm && rowText) {
      if (rowText === titleNorm || rawRowText === titleNorm) {
        textScore = 75;
      } else if (
        rowText.length >= 6 &&
        titleNorm.length >= 6 &&
        (titleNorm.startsWith(rowText) || rowText.startsWith(titleNorm))
      ) {
        textScore = 62;
      }
    }
    if (textScore === 0 && summaryNorm && rowText) {
      if (rowText === summaryNorm || rawRowText === summaryNorm) {
        textScore = 70;
      } else if (
        rowText.length >= 8 &&
        summaryNorm.length >= 8 &&
        (summaryNorm.startsWith(rowText) || rowText.startsWith(summaryNorm))
      ) {
        textScore = 55;
      }
    }

    // Tier 2: Currently open route matches taskId AND row is marked active in sidebar
    if (activeUrlId && taskId && activeUrlId === taskId && isRowActive(candidate)) {
      return Math.max(85, textScore + 15);
    }

    return textScore;
  }

  function matchTasksToRows(tasks, candidates) {
    const activeUrlId = getActiveConversationIdFromUrl();
    const pairs = [];
    for (let tIdx = 0; tIdx < tasks.length; tIdx += 1) {
      const task = tasks[tIdx];
      for (let cIdx = 0; cIdx < candidates.length; cIdx += 1) {
        const score = scoreMatch(task, candidates[cIdx], activeUrlId);
        if (score >= 55) {
          pairs.push({ tIdx, cIdx, score });
        }
      }
    }
    pairs.sort((a, b) => b.score - a.score);

    const usedTasks = new Set();
    const usedRows = new Set();
    const matched = new Map(); // Element -> task
    for (const p of pairs) {
      if (usedTasks.has(p.tIdx) || usedRows.has(p.cIdx)) continue;
      usedTasks.add(p.tIdx);
      usedRows.add(p.cIdx);
      matched.set(candidates[p.cIdx], tasks[p.tIdx]);
    }
    return matched;
  }

  function buildIndicatorInnerHtml(taskState) {
    if (taskState === 'waiting') {
      return '<span class="agy-sl-wait-dot" aria-hidden="true"></span>';
    }
    return (
      '<svg class="agy-sl-spinner" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<circle cx="8" cy="8" r="5.6" stroke="currentColor" stroke-opacity="0.22" stroke-width="2"></circle>' +
      '<path d="M13.6 8a5.6 5.6 0 0 0-5.6-5.6" stroke="currentColor" stroke-width="2" stroke-linecap="round"></path>' +
      '</svg>'
    );
  }

  function undecorateRow(row) {
    const meta = state.decoratedRows.get(row);
    state.decoratedRows.delete(row);
    if (!row) return;

    row.removeAttribute(STATE_ATTR);
    row.removeAttribute(THEME_ATTR);

    const bar = row.querySelector ? row.querySelector(`:scope > .agy-sl-bar[${OWNED_ATTR}="1"]`) : null;
    if (bar) bar.remove();
    const ind = row.querySelector ? row.querySelector(`:scope > .agy-sl-indicator[${OWNED_ATTR}="1"]`) : null;
    if (ind) ind.remove();

    if (meta && row.style) {
      if (meta.hadPosition) {
        row.style.position = meta.savedPosition;
      }
      if (meta.hadPaddingLeft) {
        row.style.paddingLeft = meta.savedPaddingLeft;
      }
      if (meta.hadPaddingRight) {
        row.style.paddingRight = meta.savedPaddingRight;
      }
    }
  }

  function resolveVisualRowTarget(matchedEl, containers) {
    if (!matchedEl || !matchedEl.parentElement) return matchedEl;
    const cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(matchedEl) : null;
    const pl = cs ? parseFloat(cs.paddingLeft) : 0;
    if (Number.isFinite(pl) && pl >= 8) return matchedEl;

    const baseText = stripTrailingMeta(extractRowText(matchedEl));
    if (!baseText) return matchedEl;
    const baseRect =
      typeof matchedEl.getBoundingClientRect === 'function' ? matchedEl.getBoundingClientRect() : null;

    let best = matchedEl;
    let cur = matchedEl.parentElement;
    for (let depth = 0; depth < 2 && cur && cur !== document.body; depth += 1) {
      if (containers.includes(cur)) break;
      if (cur.getAttribute && cur.getAttribute(OWNED_ATTR) === '1') break;
      if (typeof cur.getBoundingClientRect === 'function') {
        const pr = cur.getBoundingClientRect();
        if (pr.height <= 0 || pr.height > 72) break;
        if (baseRect && pr.width < baseRect.width) break;
      }
      const parentText = stripTrailingMeta(extractRowText(cur));
      if (!parentText || parentText !== baseText) break;

      const pcs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(cur) : null;
      const parentPl = pcs ? parseFloat(pcs.paddingLeft) : 0;
      if (Number.isFinite(parentPl) && parentPl > (Number.isFinite(pl) ? pl : 0)) {
        best = cur;
        if (parentPl >= 8) break;
      }
      cur = cur.parentElement;
    }
    return best;
  }

  function decorateRow(row, task, theme) {
    const taskState = task.state === 'waiting' ? 'waiting' : 'running';
    const cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(row) : null;
    const isFlex = Boolean(cs && cs.display && cs.display.includes('flex'));
    const posMode = isFlex ? 'inline' : 'overlay';

    let meta = state.decoratedRows.get(row);
    if (!meta) {
      meta = {
        savedPosition: row.style ? row.style.position || '' : '',
        savedPaddingLeft: row.style ? row.style.paddingLeft || '' : '',
        savedPaddingRight: row.style ? row.style.paddingRight || '' : '',
        hadPosition: false,
        hadPaddingLeft: false,
        hadPaddingRight: false,
      };
      if (row.style && (!cs || cs.position === 'static' || !cs.position)) {
        row.style.position = 'relative';
        meta.hadPosition = true;
      }
      if (row.style) {
        const pl = cs ? parseFloat(cs.paddingLeft) : 0;
        if (!Number.isFinite(pl) || pl < 10) {
          row.style.paddingLeft = '10px';
          meta.hadPaddingLeft = true;
        }
      }
      if (!isFlex && row.style) {
        const pr = cs ? parseFloat(cs.paddingRight) : 0;
        if (!Number.isFinite(pr) || pr < 28) {
          row.style.paddingRight = '28px';
          meta.hadPaddingRight = true;
        }
      }
      state.decoratedRows.set(row, meta);
    }

    if (row.getAttribute(STATE_ATTR) !== taskState) {
      row.setAttribute(STATE_ATTR, taskState);
    }
    if (row.getAttribute(THEME_ATTR) !== theme) {
      row.setAttribute(THEME_ATTR, theme);
    }

    let bar = row.querySelector ? row.querySelector(`:scope > .agy-sl-bar[${OWNED_ATTR}="1"]`) : null;
    if (!bar) {
      bar = document.createElement('span');
      bar.className = 'agy-sl-bar';
      bar.setAttribute(OWNED_ATTR, '1');
      bar.setAttribute('aria-hidden', 'true');
      row.insertBefore(bar, row.firstChild || null);
    }

    let ind = row.querySelector ? row.querySelector(`:scope > .agy-sl-indicator[${OWNED_ATTR}="1"]`) : null;
    const tooltip = taskState === 'waiting' ? '等待用户确认' : '正在执行中...';
    if (!ind) {
      ind = document.createElement('span');
      ind.className = 'agy-sl-indicator';
      ind.setAttribute(OWNED_ATTR, '1');
      ind.setAttribute('data-state', taskState);
      ind.setAttribute(MODE_ATTR, posMode);
      ind.setAttribute('title', tooltip);
      ind.setAttribute('aria-label', tooltip);
      ind.innerHTML = buildIndicatorInnerHtml(taskState);
      row.appendChild(ind);
    } else {
      if (ind.getAttribute('data-state') !== taskState) {
        ind.setAttribute('data-state', taskState);
        ind.setAttribute('title', tooltip);
        ind.setAttribute('aria-label', tooltip);
        ind.innerHTML = buildIndicatorInnerHtml(taskState);
      }
      if (ind.getAttribute(MODE_ATTR) !== posMode) {
        ind.setAttribute(MODE_ATTR, posMode);
      }
    }
  }

  function clearAllDecorations() {
    for (const row of Array.from(state.decoratedRows.keys())) {
      undecorateRow(row);
    }
  }

  function syncSidebarDom() {
    if (state.destroyed) return;
    if (!state.enabled || !Array.isArray(state.tasks) || state.tasks.length === 0) {
      clearAllDecorations();
      return;
    }

    ensureStyle();
    const theme = detectHostTheme();
    const containers = findSidebarContainers();
    if (containers.length === 0) {
      clearAllDecorations();
      return;
    }

    const candidates = collectTaskRowCandidates(containers);
    const rawMatched = matchTasksToRows(state.tasks, candidates);
    const matched = new Map();
    for (const [el, task] of rawMatched.entries()) {
      const target = resolveVisualRowTarget(el, containers);
      if (!matched.has(target)) {
        matched.set(target, task);
      }
    }

    // Clean up rows that are no longer running or disconnected
    for (const row of Array.from(state.decoratedRows.keys())) {
      if (!row.isConnected || !matched.has(row)) {
        undecorateRow(row);
      }
    }

    // Apply Scheme B decoration to active rows
    for (const [row, task] of matched.entries()) {
      decorateRow(row, task, theme);
    }
  }

  function scheduleSync() {
    if (state.destroyed || state.syncRafId !== null) return;
    const raf =
      typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame
        : (fn) => setTimeout(fn, 16);
    state.syncRafId = raf(() => {
      state.syncRafId = null;
      syncSidebarDom();
    });
  }

  function scheduleNextPoll() {
    if (state.destroyed) return;
    if (state.pollTimer) clearTimeout(state.pollTimer);
    const hidden = document.visibilityState === 'hidden';
    const intervalMs = hidden ? 8_000 : state.tasks.length > 0 ? 2_000 : 4_000;
    state.pollTimer = setTimeout(() => {
      pollRunningTasks(false);
    }, intervalMs);
  }

  async function pollRunningTasks(forceRefresh = false) {
    if (state.destroyed || state.manualOverride) {
      scheduleNextPoll();
      return;
    }
    if (state.inflight) return;
    state.inflight = true;
    try {
      const extra = forceRefresh ? { refresh: '1' } : {};
      const res = await fetch(buildApiUrl('/api/running-tasks', extra));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (typeof data.showSidebarLoading === 'boolean') {
        state.enabled = data.showSidebarLoading;
      }
      if (typeof data.themeMode === 'string') {
        state.themeMode = data.themeMode;
      }
      state.tasks = Array.isArray(data.tasks) ? data.tasks : [];
      syncSidebarDom();
    } catch {
      // Keep previous visual state on transient network hiccup
    } finally {
      state.inflight = false;
      scheduleNextPoll();
    }
  }

  const onSettingsUpdated = (e) => {
    const detail = e?.detail;
    if (!detail || typeof detail !== 'object') return;
    if (typeof detail.showSidebarLoading === 'boolean') {
      state.enabled = detail.showSidebarLoading;
    }
    if (typeof detail.themeMode === 'string') {
      state.themeMode = detail.themeMode;
    }
    syncSidebarDom();
  };

  const onReconnect = (e) => {
    const detail = e?.detail || {};
    if (detail.apiBaseUrl) apiBase = detail.apiBaseUrl;
    if (typeof detail.uiToken === 'string') uiToken = detail.uiToken;
    pollRunningTasks(true);
  };

  const onRefresh = () => pollRunningTasks(true);
  const onPopState = () => scheduleSync();
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      pollRunningTasks(false);
    }
  };

  window.addEventListener('agy-gauge:settings-updated', onSettingsUpdated);
  window.addEventListener('agy-gauge:reconnect', onReconnect);
  window.addEventListener('agy-gauge:refresh', onRefresh);
  window.addEventListener('popstate', onPopState);
  document.addEventListener('visibilitychange', onVisibilityChange);

  const isOwnMutation = (m) => {
    const t = m.target;
    if (t && t.nodeType === 1 && t.closest && t.closest(`[${OWNED_ATTR}="1"]`)) return true;
    if (
      m.type === 'attributes' &&
      (m.attributeName === STATE_ATTR || m.attributeName === THEME_ATTR || m.attributeName === MODE_ATTR)
    ) {
      return true;
    }
    const nodes = [...(m.addedNodes || []), ...(m.removedNodes || [])];
    return (
      nodes.length > 0 &&
      nodes.every((n) => n && n.nodeType === 1 && n.getAttribute && n.getAttribute(OWNED_ATTR) === '1')
    );
  };

  const observer = new MutationObserver((mutations) => {
    if (mutations.every(isOwnMutation)) return;
    scheduleSync();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  pollRunningTasks(false);

  window.__AGY_GAUGE_SIDEBAR__ = {
    sync: syncSidebarDom,
    refresh: () => pollRunningTasks(true),
    setTasks: (tasks, { manual = true } = {}) => {
      state.manualOverride = Boolean(manual);
      state.tasks = Array.isArray(tasks) ? tasks : [];
      syncSidebarDom();
    },
    getState: () => ({
      enabled: state.enabled,
      themeMode: state.themeMode,
      tasks: state.tasks.slice(),
      decoratedCount: state.decoratedRows.size,
    }),
    destroy: () => {
      state.destroyed = true;
      if (state.pollTimer) clearTimeout(state.pollTimer);
      if (state.syncRafId !== null) {
        if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(state.syncRafId);
        else clearTimeout(state.syncRafId);
        state.syncRafId = null;
      }
      observer.disconnect();
      window.removeEventListener('agy-gauge:settings-updated', onSettingsUpdated);
      window.removeEventListener('agy-gauge:reconnect', onReconnect);
      window.removeEventListener('agy-gauge:refresh', onRefresh);
      window.removeEventListener('popstate', onPopState);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      clearAllDecorations();
      const st = document.getElementById(STYLE_ID);
      if (st) st.remove();
      window.__AGY_GAUGE_SIDEBAR__ = null;
    },
  };
})();
