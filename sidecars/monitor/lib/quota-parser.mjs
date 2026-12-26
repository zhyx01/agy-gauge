import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CLI_CACHE_TTL_MS = 30_000;
const CLI_TIMEOUT_MS = 15_000;

let cliCache = { ts: 0, data: null };
let cliInflight = null;

function clampPercent(val) {
  if (!Number.isFinite(val)) return null;
  return Math.max(0, Math.min(100, Number(val.toFixed(1))));
}

function classifyModelGroup(label = '') {
  const lower = String(label).toLowerCase();
  if (lower.includes('flash') || lower.includes('helium') || lower.includes('hydrogen')) {
    return 'Gemini Flash';
  }
  if (lower.includes('gemini') || lower.includes('pro') || lower.includes('neon') || lower.includes('carbon')) {
    return 'Gemini Pro';
  }
  if (lower.includes('claude') || lower.includes('opus') || lower.includes('sonnet')) {
    return 'Claude';
  }
  if (lower.includes('gpt') || lower.includes('o3') || lower.includes('codex')) {
    return 'GPT / Partner';
  }
  return label || 'Other Models';
}

function classifyBroadFamily(label = '') {
  const lower = String(label).toLowerCase();
  if (
    lower.includes('claude') ||
    lower.includes('opus') ||
    lower.includes('sonnet') ||
    lower.includes('gpt') ||
    lower.includes('o3') ||
    lower.includes('codex') ||
    lower.includes('3p') ||
    lower.includes('partner')
  ) {
    return 'third_party';
  }
  if (
    lower.includes('gemini') ||
    lower.includes('neon') ||
    lower.includes('carbon') ||
    lower.includes('helium') ||
    lower.includes('hydrogen') ||
    lower.includes('orchestrator') ||
    lower.includes('flash') ||
    lower.includes('pro')
  ) {
    return 'gemini';
  }
  return lower.trim() || 'other';
}

function parseWindowReset(resetTime) {
  if (!resetTime) return { resetTime: null, secondsUntilReset: null, windowHint: '5H' };
  const ts = typeof resetTime === 'number' ? resetTime : Date.parse(resetTime);
  if (!Number.isFinite(ts)) {
    return { resetTime: String(resetTime), secondsUntilReset: null, windowHint: '5H' };
  }
  const diffSec = Math.max(0, Math.round((ts - Date.now()) / 1000));
  const windowHint = diffSec > 6 * 3600 ? '7D' : '5H';
  return {
    resetTime: new Date(ts).toISOString(),
    secondsUntilReset: diffSec,
    windowHint,
  };
}

export function resolveAgyCliPath(customPath = null) {
  if (customPath && String(customPath).trim()) {
    return String(customPath).trim();
  }
  if (process.env.ANTIGRAVITY_CLI_PATH && process.env.ANTIGRAVITY_CLI_PATH.trim()) {
    return process.env.ANTIGRAVITY_CLI_PATH.trim();
  }
  const home = os.homedir();
  const candidates = [];
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'));
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'bin', 'agy.exe'));
    }
    candidates.push(path.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'));
  } else if (process.platform === 'darwin') {
    candidates.push(path.join(home, '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy');
  } else {
    candidates.push(path.join(home, '.local', 'bin', 'agy'), '/usr/local/bin/agy');
  }
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c)) return c;
    } catch {
      // ignore
    }
  }
  return 'agy';
}

function isFiveHourBucket(bucket) {
  const sig = `${bucket?.window || ''} ${bucket?.id || ''} ${bucket?.name || ''}`.toLowerCase();
  return sig.includes('5h') || sig.includes('five hour') || sig.includes('five-hour');
}

function isWeeklyBucket(bucket) {
  const sig = `${bucket?.window || ''} ${bucket?.id || ''} ${bucket?.name || ''}`.toLowerCase();
  return sig.includes('week') || sig.includes('7d');
}

function extractFractionPercent(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  if (typeof bucket.remaining_fraction === 'number') return clampPercent(bucket.remaining_fraction * 100);
  if (typeof bucket.remainingFraction === 'number') return clampPercent(bucket.remainingFraction * 100);
  if (typeof bucket.remainingPercent === 'number') return clampPercent(bucket.remainingPercent);
  if (typeof bucket.remaining_percent === 'number') return clampPercent(bucket.remaining_percent);
  return null;
}

/**
 * Normalize GetUserStatus RPC response into grouped 5H / 7D quota buckets.
 */
export function parseUserStatusQuota(raw, store) {
  const userStatus = raw?.userStatus || raw || {};
  const configs =
    userStatus?.cascadeModelConfigData?.clientModelConfigs ||
    userStatus?.clientModelConfigs ||
    [];

  const planName =
    userStatus?.userTier?.name ||
    userStatus?.planStatus?.planInfo?.planName ||
    userStatus?.planInfo?.planName ||
    'Google AI Plan';

  const aiCredits =
    userStatus?.planStatus?.availablePromptCredits ??
    userStatus?.availablePromptCredits ??
    null;

  const bucketMap = new Map();

  for (const cfg of configs) {
    const label = cfg?.label || cfg?.modelOrAlias?.model || cfg?.modelOrAlias?.alias || 'Unknown';
    const quota = cfg?.quotaInfo || {};
    const remainingFraction =
      typeof quota.remainingFraction === 'number'
        ? quota.remainingFraction
        : typeof quota.remaining_fraction === 'number'
          ? quota.remaining_fraction
          : null;

    if (remainingFraction === null) continue;

    const remainingPercent = clampPercent(remainingFraction * 100);
    const resetRaw = quota.resetTime || quota.reset_time || null;
    const { resetTime, secondsUntilReset, windowHint } = parseWindowReset(resetRaw);

    // Optional explicit 5H / 7D fields if exposed by newer LS versions
    const fiveHourPct =
      typeof quota.fiveHourRemainingFraction === 'number'
        ? clampPercent(quota.fiveHourRemainingFraction * 100)
        : windowHint === '5H'
          ? remainingPercent
          : null;
    const weeklyPct =
      typeof quota.weeklyRemainingFraction === 'number'
        ? clampPercent(quota.weeklyRemainingFraction * 100)
        : windowHint === '7D'
          ? remainingPercent
          : null;

    const groupName = classifyModelGroup(label);
    const bucketKey = `${groupName}|${resetTime || 'none'}`;

    if (!bucketMap.has(bucketKey)) {
      bucketMap.set(bucketKey, {
        id: bucketKey,
        group: groupName,
        family: classifyBroadFamily(label),
        models: [],
        remainingPercent,
        fiveHourPercent: fiveHourPct,
        fiveHourResetTime: windowHint === '5H' ? resetTime : null,
        fiveHourSecondsUntilReset: windowHint === '5H' ? secondsUntilReset : null,
        weeklyPercent: weeklyPct,
        weeklyResetTime: windowHint === '7D' ? resetTime : null,
        weeklySecondsUntilReset: windowHint === '7D' ? secondsUntilReset : null,
        windowType: fiveHourPct !== null && weeklyPct !== null ? '5H+7D' : windowHint,
        resetTime,
        secondsUntilReset,
      });
    }
    const entry = bucketMap.get(bucketKey);
    if (!entry.models.includes(label)) {
      entry.models.push(label);
    }
    if (remainingPercent !== null && (entry.remainingPercent === null || remainingPercent < entry.remainingPercent)) {
      entry.remainingPercent = remainingPercent;
    }
    if (fiveHourPct !== null && (entry.fiveHourPercent === null || fiveHourPct < entry.fiveHourPercent)) {
      entry.fiveHourPercent = fiveHourPct;
    }
    if (weeklyPct !== null && (entry.weeklyPercent === null || weeklyPct < entry.weeklyPercent)) {
      entry.weeklyPercent = weeklyPct;
    }
  }

  const buckets = Array.from(bucketMap.values()).map((b) => {
    const est = store ? store.estimateDepletion(b.id, b.remainingPercent) : { burnRatePerHour: null, estimatedHoursLeft: null };
    return {
      ...b,
      burnRatePerHour: est.burnRatePerHour,
      estimatedHoursLeft: est.estimatedHoursLeft,
    };
  });

  if (store && buckets.length > 0) {
    store.recordQuotaSample(buckets);
  }

  return {
    source: 'ls-rpc',
    planName,
    aiCredits,
    buckets,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Parse `agy usage --json` stdout into normalized 5H + 7D grouped buckets.
 * Supports official `command.data.groups[].buckets[]` as well as legacy flat shapes.
 */
export function parseCliUsageOutput(parsed, store = null) {
  if (!parsed || typeof parsed !== 'object') return null;

  const commandGroups = parsed?.command?.data?.groups;
  if (Array.isArray(commandGroups) && commandGroups.length > 0) {
    const buckets = commandGroups.map((grp, idx) => {
      const groupName = String(grp?.name || `Model Group ${idx + 1}`).trim();
      const rawBuckets = Array.isArray(grp?.buckets) ? grp.buckets : [];
      let fiveH = null;
      let fiveHReset = { resetTime: null, secondsUntilReset: null };
      let sevenD = null;
      let sevenDReset = { resetTime: null, secondsUntilReset: null };

      for (const b of rawBuckets) {
        const pct = extractFractionPercent(b);
        const reset = parseWindowReset(b?.reset_time || b?.resetTime || null);
        if (isFiveHourBucket(b)) {
          fiveH = pct;
          fiveHReset = reset;
        } else if (isWeeklyBucket(b)) {
          sevenD = pct;
          sevenDReset = reset;
        }
      }

      const primary = fiveH ?? sevenD ?? 0;
      const id = `cli:${groupName.toLowerCase().replace(/[^a-z0-9]+/g, '-') || idx}`;
      const desc = String(grp?.description || '');
      const modelsMatch = desc.match(/Models within this group:\s*(.+)$/i);
      const models = modelsMatch
        ? modelsMatch[1].split(',').map((s) => s.trim()).filter(Boolean)
        : [groupName];
      const est = store ? store.estimateDepletion(id, primary) : { burnRatePerHour: null, estimatedHoursLeft: null };

      return {
        id,
        group: groupName,
        family: classifyBroadFamily(`${groupName} ${models.join(' ')}`),
        models,
        remainingPercent: primary,
        fiveHourPercent: fiveH,
        fiveHourResetTime: fiveHReset.resetTime,
        fiveHourSecondsUntilReset: fiveHReset.secondsUntilReset,
        weeklyPercent: sevenD,
        weeklyResetTime: sevenDReset.resetTime,
        weeklySecondsUntilReset: sevenDReset.secondsUntilReset,
        windowType: fiveH !== null && sevenD !== null ? '5H+7D' : sevenD !== null ? '7D' : '5H',
        resetTime: fiveHReset.resetTime || sevenDReset.resetTime,
        secondsUntilReset: fiveHReset.secondsUntilReset ?? sevenDReset.secondsUntilReset,
        burnRatePerHour: est.burnRatePerHour,
        estimatedHoursLeft: est.estimatedHoursLeft,
      };
    });

    if (store && buckets.length > 0) {
      store.recordQuotaSample(buckets);
    }

    return {
      source: 'agy-cli',
      planName: parsed?.planName || parsed?.plan || 'Google AI Plan',
      aiCredits: parsed?.aiCredits ?? parsed?.credits ?? null,
      buckets,
      updatedAt: new Date().toISOString(),
    };
  }

  // Legacy flat structure fallback
  const rawGroups = parsed?.modelQuotas || parsed?.quotas || parsed?.buckets || [];
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
    return null;
  }

  const buckets = rawGroups.map((q, idx) => {
    const fiveH =
      typeof q.fiveHourRemainingPercent === 'number'
        ? clampPercent(q.fiveHourRemainingPercent)
        : typeof q.remainingFraction === 'number'
          ? clampPercent(q.remainingFraction * 100)
          : null;
    const sevenD =
      typeof q.weeklyRemainingPercent === 'number'
        ? clampPercent(q.weeklyRemainingPercent)
        : typeof q.weeklyRemainingFraction === 'number'
          ? clampPercent(q.weeklyRemainingFraction * 100)
          : null;
    const primary = fiveH ?? sevenD ?? 0;
    const fiveHReset = parseWindowReset(q.fiveHourResetTime || q.resetTime || null);
    const sevenDReset = parseWindowReset(q.weeklyResetTime || null);
    const groupName = q.group || q.name || `Model Group ${idx + 1}`;
    const id = `cli:${groupName}`;
    const est = store ? store.estimateDepletion(id, primary) : { burnRatePerHour: null, estimatedHoursLeft: null };
    return {
      id,
      group: groupName,
      family: classifyBroadFamily(groupName),
      models: Array.isArray(q.models) ? q.models : [groupName],
      remainingPercent: primary,
      fiveHourPercent: fiveH,
      fiveHourResetTime: fiveHReset.resetTime,
      fiveHourSecondsUntilReset: fiveHReset.secondsUntilReset,
      weeklyPercent: sevenD,
      weeklyResetTime: sevenDReset.resetTime,
      weeklySecondsUntilReset: sevenDReset.secondsUntilReset,
      windowType: sevenD !== null && fiveH !== null ? '5H+7D' : fiveHReset.windowHint,
      resetTime: fiveHReset.resetTime || sevenDReset.resetTime,
      secondsUntilReset: fiveHReset.secondsUntilReset ?? sevenDReset.secondsUntilReset,
      burnRatePerHour: est.burnRatePerHour,
      estimatedHoursLeft: est.estimatedHoursLeft,
    };
  });

  if (store && buckets.length > 0) {
    store.recordQuotaSample(buckets);
  }

  return {
    source: 'agy-cli',
    planName: parsed?.planName || parsed?.plan || 'Google AI Plan',
    aiCredits: parsed?.aiCredits ?? parsed?.credits ?? null,
    buckets,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Merge fast real-time LS RPC (5H) with cached `agy usage --json` (5H + 7D).
 */
export function mergeQuotaSources(rpcQuota, cliQuota) {
  const hasCli = Boolean(cliQuota && Array.isArray(cliQuota.buckets) && cliQuota.buckets.length > 0);
  const hasRpc = Boolean(rpcQuota && Array.isArray(rpcQuota.buckets) && rpcQuota.buckets.length > 0);

  if (!hasCli) return rpcQuota || null;
  if (!hasRpc) return cliQuota;

  // Build freshest 5H map by broad model family from LS RPC
  const rpcByFamily = new Map();
  for (const rb of rpcQuota.buckets) {
    const fam = rb.family || classifyBroadFamily(`${rb.group} ${(rb.models || []).join(' ')}`);
    const fiveH = rb.fiveHourPercent ?? (rb.windowType === '5H' ? rb.remainingPercent : null);
    if (fiveH === null || fiveH === undefined) continue;
    const prev = rpcByFamily.get(fam);
    if (!prev || fiveH < prev.fiveHourPercent) {
      rpcByFamily.set(fam, {
        fiveHourPercent: fiveH,
        fiveHourResetTime: rb.fiveHourResetTime || rb.resetTime || null,
        fiveHourSecondsUntilReset: rb.fiveHourSecondsUntilReset ?? rb.secondsUntilReset ?? null,
      });
    }
  }

  const mergedBuckets = cliQuota.buckets.map((cb) => {
    const fam = cb.family || classifyBroadFamily(`${cb.group} ${(cb.models || []).join(' ')}`);
    const liveFiveH = rpcByFamily.get(fam);
    const fiveHourPercent = liveFiveH ? liveFiveH.fiveHourPercent : cb.fiveHourPercent;
    const fiveHourResetTime =
      liveFiveH && liveFiveH.fiveHourResetTime ? liveFiveH.fiveHourResetTime : cb.fiveHourResetTime;
    const fiveHourSecondsUntilReset =
      liveFiveH && liveFiveH.fiveHourSecondsUntilReset !== null
        ? liveFiveH.fiveHourSecondsUntilReset
        : cb.fiveHourSecondsUntilReset;

    // Recompute live countdown seconds for 7D from ISO resetTime so cached values stay accurate
    let weeklySecondsUntilReset = cb.weeklySecondsUntilReset;
    if (cb.weeklyResetTime) {
      const ts = Date.parse(cb.weeklyResetTime);
      if (Number.isFinite(ts)) {
        weeklySecondsUntilReset = Math.max(0, Math.round((ts - Date.now()) / 1000));
      }
    }

    return {
      ...cb,
      remainingPercent: fiveHourPercent ?? cb.weeklyPercent ?? cb.remainingPercent,
      fiveHourPercent,
      fiveHourResetTime,
      fiveHourSecondsUntilReset,
      weeklySecondsUntilReset,
      resetTime: fiveHourResetTime || cb.weeklyResetTime,
      secondsUntilReset: fiveHourSecondsUntilReset ?? weeklySecondsUntilReset,
    };
  });

  return {
    source: 'ls-rpc+agy-cli',
    planName: rpcQuota.planName && rpcQuota.planName !== 'Google AI Plan' ? rpcQuota.planName : cliQuota.planName,
    aiCredits: rpcQuota.aiCredits ?? cliQuota.aiCredits ?? null,
    buckets: mergedBuckets,
    updatedAt: new Date().toISOString(),
  };
}

export function getCachedCliUsage() {
  if (!cliCache.data) return null;
  return cliCache.data;
}

export function invalidateCliUsageCache() {
  cliCache = { ts: 0, data: null };
}

/**
 * Fetch 5H + 7D quota via `agy usage --json` (cached 60s, deduplicated, 15s timeout).
 */
export async function fetchCliUsageFallback(store, { bypassCache = false, cliBin = null } = {}) {
  const now = Date.now();
  if (!bypassCache && cliCache.data && now - cliCache.ts < CLI_CACHE_TTL_MS) {
    return cliCache.data;
  }
  if (cliInflight) return cliInflight;

  const bin = resolveAgyCliPath(cliBin);
  cliInflight = (async () => {
    try {
      const { stdout } = await execFileAsync(bin, ['usage', '--json'], {
        timeout: CLI_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      });
      const parsed = JSON.parse(String(stdout || '{}'));
      const result = parseCliUsageOutput(parsed, store);
      if (result && result.buckets.length > 0) {
        cliCache = { ts: Date.now(), data: result };
        return result;
      }
      return null;
    } catch {
      return null;
    } finally {
      cliInflight = null;
    }
  })();

  return cliInflight;
}

/**
 * Non-blocking Stale-While-Revalidate trigger for `agy usage --json`.
 */
export function triggerCliUsageRefresh(store, { bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache && cliCache.data && now - cliCache.ts < CLI_CACHE_TTL_MS) {
    return null;
  }
  const p = fetchCliUsageFallback(store, { bypassCache });
  p.catch(() => {});
  return p;
}

export function buildMockQuotaData() {
  const now = Date.now();
  return {
    source: 'mock',
    planName: 'Google AI Pro (Preview)',
    aiCredits: 1000,
    buckets: [
      {
        id: 'mock:gemini-models',
        group: 'Gemini Models',
        family: 'gemini',
        models: ['Gemini Pro', 'Gemini Flash'],
        remainingPercent: 64.5,
        fiveHourPercent: 64.5,
        fiveHourResetTime: new Date(now + 2 * 3600 * 1000 + 18 * 60 * 1000).toISOString(),
        fiveHourSecondsUntilReset: 2 * 3600 + 18 * 60,
        weeklyPercent: 78.0,
        weeklyResetTime: new Date(now + 2 * 86400 * 1000 + 6 * 3600 * 1000).toISOString(),
        weeklySecondsUntilReset: 2 * 86400 + 6 * 3600,
        windowType: '5H+7D',
        resetTime: new Date(now + 2 * 3600 * 1000 + 18 * 60 * 1000).toISOString(),
        secondsUntilReset: 2 * 3600 + 18 * 60,
        burnRatePerHour: 14.2,
        estimatedHoursLeft: 4.5,
      },
      {
        id: 'mock:claude-gpt',
        group: 'Claude and GPT models',
        family: 'third_party',
        models: ['Claude Sonnet', 'Claude Opus'],
        remainingPercent: 24.0,
        fiveHourPercent: 24.0,
        fiveHourResetTime: new Date(now + 54 * 60 * 1000).toISOString(),
        fiveHourSecondsUntilReset: 54 * 60,
        weeklyPercent: 52.0,
        weeklyResetTime: new Date(now + 3 * 86400 * 1000 + 14 * 3600 * 1000).toISOString(),
        weeklySecondsUntilReset: 3 * 86400 + 14 * 3600,
        windowType: '5H+7D',
        resetTime: new Date(now + 54 * 60 * 1000).toISOString(),
        secondsUntilReset: 54 * 60,
        burnRatePerHour: 22.5,
        estimatedHoursLeft: 1.1,
      },
    ],
    updatedAt: new Date().toISOString(),
  };
}
