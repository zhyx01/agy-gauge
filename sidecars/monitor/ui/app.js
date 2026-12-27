const urlParams = new URLSearchParams(window.location.search);
const UI_TOKEN = urlParams.get('token') || urlParams.get('ui_token') || '';
const CONVERSATION_ID =
  urlParams.get('conversationId') ||
  (window.sidecar && window.sidecar.conversationId) ||
  '';

const state = {
  forceMock: false,
  settings: null,
  pollTimer: null,
  cacheTtlSeconds: 300,
  lastTurnTimestampMs: null,
  lastSnapshot: null,
};

const $ = (id) => document.getElementById(id);

function buildApiUrl(path, extraParams = {}) {
  const params = new URLSearchParams(extraParams);
  if (UI_TOKEN) params.set('token', UI_TOKEN);
  if (CONVERSATION_ID) params.set('conversationId', CONVERSATION_ID);
  if (state.forceMock) params.set('mock', '1');
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

function formatTokens(n) {
  if (!Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatClockShort(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const pad = (v) => String(v).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDuration(sec, pct = null, isoTime = null) {
  let effectiveSec = sec;
  if (isoTime) {
    const ts = Date.parse(isoTime);
    if (Number.isFinite(ts)) {
      effectiveSec = Math.max(0, Math.round((ts - Date.now()) / 1000));
    }
  }
  if (effectiveSec === null || effectiveSec === undefined || !Number.isFinite(effectiveSec)) {
    return pct !== null && pct !== undefined && Number(pct) >= 99.5 ? '已满额' : '--';
  }
  if (effectiveSec <= 0) return '即将重置';
  const d = Math.floor(effectiveSec / 86400);
  const h = Math.floor((effectiveSec % 86400) / 3600);
  const m = Math.floor((effectiveSec % 3600) / 60);
  const clock = formatClockShort(isoTime);
  const suffix = clock ? ` (${clock})` : '';
  if (d > 0) return `${d}天 ${h}小时${suffix}`;
  if (h > 0) return `${h}小时 ${m}分${suffix}`;
  return `${m}分钟${suffix}`;
}

function formatMMSS(sec) {
  const s = Math.max(0, Math.floor(sec));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function renderCacheTimer() {
  const ttl = state.cacheTtlSeconds || 300;
  let remaining = 0;
  if (state.lastTurnTimestampMs) {
    const elapsed = Math.max(0, Math.floor((Date.now() - state.lastTurnTimestampMs) / 1000));
    remaining = Math.max(0, ttl - elapsed);
  }

  const pct = ttl > 0 ? Math.min(100, (remaining / ttl) * 100) : 0;
  const countdownEl = $('cacheCountdown');
  const pillEl = $('cacheStatusPill');
  const barEl = $('cacheBar');

  countdownEl.textContent = formatMMSS(remaining);
  barEl.style.width = `${pct.toFixed(1)}%`;

  countdownEl.className = 'countdown';
  pillEl.className = 'pill';
  barEl.className = 'progress-fill';

  if (remaining > 90) {
    countdownEl.classList.add('ok');
    pillEl.classList.add('ok');
    pillEl.textContent = '缓存温热';
  } else if (remaining > 0) {
    countdownEl.classList.add('warn');
    pillEl.classList.add('warn');
    barEl.classList.add('warn');
    pillEl.textContent = '即将过期';
  } else {
    countdownEl.classList.add('danger');
    barEl.classList.add('danger');
    pillEl.textContent = '已过期 / 冷态';
  }
}

function renderContext(ctx, settings) {
  $('contextTokens').textContent = formatTokens(ctx.currentTokens);
  $('contextLimit').textContent = formatTokens(ctx.contextLimit);
  $('contextPercent').textContent = `${ctx.fillPercent}%`;
  $('contextModel').textContent = `Model: ${ctx.model}`;
  $('contextReason').textContent = ctx.alertReason || '';
  const latestRate = ctx.latestCacheHitRate ?? ctx.cacheHitRate;
  const cumRate = ctx.cumulativeCacheHitRate;
  $('cacheHitRate').textContent =
    latestRate !== null && latestRate !== undefined
      ? cumRate !== null && cumRate !== undefined && Math.abs(Number(cumRate) - Number(latestRate)) >= 0.5
        ? `${latestRate}%（累计 ${cumRate}%）`
        : `${latestRate}%`
      : '--';
  $('cacheReadTokens').textContent = `${formatTokens(ctx.cacheReadTokens || 0)} / 新 ${formatTokens(ctx.inputTokens || 0)}`;

  const bar = $('contextBar');
  bar.style.width = `${Math.min(100, ctx.fillPercent)}%`;
  bar.className = 'progress-fill';

  const pill = $('contextAlertPill');
  pill.className = 'pill';

  if (ctx.alertLevel === 'critical' || ctx.alertLevel === 'danger') {
    bar.classList.add('danger');
    pill.classList.add('danger');
    pill.textContent = ctx.alertLevel === 'critical' ? '逼近压缩线' : '危险水位';
  } else if (ctx.alertLevel === 'warning') {
    bar.classList.add('warn');
    pill.classList.add('warn');
    pill.textContent = '水位偏高';
  } else {
    pill.classList.add('ok');
    pill.textContent = '正常';
  }

  // Position threshold markers on the progress track
  const limit = ctx.contextLimit || 200_000;
  const warnPos = Math.min(95, Math.min(settings.contextWarnPercent, (settings.contextWarnTokens / limit) * 100));
  const dangerPos = Math.min(96, Math.min(settings.contextDangerPercent, (settings.contextDangerTokens / limit) * 100));
  $('warnMarker').style.left = `${warnPos}%`;
  $('dangerMarker').style.left = `${dangerPos}%`;
  $('compactMarker').style.left = `${Math.min(99, settings.compactionLinePercent)}%`;

  if (ctx.promptCache) {
    state.cacheTtlSeconds = ctx.promptCache.ttlSeconds || 300;
    state.lastTurnTimestampMs = ctx.promptCache.lastTurnTimestampMs || null;
    renderCacheTimer();
  }
}

function renderQuotas(quota, settings) {
  $('planLabel').textContent =
    quota.aiCredits !== null && quota.aiCredits !== undefined
      ? `${quota.planName} · Credits ${quota.aiCredits}`
      : quota.planName || '--';

  const listEl = $('quotaList');
  const buckets = Array.isArray(quota.buckets) ? quota.buckets : [];

  if (buckets.length === 0) {
    listEl.innerHTML = '<div class="empty-state">暂无配额数据（请确认已登录 Antigravity 账号）</div>';
    return;
  }

  const getLevel = (pct) => {
    if (pct <= settings.quotaDangerPercent) return 'danger';
    if (pct <= settings.quotaWarnPercent) return 'warn';
    return 'ok';
  };

  listEl.innerHTML = '';
  for (const b of buckets) {
    const has5h = b.fiveHourPercent !== null && b.fiveHourPercent !== undefined;
    const has7d = b.weeklyPercent !== null && b.weeklyPercent !== undefined;
    const pct5h = has5h ? Number(b.fiveHourPercent) : null;
    const pct7d = has7d ? Number(b.weeklyPercent) : null;
    const sec5h = b.fiveHourSecondsUntilReset ?? (b.windowType === '5H' ? b.secondsUntilReset : null);
    const sec7d = b.weeklySecondsUntilReset ?? (b.windowType === '7D' ? b.secondsUntilReset : null);

    const row5h = has5h
      ? `
        <div class="quota-win">
          <div class="quota-win-row">
            <span class="quota-win-label"><span class="win-tag">5H</span> <span class="quota-pct ${getLevel(pct5h)}">${pct5h}%</span></span>
            <span class="quota-reset">重置：${escapeHtml(formatDuration(sec5h, pct5h, b.fiveHourResetTime))}</span>
          </div>
          <div class="progress-track slim">
            <div class="progress-fill ${getLevel(pct5h)}" style="width: ${Math.min(100, Math.max(0, pct5h))}%"></div>
          </div>
        </div>
      `
      : '';

    const row7d = has7d
      ? `
        <div class="quota-win">
          <div class="quota-win-row">
            <span class="quota-win-label"><span class="win-tag w7d">7D</span> <span class="quota-pct ${getLevel(pct7d)}">${pct7d}%</span></span>
            <span class="quota-reset">重置：${escapeHtml(formatDuration(sec7d, pct7d, b.weeklyResetTime))}</span>
          </div>
          <div class="progress-track slim">
            <div class="progress-fill ${getLevel(pct7d)}" style="width: ${Math.min(100, Math.max(0, pct7d))}%"></div>
          </div>
        </div>
      `
      : '<div class="quota-sub"><span>7D 周额度暂不可用</span></div>';

    const item = document.createElement('div');
    item.className = 'quota-item';
    item.innerHTML = `
      <div class="quota-row">
        <span class="quota-name">${escapeHtml(b.group)}</span>
      </div>
      ${row5h}
      ${row7d}
    `;
    listEl.appendChild(item);
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function populateSettingsForm(settings) {
  const form = $('settingsForm');
  for (const [k, v] of Object.entries(settings)) {
    const input = form.elements.namedItem(k);
    if (input) input.value = v;
  }
}

async function fetchStatus({ bypassCache = false } = {}) {
  try {
    const res = await fetch(buildApiUrl('/api/status', bypassCache ? { refresh: '1' } : {}));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.lastSnapshot = data;
    state.settings = data.settings;

    const dot = $('connDot');
    const badge = $('modeBadge');
    dot.className = 'dot';
    if (data.mode === 'live') {
      dot.classList.add('live');
      badge.textContent = '实时';
    } else {
      dot.classList.add('mock');
      badge.textContent = '预览';
    }

    const banner = $('warningBanner');
    if (data.warning) {
      banner.textContent = data.warning;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }

    renderContext(data.context, data.settings);
    renderQuotas(data.quota, data.settings);
    populateSettingsForm(data.settings);
    $('lastUpdated').textContent = `更新于 ${new Date().toLocaleTimeString()}`;

    scheduleNextPoll(data.settings.pollIntervalSeconds || 5);
  } catch (err) {
    $('connDot').className = 'dot err';
    $('modeBadge').textContent = '离线';
    const banner = $('warningBanner');
    banner.textContent = `连接 Sidecar 失败：${err.message}`;
    banner.classList.remove('hidden');
    scheduleNextPoll(5);
  }
}

function scheduleNextPoll(intervalSec) {
  if (state.pollTimer) clearTimeout(state.pollTimer);
  state.pollTimer = setTimeout(() => fetchStatus(), Math.max(3, intervalSec) * 1000);
}

// UI Event Listeners
$('refreshBtn').addEventListener('click', () => fetchStatus({ bypassCache: true }));

$('mockToggleBtn').addEventListener('click', () => {
  state.forceMock = !state.forceMock;
  $('mockToggleBtn').classList.toggle('active', state.forceMock);
  fetchStatus({ bypassCache: true });
});

$('settingsToggleBtn').addEventListener('click', () => {
  $('settingsPanel').classList.toggle('hidden');
});
$('closeSettingsBtn').addEventListener('click', () => {
  $('settingsPanel').classList.add('hidden');
});

$('resetCacheBtn').addEventListener('click', async () => {
  try {
    const res = await fetch(buildApiUrl('/api/cache/reset'), { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      state.lastTurnTimestampMs = data.resetAt;
      renderCacheTimer();
    }
  } catch {
    state.lastTurnTimestampMs = Date.now();
    renderCacheTimer();
  }
});

$('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const formData = new FormData(e.target);
  const payload = {};
  for (const [k, v] of formData.entries()) {
    payload[k] = Number(v);
  }
  const res = await fetch(buildApiUrl('/api/settings'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (res.ok) {
    $('settingsPanel').classList.add('hidden');
    fetchStatus({ bypassCache: true });
  }
});

// 1-second local countdown tick
setInterval(renderCacheTimer, 1000);
fetchStatus();
