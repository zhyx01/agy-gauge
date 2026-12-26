import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AccountManager, buildMockAccounts } from './lib/account-manager.mjs';
import { CdpInjector } from './lib/cdp-injector.mjs';
import {
  buildMockContextData,
  extractTrajectoryLastModifiedMs,
  parseContextAndCache,
  resolveActiveConversationId,
} from './lib/context-parser.mjs';
import { getLsConfig, LsRpcClient, watchLanguageServerLifecycle } from './lib/ls-rpc.mjs';
import {
  buildMockQuotaData,
  fetchCliUsageFallback,
  getCachedCliUsage,
  invalidateCliUsageCache,
  mergeQuotaSources,
  parseUserStatusQuota,
  triggerCliUsageRefresh,
} from './lib/quota-parser.mjs';
import { LocalStore } from './lib/store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, 'ui');

const PORT = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || 18765);
const UI_TOKEN = (process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '').trim();
const BOOT_TS = Date.now();
const BOOT_VERSION = `0.2.0-${BOOT_TS}`;

const store = new LocalStore();
const accountManager = new AccountManager({ dataDir: store.dataDir });
const rpc = new LsRpcClient();

let manualCacheResetTs = null;
let mockTurnTs = Date.now() - 42_000;
let mockActiveAccountId = 'mock_acc_1';
let lastDetectedUserEmail = '';
let lastDetectedPlanName = '';
let lastQuotaSummary = null;
let lastForceModelsRefreshTs = 0;
let lastCliForceRefreshTs = 0;
const observedTurnsByConversation = new Map();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Antigravity-UI-Token, X-Sidecar-Token',
};

function isAuthorized(req, urlObj) {
  if (!UI_TOKEN) return true;
  const queryToken = urlObj.searchParams.get('token') || urlObj.searchParams.get('ui_token');
  const headerToken = req.headers['x-antigravity-ui-token'] || req.headers['x-sidecar-token'];
  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  return queryToken === UI_TOKEN || headerToken === UI_TOKEN || bearerToken === UI_TOKEN;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function serveStaticAsset(res, relPath) {
  const safePath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.join(UI_DIR, safePath);
  if (!fullPath.startsWith(UI_DIR) || !fs.existsSync(fullPath)) {
    res.writeHead(404, { ...CORS_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(fullPath);
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  let content = fs.readFileSync(fullPath);

  if (ext === '.html' && UI_TOKEN) {
    const tokenParam = `token=${encodeURIComponent(UI_TOKEN)}&v=${BOOT_TS}`;
    const html = content
      .toString('utf8')
      .replace(
        /(href|src)="(\.?\/?(?:styles\.css|app\.js|composer-overlay\.js|settings-modal\.js))"/g,
        `$1="$2?${tokenParam}"`,
      );
    content = Buffer.from(html, 'utf8');
  }

  res.writeHead(200, {
    ...CORS_HEADERS,
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  res.end(content);
}

function extractQuotaSummary(quota) {
  const first = quota?.buckets?.[0];
  if (!first) return null;
  return {
    fiveHourPercent: Math.round(first.fiveHourPercent ?? first.remainingPercent ?? 0),
    weeklyPercent:
      first.weeklyPercent !== null && first.weeklyPercent !== undefined
        ? Math.round(first.weeklyPercent)
        : null,
  };
}

function extractEmailFromUserStatus(userStatus) {
  if (!userStatus || typeof userStatus !== 'object') return '';
  const us = userStatus.userStatus || userStatus;
  const candidates = [
    us?.email,
    us?.userEmail,
    us?.userInfo?.email,
    us?.account?.email,
    us?.planStatus?.email,
    us?.profile?.email,
    userStatus?.email,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.includes('@')) return c.trim();
  }
  return '';
}

async function buildStatusSnapshot({ conversationId = '', forceMock = false, bypassCache = false, cdpStatus = null }) {
  const settings = store.getSettings();
  const lsCfg = getLsConfig();

  if (forceMock || !lsCfg.available) {
    const quota = buildMockQuotaData();
    if (mockActiveAccountId === 'mock_acc_2') {
      quota.buckets[0].remainingPercent = 98.0;
      quota.buckets[0].fiveHourPercent = 98.0;
      quota.buckets[0].weeklyPercent = 95.0;
      quota.buckets[1].remainingPercent = 94.0;
      quota.buckets[1].fiveHourPercent = 94.0;
    }
    const context = buildMockContextData(settings, manualCacheResetTs || mockTurnTs);
    return {
      mode: forceMock ? 'mock' : 'standalone-preview',
      lsConnected: lsCfg.available,
      cdp: cdpStatus,
      settings,
      quota,
      context,
      accounts: buildMockAccounts(mockActiveAccountId),
      warning: lsCfg.available ? null : '未检测到 ANTIGRAVITY_LS_ADDRESS，当前以预览数据运行',
    };
  }

  let quota = null;
  let context = null;
  let newTurnDetected = false;
  const errors = [];

  // 1. Resolve active conversation & parse real GeneratorMetadata (tokens + cache hit + turn count) first
  try {
    let activeId = conversationId;
    let isNew = conversationId === '_new';
    let trajRes = null;
    try {
      trajRes = await rpc.call('GetAllCascadeTrajectories', {}, { bypassCache });
    } catch {
      trajRes = null;
    }
    if (!activeId && trajRes) {
      const resolved = resolveActiveConversationId(conversationId, trajRes);
      activeId = resolved.conversationId;
      isNew = resolved.isNewConversation;
    }

    if (isNew || !activeId) {
      context = {
        source: 'ls-rpc',
        conversationId: '',
        stepCount: 0,
        turnCount: 0,
        model: '新对话',
        contextLimit: settings.modelContextWindowDefault,
        currentTokens: 0,
        fillPercent: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        totalCacheReadTokens: 0,
        totalInputTokens: 0,
        cacheHitRate: null,
        latestCacheHitRate: null,
        cumulativeCacheHitRate: null,
        alertLevel: 'healthy',
        alertReason: '等待首轮对话',
        promptCache: {
          ttlSeconds: settings.cacheTtlSeconds,
          lastTurnTimestampMs: manualCacheResetTs,
          remainingSeconds: manualCacheResetTs
            ? Math.max(0, settings.cacheTtlSeconds - Math.floor((Date.now() - manualCacheResetTs) / 1000))
            : 0,
          status: manualCacheResetTs ? 'warm' : 'cold',
        },
        updatedAt: new Date().toISOString(),
      };
    } else {
      const [gmResult, stepsResult] = await Promise.allSettled([
        rpc.call(
          'GetCascadeTrajectoryGeneratorMetadata',
          { cascadeId: activeId, generatorMetadataOffset: 0, includeMessages: false },
          { bypassCache },
        ),
        rpc.call('GetCascadeTrajectorySteps', { cascadeId: activeId }, { bypassCache }),
      ]);
      const generatorMetadataRes = gmResult.status === 'fulfilled' ? gmResult.value : null;
      const stepsRes = stepsResult.status === 'fulfilled' ? stepsResult.value : null;
      if (!generatorMetadataRes && !stepsRes) {
        const reason =
          gmResult.status === 'rejected'
            ? gmResult.reason?.message
            : stepsResult.status === 'rejected'
              ? stepsResult.reason?.message
              : 'unavailable';
        throw new Error(reason || 'Trajectory data unavailable');
      }

      const fallbackLastTurnTsMs = extractTrajectoryLastModifiedMs(activeId, trajRes);
      context = parseContextAndCache(stepsRes, settings, activeId, {
        generatorMetadataRes,
        fallbackLastTurnTsMs,
      });

      const prevTurns = observedTurnsByConversation.get(activeId);
      if (prevTurns !== undefined && context.turnCount > prevTurns) {
        newTurnDetected = true;
      }
      observedTurnsByConversation.set(activeId, context.turnCount);
      if (observedTurnsByConversation.size > 64) {
        const oldestKey = observedTurnsByConversation.keys().next().value;
        if (oldestKey) observedTurnsByConversation.delete(oldestKey);
      }

      if (
        manualCacheResetTs &&
        (!context.promptCache.lastTurnTimestampMs ||
          manualCacheResetTs > context.promptCache.lastTurnTimestampMs)
      ) {
        const elapsed = Math.max(0, Math.floor((Date.now() - manualCacheResetTs) / 1000));
        const rem = Math.max(0, settings.cacheTtlSeconds - elapsed);
        context.promptCache = {
          ttlSeconds: settings.cacheTtlSeconds,
          lastTurnTimestampMs: manualCacheResetTs,
          remainingSeconds: rem,
          status: rem > 90 ? 'warm' : rem > 0 ? 'expiring' : 'cold',
        };
      }
    }
  } catch (err) {
    errors.push(`Context RPC: ${err.message}`);
    context = {
      source: 'error',
      conversationId,
      stepCount: 0,
      turnCount: 0,
      model: 'Unavailable',
      contextLimit: settings.modelContextWindowDefault,
      currentTokens: 0,
      fillPercent: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      totalCacheReadTokens: 0,
      totalInputTokens: 0,
      cacheHitRate: null,
      latestCacheHitRate: null,
      cumulativeCacheHitRate: null,
      alertLevel: 'healthy',
      alertReason: '暂未读取到会话上下文',
      promptCache: {
        ttlSeconds: settings.cacheTtlSeconds,
        lastTurnTimestampMs: manualCacheResetTs,
        remainingSeconds: 0,
        status: 'cold',
      },
      updatedAt: new Date().toISOString(),
    };
  }

  // 2. Fetch real-time 5H + 7D quota; force-refresh LS quota on new turn, manual refresh, or every 25s
  try {
    const nowMs = Date.now();
    const shouldForceLsRefresh =
      bypassCache ||
      (newTurnDetected && nowMs - lastForceModelsRefreshTs >= 8_000) ||
      nowMs - lastForceModelsRefreshTs >= 25_000;

    if (shouldForceLsRefresh) {
      lastForceModelsRefreshTs = nowMs;
      await rpc.call('GetAvailableModels', { forceRefresh: true }, { bypassCache: true }).catch(() => null);
      rpc.invalidate('GetUserStatus');
    }

    const userStatus = await rpc.call('GetUserStatus', {}, { bypassCache: bypassCache || shouldForceLsRefresh });
    const rpcEmail = extractEmailFromUserStatus(userStatus);
    if (rpcEmail) {
      lastDetectedUserEmail = rpcEmail;
      accountManager.syncActiveFromLiveEmail(rpcEmail);
    }
    const rpcQuota = parseUserStatusQuota(userStatus, store);
    lastDetectedPlanName = rpcQuota.planName || lastDetectedPlanName;

    let cliQuota = getCachedCliUsage();
    const shouldForceCli =
      bypassCache || (newTurnDetected && nowMs - lastCliForceRefreshTs >= 15_000);

    if (bypassCache) {
      lastCliForceRefreshTs = nowMs;
      const freshCli = await Promise.race([
        fetchCliUsageFallback(store, { bypassCache: true }),
        new Promise((resolve) => setTimeout(() => resolve(cliQuota), 9_000)),
      ]);
      if (freshCli) cliQuota = freshCli;
    } else if (shouldForceCli) {
      lastCliForceRefreshTs = nowMs;
      triggerCliUsageRefresh(store, { bypassCache: true });
    } else {
      triggerCliUsageRefresh(store);
    }

    if (cliQuota && cliQuota.buckets.length) {
      quota = mergeQuotaSources(rpcQuota, cliQuota);
    } else if (!rpcQuota.buckets.length) {
      const awaitedCli = await fetchCliUsageFallback(store);
      quota = awaitedCli && awaitedCli.buckets.length ? awaitedCli : rpcQuota;
    } else {
      quota = rpcQuota;
    }

    lastQuotaSummary = extractQuotaSummary(quota);
    accountManager.syncActiveQuotaSnapshot(
      lastDetectedUserEmail,
      lastQuotaSummary,
      lastDetectedPlanName,
    );
  } catch (err) {
    errors.push(`Quota RPC: ${err.message}`);
    const cliQuota = getCachedCliUsage() || (await fetchCliUsageFallback(store));
    quota = cliQuota || {
      source: 'error',
      planName: 'Unknown',
      aiCredits: null,
      buckets: [],
      updatedAt: new Date().toISOString(),
    };
    lastQuotaSummary = extractQuotaSummary(quota);
  }

  const currentSession = await accountManager.inspectCurrentSession({
    detectedEmail: lastDetectedUserEmail,
    detectedPlan: lastDetectedPlanName,
    quotaSummary: lastQuotaSummary,
    bypassCache,
  });

  return {
    mode: 'live',
    lsConnected: true,
    cdp: cdpStatus,
    settings,
    quota,
    context,
    accounts: accountManager.listPublicAccounts(currentSession),
    warning: errors.length ? errors.join(' | ') : null,
  };
}

export function createServer({ cdpInjector = null, customAccountManager = null } = {}) {
  const mgr = customAccountManager || accountManager;

  return http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS);
        res.end();
        return;
      }

      const urlObj = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
      const pathname = urlObj.pathname;

      if (pathname === '/health') {
        return sendJson(res, 200, {
          ok: true,
          uptimeSec: Math.floor(process.uptime()),
          cdp: cdpInjector ? cdpInjector.lastStatus : null,
        });
      }

      if (!isAuthorized(req, urlObj)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }

      if (req.method === 'GET' && pathname === '/') {
        return serveStaticAsset(res, 'index.html');
      }
      if (req.method === 'GET' && pathname === '/preview') {
        return serveStaticAsset(res, 'preview.html');
      }
      if (
        req.method === 'GET' &&
        (pathname === '/styles.css' ||
          pathname === '/app.js' ||
          pathname === '/composer-overlay.js' ||
          pathname === '/settings-modal.js')
      ) {
        return serveStaticAsset(res, pathname.slice(1));
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const conversationId = urlObj.searchParams.get('conversationId') || '';
        const forceMock = urlObj.searchParams.get('mock') === '1';
        const bypassCache = urlObj.searchParams.get('refresh') === '1';
        const snapshot = await buildStatusSnapshot({
          conversationId,
          forceMock,
          bypassCache,
          cdpStatus: cdpInjector ? cdpInjector.lastStatus : null,
        });
        return sendJson(res, 200, snapshot);
      }

      if (req.method === 'GET' && pathname === '/api/settings') {
        return sendJson(res, 200, { settings: store.getSettings() });
      }

      if (req.method === 'POST' && pathname === '/api/settings') {
        const body = await readJsonBody(req);
        const updated = store.updateSettings(body);
        return sendJson(res, 200, { settings: updated });
      }

      if (req.method === 'POST' && pathname === '/api/cache/reset') {
        manualCacheResetTs = Date.now();
        mockTurnTs = manualCacheResetTs;
        return sendJson(res, 200, { ok: true, resetAt: manualCacheResetTs });
      }

      if (req.method === 'GET' && pathname === '/api/accounts') {
        const forceMock = urlObj.searchParams.get('mock') === '1' || !getLsConfig().available;
        if (forceMock && !customAccountManager) {
          return sendJson(res, 200, buildMockAccounts(mockActiveAccountId));
        }
        const currentSession = await mgr.inspectCurrentSession({
          detectedEmail: lastDetectedUserEmail,
          detectedPlan: lastDetectedPlanName,
          quotaSummary: lastQuotaSummary,
        });
        return sendJson(res, 200, mgr.listPublicAccounts(currentSession));
      }

      if (req.method === 'POST' && pathname === '/api/accounts/capture') {
        const body = await readJsonBody(req);
        const forceMock = urlObj.searchParams.get('mock') === '1' || !getLsConfig().available;
        if (forceMock && !customAccountManager) {
          return sendJson(res, 200, {
            ok: true,
            message: '预览模式：已模拟捕获当前账号',
            ...buildMockAccounts(mockActiveAccountId),
          });
        }
        const list = await mgr.captureActive({
          label: body.label || '',
          email: body.email || lastDetectedUserEmail || '',
          planName: body.planName || lastDetectedPlanName || '',
          quotaSummary: lastQuotaSummary,
        });
        return sendJson(res, 200, { ok: true, message: '已捕获当前账号凭据', ...list });
      }

      if (req.method === 'POST' && pathname === '/api/accounts/switch') {
        const body = await readJsonBody(req);
        const forceMock = urlObj.searchParams.get('mock') === '1' || !getLsConfig().available;
        if (forceMock && !customAccountManager) {
          mockActiveAccountId = body.id || 'mock_acc_1';
          return sendJson(res, 200, {
            ok: true,
            message: '预览模式：已切换账号',
            ...buildMockAccounts(mockActiveAccountId),
          });
        }
        const result = await mgr.switchTo(body.id, {
          restartDesktop: Boolean(body.restartDesktop),
        });
        rpc.invalidate();
        invalidateCliUsageCache();
        return sendJson(res, 200, {
          ok: true,
          message: result.restartInfo?.restarted
            ? `已切换至 ${result.switchedTo.label}，正在重启 Antigravity 生效`
            : `已切换至 ${result.switchedTo.label}（请手动重启 Antigravity 后生效）`,
          ...result,
        });
      }

      if (req.method === 'POST' && pathname === '/api/accounts/delete') {
        const body = await readJsonBody(req);
        const list = mgr.deleteAccount(body.id);
        return sendJson(res, 200, { ok: true, ...list });
      }

      return sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      return sendJson(res, 500, { error: err.message || 'Internal Server Error' });
    }
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const cdpInjector = new CdpInjector({
    apiBaseUrl: `http://127.0.0.1:${PORT}`,
    uiToken: UI_TOKEN,
    bootVersion: BOOT_VERSION,
  });

  const server = createServer({ cdpInjector });
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[agy-gauge] Sidecar listening on http://127.0.0.1:${PORT}`);
    console.log(`[agy-gauge] Composer preview: http://127.0.0.1:${PORT}/preview`);
    cdpInjector.start();
    if (getLsConfig().available) {
      triggerCliUsageRefresh(store);
    }
  });

  watchLanguageServerLifecycle({
    onExit: () => {
      console.log('[agy-gauge] Antigravity Language Server stopped; exiting cleanly.');
      cdpInjector.stop();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1_000).unref();
    },
  });
}
