import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_SETTINGS = {
  contextWarnTokens: 80_000,
  contextDangerTokens: 120_000,
  contextWarnPercent: 60,
  contextDangerPercent: 85,
  compactionLinePercent: 97,
  quotaWarnPercent: 30,
  quotaDangerPercent: 15,
  cacheTtlSeconds: 300,
  pollIntervalSeconds: 5,
  modelContextWindowDefault: 200_000,
  showComposerPill: true,
  showQuotaSegment: true,
  showContextSegment: true,
  showCacheSegment: true,
  showSidebarLoading: true,
  autoRestartOnSwitch: true,
  autoCheckUpdates: true,
  themeMode: 'system', // 'system' | 'light' | 'dark'
};

const ALLOWED_THEMES = new Set(['system', 'light', 'dark']);

export function resolveLegacyDataDir() {
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'sidecar_data',
    'agy-quota-guard',
    'monitor',
    'data',
  );
}

export function resolveDataDir() {
  if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  }
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'sidecar_data',
    'agy-gauge',
    'monitor',
    'data',
  );
}

export function migrateLegacyDataIfNeeded(targetDataDir, legacyDataDir = resolveLegacyDataDir()) {
  if (!targetDataDir || !legacyDataDir) return 0;
  if (path.resolve(targetDataDir) === path.resolve(legacyDataDir)) return 0;
  if (!fs.existsSync(legacyDataDir)) return 0;
  const filesToMigrate = ['settings.json', 'accounts_vault.json', '.vault.key', 'quota_history.json'];
  let copied = 0;
  try {
    ensureDir(targetDataDir);
    for (const name of filesToMigrate) {
      const src = path.join(legacyDataDir, name);
      const dst = path.join(targetDataDir, name);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        fs.copyFileSync(src, dst);
        copied += 1;
      }
    }
  } catch {
    // non-fatal migration error
  }
  return copied;
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
}

export class LocalStore {
  constructor(dataDir = resolveDataDir(), { autoMigrateLegacy = true } = {}) {
    this.dataDir = dataDir;
    if (autoMigrateLegacy && dataDir === resolveDataDir()) {
      migrateLegacyDataIfNeeded(this.dataDir);
    }
    this.settingsPath = path.join(this.dataDir, 'settings.json');
    this.quotaHistoryPath = path.join(this.dataDir, 'quota_history.json');
    this.settings = this.loadSettings();
    this.quotaHistory = this.loadQuotaHistory();
  }

  loadSettings() {
    const saved = readJsonSafe(this.settingsPath, {});
    return { ...DEFAULT_SETTINGS, ...(saved && typeof saved === 'object' ? saved : {}) };
  }

  getSettings() {
    return { ...this.settings };
  }

  updateSettings(patch) {
    if (!patch || typeof patch !== 'object') return this.getSettings();
    const next = { ...this.settings };

    for (const [key, defaultVal] of Object.entries(DEFAULT_SETTINGS)) {
      if (patch[key] === undefined) continue;
      if (typeof defaultVal === 'boolean') {
        next[key] = Boolean(patch[key]);
      } else if (key === 'themeMode') {
        if (ALLOWED_THEMES.has(patch[key])) {
          next[key] = patch[key];
        }
      } else {
        const val = Number(patch[key]);
        if (Number.isFinite(val) && val > 0) {
          next[key] = Math.round(val);
        }
      }
    }

    if (next.contextDangerTokens <= next.contextWarnTokens) {
      next.contextDangerTokens = next.contextWarnTokens + 20_000;
    }
    if (next.contextDangerPercent <= next.contextWarnPercent) {
      next.contextDangerPercent = Math.min(96, next.contextWarnPercent + 15);
    }
    this.settings = next;
    writeJsonAtomic(this.settingsPath, this.settings);
    return this.getSettings();
  }

  loadQuotaHistory() {
    const saved = readJsonSafe(this.quotaHistoryPath, []);
    return Array.isArray(saved) ? saved : [];
  }

  recordQuotaSample(buckets) {
    if (!Array.isArray(buckets) || buckets.length === 0) return;
    const now = Date.now();
    const last = this.quotaHistory[this.quotaHistory.length - 1];
    if (last && now - last.ts < 30_000) return;

    const snapshot = {
      ts: now,
      buckets: buckets.map((b) => ({
        id: b.id,
        remainingPercent: b.remainingPercent,
        resetTime: b.resetTime || null,
      })),
    };
    this.quotaHistory.push(snapshot);
    const cutoff = now - 6 * 3600 * 1000;
    this.quotaHistory = this.quotaHistory.filter((s) => s.ts >= cutoff).slice(-720);
    try {
      writeJsonAtomic(this.quotaHistoryPath, this.quotaHistory);
    } catch {
      // Ignore disk write failure in read-only test environments
    }
  }

  estimateDepletion(bucketId, currentRemainingPercent) {
    if (currentRemainingPercent === null || currentRemainingPercent === undefined) {
      return { burnRatePerHour: null, estimatedHoursLeft: null };
    }
    const now = Date.now();
    const windowMs = 60 * 60 * 1000;
    const samples = this.quotaHistory
      .filter((s) => now - s.ts <= windowMs)
      .map((s) => {
        const match = s.buckets.find((b) => b.id === bucketId);
        return match && typeof match.remainingPercent === 'number'
          ? { ts: s.ts, pct: match.remainingPercent }
          : null;
      })
      .filter(Boolean);

    if (samples.length < 2) {
      return { burnRatePerHour: null, estimatedHoursLeft: null };
    }

    const oldest = samples[0];
    const elapsedHours = (now - oldest.ts) / (3600 * 1000);
    const deltaPct = oldest.pct - currentRemainingPercent;
    if (elapsedHours < 1 / 60 || deltaPct <= 0.1) {
      return { burnRatePerHour: 0, estimatedHoursLeft: null };
    }
    const burnRatePerHour = Number((deltaPct / elapsedHours).toFixed(1));
    const estimatedHoursLeft =
      burnRatePerHour > 0 ? Number((currentRemainingPercent / burnRatePerHour).toFixed(1)) : null;
    return { burnRatePerHour, estimatedHoursLeft };
  }
}

export { DEFAULT_SETTINGS };
