import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

let DatabaseSync = null;
try {
  const builtin = process.getBuiltinModule?.('node:sqlite');
  if (builtin?.DatabaseSync) {
    DatabaseSync = builtin.DatabaseSync;
  } else {
    const req = createRequire(import.meta.url);
    DatabaseSync = req('node:sqlite')?.DatabaseSync || null;
  }
} catch {
  DatabaseSync = null;
}

const DASHBOARD_CACHE_TTL_MS = 15_000;
const ARCHIVE_MAX_EVENTS = 25_000;
const ARCHIVE_RETENTION_MS = 365 * 86_400_000;

// --- Minimal Zero-Dependency Protobuf Wire Reader ---

export function decodeProtobufFields(bytes) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const result = new Map();
  let offset = 0;

  const readVarint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < data.length; shift += 7n) {
      const byte = data[offset++];
      value |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return value;
    }
    throw new Error('Invalid protobuf varint');
  };

  while (offset < data.length) {
    const key = Number(readVarint());
    const fieldNumber = key >>> 3;
    const wireType = key & 7;
    if (!fieldNumber) throw new Error('Invalid protobuf field number');

    let value;
    if (wireType === 0) {
      value = Number(BigInt.asIntN(64, readVarint()));
    } else if (wireType === 1) {
      if (offset + 8 > data.length) throw new Error('Truncated 64-bit protobuf field');
      value = data.subarray(offset, offset + 8);
      offset += 8;
    } else if (wireType === 2) {
      const len = Number(readVarint());
      if (len < 0 || offset + len > data.length) throw new Error('Truncated length-delimited protobuf field');
      value = data.subarray(offset, offset + len);
      offset += len;
    } else if (wireType === 5) {
      if (offset + 4 > data.length) throw new Error('Truncated 32-bit protobuf field');
      value = data.subarray(offset, offset + 4);
      offset += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }

    if (!result.has(fieldNumber)) result.set(fieldNumber, []);
    result.get(fieldNumber).push(value);
  }
  return result;
}

function pbFirst(map, fieldNum, fallback = null) {
  return map.get(fieldNum)?.[0] ?? fallback;
}

function pbNested(map, fieldNum) {
  const raw = pbFirst(map, fieldNum);
  if (!raw || typeof raw === 'number') return new Map();
  try {
    return decodeProtobufFields(raw);
  } catch {
    return new Map();
  }
}

function pbString(map, fieldNum) {
  const raw = pbFirst(map, fieldNum);
  if (!raw || typeof raw === 'number') return '';
  return Buffer.from(raw).toString('utf8');
}

function pbTimestampMs(raw) {
  if (!raw || typeof raw === 'number') return null;
  try {
    const map = decodeProtobufFields(raw);
    const sec = pbFirst(map, 1, 0);
    const nanos = pbFirst(map, 2, 0);
    if (!Number.isFinite(sec) || sec <= 0) return null;
    return sec * 1000 + Math.floor((Number.isFinite(nanos) ? nanos : 0) / 1e6);
  } catch {
    return null;
  }
}

export function decodeGenerationMetadata(bytes) {
  const gen = decodeProtobufFields(bytes);
  const chat = pbNested(gen, 1); // CortexStepGeneratorMetadata.chat_model
  const usage = pbNested(chat, 4); // ChatModelMetadata.usage

  const stepIndices = [];
  for (const raw of gen.get(2) || []) {
    if (typeof raw === 'number') {
      stepIndices.push(raw);
    } else if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
      let idx = 0;
      let shift = 0;
      for (const byte of raw) {
        idx |= (byte & 0x7f) << shift;
        if (byte & 0x80) {
          shift += 7;
        } else {
          stepIndices.push(idx);
          idx = 0;
          shift = 0;
        }
      }
    }
  }

  let requestId = '';
  for (const entryBytes of chat.get(20) || []) {
    if (typeof entryBytes === 'number') continue;
    try {
      const entry = decodeProtobufFields(entryBytes);
      if (pbString(entry, 1) === 'request_id') {
        requestId = pbString(entry, 2);
        break;
      }
    } catch {
      // ignore malformed map entry
    }
  }

  const toPosInt = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
  const inputTokens = toPosInt(pbFirst(usage, 2, 0));
  const outputTokens = toPosInt(pbFirst(usage, 3, 0));
  const cacheReadTokens = toPosInt(pbFirst(usage, 5, 0));
  const thinkingTokens = toPosInt(pbFirst(usage, 9, 0));
  const responseTokens = toPosInt(pbFirst(usage, 10, 0));

  return {
    executionId: pbString(gen, 4),
    requestId,
    stepIndices,
    modelName: pbString(chat, 21) || pbString(chat, 19) || 'Unknown Model',
    inputTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens,
    responseTokens,
  };
}

export function formatModelDisplayName(rawModel = '') {
  const s = String(rawModel || '').trim();
  if (!s) return 'Unknown Model';
  if (/^MODEL_PLACEHOLDER_/i.test(s)) return s;
  return s
    .replace(/^models\//i, '')
    .replace(/(\d)-(\d)/g, '$1.$2')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function getLocalDateKey(tsMs) {
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getLocalDayStartMs(nowMs = Date.now()) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function resolveRangeBounds(range, nowMs = Date.now()) {
  const todayStart = getLocalDayStartMs(nowMs);
  switch (range) {
    case 'today':
      return { startMs: todayStart, endMs: nowMs + 60_000, daysToPlot: 1 };
    case '7d':
      return { startMs: todayStart - 6 * 86_400_000, endMs: nowMs + 60_000, daysToPlot: 7 };
    case '30d':
      return { startMs: todayStart - 29 * 86_400_000, endMs: nowMs + 60_000, daysToPlot: 14 };
    case 'all':
    default:
      return { startMs: 0, endMs: nowMs + 60_000, daysToPlot: 14 };
  }
}

export function resolveDefaultConversationDirs(homeDir = os.homedir()) {
  const dirs = [];
  const envDataDir = (process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (envDataDir) {
    dirs.push(path.join(envDataDir, 'conversations'));
  }
  dirs.push(
    path.join(homeDir, '.gemini', 'antigravity', 'conversations'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'conversations'),
  );
  const seen = new Set();
  const out = [];
  for (const d of dirs) {
    const resolved = path.resolve(d);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(resolved);
    }
  }
  return out;
}

function fileStamp(dbPath) {
  return [dbPath, `${dbPath}-wal`]
    .map((p) => {
      try {
        const st = fs.statSync(p);
        return `${Math.trunc(st.mtimeMs)}:${st.size}`;
      } catch {
        return '';
      }
    })
    .join('|');
}

function readConversationDbEvents(dbPath, conversationId) {
  if (!DatabaseSync || !fs.existsSync(dbPath)) return [];
  let db = null;
  try {
    const fallbackMtimeMs = Math.trunc(fs.statSync(dbPath).mtimeMs);
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000;');

    const stepTimes = new Map();
    try {
      const stepRows = db.prepare('SELECT idx, metadata FROM steps ORDER BY idx').all();
      for (const row of stepRows) {
        if (!row?.metadata) continue;
        try {
          const meta = decodeProtobufFields(row.metadata);
          const ts = pbTimestampMs(pbFirst(meta, 8)) || pbTimestampMs(pbFirst(meta, 1));
          if (ts) stepTimes.set(row.idx, ts);
        } catch {
          // skip unreadable step metadata
        }
      }
    } catch {
      // steps table missing or locked; fall back to file mtime
    }

    const genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all();
    const events = [];
    for (const row of genRows) {
      if (!row?.data) continue;
      try {
        const g = decodeGenerationMetadata(row.data);
        const totalTokens = g.inputTokens + g.cacheReadTokens + g.outputTokens;
        if (totalTokens <= 0) continue;

        let tsMs = null;
        for (const sIdx of g.stepIndices) {
          const t = stepTimes.get(sIdx);
          if (t && (!tsMs || t < tsMs)) tsMs = t;
        }
        if (!tsMs) tsMs = fallbackMtimeMs;

        const id = g.requestId || `${conversationId}:${g.executionId || 'exec'}:${row.idx}`;
        events.push({
          id,
          conversationId,
          timestampMs: tsMs,
          model: g.modelName,
          inputTokens: g.inputTokens,
          cacheReadTokens: g.cacheReadTokens,
          outputTokens: g.outputTokens,
          thinkingTokens: g.thinkingTokens,
          responseTokens: g.responseTokens,
        });
      } catch {
        // skip corrupted row
      }
    }
    return events;
  } catch {
    return [];
  } finally {
    try {
      db?.close?.();
    } catch {
      // ignore
    }
  }
}

function formatLocalTimeShort(tsMs) {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
  const d = new Date(tsMs);
  const pad = (v) => String(v).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatTokensCompact(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${Number((num / 1_000).toFixed(1))}K`;
  return String(Math.round(num));
}

function buildAnomalyReason({ kind, gapSec, prevHit, curHit, prevCache, curCache, curIn }) {
  if (kind === 'cleared') {
    return `热窗内(${gapSec}s)上轮缓存 ${formatTokensCompact(prevCache)} (${prevHit}%) 突然归零，触发全量重新输入`;
  }
  if (kind === 'dropped') {
    return `热窗内(${gapSec}s)命中率由 ${prevHit}% 骤降至 ${curHit}%，缓存读取量由 ${formatTokensCompact(prevCache)} 跌至 ${formatTokensCompact(curCache)}`;
  }
  return `支持缓存的模型在热窗内(${gapSec}s)连续大输入仍未命中，本轮新输入 ${formatTokensCompact(curIn)}`;
}

const ANOMALY_KIND_LABELS = {
  cleared: '缓存清空',
  dropped: '命中骤降',
  missed: '连续未命中',
};

/**
 * Detect Prompt Cache anomalies within warm consecutive turns (<= 3 min gap,
 * same conversation & model, without major context shrink):
 * - cleared: warm cache (>= 4K & >= 50% hit) suddenly drops to 0 cacheRead
 * - dropped: hit rate plunges >= 40 percentage points to < 20% and cacheRead halves
 * - missed: cache-capable model keeps returning 0 cacheRead on large consecutive inputs
 */
export function detectCacheAnomalies(
  events = [],
  {
    maxGapMs = 180_000,
    minPrevCache = 4_000,
    minPrevHit = 50,
    minCurInput = 4_000,
    minMissedInput = 16_000,
    minKeepRatio = 0.6,
  } = {},
) {
  if (!Array.isArray(events) || events.length === 0) {
    return {
      totalCount: 0,
      evaluatedTurns: 0,
      anomalyRate: 0,
      clearedCount: 0,
      droppedCount: 0,
      missedCount: 0,
      wastedInputTokens: 0,
      byModelCount: {},
      items: [],
      recent: [],
    };
  }

  const ordered = events
    .filter((r) => r && r.conversationId && Number.isFinite(Number(r.timestampMs)))
    .slice()
    .sort((a, b) => Number(a.timestampMs) - Number(b.timestampMs) || String(a.id || '').localeCompare(String(b.id || '')));

  const cachedModels = new Set();
  for (const r of ordered) {
    if ((r.cacheReadTokens || 0) > 0 && r.model) cachedModels.add(String(r.model).trim());
  }

  const lastByKey = new Map();
  const items = [];
  const byModelCount = {};
  let evaluatedTurns = 0;
  let clearedCount = 0;
  let droppedCount = 0;
  let missedCount = 0;
  let wastedInputTokens = 0;

  for (const r of ordered) {
    const modelKey = String(r.model || 'Unknown Model').trim() || 'Unknown Model';
    const key = `${r.conversationId}::${modelKey}`;
    const curIn = Number(r.inputTokens || 0);
    const curCache = Number(r.cacheReadTokens || 0);
    const curTotalIn = curIn + curCache;
    const curHit = curTotalIn > 0 ? Number(((curCache / curTotalIn) * 100).toFixed(1)) : null;
    const prev = lastByKey.get(key);
    let anomalous = false;

    if (prev && curHit !== null && curTotalIn >= minCurInput && curTotalIn >= prev.totalIn * minKeepRatio) {
      const gapMs = Number(r.timestampMs) - prev.timestampMs;
      if (gapMs >= 0 && gapMs <= maxGapMs) {
        evaluatedTurns += 1;
        let kind = '';
        let extraInputTokens = 0;

        if (prev.cache >= minPrevCache && prev.hit >= minPrevHit) {
          if (curCache === 0) {
            kind = 'cleared';
            extraInputTokens = Math.min(curIn, prev.cache);
          } else if (prev.hit - curHit >= 40 && curHit < 20 && curCache < prev.cache * 0.5) {
            kind = 'dropped';
            extraInputTokens = Math.min(curIn, Math.max(0, prev.cache - curCache));
          }
        } else if (curCache === 0 && cachedModels.has(modelKey) && (prev.anomalous || prev.totalIn >= minMissedInput)) {
          kind = 'missed';
          extraInputTokens = curIn;
        }

        if (kind) {
          anomalous = true;
          if (kind === 'cleared') clearedCount += 1;
          else if (kind === 'dropped') droppedCount += 1;
          else if (kind === 'missed') missedCount += 1;
          wastedInputTokens += extraInputTokens;
          byModelCount[modelKey] = (byModelCount[modelKey] || 0) + 1;
          const gapSec = Math.round(gapMs / 1000);
          const convStr = String(r.conversationId || '');
          items.push({
            id: r.id,
            timestampMs: Number(r.timestampMs),
            timeLabel: formatLocalTimeShort(Number(r.timestampMs)),
            conversationId: convStr,
            shortConversationId: convStr.length > 10 ? convStr.slice(0, 8) : convStr,
            model: modelKey,
            displayName: formatModelDisplayName(modelKey),
            kind,
            kindLabel: ANOMALY_KIND_LABELS[kind] || kind,
            gapSec,
            prevHit: prev.hit,
            curHit,
            prevCacheTokens: prev.cache,
            curCacheTokens: curCache,
            prevTotalInputTokens: prev.totalIn,
            curTotalInputTokens: curTotalIn,
            curInputTokens: curIn,
            outputTokens: Number(r.outputTokens || 0),
            extraInputTokens,
            reason: buildAnomalyReason({
              kind,
              gapSec,
              prevHit: prev.hit,
              curHit,
              prevCache: prev.cache,
              curCache,
              curIn,
            }),
          });
        }
      }
    }

    if (curTotalIn >= 2_000 && curHit !== null) {
      lastByKey.set(key, {
        timestampMs: Number(r.timestampMs),
        cache: curCache,
        hit: curHit,
        totalIn: curTotalIn,
        anomalous,
      });
    }
  }

  const anomalyRate = evaluatedTurns > 0 ? Number(((items.length / evaluatedTurns) * 100).toFixed(1)) : 0;
  const newestFirst = items.slice(-200).reverse();

  return {
    totalCount: items.length,
    evaluatedTurns,
    anomalyRate,
    clearedCount,
    droppedCount,
    missedCount,
    wastedInputTokens,
    byModelCount,
    items: newestFirst,
    recent: newestFirst.slice(0, 10),
  };
}

export function aggregateUsageEvents(events, { range = 'all', nowMs = Date.now() } = {}) {
  const normalizedRange = ['today', '7d', '30d', 'all'].includes(range) ? range : 'all';
  const { startMs, endMs, daysToPlot } = resolveRangeBounds(normalizedRange, nowMs);

  const summarizeSubset = (subset) => {
    let inputTokens = 0;
    let cacheReadTokens = 0;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let responseTokens = 0;
    const convs = new Set();

    for (const ev of subset) {
      inputTokens += ev.inputTokens || 0;
      cacheReadTokens += ev.cacheReadTokens || 0;
      outputTokens += ev.outputTokens || 0;
      thinkingTokens += ev.thinkingTokens || 0;
      responseTokens += ev.responseTokens || 0;
      if (ev.conversationId) convs.add(ev.conversationId);
    }
    const billedInputTokens = inputTokens + cacheReadTokens;
    const totalTokens = billedInputTokens + outputTokens;
    const cacheHitRate =
      billedInputTokens > 0 ? Number(((cacheReadTokens / billedInputTokens) * 100).toFixed(1)) : null;

    return {
      totalTokens,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      responseTokens,
      billedInputTokens,
      cacheHitRate,
      requestCount: subset.length,
      conversationCount: convs.size,
    };
  };

  const todayStart = getLocalDayStartMs(nowMs);
  const d7Start = todayStart - 6 * 86_400_000;
  const d30Start = todayStart - 29 * 86_400_000;

  const filtered = [];
  let todayTokens = 0;
  let todayReqs = 0;
  let d7Tokens = 0;
  let d7Reqs = 0;
  let d30Tokens = 0;
  let d30Reqs = 0;
  let allTokens = 0;

  for (const ev of events) {
    const ts = Number(ev.timestampMs || 0);
    const tok = (ev.inputTokens || 0) + (ev.cacheReadTokens || 0) + (ev.outputTokens || 0);
    allTokens += tok;
    if (ts >= todayStart && ts <= endMs) {
      todayTokens += tok;
      todayReqs += 1;
    }
    if (ts >= d7Start && ts <= endMs) {
      d7Tokens += tok;
      d7Reqs += 1;
    }
    if (ts >= d30Start && ts <= endMs) {
      d30Tokens += tok;
      d30Reqs += 1;
    }
    if (ts >= startMs && ts <= endMs) {
      filtered.push(ev);
    }
  }

  const totals = summarizeSubset(filtered);
  const cacheAnomalies = detectCacheAnomalies(filtered);

  // Per-model breakdown
  const modelMap = new Map();
  for (const ev of filtered) {
    const key = String(ev.model || 'Unknown Model').trim() || 'Unknown Model';
    let entry = modelMap.get(key);
    if (!entry) {
      entry = {
        model: key,
        displayName: formatModelDisplayName(key),
        totalTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        requestCount: 0,
      };
      modelMap.set(key, entry);
    }
    const evTotal = (ev.inputTokens || 0) + (ev.cacheReadTokens || 0) + (ev.outputTokens || 0);
    entry.totalTokens += evTotal;
    entry.inputTokens += ev.inputTokens || 0;
    entry.cacheReadTokens += ev.cacheReadTokens || 0;
    entry.outputTokens += ev.outputTokens || 0;
    entry.thinkingTokens += ev.thinkingTokens || 0;
    entry.requestCount += 1;
  }

  const byModel = Array.from(modelMap.values())
    .map((m) => {
      const denom = m.inputTokens + m.cacheReadTokens;
      return {
        ...m,
        cacheHitRate: denom > 0 ? Number(((m.cacheReadTokens / denom) * 100).toFixed(1)) : null,
        anomalyCount: cacheAnomalies.byModelCount[m.model] || 0,
        sharePercent:
          totals.totalTokens > 0 ? Number(((m.totalTokens / totals.totalTokens) * 100).toFixed(1)) : 0,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);

  // Daily series (always ordered oldest -> newest for bar chart rendering)
  const dayMap = new Map();
  for (const ev of filtered) {
    const ts = Number(ev.timestampMs || 0);
    if (!ts) continue;
    const dateKey = getLocalDateKey(ts);
    let bucket = dayMap.get(dateKey);
    if (!bucket) {
      bucket = {
        date: dateKey,
        label: dateKey.slice(5).replace('-', '/'),
        totalTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        requestCount: 0,
      };
      dayMap.set(dateKey, bucket);
    }
    const evTotal = (ev.inputTokens || 0) + (ev.cacheReadTokens || 0) + (ev.outputTokens || 0);
    bucket.totalTokens += evTotal;
    bucket.inputTokens += ev.inputTokens || 0;
    bucket.cacheReadTokens += ev.cacheReadTokens || 0;
    bucket.outputTokens += ev.outputTokens || 0;
    bucket.requestCount += 1;
  }

  // Fill contiguous recent days for 7d / 30d / all charts (up to daysToPlot bars)
  const byDay = [];
  if (normalizedRange === 'today') {
    const todayKey = getLocalDateKey(nowMs);
    byDay.push(
      dayMap.get(todayKey) || {
        date: todayKey,
        label: todayKey.slice(5).replace('-', '/'),
        totalTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        requestCount: 0,
      },
    );
  } else {
    const plotCount = Math.max(7, daysToPlot);
    for (let offset = plotCount - 1; offset >= 0; offset -= 1) {
      const dayTs = todayStart - offset * 86_400_000;
      const dateKey = getLocalDateKey(dayTs);
      byDay.push(
        dayMap.get(dateKey) || {
          date: dateKey,
          label: dateKey.slice(5).replace('-', '/'),
          totalTokens: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          requestCount: 0,
        },
      );
    }
  }

  return {
    range: normalizedRange,
    totals,
    cacheAnomalies: {
      totalCount: cacheAnomalies.totalCount,
      evaluatedTurns: cacheAnomalies.evaluatedTurns,
      anomalyRate: cacheAnomalies.anomalyRate,
      clearedCount: cacheAnomalies.clearedCount,
      droppedCount: cacheAnomalies.droppedCount,
      missedCount: cacheAnomalies.missedCount,
      wastedInputTokens: cacheAnomalies.wastedInputTokens,
      items: cacheAnomalies.items,
      recent: cacheAnomalies.recent,
    },
    quickRanges: {
      today: { totalTokens: todayTokens, requestCount: todayReqs },
      '7d': { totalTokens: d7Tokens, requestCount: d7Reqs },
      '30d': { totalTokens: d30Tokens, requestCount: d30Reqs },
      all: { totalTokens: allTokens, requestCount: events.length },
    },
    byModel,
    byDay,
  };
}

export class UsageAnalytics {
  constructor({ dataDir, conversationDirs = null, homeDir = os.homedir() } = {}) {
    this.dataDir = dataDir;
    this.conversationDirs = conversationDirs || resolveDefaultConversationDirs(homeDir);
    this.archivePath = this.dataDir ? path.join(this.dataDir, 'usage_archive.json') : '';
    this.fileCache = new Map();
    this.snapshotCache = { ts: 0, events: null };
  }

  loadArchive() {
    if (!this.archivePath || !fs.existsSync(this.archivePath)) return [];
    try {
      const raw = fs.readFileSync(this.archivePath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((r) => r && typeof r.id === 'string') : [];
    } catch {
      return [];
    }
  }

  saveArchive(events) {
    if (!this.archivePath) return;
    try {
      fs.mkdirSync(path.dirname(this.archivePath), { recursive: true });
      const tmp = `${this.archivePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(events), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.archivePath);
    } catch {
      // non-fatal on read-only environments
    }
  }

  collectEvents({ bypassCache = false } = {}) {
    const now = Date.now();
    if (!bypassCache && this.snapshotCache.events && now - this.snapshotCache.ts < DASHBOARD_CACHE_TTL_MS) {
      return this.snapshotCache.events;
    }

    const activePaths = new Set();
    const parsedConvIds = new Set();
    const unique = new Map();

    if (DatabaseSync) {
      for (const dir of this.conversationDirs) {
        if (!dir || !fs.existsSync(dir)) continue;
        let files = [];
        try {
          files = fs.readdirSync(dir).filter((name) => /^[\w-]+\.db$/i.test(name));
        } catch {
          continue;
        }
        for (const file of files) {
          const dbPath = path.join(dir, file);
          activePaths.add(dbPath);
          const convId = file.slice(0, -3);
          const stamp = fileStamp(dbPath);
          let cached = this.fileCache.get(dbPath);
          if (bypassCache || !cached || cached.stamp !== stamp) {
            cached = { stamp, events: readConversationDbEvents(dbPath, convId) };
            this.fileCache.set(dbPath, cached);
          }
          parsedConvIds.add(convId);
          for (const ev of cached.events) {
            if (!unique.has(ev.id)) unique.set(ev.id, ev);
          }
        }
      }
    }

    for (const key of Array.from(this.fileCache.keys())) {
      if (!activePaths.has(key)) this.fileCache.delete(key);
    }

    // Merge retained archive events for conversations whose .db was previously pruned
    const cutoff = now - ARCHIVE_RETENTION_MS;
    const archived = this.loadArchive();
    for (const ev of archived) {
      if (Number(ev.timestampMs || 0) < cutoff) continue;
      if (parsedConvIds.has(ev.conversationId)) continue;
      if (!unique.has(ev.id)) unique.set(ev.id, ev);
    }

    const merged = Array.from(unique.values())
      .sort((a, b) => (b.timestampMs || 0) - (a.timestampMs || 0))
      .slice(0, ARCHIVE_MAX_EVENTS);

    if (merged.length > 0 && merged.length !== archived.length) {
      this.saveArchive(merged);
    }

    this.snapshotCache = { ts: now, events: merged };
    return merged;
  }

  getSummary({ range = 'all', bypassCache = false } = {}) {
    const events = this.collectEvents({ bypassCache });
    const agg = aggregateUsageEvents(events, { range });
    return {
      source: DatabaseSync ? 'local-sqlite' : 'unavailable',
      sqliteAvailable: Boolean(DatabaseSync),
      ...agg,
      updatedAt: new Date().toISOString(),
    };
  }
}

export function buildMockUsageData(range = 'all') {
  const now = Date.now();
  const mockEvents = [];
  const models = ['gemini-4-neon', 'claude-opus-5-5', 'gemini-4-carbon', 'gemini-helium'];
  for (let d = 0; d < 12; d += 1) {
    const dayBase = now - d * 86_400_000;
    const count = d === 0 ? 10 : d < 5 ? 8 : 5;
    for (let i = 0; i < count; i += 1) {
      const m = models[(d + i) % models.length];
      mockEvents.push({
        id: `mock-${d}-${i}`,
        conversationId: `mock-conv-${d}-${Math.floor(i / 3)}`,
        timestampMs: dayBase - i * 1_800_000,
        model: m,
        inputTokens: 6_500 + ((d * 1300 + i * 700) % 14_000),
        cacheReadTokens: 68_000 + ((d * 9700 + i * 5100) % 95_000),
        outputTokens: 1_800 + ((d * 400 + i * 350) % 3_200),
        thinkingTokens: 520 + ((d * 150 + i * 110) % 1_100),
        responseTokens: 1_280,
      });
    }
  }
  // Include 2 consecutive mock cache anomalies (1 dropped, 1 cleared) for preview visibility
  mockEvents.push(
    {
      id: 'mock-anom-0',
      conversationId: 'mock-conv-anom',
      timestampMs: now - 300_000,
      model: 'gemini-4-neon',
      inputTokens: 4_200,
      cacheReadTokens: 145_800,
      outputTokens: 1_600,
      thinkingTokens: 400,
      responseTokens: 1_200,
    },
    {
      id: 'mock-anom-1',
      conversationId: 'mock-conv-anom',
      timestampMs: now - 255_000,
      model: 'gemini-4-neon',
      inputTokens: 142_000,
      cacheReadTokens: 12_000,
      outputTokens: 1_900,
      thinkingTokens: 500,
      responseTokens: 1_400,
    },
    {
      id: 'mock-anom-2',
      conversationId: 'mock-conv-anom',
      timestampMs: now - 180_000,
      model: 'claude-opus-5-5',
      inputTokens: 3_500,
      cacheReadTokens: 96_500,
      outputTokens: 1_400,
      thinkingTokens: 300,
      responseTokens: 1_100,
    },
    {
      id: 'mock-anom-3',
      conversationId: 'mock-conv-anom',
      timestampMs: now - 140_000,
      model: 'claude-opus-5-5',
      inputTokens: 102_000,
      cacheReadTokens: 0,
      outputTokens: 1_700,
      thinkingTokens: 450,
      responseTokens: 1_250,
    },
  );
  const agg = aggregateUsageEvents(mockEvents, { range, nowMs: now });
  return {
    source: 'mock',
    sqliteAvailable: true,
    ...agg,
    updatedAt: new Date().toISOString(),
  };
}
