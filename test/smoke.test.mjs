import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  AccountManager,
  isAntigravityAuthTarget,
  parseCredentialBlobMeta,
} from '../sidecars/monitor/lib/account-manager.mjs';
import {
  buildBootstrapScript,
  CdpInjector,
  detectDevToolsActivePort,
} from '../sidecars/monitor/lib/cdp-injector.mjs';
import {
  extractRunningTasks,
  parseContextAndCache,
  resolveActiveConversationId,
} from '../sidecars/monitor/lib/context-parser.mjs';
import {
  mergeQuotaSources,
  parseCliUsageOutput,
  parseQuotaSummaryResponse,
  parseUserStatusQuota,
} from '../sidecars/monitor/lib/quota-parser.mjs';
import {
  buildCleanLaunchEnv,
  parseTasklistCsv,
  runRelaunchWorker,
} from '../sidecars/monitor/lib/relaunch-worker.mjs';
import { LocalStore, migrateLegacyDataIfNeeded } from '../sidecars/monitor/lib/store.mjs';
import {
  compareSemver,
  normalizeGithubRelease,
  parseSemver,
  resolveDownloadAcceptHeader,
  UpdateManager,
} from '../sidecars/monitor/lib/update-manager.mjs';
import {
  aggregateUsageEvents,
  decodeGenerationMetadata,
  detectCacheAnomalies,
  UsageAnalytics,
} from '../sidecars/monitor/lib/usage-analytics.mjs';
import { createServer } from '../sidecars/monitor/server.mjs';

test('LocalStore persists and clamps custom thresholds, toggles, and themeMode', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gauge-test-'));
  const store = new LocalStore(tmpDir);
  assert.equal(store.getSettings().pollIntervalSeconds, 5);
  assert.equal(store.getSettings().autoCheckUpdates, true);
  const updated = store.updateSettings({
    contextWarnTokens: 90_000,
    contextDangerTokens: 80_000,
    showComposerPill: true,
    showQuotaSegment: false,
    autoRestartOnSwitch: false,
    autoCheckUpdates: false,
    themeMode: 'dark',
  });
  assert.equal(updated.contextWarnTokens, 90_000);
  assert.equal(updated.contextDangerTokens, 110_000);
  assert.equal(updated.showQuotaSegment, false);
  assert.equal(updated.autoRestartOnSwitch, false);
  assert.equal(updated.autoCheckUpdates, false);
  assert.equal(updated.themeMode, 'dark');

  const invalidTheme = store.updateSettings({ themeMode: 'neon' });
  assert.equal(invalidTheme.themeMode, 'dark');

  const reloaded = new LocalStore(tmpDir);
  assert.equal(reloaded.getSettings().contextWarnTokens, 90_000);
  assert.equal(reloaded.getSettings().autoCheckUpdates, false);
  assert.equal(reloaded.getSettings().themeMode, 'dark');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('AccountManager detects app_storage.json session, encrypts, captures, and atomically switches', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-'));
  const tmpAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-appdata-'));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vault-'));
  const tokenFile = path.join(tmpHome, '.gemini', 'jetski-standalone-oauth-token');
  const appStorageFile = path.join(tmpAppData, 'Antigravity', 'app_storage.json');
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  fs.mkdirSync(path.dirname(appStorageFile), { recursive: true });

  fs.writeFileSync(
    appStorageFile,
    JSON.stringify({
      'agy.onboarding.lastLoginUsername': 'realuser@gmail.com',
      'agy.locale': 'zh-CN',
    }),
    'utf8',
  );

  const scopeFile = path.join(tmpAppData, 'Antigravity', 'credential-user-scope');
  fs.writeFileSync(scopeFile, 'u1234abcd', 'utf8');

  const winStore = new Map();
  const deletedTargets = [];
  let relaunchCount = 0;

  const makeCredB64 = (email, rt, unified = false) =>
    Buffer.from(
      JSON.stringify({
        token: { access_token: `at-${rt}`, refresh_token: rt, token_type: 'Bearer' },
        auth_method: 'consumer',
        id_token_email: email,
        ...(unified ? { unified: true } : {}),
      }),
      'utf8',
    ).toString('base64');

  winStore.set('gemini:antigravity', {
    userName: 'antigravity',
    b64: makeCredB64('realuser@gmail.com', 'rt-A', false),
  });

  const credBridge = {
    read: async (target) => winStore.get(target)?.b64 || null,
    enumAll: async () => Object.fromEntries(winStore.entries()),
    write: async (b64, userName, target) => {
      winStore.set(target, { userName, b64 });
      return true;
    },
    remove: async (target) => {
      deletedTargets.push(target);
      winStore.delete(target);
      return true;
    },
  };

  const mgr = new AccountManager({
    dataDir: tmpData,
    homeDir: tmpHome,
    appDataDir: tmpAppData,
    credBridge,
    relaunchFn: async () => {
      relaunchCount += 1;
      return { restarted: true, reason: 'mock-detached' };
    },
  });

  // Inspect live session automatically before capture
  fs.writeFileSync(tokenFile, '{"token":"FILE_A"}', 'utf8');
  const session = await mgr.inspectCurrentSession({ bypassCache: true });
  assert.equal(session.email, 'realuser@gmail.com');
  assert.equal(session.oauthSlot, 'classic');
  assert.equal(session.hasCredentials, true);
  assert.ok(session.sources.includes('app_storage'));
  assert.ok(session.sources.includes('WinCred(classic)'));

  // Capture Account A (classic slot)
  const list1 = await mgr.captureActive({ label: '主力 Pro' });
  assert.equal(list1.accounts.length, 1);
  assert.equal(list1.accounts[0].email, 'realuser@gmail.com');
  assert.equal(list1.accounts[0].oauthSlot, 'classic');
  const accA = list1.accounts[0].id;

  // Sign into Account B (unified slot) and add a new unrelated key in app_storage.json
  winStore.clear();
  winStore.set('gemini:antigravity-unified', {
    userName: 'antigravity-unified',
    b64: makeCredB64('second@gmail.com', 'rt-B', true),
  });
  const unifiedFlag = path.join(tmpHome, '.gemini', 'antigravity-unified-session');
  fs.writeFileSync(unifiedFlag, '', 'utf8');
  fs.writeFileSync(tokenFile, '{"token":"FILE_B"}', 'utf8');
  fs.writeFileSync(
    appStorageFile,
    JSON.stringify({
      'agy.onboarding.lastLoginUsername': 'second@gmail.com',
      'agy.locale': 'zh-CN',
      'user.recentLayout': 'MUST_BE_PRESERVED',
    }),
    'utf8',
  );

  const list2 = await mgr.captureActive({ label: '备用号' });
  assert.equal(list2.accounts.length, 2);
  assert.equal(list2.accounts[1].oauthSlot, 'unified');
  assert.equal(list2.activeAccountId, list2.accounts[1].id);

  // Vault on disk must not contain plaintext tokens
  const vaultRaw = fs.readFileSync(path.join(tmpData, 'accounts_vault.json'), 'utf8');
  assert.ok(!vaultRaw.includes('FILE_A'));
  assert.ok(!vaultRaw.includes('rt-A'));
  assert.ok(!vaultRaw.includes('rt-B'));

  // Switch back to Account A (classic) with restartDesktop: true
  const sw = await mgr.switchTo(accA, { restartDesktop: true });
  assert.equal(sw.activeAccountId, accA);
  assert.equal(relaunchCount, 1);
  assert.equal(sw.restartInfo.restarted, true);
  assert.equal(fs.readFileSync(tokenFile, 'utf8'), '{"token":"FILE_A"}');
  assert.ok(winStore.has('gemini:antigravity'));
  assert.ok(!winStore.has('gemini:antigravity-unified'));
  assert.ok(deletedTargets.includes('gemini:antigravity-unified'));
  assert.ok(deletedTargets.includes('gemini:antigravity-unified-u1234abcd'));
  assert.equal(fs.existsSync(unifiedFlag), false);

  // app_storage.json must update email WITHOUT clobbering recent layout keys!
  const postAppStorage = JSON.parse(fs.readFileSync(appStorageFile, 'utf8'));
  assert.equal(postAppStorage['agy.onboarding.lastLoginUsername'], 'realuser@gmail.com');
  assert.equal(postAppStorage['user.recentLayout'], 'MUST_BE_PRESERVED');

  // google_accounts.json synced
  const ga = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'google_accounts.json'), 'utf8'));
  assert.equal(ga.active, 'realuser@gmail.com');

  // Delete Account A
  const afterDel = mgr.deleteAccount(accA);
  assert.equal(afterDel.accounts.length, 1);

  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(tmpAppData, { recursive: true, force: true });
  fs.rmSync(tmpData, { recursive: true, force: true });
});

test('AccountManager rolls back previous credential slot when write fails mid-switch', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rb-home-'));
  const tmpAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rb-appdata-'));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rb-vault-'));
  const makeB64 = (email, rt) =>
    Buffer.from(JSON.stringify({ token: { refresh_token: rt }, id_token_email: email }), 'utf8').toString('base64');

  const winStore = new Map([
    ['gemini:antigravity', { userName: 'antigravity', b64: makeB64('a@example.com', 'rt-A') }],
  ]);
  let failNextWrite = false;
  const credBridge = {
    read: async (t) => winStore.get(t)?.b64 || null,
    enumAll: async () => Object.fromEntries(winStore.entries()),
    write: async (b64, userName, target) => {
      if (failNextWrite) {
        failNextWrite = false;
        return false;
      }
      winStore.set(target, { userName, b64 });
      return true;
    },
    remove: async (t) => {
      winStore.delete(t);
      return true;
    },
  };

  const mgr = new AccountManager({ dataDir: tmpData, homeDir: tmpHome, appDataDir: tmpAppData, credBridge });
  const l1 = await mgr.captureActive({ label: 'A' });
  const idA = l1.accounts[0].id;

  winStore.set('gemini:antigravity', { userName: 'antigravity', b64: makeB64('b@example.com', 'rt-B') });
  const l2 = await mgr.captureActive({ label: 'B' });
  const idB = l2.accounts[1].id;

  failNextWrite = true;
  await assert.rejects(() => mgr.switchTo(idA, { restartDesktop: false }), /已自动回滚/);
  assert.equal(mgr.vault.activeAccountId, idB);
  const restored = JSON.parse(Buffer.from(winStore.get('gemini:antigravity').b64, 'base64').toString('utf8'));
  assert.equal(restored.id_token_email, 'b@example.com');

  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(tmpAppData, { recursive: true, force: true });
  fs.rmSync(tmpData, { recursive: true, force: true });
});

test('parseUserStatusQuota groups models and computes remaining %', () => {
  const now = Date.now();
  const sample = {
    userStatus: {
      planStatus: { planInfo: { planName: 'Google AI Pro' }, availablePromptCredits: 500 },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini Pro',
            quotaInfo: {
              remainingFraction: 0.72,
              fiveHourRemainingFraction: 0.72,
              weeklyRemainingFraction: 0.85,
              resetTime: new Date(now + 3600_000).toISOString(),
            },
          },
          {
            label: 'Claude Sonnet',
            quotaInfo: {
              remainingFraction: 0.18,
              resetTime: new Date(now + 1800_000).toISOString(),
            },
          },
        ],
      },
    },
  };
  const parsed = parseUserStatusQuota(sample, null);
  assert.equal(parsed.planName, 'Google AI Pro');
  assert.equal(parsed.buckets.length, 2);
  assert.equal(parsed.buckets[0].fiveHourPercent, 72);
  assert.equal(parsed.buckets[0].weeklyPercent, 85);
});

test('parseCliUsageOutput parses real agy usage --json groups and merges with live RPC 5H', () => {
  const now = Date.now();
  const fiveHReset = new Date(now + 4 * 3600 * 1000).toISOString();
  const weeklyReset = new Date(now + 46 * 3600 * 1000).toISOString();
  const cliJson = {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.8147, reset_time: weeklyReset },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9622, reset_time: fiveHReset },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.3972, reset_time: weeklyReset },
              { id: '3p-5h', window: '5h', remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  };

  const cliQuota = parseCliUsageOutput(cliJson, null);
  assert.equal(cliQuota.buckets.length, 2);
  assert.equal(cliQuota.buckets[0].group, 'Gemini Models');
  assert.equal(cliQuota.buckets[0].fiveHourPercent, 96.2);
  assert.equal(cliQuota.buckets[0].weeklyPercent, 81.5);
  assert.equal(cliQuota.buckets[0].windowType, '5H+7D');
  assert.equal(cliQuota.buckets[1].fiveHourPercent, 100);
  assert.equal(cliQuota.buckets[1].weeklyPercent, 39.7);
  assert.equal(cliQuota.buckets[1].fiveHourResetTime, null);

  const rpcQuota = parseUserStatusQuota(
    {
      userStatus: {
        userTier: { name: 'Google AI Pro' },
        planStatus: { availablePromptCredits: 500 },
        cascadeModelConfigData: {
          clientModelConfigs: [
            {
              label: 'Gemini Neon (High)',
              quotaInfo: { remainingFraction: 0.91, resetTime: fiveHReset },
            },
          ],
        },
      },
    },
    null,
  );

  const merged = mergeQuotaSources(rpcQuota, cliQuota);
  assert.equal(merged.source, 'ls-rpc+agy-cli');
  assert.equal(merged.planName, 'Google AI Pro');
  assert.equal(merged.aiCredits, 500);
  assert.equal(merged.buckets[0].fiveHourPercent, 91); // fresher live 5H from RPC
  assert.equal(merged.buckets[0].weeklyPercent, 81.5); // 7D from CLI
  assert.ok(merged.buckets[0].weeklySecondsUntilReset > 40 * 3600);
});

test('UI scripts avoid window.prompt (unsupported in Electron)', () => {
  const overlaySrc = fs.readFileSync(
    path.resolve(process.cwd(), 'sidecars/monitor/ui/composer-overlay.js'),
    'utf8',
  );
  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'sidecars/monitor/ui/settings-modal.js'),
    'utf8',
  );
  assert.ok(!overlaySrc.includes('window.prompt('));
  assert.ok(!modalSrc.includes('window.prompt('));
});

test('parseContextAndCache detects watermark alerts and 5m cache countdown', () => {
  const recentTs = Date.now() - 30_000;
  const stepsRes = {
    steps: [
      {
        metadata: {
          model: 'claude-sonnet',
          completedAt: new Date(recentTs).toISOString(),
          usage: { inputTokens: 15_000, cacheReadTokens: 75_000, cacheWriteTokens: 5_000, outputTokens: 1_200 },
        },
      },
    ],
  };
  const ctx = parseContextAndCache(
    stepsRes,
    {
      contextWarnTokens: 80_000,
      contextDangerTokens: 120_000,
      contextWarnPercent: 60,
      contextDangerPercent: 85,
      compactionLinePercent: 97,
      cacheTtlSeconds: 300,
      modelContextWindowDefault: 200_000,
    },
    'conv-123',
  );
  assert.equal(ctx.currentTokens, 95_000);
  assert.equal(ctx.alertLevel, 'warning');
  assert.equal(ctx.promptCache.status, 'warm');
  assert.ok(ctx.promptCache.remainingSeconds >= 265 && ctx.promptCache.remainingSeconds <= 275);
});

test('parseContextAndCache parses real GetCascadeTrajectoryGeneratorMetadata string tokens, cache hit rate, and maxContextTokens', () => {
  const recentTs = Date.now() - 25_000;
  const gmRes = {
    generatorMetadata: [
      {
        stepIndices: [0],
        chatModel: {
          responseModel: 'gemini-4-neon',
          usage: {
            inputTokens: '50000',
            cacheReadTokens: '0',
            outputTokens: '500',
          },
          chatStartMetadata: {
            contextWindowMetadata: { estimatedTokensUsed: 50_000, maxContextTokens: 512_000 },
          },
        },
      },
      {
        stepIndices: [1, 2],
        chatModel: {
          responseModel: 'gemini-4-neon',
          usage: {
            inputTokens: '4059',
            cacheReadTokens: '254847',
            outputTokens: '205',
            thinkingOutputTokens: '47',
          },
          chatStartMetadata: {
            contextWindowMetadata: { estimatedTokensUsed: 275_332, maxContextTokens: 512_000 },
          },
        },
      },
    ],
  };
  const stepsRes = {
    steps: [
      { metadata: { completedAt: new Date(recentTs - 60_000).toISOString(), source: 'CORTEX_STEP_SOURCE_MODEL' } },
      { metadata: { completedAt: new Date(recentTs - 5_000).toISOString(), source: 'CORTEX_STEP_SOURCE_MODEL' } },
      { metadata: { completedAt: new Date(recentTs).toISOString(), source: 'CORTEX_STEP_SOURCE_MODEL' } },
    ],
  };

  const ctx = parseContextAndCache(
    stepsRes,
    {
      contextWarnTokens: 80_000,
      contextDangerTokens: 120_000,
      contextWarnPercent: 60,
      contextDangerPercent: 85,
      compactionLinePercent: 97,
      cacheTtlSeconds: 300,
      modelContextWindowDefault: 200_000,
    },
    'conv-live',
    { generatorMetadataRes: gmRes },
  );

  assert.equal(ctx.source, 'ls-generator-metadata');
  assert.equal(ctx.model, 'gemini-4-neon');
  assert.equal(ctx.turnCount, 2);
  assert.equal(ctx.contextLimit, 512_000);
  assert.equal(ctx.currentTokens, 258_906);
  assert.equal(ctx.cacheReadTokens, 254_847);
  assert.equal(ctx.inputTokens, 4_059);
  assert.equal(ctx.latestCacheHitRate, 98.4);
  assert.equal(ctx.cacheHitRate, 98.4);
  assert.equal(ctx.cumulativeCacheHitRate, 82.5);
  assert.equal(ctx.promptCache.status, 'warm');
  assert.ok(ctx.promptCache.remainingSeconds >= 270 && ctx.promptCache.remainingSeconds <= 280);
});

test('migrateLegacyDataIfNeeded copies legacy agy-quota-guard data without overwriting existing files', () => {
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-legacy-'));
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-new-'));
  fs.writeFileSync(path.join(legacyDir, 'settings.json'), '{"pollIntervalSeconds":10}\n', 'utf8');
  fs.writeFileSync(path.join(legacyDir, 'accounts_vault.json'), '{"accounts":[]}\n', 'utf8');
  fs.writeFileSync(path.join(targetDir, 'settings.json'), '{"pollIntervalSeconds":5}\n', 'utf8');

  const copied = migrateLegacyDataIfNeeded(targetDir, legacyDir);
  assert.equal(copied, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(targetDir, 'settings.json'), 'utf8')).pollIntervalSeconds, 5);
  assert.ok(fs.existsSync(path.join(targetDir, 'accounts_vault.json')));

  fs.rmSync(legacyDir, { recursive: true, force: true });
  fs.rmSync(targetDir, { recursive: true, force: true });
});

test('resolveActiveConversationId handles _new and falls back to latest', () => {
  assert.equal(resolveActiveConversationId('_new', {}).isNewConversation, true);
  const res = resolveActiveConversationId('', {
    trajectorySummaries: {
      old: { lastModifiedTime: '2026-12-20T00:00:00Z' },
      newest: { lastModifiedTime: '2026-12-25T00:00:00Z' },
    },
  });
  assert.equal(res.conversationId, 'newest');
});

test('buildBootstrapScript injects settings-modal.js, composer-overlay.js, hot-reconnect, and legacy cleanup', () => {
  const script = buildBootstrapScript({
    apiBaseUrl: 'http://127.0.0.1:18765',
    uiToken: 'tok',
    bootVersion: '0.2.0-1',
  });
  assert.ok(script.includes('/settings-modal.js'));
  assert.ok(script.includes('/composer-overlay.js'));
  assert.ok(script.includes('__AGY_GAUGE_RECONNECT__'));
  assert.ok(script.includes('__AGY_GAUGE_DESTROY__'));
  assert.ok(script.includes('agy-quota-guard-pill-host'));
  assert.ok(script.includes('agy-gauge-settings-trigger'));
  assert.ok(script.includes('agy-gauge-settings-popover'));
});

test('settings-modal.js never mounts a bottom-left floating trigger and embeds into native Settings dialog', async () => {
  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'sidecars/monitor/ui/settings-modal.js'),
    'utf8',
  );
  assert.ok(!modalSrc.includes('mountBottomLeftTrigger'));
  assert.ok(!modalSrc.includes('position:fixed;left:12px;bottom:12px'));

  // Minimal DOM harness to test heuristic native Settings dialog discovery, switching, open(), and destroy()
  class MiniElement {
    constructor(tagName) {
      this.tagName = String(tagName || 'div').toUpperCase();
      this.nodeType = 1;
      this.children = [];
      this.parentElement = null;
      this.attributes = new Map();
      this.style = { display: '' };
      this._text = '';
      this._listeners = new Map();
      this._rect = { left: 0, top: 0, width: 100, height: 32, right: 100, bottom: 32 };
      this.shadowRoot = null;
      this.checked = false;
      this.value = '';
      this.disabled = false;
      this.classList = {
        _set: new Set(),
        add: (...cls) => cls.forEach((c) => this.classList._set.add(c)),
        remove: (...cls) => cls.forEach((c) => this.classList._set.delete(c)),
        contains: (c) => this.classList._set.has(c),
        toggle: (c, force) => {
          const on = force === undefined ? !this.classList._set.has(c) : Boolean(force);
          if (on) this.classList._set.add(c);
          else this.classList._set.delete(c);
        },
      };
    }
    get id() { return this.attributes.get('id') || ''; }
    set id(v) { this.attributes.set('id', String(v)); }
    get className() { return Array.from(this.classList._set).join(' '); }
    set className(v) {
      this.classList._set = new Set(String(v || '').split(/\s+/).filter(Boolean));
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get nextSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentElement.children.length ? this.parentElement.children[idx + 1] : null;
    }
    get textContent() {
      if (this._text) return this._text;
      return this.children.map((c) => c.textContent).join(' ');
    }
    set textContent(v) {
      this._text = String(v);
    }
    set innerHTML(html) {
      this._innerHTML = String(html);
      // Populate minimal interactive controls for Shadow DOM binding
      const idMatches = [...this._innerHTML.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
      for (const id of idMatches) {
        if (!this.getElementById(id)) {
          const child = new MiniElement('div');
          child.id = id;
          this.appendChild(child);
        }
      }
      for (const tab of ['general', 'thresholds', 'usage', 'accounts']) {
        if (this._innerHTML.includes(`data-tab="${tab}"`)) {
          const btn = new MiniElement('button');
          btn.className = 'tab-btn';
          btn.setAttribute('data-tab', tab);
          this.appendChild(btn);
        }
      }
    }
    get innerHTML() { return this._innerHTML || ''; }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    hasAttribute(k) { return this.attributes.has(k); }
    removeAttribute(k) { this.attributes.delete(k); }
    setRect(r) {
      this._rect = { ...r, right: r.left + r.width, bottom: r.top + r.height };
    }
    getBoundingClientRect() { return this._rect; }
    attachShadow() {
      this.shadowRoot = new MiniElement('shadow-root');
      return this.shadowRoot;
    }
    appendChild(child) {
      if (child.parentElement) child.remove();
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentElement) child.remove();
      child.parentElement = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx !== -1) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(sel) {
      return sel.split(',').some((raw) => {
        const s = raw.trim();
        if (!s) return false;
        if (s.startsWith('#')) return this.id === s.slice(1);
        if (s.startsWith('.')) return this.classList.contains(s.slice(1));
        if (s.startsWith('[')) {
          const m = s.match(/^\[([^=\]]+)(?:="([^"]*)")?(?:\s+i)?\]$/);
          if (!m) return false;
          const attrVal = this.getAttribute(m[1]);
          if (m[2] === undefined) return attrVal !== null;
          return attrVal === m[2];
        }
        const tagStar = s.match(/^([a-z0-9]+)\[([^*\]]+)\*="([^"]*)"(?:\s+i)?\]$/i);
        if (tagStar) {
          if (this.tagName !== tagStar[1].toUpperCase()) return false;
          const attr = String(this.getAttribute(tagStar[2]) || '').toLowerCase();
          return attr.includes(tagStar[3].toLowerCase());
        }
        const tagAttr = s.match(/^([a-z0-9]+)\[([^=*\]]+)(?:="([^"]*)")?\]$/i);
        if (tagAttr) {
          if (this.tagName !== tagAttr[1].toUpperCase()) return false;
          const attr = this.getAttribute(tagAttr[2]);
          if (tagAttr[3] !== undefined) return attr === tagAttr[3];
          return attr !== null;
        }
        return this.tagName === s.toUpperCase();
      });
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    _walk(out = []) {
      for (const ch of this.children) {
        out.push(ch);
        ch._walk(out);
      }
      return out;
    }
    getElementById(id) {
      return this._walk().find((n) => n.id === id) || null;
    }
    querySelectorAll(sel) {
      return this._walk().filter((n) => n.matches(sel));
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${capture ? 'c' : 'b'}`;
      if (!this._listeners.has(key)) this._listeners.set(key, []);
      this._listeners.get(key).push(fn);
    }
    removeEventListener(type, fn, capture = false) {
      const key = `${type}:${capture ? 'c' : 'b'}`;
      const list = this._listeners.get(key);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    }
    dispatchClick() {
      const path = [];
      for (let cur = this; cur; cur = cur.parentElement) path.push(cur);
      const evt = {
        target: this,
        defaultPrevented: false,
        stopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.stopped = true; },
      };
      for (let i = path.length - 1; i >= 0; i -= 1) {
        const fns = path[i]._listeners.get('click:c') || [];
        for (const fn of [...fns]) fn(evt);
        if (evt.stopped) return;
      }
      for (let i = 0; i < path.length; i += 1) {
        const fns = path[i]._listeners.get('click:b') || [];
        for (const fn of [...fns]) fn(evt);
        if (evt.stopped) return;
      }
    }
    click() { this.dispatchClick(); }
  }

  const doc = {
    documentElement: new MiniElement('html'),
    head: new MiniElement('head'),
    body: new MiniElement('body'),
    createElement: (tag) => new MiniElement(tag),
    getElementById: (id) => doc.documentElement.getElementById(id),
    querySelector: (sel) => doc.documentElement.querySelector(sel),
    querySelectorAll: (sel) => doc.documentElement.querySelectorAll(sel),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  // Native bottom-left Settings button (must remain untouched and uncovered)
  const nativeSettingsBtn = new MiniElement('button');
  nativeSettingsBtn.setAttribute('data-testid', 'settings-button');
  nativeSettingsBtn.textContent = 'Settings';
  doc.body.appendChild(nativeSettingsBtn);

  // Build a realistic Antigravity Settings dialog (NO data-agy-* hints, pure heuristic detection)
  function mountSimulatedNativeDialog() {
    const dlg = new MiniElement('div');
    dlg.setAttribute('role', 'dialog');
    dlg.setAttribute('aria-label', 'Settings');
    dlg.setRect({ left: 100, top: 60, width: 780, height: 540 });

    const closeBtn = new MiniElement('button');
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '×';
    closeBtn.setRect({ left: 840, top: 72, width: 28, height: 28 });
    dlg.appendChild(closeBtn);

    const navCol = new MiniElement('nav');
    navCol.setRect({ left: 100, top: 60, width: 200, height: 540 });
    const navButtons = ['General', 'Account', 'Models', 'Shortcuts'].map((label, idx) => {
      const b = new MiniElement('button');
      b.textContent = label;
      if (idx === 0) b.setAttribute('aria-selected', 'true');
      b.setRect({ left: 112, top: 84 + idx * 38, width: 176, height: 32 });
      navCol.appendChild(b);
      return b;
    });

    const contentPane = new MiniElement('div');
    contentPane.style.display = 'block';
    contentPane.setRect({ left: 300, top: 60, width: 580, height: 540 });

    dlg.appendChild(navCol);
    dlg.appendChild(contentPane);
    doc.body.appendChild(dlg);
    return { dlg, navCol, navButtons, contentPane, closeBtn };
  }

  let mountedDialog = null;
  nativeSettingsBtn.addEventListener('click', () => {
    if (!mountedDialog) mountedDialog = mountSimulatedNativeDialog();
  });

  const observers = [];
  const win = {
    location: { origin: 'http://127.0.0.1:18765', search: '' },
    URLSearchParams,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    MutationObserver: class MutationObserver {
      constructor(cb) { this.cb = cb; observers.push(this); }
      observe() {}
      disconnect() {}
    },
    getComputedStyle: (el) => ({
      display: el.style?.display || 'block',
      visibility: 'visible',
      backgroundColor: 'rgb(255, 255, 255)',
      fontSize: '13px',
      borderRadius: '8px',
      height: '32px',
      paddingLeft: '10px',
      paddingRight: '10px',
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    fetch: async () => ({
      ok: true,
      json: async () => ({
        settings: { themeMode: 'light', pollIntervalSeconds: 5 },
        accounts: { accounts: [], currentSession: null },
        cdp: { connected: true, port: 9222 },
      }),
    }),
  };

  const sandbox = {
    window: win,
    document: doc,
    URLSearchParams,
    CustomEvent: win.CustomEvent,
    MutationObserver: win.MutationObserver,
    fetch: win.fetch,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(modalSrc, sandbox);

  // 1. On initial load, NO bottom-left floating trigger exists and native settings button is untouched
  assert.equal(doc.getElementById('agy-gauge-settings-trigger'), null);
  assert.equal(nativeSettingsBtn.style.display, '');
  assert.equal(doc.getElementById('agy-gauge-settings-host'), null);

  // 2. User manually opens native Settings -> agy-gauge nav item is appended, default native content stays visible
  nativeSettingsBtn.click();
  win.__AGY_GAUGE_SETTINGS__.syncNativeSettings();
  const injectedNav = doc.getElementById('agy-gauge-native-nav-item');
  assert.ok(injectedNav, 'should inject agy-gauge nav item into native Settings nav');
  assert.equal(mountedDialog.navCol.children.length, 5);
  assert.equal(mountedDialog.contentPane.style.display, 'block');
  assert.equal(mountedDialog.dlg.getAttribute('data-agy-gauge-tab-active'), null);

  // 3. Clicking agy-gauge nav item hides native content pane and mounts embedded settings host
  injectedNav.click();
  assert.equal(mountedDialog.contentPane.style.display, 'none');
  assert.equal(mountedDialog.dlg.getAttribute('data-agy-gauge-tab-active'), '1');
  assert.equal(injectedNav.getAttribute('data-active'), '1');
  const embeddedHost = doc.getElementById('agy-gauge-settings-host');
  assert.ok(embeddedHost);
  assert.equal(embeddedHost.getAttribute('data-mode'), 'embedded');
  assert.equal(embeddedHost.getAttribute('data-external-close'), '1');

  // 4. Clicking a native nav item (e.g. Account) restores native content pane and deactivates agy-gauge
  mountedDialog.navButtons[1].click();
  assert.equal(mountedDialog.contentPane.style.display, 'block');
  assert.equal(mountedDialog.dlg.getAttribute('data-agy-gauge-tab-active'), null);
  assert.equal(injectedNav.getAttribute('data-active'), null);
  assert.equal(doc.getElementById('agy-gauge-settings-host'), null);

  // 5. Closing dialog and calling open('accounts') triggers native Settings button and auto-selects agy-gauge
  mountedDialog.dlg.remove();
  mountedDialog = null;
  win.__AGY_GAUGE_SETTINGS__.syncNativeSettings();
  win.__AGY_GAUGE_SETTINGS__.open('accounts');
  assert.ok(mountedDialog, 'open() should trigger native settings button');
  win.__AGY_GAUGE_SETTINGS__.syncNativeSettings();
  assert.equal(mountedDialog.contentPane.style.display, 'none');
  assert.equal(mountedDialog.dlg.getAttribute('data-agy-gauge-tab-active'), '1');

  // 6. destroy() cleanly restores native content pane display and removes injected DOM
  win.__AGY_GAUGE_SETTINGS__.destroy();
  assert.equal(mountedDialog.contentPane.style.display, 'block');
  assert.equal(doc.getElementById('agy-gauge-native-nav-item'), null);
  assert.equal(doc.getElementById('agy-gauge-native-settings-style'), null);
  assert.equal(doc.getElementById('agy-gauge-settings-host'), null);

  // 7. Edge cases: ignore non-Settings dialogs, match Chinese Settings dialog with inner close btn, and fallback modal when no trigger exists
  const doc2 = {
    documentElement: new MiniElement('html'),
    head: new MiniElement('head'),
    body: new MiniElement('body'),
    createElement: (tag) => new MiniElement(tag),
    getElementById: (id) => doc2.documentElement.getElementById(id),
    querySelector: (sel) => doc2.documentElement.querySelector(sel),
    querySelectorAll: (sel) => doc2.documentElement.querySelectorAll(sel),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  doc2.documentElement.appendChild(doc2.head);
  doc2.documentElement.appendChild(doc2.body);

  // Override isConnected root for doc2 elements
  const origProto = MiniElement.prototype;
  const makeEl2 = (tag) => {
    const el = new MiniElement(tag);
    Object.defineProperty(el, 'isConnected', {
      get() {
        let cur = this;
        while (cur) {
          if (cur === doc2.documentElement) return true;
          cur = cur.parentElement;
        }
        return false;
      },
    });
    return el;
  };
  doc2.documentElement = makeEl2('html');
  doc2.head = makeEl2('head');
  doc2.body = makeEl2('body');
  doc2.createElement = makeEl2;
  doc2.documentElement.appendChild(doc2.head);
  doc2.documentElement.appendChild(doc2.body);

  // Unrelated confirmation dialog MUST NOT be injected
  const confirmDlg = makeEl2('div');
  confirmDlg.setAttribute('role', 'dialog');
  confirmDlg.setRect({ left: 200, top: 150, width: 460, height: 280 });
  const cLeft = makeEl2('div');
  cLeft.setRect({ left: 200, top: 150, width: 140, height: 280 });
  for (const label of ['Cancel', 'Confirm', 'Details']) {
    const b = makeEl2('button');
    b.textContent = label;
    cLeft.appendChild(b);
  }
  const cRight = makeEl2('div');
  cRight.setRect({ left: 340, top: 150, width: 320, height: 280 });
  confirmDlg.appendChild(cLeft);
  confirmDlg.appendChild(cRight);
  doc2.body.appendChild(confirmDlg);

  const win2 = { ...win, __AGY_GAUGE_SETTINGS__: undefined };
  vm.runInNewContext(modalSrc, { ...sandbox, window: win2, document: doc2 });

  assert.equal(doc2.getElementById('agy-gauge-native-nav-item'), null, 'must ignore unrelated dialogs');

  // Fallback centered modal when no native settings button or dialog exists
  win2.__AGY_GAUGE_SETTINGS__.open();
  const modalHost = doc2.getElementById('agy-gauge-settings-host');
  assert.ok(modalHost, 'open() should fall back to centered modal');
  assert.equal(modalHost.getAttribute('data-mode'), 'modal');
  win2.__AGY_GAUGE_SETTINGS__.close();
  assert.equal(doc2.getElementById('agy-gauge-settings-host'), null);

  // Chinese localized Settings dialog with close button inside content pane
  confirmDlg.remove();
  const zhDlg = makeEl2('div');
  zhDlg.setAttribute('role', 'dialog');
  zhDlg.setAttribute('aria-label', '设置');
  zhDlg.setRect({ left: 80, top: 40, width: 800, height: 560 });
  const zhNav = makeEl2('nav');
  zhNav.setRect({ left: 80, top: 40, width: 200, height: 560 });
  for (const label of ['通用', '账号', '模型', '快捷键']) {
    const b = makeEl2('button');
    b.textContent = label;
    zhNav.appendChild(b);
  }
  const zhContent = makeEl2('div');
  zhContent.style.display = 'flex';
  zhContent.setRect({ left: 280, top: 40, width: 600, height: 560 });
  let zhClosed = false;
  const zhInnerClose = makeEl2('button');
  zhInnerClose.setAttribute('aria-label', '关闭');
  zhInnerClose.addEventListener('click', () => { zhClosed = true; });
  zhContent.appendChild(zhInnerClose);
  zhDlg.appendChild(zhNav);
  zhDlg.appendChild(zhContent);
  doc2.body.appendChild(zhDlg);

  win2.__AGY_GAUGE_SETTINGS__.syncNativeSettings();
  const zhInjected = doc2.getElementById('agy-gauge-native-nav-item');
  assert.ok(zhInjected, 'should detect Chinese localized Settings dialog');
  zhInjected.click();
  const zhHost = doc2.getElementById('agy-gauge-settings-host');
  assert.equal(zhHost.getAttribute('data-show-embedded-close'), '1');
  win2.__AGY_GAUGE_SETTINGS__.close();
  assert.equal(zhClosed, true, 'embedded close() should restore content pane and click inner native close button');
  assert.equal(zhContent.style.display, 'flex');

  win2.__AGY_GAUGE_SETTINGS__.destroy();
  void origProto;
});

test('composer-overlay.js renders color-coded 5H/7D/context SVG rings with hover tips, centers pill with collision guard, and uses Scheme A fonts', () => {
  const overlaySrc = fs.readFileSync(
    path.resolve(process.cwd(), 'sidecars/monitor/ui/composer-overlay.js'),
    'utf8',
  );
  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'sidecars/monitor/ui/settings-modal.js'),
    'utf8',
  );

  // Scheme A font tokens + Google M3 Tonal Blue design tokens in both overlay & settings
  for (const src of [overlaySrc, modalSrc]) {
    assert.ok(src.includes('--font-ui: var(--font-sans, "Google Sans Flex"'));
    assert.ok(src.includes('--font-num: var(--font-mono, "Google Sans Code"'));
    assert.ok(src.includes('#0b57d0'), 'should define M3 Classic Blue light primary');
    assert.ok(src.includes('#c2e7ff'), 'should define M3 Tonal Blue secondary container');
    assert.ok(src.includes('#a8c7fa'), 'should define M3 Classic Blue dark primary');
    assert.ok(src.includes('#004a77'), 'should define M3 Dark secondary container');
    assert.ok(!src.includes('-apple-system, BlinkMacSystemFont, "Segoe UI"'));
  }

  // Isolated lowercase 5h/7d/ctx pods with true conic-gradient feathered rings + rich hover tooltip + update reminder controls; no cache timer UI
  assert.ok(overlaySrc.includes('id="q5hRing"'));
  assert.ok(overlaySrc.includes('id="q7dRing"'));
  assert.ok(overlaySrc.includes('id="cRing"'));
  assert.ok(overlaySrc.includes('conic-gradient(from 0deg'));
  assert.ok(overlaySrc.includes('<span class="u-lbl">5h</span>'));
  assert.ok(overlaySrc.includes('<span class="u-lbl">7d</span>'));
  assert.ok(overlaySrc.includes('<span class="u-lbl">ctx</span>'));
  assert.ok(overlaySrc.includes('id="q5hRingNum"'));
  assert.ok(overlaySrc.includes('id="q7dRingNum"'));
  assert.ok(overlaySrc.includes('id="cRingNum"'));
  assert.ok(overlaySrc.includes('id="hoverTip"'));
  assert.ok(overlaySrc.includes('id="pillUpdateDot"'));
  assert.ok(overlaySrc.includes('id="popUpdateBanner"'));
  assert.ok(modalSrc.includes('id="sAutoCheckUpdates"'));
  assert.ok(modalSrc.includes('id="mCheckUpdateBtn"'));
  assert.ok(modalSrc.includes('id="mInstallUpdateBtn"'));
  assert.ok(!overlaySrc.includes('id="q5hVal"'));
  assert.ok(!overlaySrc.includes('id="q7dVal"'));
  assert.ok(!overlaySrc.includes('id="cDot"'));
  assert.ok(!overlaySrc.includes('id="popCacheTimer"'));
  assert.ok(!overlaySrc.includes('id="popResetBtn"'));
  assert.ok(!modalSrc.includes('id="sCacheTtl"'));

  // Minimal DOM harness for composer-overlay.js runtime verification
  class OverlayEl {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.children = [];
      this.parentElement = null;
      this.attributes = new Map();
      this.style = {
        display: '',
        position: '',
        _cssText: '',
        get cssText() { return this._cssText; },
        set cssText(v) {
          this._cssText = String(v);
          const dm = this._cssText.match(/display\s*:\s*([^;]+)/i);
          if (dm) this.display = dm[1].trim();
          const pm = this._cssText.match(/position\s*:\s*([^;]+)/i);
          if (pm) this.position = pm[1].trim();
        },
      };
      this._rect = { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
      this.textContent = '';
      this.checked = false;
      this.value = '';
      this.max = '';
      this.shadowRoot = null;
      this._classSet = new Set();
      this.classList = {
        add: (...c) => c.forEach((x) => this._classSet.add(x)),
        remove: (...c) => c.forEach((x) => this._classSet.delete(x)),
        contains: (x) => this._classSet.has(x),
        toggle: (x, f) => {
          const on = f === undefined ? !this._classSet.has(x) : Boolean(f);
          if (on) this._classSet.add(x);
          else this._classSet.delete(x);
        },
      };
    }
    get id() { return this.attributes.get('id') || ''; }
    set id(v) { this.attributes.set('id', String(v)); }
    get className() { return Array.from(this._classSet).join(' '); }
    set className(v) { this._classSet = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i >= 0 && i + 1 < this.parentElement.children.length ? this.parentElement.children[i + 1] : null;
    }
    set innerHTML(html) {
      this._innerHTML = String(html);
      const ids = [...this._innerHTML.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
      for (const id of ids) {
        if (!this.getElementById(id)) {
          const ch = new OverlayEl('span');
          ch.id = id;
          this.appendChild(ch);
        }
      }
    }
    get innerHTML() { return this._innerHTML || ''; }
    setRect(r) { this._rect = { ...r, right: r.left + r.width, bottom: r.top + r.height }; }
    getBoundingClientRect() { return this._rect; }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    removeAttribute(k) { this.attributes.delete(k); }
    attachShadow() { this.shadowRoot = new OverlayEl('shadow-root'); return this.shadowRoot; }
    appendChild(ch) {
      if (ch.parentElement) ch.remove();
      ch.parentElement = this;
      this.children.push(ch);
      return ch;
    }
    insertBefore(ch, ref) {
      if (ch.parentElement) ch.remove();
      ch.parentElement = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(ch);
      else this.children.splice(idx, 0, ch);
      return ch;
    }
    insertAdjacentElement(pos, el) {
      if (pos === 'afterend' && this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        this.parentElement.insertBefore(el, this.parentElement.children[idx + 1] || null);
      }
      return el;
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx !== -1) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    contains(n) {
      let cur = n;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(sel) {
      return sel.split(',').some((raw) => {
        const s = raw.trim();
        if (!s) return false;
        if (s.startsWith('#')) return this.id === s.slice(1);
        if (s.startsWith('[')) {
          const m = s.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
          if (!m) return false;
          const v = this.getAttribute(m[1]);
          return m[2] === undefined ? v !== null : v === m[2];
        }
        return this.tagName === s.toUpperCase();
      });
    }
    _walk(out = []) {
      for (const ch of this.children) {
        out.push(ch);
        ch._walk(out);
      }
      return out;
    }
    getElementById(id) { return this._walk().find((n) => n.id === id) || null; }
    querySelectorAll(sel) { return this._walk().filter((n) => n.matches(sel)); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    addEventListener() {}
    removeEventListener() {}
  }

  const doc = {
    documentElement: new OverlayEl('html'),
    head: new OverlayEl('head'),
    body: new OverlayEl('body'),
    visibilityState: 'visible',
    createElement: (t) => new OverlayEl(t),
    getElementById: (id) => doc.documentElement.getElementById(id),
    querySelector: (s) => doc.documentElement.querySelector(s),
    querySelectorAll: (s) => doc.documentElement.querySelectorAll(s),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  // Build simulated composer card + textarea + asymmetric toolbar (wide left model selector, compact right send group)
  const wrapper = new OverlayEl('div');
  const composerCard = new OverlayEl('div');
  composerCard.setRect({ left: 100, top: 600, width: 800, height: 120 });

  const input = new OverlayEl('textarea');
  input.setRect({ left: 116, top: 616, width: 768, height: 50 });
  composerCard.appendChild(input);

  const toolbar = new OverlayEl('div');
  toolbar.style.display = 'flex';
  toolbar.setRect({ left: 116, top: 676, width: 768, height: 32 });

  const leftBtn = new OverlayEl('button');
  leftBtn.setRect({ left: 116, top: 676, width: 210, height: 30 }); // ends at 326
  const rightBtn = new OverlayEl('button');
  rightBtn.setRect({ left: 784, top: 676, width: 100, height: 30 }); // starts at 784
  toolbar.appendChild(leftBtn);
  toolbar.appendChild(rightBtn);
  composerCard.appendChild(toolbar);
  wrapper.appendChild(composerCard);
  doc.body.appendChild(wrapper);

  const win = {
    innerWidth: 1200,
    innerHeight: 800,
    location: { origin: 'http://127.0.0.1:18765', pathname: '/c/test', search: '' },
    URLSearchParams,
    CustomEvent: class CustomEvent { constructor(t, i) { this.type = t; this.detail = i?.detail; } },
    MutationObserver: class MutationObserver { observe() {} disconnect() {} },
    ResizeObserver: class ResizeObserver { observe() {} disconnect() {} },
    getComputedStyle: (el) => ({
      display: el.style?.display || 'block',
      position: el.style?.position || 'static',
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    fetch: async () => ({ ok: false, status: 503 }),
  };

  const capturedIntervals = [];
  vm.runInNewContext(overlaySrc, {
    window: win,
    document: doc,
    URLSearchParams,
    CustomEvent: win.CustomEvent,
    MutationObserver: win.MutationObserver,
    ResizeObserver: win.ResizeObserver,
    fetch: win.fetch,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: (fn, ms) => {
      capturedIntervals.push({ fn, ms });
      return capturedIntervals.length;
    },
    clearInterval: () => {},
  });

  const pillHost = doc.getElementById('agy-gauge-pill-host');
  assert.ok(pillHost);
  pillHost.setRect({ left: 370, top: 679, width: 260, height: 26 });

  // 1. Wide composer: exact geometric center (left: 50%) inside toolbar
  win.__AGY_GAUGE_OVERLAY__.syncLayout();
  assert.equal(pillHost.getAttribute('data-layout'), 'toolbar-centered');
  assert.equal(pillHost.parentElement, toolbar);
  assert.equal(toolbar.style.position, 'relative');
  assert.ok(pillHost.style.cssText.includes('position:absolute;left:50%;top:50%;transform:translate(-50%,-50%)'));

  // 2. Medium composer where exact 50% clips leftBtn, but gap fits -> toolbar-gap
  composerCard.setRect({ left: 100, top: 600, width: 640, height: 120 }); // center = 420
  toolbar.setRect({ left: 116, top: 676, width: 608, height: 32 });
  leftBtn.setRect({ left: 116, top: 676, width: 210, height: 30 }); // ends at 326 (> 420 - 130 - 8 = 282)
  rightBtn.setRect({ left: 624, top: 676, width: 100, height: 30 }); // gap = 298 >= 260 + 16
  win.__AGY_GAUGE_OVERLAY__.syncLayout();
  assert.equal(pillHost.getAttribute('data-layout'), 'toolbar-gap');
  assert.equal(pillHost.parentElement, toolbar);

  // 3. Narrow composer where gap cannot fit pill -> drops cleanly to centered below-composer row
  composerCard.setRect({ left: 100, top: 600, width: 460, height: 120 });
  toolbar.setRect({ left: 116, top: 676, width: 428, height: 32 });
  rightBtn.setRect({ left: 444, top: 676, width: 100, height: 30 }); // gap = 118 < 276
  win.__AGY_GAUGE_OVERLAY__.syncLayout();
  assert.equal(pillHost.getAttribute('data-layout'), 'below-composer');
  const belowBar = doc.getElementById('agy-gauge-below-bar');
  assert.ok(belowBar);
  assert.equal(pillHost.parentElement, belowBar);
  assert.equal(belowBar.style.display, 'flex');

  // 4. Widening back restores exact toolbar-centered mode and hides below-bar
  composerCard.setRect({ left: 100, top: 600, width: 800, height: 120 });
  toolbar.setRect({ left: 116, top: 676, width: 768, height: 32 });
  rightBtn.setRect({ left: 784, top: 676, width: 100, height: 30 });
  win.__AGY_GAUGE_OVERLAY__.syncLayout();
  assert.equal(pillHost.getAttribute('data-layout'), 'toolbar-centered');
  assert.equal(pillHost.parentElement, toolbar);
  assert.equal(belowBar.style.display, 'none');

  // 5. Isolated 5h/7d/ctx pods with true conic-gradient feathered rings, independent alert tinting, and active model pool selection
  win.__AGY_GAUGE_OVERLAY__.renderAll({
    mode: 'live',
    settings: { quotaWarnPercent: 30, quotaDangerPercent: 15, contextWarnTokens: 80_000, contextDangerTokens: 120_000, showComposerPill: true },
    quota: {
      buckets: [
        {
          group: 'Gemini Models',
          fiveHourPercent: 95,
          fiveHourSecondsUntilReset: 7200,
          weeklyPercent: 10,
          weeklySecondsUntilReset: 86400,
        },
        {
          group: 'Claude and GPT models',
          fiveHourPercent: 100,
          weeklyPercent: 24,
        },
      ],
    },
    context: { model: 'gemini-4-neon', currentTokens: 42_000, contextLimit: 200_000, latestCacheHitRate: 92 },
    accounts: { accounts: [], currentSession: null },
  });
  const q5hSeg = pillHost.shadowRoot.getElementById('q5hSeg');
  const q7dSeg = pillHost.shadowRoot.getElementById('q7dSeg');
  const q5hRing = pillHost.shadowRoot.getElementById('q5hRing');
  const q7dRing = pillHost.shadowRoot.getElementById('q7dRing');
  const q5hRingNum = pillHost.shadowRoot.getElementById('q5hRingNum');
  const q7dRingNum = pillHost.shadowRoot.getElementById('q7dRingNum');
  const q7dUnit = pillHost.shadowRoot.getElementById('q7dUnit');
  const cSeg = pillHost.shadowRoot.getElementById('cSeg');
  const cRing = pillHost.shadowRoot.getElementById('cRing');
  const cRingNum = pillHost.shadowRoot.getElementById('cRingNum');
  const tDot = pillHost.shadowRoot.getElementById('tDot');
  const tHitVal = pillHost.shadowRoot.getElementById('tHitVal');

  // 5h stays calm while ONLY 7d turns danger!
  assert.equal(q5hSeg.className, 'u-pod');
  assert.equal(q5hRing.getAttribute('data-tone'), 'ok');
  assert.ok(String(q5hRing.style.background).includes('conic-gradient(from 0deg'));
  assert.equal(q5hRingNum.textContent, '95');
  assert.equal(q7dSeg.className, 'u-pod danger');
  assert.equal(q7dRing.getAttribute('data-tone'), 'danger');
  assert.equal(q7dRingNum.textContent, '10');
  assert.ok(q5hSeg.getAttribute('title').includes('5h 剩余 95%'));
  assert.ok(q7dSeg.getAttribute('title').includes('7d 剩余 10%'));
  assert.equal(cSeg.className, 'u-pod');
  assert.equal(cRing.getAttribute('data-tone'), 'blue');
  assert.ok(String(cRing.style.background).includes('conic-gradient(from 0deg'));
  assert.equal(cRingNum.textContent, '21');
  assert.ok(cSeg.getAttribute('title').includes('42K / 200K (21%)'));
  assert.equal(tHitVal.textContent, '92%');
  assert.equal(tDot.className, 'dot');

  // Switching conversation to Claude automatically selects Claude & GPT quota pool!
  win.__AGY_GAUGE_OVERLAY__.renderAll({
    mode: 'live',
    settings: { quotaWarnPercent: 30, quotaDangerPercent: 15, contextWarnTokens: 80_000, contextDangerTokens: 120_000, showComposerPill: true },
    quota: {
      buckets: [
        { group: 'Gemini Models', fiveHourPercent: 95, weeklyPercent: 82 },
        { group: 'Claude and GPT models', fiveHourPercent: 100, weeklyPercent: 25 },
      ],
    },
    context: { model: 'claude-opus-5-5', currentTokens: 90_000, contextLimit: 200_000, latestCacheHitRate: 35 },
    accounts: { accounts: [], currentSession: null },
  });
  assert.equal(q5hSeg.className, 'u-pod'); // 100% stays calm
  assert.equal(q5hRingNum.textContent, '100');
  assert.equal(q5hRing.style.background, 'rgba(var(--rgb-ok), 0.9)'); // seamless full ring
  assert.ok(q5hSeg.getAttribute('title').includes('Claude and GPT models'));
  assert.equal(q7dSeg.className, 'u-pod warn'); // ONLY 7d turns amber warn
  assert.equal(q7dRing.getAttribute('data-tone'), 'warn');
  assert.equal(q7dRingNum.textContent, '25');
  assert.equal(cSeg.className, 'u-pod warn');
  assert.equal(cRing.getAttribute('data-tone'), 'warn');
  assert.equal(cRingNum.textContent, '45');
  assert.equal(tHitVal.textContent, '35%');
  assert.equal(tDot.className, 'dot warn');

  // 0% depleted 5h + missing 7d + danger ctx
  win.__AGY_GAUGE_OVERLAY__.renderAll({
    mode: 'live',
    settings: { quotaWarnPercent: 30, quotaDangerPercent: 15, contextWarnTokens: 80_000, contextDangerTokens: 120_000, showComposerPill: true },
    quota: {
      buckets: [{ group: 'Gemini Models', fiveHourPercent: 0, weeklyPercent: null }],
    },
    context: { currentTokens: 140_000, contextLimit: 200_000, latestCacheHitRate: null },
    accounts: { accounts: [], currentSession: null },
  });
  assert.equal(q5hSeg.className, 'u-pod danger');
  assert.equal(q5hRing.getAttribute('data-tone'), 'danger');
  assert.equal(q5hRing.style.background, 'rgba(var(--rgb-danger), var(--ring-depleted-a))');
  assert.equal(q5hRingNum.textContent, '0');
  assert.ok(q5hSeg.getAttribute('title').includes('5h 剩余 0%'));
  assert.equal(q7dSeg.className, 'u-pod');
  assert.equal(q7dRing.getAttribute('data-tone'), 'cold');
  assert.equal(q7dRingNum.textContent, '--');
  assert.equal(q7dUnit.classList.contains('hidden'), true);
  assert.equal(cSeg.className, 'u-pod danger');
  assert.equal(cRing.getAttribute('data-tone'), 'danger');
  assert.equal(cRingNum.textContent, '70');
  assert.equal(tHitVal.textContent, '--');
  assert.equal(tDot.className, 'dot cold');

  // Empty buckets & 0 context
  win.__AGY_GAUGE_OVERLAY__.renderAll({
    mode: 'live',
    settings: { quotaWarnPercent: 30, quotaDangerPercent: 15, contextWarnTokens: 80_000, contextDangerTokens: 120_000, showComposerPill: true },
    quota: { buckets: [] },
    context: { currentTokens: 0, contextLimit: 200_000, latestCacheHitRate: null },
    accounts: { accounts: [], currentSession: null },
  });
  assert.equal(q5hSeg.className, 'u-pod');
  assert.equal(q5hRing.getAttribute('data-tone'), 'cold');
  assert.equal(q5hRingNum.textContent, '--');
  assert.equal(cSeg.className, 'u-pod');
  assert.equal(cRing.getAttribute('data-tone'), 'blue');
  assert.equal(cRing.style.background, 'rgba(var(--rgb-blue), var(--ring-track-a))');
  assert.equal(cRingNum.textContent, '0');

  // 5b. Live 1-second clock & Release update dot/banner toggling
  const popHost = doc.getElementById('agy-gauge-popover-host');
  assert.ok(popHost);
  const popUpdatedAt = popHost.shadowRoot.getElementById('popUpdatedAt');
  assert.match(popUpdatedAt.textContent, /^\d{2}:\d{2}:\d{2}$/, 'clock should initialize immediately');
  popUpdatedAt.textContent = '00:00:00';
  const tickEntry = capturedIntervals.find((c) => c.ms === 1000);
  assert.ok(tickEntry, 'should register a 1000ms live clock interval');
  tickEntry.fn();
  assert.match(popUpdatedAt.textContent, /^\d{2}:\d{2}:\d{2}$/);
  assert.notEqual(popUpdatedAt.textContent, '00:00:00', '1s interval should refresh live clock');

  const pillUpdateDot = pillHost.shadowRoot.getElementById('pillUpdateDot');
  const popUpdateBanner = popHost.shadowRoot.getElementById('popUpdateBanner');
  win.__AGY_GAUGE_OVERLAY__.renderAll({
    mode: 'live',
    settings: { quotaWarnPercent: 30, quotaDangerPercent: 15, contextWarnTokens: 80_000, contextDangerTokens: 120_000, showComposerPill: true },
    quota: { buckets: [] },
    context: { currentTokens: 0, contextLimit: 200_000, latestCacheHitRate: null },
    accounts: { accounts: [], currentSession: null },
    update: {
      currentVersion: '0.3.0',
      hasUpdate: true,
      dismissed: false,
      canSelfInstall: true,
      latestRelease: {
        version: '0.4.0',
        summaryLine: '新增 Release 自动更新与每秒时钟',
        htmlUrl: 'https://github.com/zhyx01/agy-gauge/releases/tag/v0.4.0',
      },
    },
  });
  assert.equal(pillUpdateDot.classList.contains('hidden'), false, 'pill update dot should show when update available');
  assert.equal(popUpdateBanner.classList.contains('show'), true, 'popover update banner should show');
  assert.ok(pillUpdateDot.getAttribute('data-tip').includes('v0.4.0'));

  win.__AGY_GAUGE_OVERLAY__.renderAll({
    mode: 'live',
    settings: { quotaWarnPercent: 30, quotaDangerPercent: 15, contextWarnTokens: 80_000, contextDangerTokens: 120_000, showComposerPill: true },
    quota: { buckets: [] },
    context: { currentTokens: 0, contextLimit: 200_000, latestCacheHitRate: null },
    accounts: { accounts: [], currentSession: null },
    update: {
      currentVersion: '0.3.0',
      hasUpdate: true,
      dismissed: true,
      canSelfInstall: true,
      latestRelease: { version: '0.4.0', summaryLine: 'x', htmlUrl: 'https://github.com/zhyx01/agy-gauge/releases/tag/v0.4.0' },
    },
  });
  assert.equal(pillUpdateDot.classList.contains('hidden'), true, 'dismissed update should hide pill dot');
  assert.equal(popUpdateBanner.classList.contains('show'), false, 'dismissed update should hide banner');

  // 6. destroy() restores toolbar position and cleans up below-bar
  win.__AGY_GAUGE_DESTROY__();
  assert.equal(toolbar.style.position, '');
  assert.equal(doc.getElementById('agy-gauge-below-bar'), null);
});

test('detectDevToolsActivePort reads ephemeral port from DevToolsActivePort and skips invalid files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cdp-port-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  fs.writeFileSync(portFile, '59498\n/devtools/browser/test-id\n', 'utf8');
  assert.equal(detectDevToolsActivePort([path.join(tmpDir, 'missing'), portFile]), 59498);

  fs.writeFileSync(portFile, '0\n/devtools/browser/invalid\n', 'utf8');
  assert.equal(detectDevToolsActivePort([portFile]), null);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('CdpInjector filters out data:, devtools:, and self URLs', () => {
  const injector = new CdpInjector({ apiBaseUrl: 'http://127.0.0.1:59543' });
  assert.equal(
    injector.isAntigravityRenderer({
      type: 'page',
      url: 'http://127.0.0.1:59500/c/abc',
      webSocketDebuggerUrl: 'ws://127.0.0.1:59498/devtools/page/1',
    }),
    true,
  );
  assert.equal(
    injector.isAntigravityRenderer({
      type: 'page',
      url: 'data:text/html,<html></html>',
      webSocketDebuggerUrl: 'ws://127.0.0.1:59498/devtools/page/2',
    }),
    false,
  );
  assert.equal(
    injector.isAntigravityRenderer({
      type: 'page',
      url: 'devtools://devtools/bundled/inspector.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:59498/devtools/page/3',
    }),
    false,
  );
  assert.equal(
    injector.isAntigravityRenderer({
      type: 'page',
      url: 'http://127.0.0.1:59543/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:59498/devtools/page/4',
    }),
    false,
  );
});

test('HTTP server serves /preview, /settings-modal.js, /composer-overlay.js, and /api/accounts/* with CORS', async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const previewHtml = await fetch(`http://127.0.0.1:${port}/preview`).then((r) => r.text());
    assert.ok(previewHtml.includes('data-testid="settings-button"'));
    assert.ok(!previewHtml.includes('data-agy-bottom-left-slot'));

    const settingsModalRes = await fetch(`http://127.0.0.1:${port}/settings-modal.js`);
    assert.equal(settingsModalRes.status, 200);
    assert.equal(settingsModalRes.headers.get('access-control-allow-origin'), '*');

    const overlayRes = await fetch(`http://127.0.0.1:${port}/composer-overlay.js`);
    assert.equal(overlayRes.status, 200);
    assert.equal(overlayRes.headers.get('access-control-allow-origin'), '*');

    const accRes = await fetch(`http://127.0.0.1:${port}/api/accounts?mock=1`).then((r) => r.json());
    assert.equal(accRes.accounts.length, 2);
    assert.equal(accRes.currentSession.email, 'primary@example.com');

    const swRes = await fetch(`http://127.0.0.1:${port}/api/accounts/switch?mock=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'mock_acc_2' }),
    }).then((r) => r.json());
    assert.equal(swRes.ok, true);
    assert.equal(swRes.activeAccountId, 'mock_acc_2');

    const prepRes = await fetch(`http://127.0.0.1:${port}/api/accounts/prepare-add?mock=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: '备用 Pro' }),
    }).then((r) => r.json());
    assert.equal(prepRes.ok, true);

    const renameRes = await fetch(`http://127.0.0.1:${port}/api/accounts/rename?mock=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'mock_acc_1', label: '主 Pro' }),
    }).then((r) => r.json());
    assert.equal(renameRes.ok, true);

    const usageRes = await fetch(`http://127.0.0.1:${port}/api/usage?range=all&mock=1`).then((r) => r.json());
    assert.equal(usageRes.source, 'mock');
    assert.equal(usageRes.range, 'all');
    assert.ok(usageRes.totals.totalTokens > 0);
    assert.ok(usageRes.byModel.length > 0);
    assert.ok(usageRes.byDay.length >= 7);
    assert.ok(usageRes.cacheAnomalies.totalCount >= 2);
    assert.ok(usageRes.cacheAnomalies.clearedCount >= 1);
    assert.ok(usageRes.cacheAnomalies.droppedCount >= 1);
    assert.ok(usageRes.cacheAnomalies.wastedInputTokens > 0);
  } finally {
    server.close();
  }
});

test('parseQuotaSummaryResponse parses RetrieveUserQuotaSummary 5H+7D (including <6h 7D reset) and heals stale 5H via RPC', () => {
  const now = Date.now();
  const stale5hIso = new Date(now - 20 * 60 * 1000).toISOString();
  const fresh5hIso = new Date(now + 4 * 3600 * 1000).toISOString();
  const nearWeeklyIso = new Date(now + 3 * 3600 * 1000).toISOString(); // < 6h left on 7D window!
  const farWeeklyIso = new Date(now + 68 * 3600 * 1000).toISOString();

  const rawSummary = {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Models within this group: Gemini Neon, Gemini Carbon',
          buckets: [
            {
              bucketId: 'gemini-weekly',
              window: 'weekly',
              remainingFraction: 0.4512,
              resetTime: nearWeeklyIso,
            },
            {
              bucketId: 'gemini-5h',
              window: '5h',
              remainingFraction: 0.934,
              resetTime: stale5hIso,
            },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5',
          buckets: [
            {
              bucketId: '3p-weekly',
              window: 'weekly',
              remainingFraction: 0.3972,
              resetTime: farWeeklyIso,
            },
            {
              bucketId: '3p-5h',
              window: '5h',
              remainingFraction: 1,
            },
          ],
        },
      ],
    },
  };

  const summary = parseQuotaSummaryResponse(rawSummary, null, { planName: 'Google AI Pro', aiCredits: 500 });
  assert.equal(summary.source, 'ls-quota-summary');
  assert.equal(summary.buckets.length, 2);
  assert.equal(summary.buckets[0].weeklyPercent, 45.1);
  assert.equal(summary.buckets[0].weeklyResetTime, nearWeeklyIso);
  assert.equal(summary.buckets[0].windowType, '5H+7D');
  assert.ok(summary.buckets[0].weeklySecondsUntilReset > 2 * 3600 && summary.buckets[0].weeklySecondsUntilReset <= 3 * 3600 + 5);
  assert.equal(summary.buckets[1].fiveHourPercent, 100);
  assert.equal(summary.buckets[1].fiveHourResetTime, null);
  assert.equal(summary.buckets[1].weeklyPercent, 39.7);

  // Merge with fresher GetUserStatus 5H -> stale past 5H gets healed while 7D stays intact
  const rpcQuota = parseUserStatusQuota(
    {
      userStatus: {
        userTier: { name: 'Google AI Pro' },
        planStatus: { availablePromptCredits: 500 },
        cascadeModelConfigData: {
          clientModelConfigs: [
            { label: 'Gemini Neon (High)', quotaInfo: { remainingFraction: 0.868, resetTime: fresh5hIso } },
          ],
        },
      },
    },
    null,
  );
  const merged = mergeQuotaSources(rpcQuota, summary);
  assert.equal(merged.source, 'ls-rpc+quota-summary');
  assert.equal(merged.buckets[0].fiveHourPercent, 86.8);
  assert.equal(merged.buckets[0].fiveHourResetTime, fresh5hIso);
  assert.equal(merged.buckets[0].weeklyPercent, 45.1);
  assert.equal(merged.buckets[0].weeklyResetTime, nearWeeklyIso);
});

test('AccountManager isolates plugin OAuth targets, unwraps go-keyring-base64, clears scope, and supports prepareAddAccount + rename + reconcile', async () => {
  assert.equal(isAntigravityAuthTarget('gemini:antigravity'), true);
  assert.equal(isAntigravityAuthTarget('gemini:antigravity-unified'), true);
  assert.equal(isAntigravityAuthTarget('gemini:antigravity-u1234'), true);
  assert.equal(isAntigravityAuthTarget('antigravity.plugins:uf407150651db43b1/oauth2:7df3395843dd0845@1'), false);
  assert.equal(isAntigravityAuthTarget('antigravity-remote-control:mesh-client-identity-antigravity-abc'), false);

  const innerJson = JSON.stringify({
    token: { refresh_token: 'rt-wrapped-1', access_token: 'at-1' },
    id_token_email: 'pro1@gmail.com',
  });
  const goKeyringBlob = Buffer.from(
    `go-keyring-base64:${Buffer.from(innerJson, 'utf8').toString('base64')}`,
    'utf8',
  ).toString('base64');
  const meta = parseCredentialBlobMeta(goKeyringBlob);
  assert.equal(meta.email, 'pro1@gmail.com');
  assert.equal(meta.hasUsableToken, true);
  assert.ok(meta.refreshHash.length === 12);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-iso-home-'));
  const tmpAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-iso-appdata-'));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-iso-vault-'));
  const agyDir = path.join(tmpAppData, 'Antigravity');
  fs.mkdirSync(agyDir, { recursive: true });
  const appStorageFile = path.join(agyDir, 'app_storage.json');
  const scopeFile = path.join(agyDir, 'credential-user-scope');
  fs.writeFileSync(
    appStorageFile,
    JSON.stringify({
      'agy.onboarding.lastLoginUsername': 'pro1@gmail.com',
      'agy.onboarding.lastLoginIsGcpTos': 'false',
    }),
    'utf8',
  );
  fs.writeFileSync(scopeFile, 'scope-1', 'utf8');

  const winStore = new Map([
    ['gemini:antigravity', { userName: 'antigravity', b64: goKeyringBlob }],
    ['antigravity.plugins:u1/oauth2:github', { userName: 'gh', b64: Buffer.from('{"secret":"GH"}').toString('base64') }],
  ]);
  const deleted = [];
  const credBridge = {
    read: async (t) => winStore.get(t)?.b64 || null,
    enumAll: async () => Object.fromEntries(winStore.entries()),
    write: async (b64, userName, target) => {
      winStore.set(target, { userName, b64 });
      return true;
    },
    remove: async (t) => {
      deleted.push(t);
      winStore.delete(t);
      return true;
    },
  };

  const mgr = new AccountManager({
    dataDir: tmpData,
    homeDir: tmpHome,
    appDataDir: tmpAppData,
    credBridge,
    relaunchFn: async () => ({ restarted: true, reason: 'mock' }),
  });

  // First-run reconcile auto-captures primary Pro account and ignores plugin OAuth
  const rec1 = await mgr.reconcileLiveSession({ email: 'pro1@gmail.com', planName: 'Google AI Pro' });
  assert.equal(rec1.status, 'auto-captured-initial');
  assert.equal(mgr.vault.accounts.length, 1);

  // Rename account
  mgr.renameAccount(mgr.vault.accounts[0].id, '主力 Pro');
  assert.equal(mgr.vault.accounts[0].label, '主力 Pro');

  // Prepare adding 2nd Pro account: protects account 1, clears ONLY gemini:antigravity* + scope, preserves GitHub plugin OAuth!
  const prep = await mgr.prepareAddAccount({ label: '备用 Pro', email: 'pro1@gmail.com', restartDesktop: false });
  assert.equal(prep.ok, true);
  assert.equal(prep.backedUpEmail, 'pro1@gmail.com');
  assert.equal(fs.existsSync(scopeFile), false, 'credential-user-scope should be cleared');
  assert.equal(winStore.has('gemini:antigravity'), false);
  assert.equal(winStore.has('antigravity.plugins:u1/oauth2:github'), true, 'plugin OAuth must never be deleted');

  // Simulate user logging into 2nd Pro account -> reconcile auto-captures with pending alias!
  const pro2Blob = Buffer.from(
    JSON.stringify({ token: { refresh_token: 'rt-2' }, id_token_email: 'pro2@gmail.com' }),
    'utf8',
  ).toString('base64');
  winStore.set('gemini:antigravity', { userName: 'antigravity', b64: pro2Blob });
  const rec2 = await mgr.reconcileLiveSession({ email: 'pro2@gmail.com', planName: 'Google AI Pro' });
  assert.equal(rec2.status, 'auto-captured-new');
  assert.equal(mgr.vault.accounts.length, 2);
  const acc2 = mgr.vault.accounts.find((a) => a.email === 'pro2@gmail.com');
  assert.equal(acc2.label, '备用 Pro');
  assert.equal(mgr.vault.pendingAdd, null);

  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(tmpAppData, { recursive: true, force: true });
  fs.rmSync(tmpData, { recursive: true, force: true });
});

test('relaunch-worker performs post-exit credential write, scope cleanup, app_storage patch, and env scrubbing', async () => {
  const csv = [
    '"System Idle Process","0","Services","0","8 K"',
    '"Antigravity.exe","1234","Console","1","120,000 K"',
    '"language_server_windows_x64.exe","5678","Console","1","80,000 K"',
  ].join('\r\n');
  assert.deepEqual(parseTasklistCsv(csv), [1234, 5678]);

  const scrubbed = buildCleanLaunchEnv({
    PATH: 'C:\\Windows',
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: '--max-old-space-size=4096',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5000',
    ANTIGRAVITY_CSRF_TOKEN: 'secret',
    ANTIGRAVITY_SIDECAR_WEB_PORT: '18765',
  });
  assert.equal(scrubbed.PATH, 'C:\\Windows');
  assert.equal(scrubbed.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(scrubbed.ANTIGRAVITY_LS_ADDRESS, undefined);
  assert.equal(scrubbed.ANTIGRAVITY_SIDECAR_WEB_PORT, undefined);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-worker-test-'));
  const fakeExe = path.join(tmpDir, 'Antigravity.exe');
  fs.writeFileSync(fakeExe, '', 'utf8');
  const scopeFile = path.join(tmpDir, 'credential-user-scope');
  fs.writeFileSync(scopeFile, 'old-scope', 'utf8');
  const appStorage = path.join(tmpDir, 'app_storage.json');
  fs.writeFileSync(
    appStorage,
    JSON.stringify({
      'agy.onboarding.lastLoginUsername': 'old@gmail.com',
      'agy.onboarding.lastLoginIsGcpTos': 'false',
      'user.theme': 'dark',
    }),
    'utf8',
  );
  const ackPath = path.join(tmpDir, 'relaunch-ack.json');
  const jobPath = path.join(tmpDir, 'job.json');
  const switchId = '11111111-2222-3333-4444-555555555555';
  const order = [];
  let appRunning = true;
  let lsRunning = true;

  fs.writeFileSync(
    jobPath,
    JSON.stringify({
      format: 1,
      mode: 'switch',
      nonce: 'abcdef1234567890',
      switchId,
      requestedAt: Date.now(),
      targetExe: fakeExe,
      launchArgs: ['--remote-debugging-port=9222'],
      ackPath,
      targetEmail: 'new@gmail.com',
      targetIsGcpTos: true,
      targetSlot: 'classic',
      winCredEntries: [{ target: 'gemini:antigravity', userName: 'antigravity', b64: 'YWJj' }],
      deleteTargets: ['gemini:antigravity-unified'],
      clearScopePaths: [scopeFile],
      appStoragePath: appStorage,
    }),
    'utf8',
  );

  const res = await runRelaunchWorker(jobPath, {
    settleMs: 1,
    gracefulTimeoutMs: 50,
    forceTimeoutMs: 50,
    writerTimeoutMs: 50,
    postExitSettleMs: 1,
    verifyDelayMs: 1,
    pollMs: 5,
    allowAnyTargetForTest: true,
    listAppPids: () => (appRunning ? [1001] : []),
    listLsPids: () => (lsRunning ? [2002] : []),
    listWriterPids: () => (appRunning || lsRunning ? [1001] : []),
    gracefulClose: (pids) => {
      order.push(`close:${pids.join(',')}`);
      if (pids.includes(1001)) appRunning = false;
      if (pids.includes(2002)) lsRunning = false;
    },
    forceKill: () => {},
    writeWinCred: async (b64, user, target) => {
      assert.equal(appRunning, false, 'must write WinCred ONLY after Antigravity exited');
      assert.equal(lsRunning, false, 'must write WinCred ONLY after language_server exited');
      order.push(`write:${target}`);
      return true;
    },
    deleteWinCred: async (target) => {
      order.push(`del:${target}`);
      return true;
    },
    spawnProcess: (exe, args) => {
      order.push(`spawn:${path.basename(exe)}:${args.join(' ')}`);
      return { pid: process.pid, unref() {}, on() {} };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(fs.existsSync(jobPath), false, 'temporary job file must be scrubbed');
  assert.equal(fs.existsSync(scopeFile), false, 'scope file must be deleted after exit');
  const patchedStorage = JSON.parse(fs.readFileSync(appStorage, 'utf8'));
  assert.equal(patchedStorage['agy.onboarding.lastLoginUsername'], 'new@gmail.com');
  assert.equal(patchedStorage['agy.onboarding.lastLoginIsGcpTos'], 'true');
  assert.equal(patchedStorage['user.theme'], 'dark');
  assert.ok(order.indexOf('close:1001') < order.indexOf('write:gemini:antigravity'));
  assert.ok(order.indexOf('write:gemini:antigravity') < order.indexOf('spawn:Antigravity.exe:--remote-debugging-port=9222'));
  const ack = JSON.parse(fs.readFileSync(ackPath, 'utf8'));
  assert.equal(ack.appliedSwitchId, switchId);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('UsageAnalytics decodes protobuf SQLite conversation DBs, filters ranges, and preserves archive', async () => {
  // Build minimal valid protobuf buffers matching CortexStepGeneratorMetadata & steps.metadata
  const encVarint = (n) => {
    const out = [];
    let v = BigInt(n);
    while (v >= 0x80n) {
      out.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    out.push(Number(v));
    return Buffer.from(out);
  };
  const encFieldVarint = (num, val) => Buffer.concat([encVarint((num << 3) | 0), encVarint(val)]);
  const encFieldBytes = (num, buf) => Buffer.concat([encVarint((num << 3) | 2), encVarint(buf.length), buf]);
  const encFieldStr = (num, str) => encFieldBytes(num, Buffer.from(str, 'utf8'));

  const makeGenBlob = ({ model, input, cacheRead, output, thinking, stepIdx, reqId }) => {
    const usage = Buffer.concat([
      encFieldVarint(2, input),
      encFieldVarint(3, output),
      encFieldVarint(5, cacheRead),
      encFieldVarint(9, thinking),
    ]);
    const reqEntry = Buffer.concat([encFieldStr(1, 'request_id'), encFieldStr(2, reqId)]);
    const chat = Buffer.concat([
      encFieldBytes(4, usage),
      encFieldBytes(20, reqEntry),
      encFieldStr(21, model),
    ]);
    return Buffer.concat([encFieldBytes(1, chat), encFieldVarint(2, stepIdx)]);
  };

  const makeStepMeta = (tsMs) => {
    const ts = encFieldVarint(1, Math.floor(tsMs / 1000));
    return encFieldBytes(8, ts);
  };

  const sampleBlob = makeGenBlob({
    model: 'gemini-4-neon',
    input: 10_000,
    cacheRead: 80_000,
    output: 2_000,
    thinking: 500,
    stepIdx: 1,
    reqId: 'req-test-1',
  });
  const decoded = decodeGenerationMetadata(sampleBlob);
  assert.equal(decoded.modelName, 'gemini-4-neon');
  assert.equal(decoded.inputTokens, 10_000);
  assert.equal(decoded.cacheReadTokens, 80_000);
  assert.equal(decoded.outputTokens, 2_000);
  assert.equal(decoded.thinkingTokens, 500);
  assert.equal(decoded.requestId, 'req-test-1');

  const sqlite = await import('node:sqlite');
  const tmpConvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-usage-conv-'));
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-usage-data-'));
  const dbPath = path.join(tmpConvDir, 'conv-alpha.db');
  const db = new sqlite.DatabaseSync(dbPath);
  const nowMs = Date.now();
  const tenDaysAgoMs = nowMs - 10 * 86_400_000;
  try {
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, makeStepMeta(nowMs - 60_000));
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(2, makeStepMeta(tenDaysAgoMs));
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, sampleBlob);
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
      1,
      makeGenBlob({
        model: 'claude-opus-5-5',
        input: 5_000,
        cacheRead: 15_000,
        output: 1_000,
        thinking: 200,
        stepIdx: 2,
        reqId: 'req-test-2',
      }),
    );
  } finally {
    db.close();
  }

  const analytics = new UsageAnalytics({ dataDir: tmpDataDir, conversationDirs: [tmpConvDir] });
  const allSummary = analytics.getSummary({ range: 'all', bypassCache: true });
  assert.equal(allSummary.sqliteAvailable, true);
  assert.equal(allSummary.totals.totalTokens, 113_000);
  assert.equal(allSummary.totals.inputTokens, 15_000);
  assert.equal(allSummary.totals.cacheReadTokens, 95_000);
  assert.equal(allSummary.totals.outputTokens, 3_000);
  assert.equal(allSummary.totals.thinkingTokens, 700);
  assert.equal(allSummary.totals.requestCount, 2);
  assert.equal(allSummary.totals.conversationCount, 1);
  assert.equal(allSummary.byModel.length, 2);
  assert.equal(allSummary.byModel[0].displayName, 'Gemini 4 Neon');
  assert.equal(allSummary.byModel[1].displayName, 'Claude Opus 5.5');

  const todaySummary = analytics.getSummary({ range: 'today' });
  assert.equal(todaySummary.totals.totalTokens, 92_000);
  assert.equal(todaySummary.totals.requestCount, 1);

  // Even if the original .db is later removed, persisted archive preserves totals
  fs.unlinkSync(dbPath);
  const afterPrune = analytics.getSummary({ range: 'all', bypassCache: true });
  assert.equal(afterPrune.totals.totalTokens, 113_000);

  // Direct aggregation sanity check
  const emptyAgg = aggregateUsageEvents([], { range: '7d' });
  assert.equal(emptyAgg.totals.totalTokens, 0);
  assert.equal(emptyAgg.byDay.length, 7);

  fs.rmSync(tmpConvDir, { recursive: true, force: true });
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
});

test('detectCacheAnomalies flags cleared, dropped, and missed warm-window turns while ignoring cold gaps', () => {
  const t0 = Date.now() - 600_000;
  const events = [
    // Normal warm hit baseline
    { id: 'e1', conversationId: 'c1', timestampMs: t0, model: 'gemini-4-neon', inputTokens: 4_000, cacheReadTokens: 96_000, outputTokens: 1_000 },
    // 1) Normal warm continuation (NOT anomalous)
    { id: 'e2', conversationId: 'c1', timestampMs: t0 + 30_000, model: 'gemini-4-neon', inputTokens: 3_000, cacheReadTokens: 99_000, outputTokens: 1_000 },
    // 2) Dropped hit rate: 97.1% -> 8.0% within 40s
    { id: 'e3', conversationId: 'c1', timestampMs: t0 + 70_000, model: 'gemini-4-neon', inputTokens: 115_000, cacheReadTokens: 10_000, outputTokens: 1_000 },
    // 3) Re-warmed turn
    { id: 'e4', conversationId: 'c1', timestampMs: t0 + 100_000, model: 'gemini-4-neon', inputTokens: 5_000, cacheReadTokens: 120_000, outputTokens: 1_000 },
    // 4) Cleared cache: 96% -> 0% within 25s
    { id: 'e5', conversationId: 'c1', timestampMs: t0 + 125_000, model: 'gemini-4-neon', inputTokens: 130_000, cacheReadTokens: 0, outputTokens: 1_000 },
    // 5) Consecutive missed: still 0 cacheRead 20s later on cache-capable model
    { id: 'e6', conversationId: 'c1', timestampMs: t0 + 145_000, model: 'gemini-4-neon', inputTokens: 135_000, cacheReadTokens: 0, outputTokens: 1_000 },
    // 6) Cold gap (> 3 min later) -> NOT flagged as anomaly
    { id: 'e7', conversationId: 'c1', timestampMs: t0 + 400_000, model: 'gemini-4-neon', inputTokens: 140_000, cacheReadTokens: 0, outputTokens: 1_000 },
  ];

  const anom = detectCacheAnomalies(events);
  assert.equal(anom.totalCount, 3);
  assert.equal(anom.droppedCount, 1);
  assert.equal(anom.clearedCount, 1);
  assert.equal(anom.missedCount, 1);
  assert.equal(anom.evaluatedTurns, 5);
  assert.ok(anom.wastedInputTokens > 250_000);
  assert.equal(anom.items.length, 3);
  assert.equal(anom.recent.length, 3);
  assert.ok(anom.items.every((a) => typeof a.reason === 'string' && a.reason.length > 0 && a.curTotalInputTokens > 0));

  const agg = aggregateUsageEvents(events, { range: 'all' });
  assert.equal(agg.cacheAnomalies.totalCount, 3);
  assert.equal(agg.cacheAnomalies.items.length, 3);
  assert.equal(agg.byModel[0].anomalyCount, 3);

  // Verify both UI panels provide standalone anomaly sub-view & item detail toggle
  const overlaySrc = fs.readFileSync(path.resolve(process.cwd(), 'sidecars/monitor/ui/composer-overlay.js'), 'utf8');
  const modalSrc = fs.readFileSync(path.resolve(process.cwd(), 'sidecars/monitor/ui/settings-modal.js'), 'utf8');
  assert.ok(overlaySrc.includes('data-usage-subview="anomalies"'));
  assert.ok(overlaySrc.includes('data-anom-toggle='));
  assert.ok(modalSrc.includes('data-m-usage-subview="anomalies"'));
  assert.ok(modalSrc.includes('data-m-anom-toggle='));
});

test('relaunch-antigravity.cmd exists and targets relaunch-worker.mjs with standard relaunch-job.json', () => {
  const cmdPath = path.resolve(process.cwd(), 'sidecars/monitor/lib/relaunch-antigravity.cmd');
  assert.ok(fs.existsSync(cmdPath), 'relaunch-antigravity.cmd should exist');
  const content = fs.readFileSync(cmdPath, 'utf8');
  assert.ok(content.includes('relaunch-worker.mjs'));
  assert.ok(content.includes('relaunch-job.json'));
});

test('UpdateManager checks GitHub Releases, dismisses versions, safely self-updates runtime dir, and blocks git repo overwrite', async () => {
  assert.deepEqual(parseSemver('v0.4.1'), [0, 4, 1]);
  assert.equal(compareSemver('0.4.0', '0.3.9'), 1);
  assert.equal(compareSemver('0.3.0', 'v0.3.0'), 0);
  assert.equal(compareSemver('0.2.9', '0.3.0'), -1);

  const norm = normalizeGithubRelease({
    tag_name: 'v0.4.0',
    name: 'v0.4.0 Release',
    body: '## Highlights\n- 新增多机更新提醒\n- 每秒实时时钟',
    html_url: 'https://github.com/zhyx01/agy-gauge/releases/tag/v0.4.0',
    zipball_url: 'https://api.github.com/repos/zhyx01/agy-gauge/zipball/v0.4.0',
    assets: [
      {
        name: 'agy-gauge-0.4.0.zip',
        browser_download_url: 'https://github.com/zhyx01/agy-gauge/releases/download/v0.4.0/agy-gauge-0.4.0.zip',
      },
    ],
  });
  assert.equal(norm.version, '0.4.0');
  assert.equal(norm.summaryLine, 'Highlights');
  assert.ok(norm.zipUrl.endsWith('/agy-gauge-0.4.0.zip'));

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-upd-data-'));
  const tmpPlugin = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-upd-plugin-'));
  fs.mkdirSync(path.join(tmpPlugin, 'sidecars', 'monitor'), { recursive: true });
  fs.writeFileSync(path.join(tmpPlugin, 'plugin.json'), JSON.stringify({ name: 'agy-gauge', version: '0.3.0' }), 'utf8');
  fs.writeFileSync(path.join(tmpPlugin, 'sidecars', 'monitor', 'server.mjs'), '// old v0.3.0\n', 'utf8');
  fs.writeFileSync(path.join(tmpPlugin, 'sidecars', 'monitor', 'sidecar.json'), '{"preserve":true}\n', 'utf8');

  let fetchCalls = 0;
  let installedCallbackVersion = '';
  const mgr = new UpdateManager({
    dataDir: tmpData,
    pluginRoot: tmpPlugin,
    fetchReleaseFn: async () => {
      fetchCalls += 1;
      return {
        tag_name: 'v0.4.0',
        name: 'v0.4.0',
        body: '修复并新增 Release 更新提醒',
        html_url: 'https://github.com/zhyx01/agy-gauge/releases/tag/v0.4.0',
        zipball_url: 'https://api.github.com/repos/zhyx01/agy-gauge/zipball/v0.4.0',
      };
    },
    downloadZipFn: async (_url, zipPath) => {
      fs.writeFileSync(zipPath, Buffer.from('PK\x03\x04mockzip'));
    },
    extractZipFn: async (_zipPath, extractDir) => {
      const nested = path.join(extractDir, 'zhyx01-agy-gauge-abc123');
      fs.mkdirSync(path.join(nested, 'sidecars', 'monitor'), { recursive: true });
      fs.writeFileSync(path.join(nested, 'plugin.json'), JSON.stringify({ name: 'agy-gauge', version: '0.4.0' }), 'utf8');
      fs.writeFileSync(path.join(nested, 'sidecars', 'monitor', 'server.mjs'), '// upgraded v0.4.0\n', 'utf8');
    },
    onInstallComplete: ({ installedVersion }) => {
      installedCallbackVersion = installedVersion;
    },
  });

  // 1. Check detects newer release & TTL caches subsequent non-forced call
  const st1 = await mgr.checkForUpdates({ force: false });
  assert.equal(fetchCalls, 1);
  assert.equal(st1.checking, false);
  assert.equal(st1.hasUpdate, true);
  assert.equal(st1.currentVersion, '0.3.0');
  assert.equal(st1.latestRelease.version, '0.4.0');
  assert.equal(st1.canSelfInstall, true);

  await mgr.checkForUpdates({ force: false });
  assert.equal(fetchCalls, 1, 'should respect 6h TTL when force=false');

  // 2. Dismiss persists
  const stDismiss = mgr.dismissVersion('0.4.0');
  assert.equal(stDismiss.dismissed, true);
  const reloaded = new UpdateManager({ dataDir: tmpData, pluginRoot: tmpPlugin });
  assert.equal(reloaded.getPublicStatus().dismissed, true);

  // 3. Self-update extracts & copies files while preserving sidecar.json
  const installRes = await mgr.installLatestRelease();
  assert.equal(installRes.ok, true);
  assert.equal(installRes.installing, false);
  assert.equal(installRes.installedVersion, '0.4.0');
  assert.equal(installedCallbackVersion, '0.4.0');
  assert.equal(installRes.hasUpdate, false);
  assert.equal(fs.readFileSync(path.join(tmpPlugin, 'sidecars', 'monitor', 'server.mjs'), 'utf8'), '// upgraded v0.4.0\n');
  assert.equal(fs.readFileSync(path.join(tmpPlugin, 'sidecars', 'monitor', 'sidecar.json'), 'utf8'), '{"preserve":true}\n');

  // 4. Git repo protection refuses self-overwrite
  fs.mkdirSync(path.join(tmpPlugin, '.git'), { recursive: true });
  assert.equal(mgr.getPublicStatus().canSelfInstall, false);
  await assert.rejects(() => mgr.installLatestRelease(), /源码 Git 目录/);

  // 5. HTTP endpoints (/api/status, /api/update/check, /api/update/dismiss)
  const server = createServer({ customUpdateManager: mgr });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const statusRes = await fetch(`http://127.0.0.1:${port}/api/status?mock=1`).then((r) => r.json());
    assert.equal(statusRes.update.currentVersion, '0.4.0');

    const checkRes = await fetch(`http://127.0.0.1:${port}/api/update/check?refresh=1`).then((r) => r.json());
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.hasUpdate, false);

    const dismissRes = await fetch(`http://127.0.0.1:${port}/api/update/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: '0.4.0' }),
    }).then((r) => r.json());
    assert.equal(dismissRes.ok, true);
  } finally {
    server.close();
  }

  fs.rmSync(tmpData, { recursive: true, force: true });
  fs.rmSync(tmpPlugin, { recursive: true, force: true });
});

test('extractRunningTasks merges GetAllCascadeTrajectories and ConversationService/ListConversations cleanly', () => {
  const trajectoriesRes = {
    trajectorySummaries: {
      'conv-running-1': {
        status: 'CASCADE_RUN_STATUS_RUNNING',
        summary: 'Running via trajectories',
        annotations: { title: 'Task Alpha' },
        lastModifiedTime: '2026-12-30T07:50:00Z',
      },
      'conv-waiting-1': {
        status: 'CASCADE_RUN_STATUS_WAITING_FOR_USER',
        summary: 'Needs approval',
        lastModifiedTime: '2026-12-30T07:49:00Z',
      },
      'conv-idle-1': {
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: false,
        summary: 'Done task',
        lastModifiedTime: '2026-12-30T07:40:00Z',
      },
    },
  };

  const conversationsRes = {
    conversations: [
      {
        id: 'conv-running-1',
        annotations: { title: 'Task Alpha' },
        state: { runState: 'RUN_STATE_RUNNING', summary: 'Running via conv', updateTime: '2026-12-30T07:51:00Z' },
      },
      {
        id: 'conv-running-2',
        annotations: { title: 'Task Beta' },
        state: { runState: 'RUN_STATE_CANCELLING', summary: 'Cancelling task', updateTime: '2026-12-30T07:52:00Z' },
      },
      {
        id: 'conv-idle-1',
        annotations: { title: 'Done Task' },
        state: { runState: 'RUN_STATE_IDLE', summary: 'Done', updateTime: '2026-12-30T07:40:00Z' },
      },
    ],
  };

  const tasks = extractRunningTasks(trajectoriesRes, conversationsRes);
  assert.equal(tasks.length, 3);
  // Running tasks sorted before waiting, most recent first
  assert.equal(tasks[0].id, 'conv-running-2');
  assert.equal(tasks[0].state, 'running');
  assert.equal(tasks[0].title, 'Task Beta');
  assert.equal(tasks[1].id, 'conv-running-1');
  assert.equal(tasks[1].state, 'running');
  assert.equal(tasks[1].title, 'Task Alpha');
  assert.equal(tasks[2].id, 'conv-waiting-1');
  assert.equal(tasks[2].state, 'waiting');
  assert.equal(tasks[2].title, 'Needs approval');
});

test('sidebar loading setting, bootstrap injection, HTTP endpoints, and preview markup work end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sl-store-'));
  const store = new LocalStore(tmpDir);
  assert.equal(store.getSettings().showSidebarLoading, true);
  assert.equal(store.updateSettings({ showSidebarLoading: false }).showSidebarLoading, false);
  fs.rmSync(tmpDir, { recursive: true, force: true });

  const bootstrap = buildBootstrapScript({
    apiBaseUrl: 'http://127.0.0.1:18765',
    uiToken: 'tok',
    bootVersion: '0.5.0-1',
  });
  assert.ok(bootstrap.includes('/sidebar-loading.js'));
  assert.ok(bootstrap.includes('agy-gauge-sidebar-loader'));

  const previewHtml = fs.readFileSync(path.resolve(process.cwd(), 'sidecars/monitor/ui/preview.html'), 'utf8');
  assert.ok(previewHtml.includes('data-agy-sidebar-list'));
  assert.ok(previewHtml.includes('/sidebar-loading.js'));

  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const rt = await fetch(`http://127.0.0.1:${port}/api/running-tasks?mock=1`).then((r) => r.json());
    assert.equal(rt.mode, 'mock');
    assert.equal(typeof rt.showSidebarLoading, 'boolean');
    assert.ok(Array.isArray(rt.tasks) && rt.tasks.length >= 2);
    assert.equal(rt.tasks[0].state, 'running');

    const st = await fetch(`http://127.0.0.1:${port}/api/status?mock=1`).then((r) => r.json());
    assert.ok(Array.isArray(st.runningTasks) && st.runningTasks.length >= 2);

    const jsRes = await fetch(`http://127.0.0.1:${port}/sidebar-loading.js`);
    assert.equal(jsRes.status, 200);
    const jsBody = await jsRes.text();
    assert.ok(jsBody.includes('__AGY_GAUGE_SIDEBAR__'));
  } finally {
    server.close();
  }
});

test('sidebar-loading.js matches rows by ID and title, renders Scheme B bar + spinner/dot, and cleans up cleanly', async () => {
  const sidebarSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'sidecars/monitor/ui/sidebar-loading.js'),
    'utf8',
  );

  // MockNode also tracks paddingLeft for left-bar clearance assertions
  const sidebarSrcCheck = sidebarSrc.includes('savedPaddingLeft');
  assert.ok(sidebarSrcCheck);

  // Minimal DOM mock supporting sidebar-loading.js selectors, attributes, and child manipulation
  class MockNode {
    constructor(tagName = 'DIV', attrs = {}) {
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      this.attrs = new Map();
      this.style = { position: '', paddingLeft: '', paddingRight: '' };
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.textContent = '';
      this.innerHTML = '';
      this._rect = { left: 10, top: 10, width: 220, height: 34 };
      this.classList = {
        _set: new Set(),
        contains: (c) => this.classList._set.has(c),
        add: (c) => this.classList._set.add(c),
      };
      for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
    }
    get id() {
      return this.attrs.get('id') || '';
    }
    set id(v) {
      this.attrs.set('id', String(v));
    }
    get className() {
      return this.attrs.get('class') || '';
    }
    set className(v) {
      this.attrs.set('class', String(v));
      this.classList._set = new Set(String(v).split(/\s+/).filter(Boolean));
    }
    get firstChild() {
      return this.children[0] || null;
    }
    get childNodes() {
      const nodes = [];
      if (this.textContent) nodes.push({ nodeType: 3, nodeValue: this.textContent });
      return nodes.concat(this.children);
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === 'class') this.classList._set = new Set(String(v).split(/\s+/).filter(Boolean));
    }
    removeAttribute(k) {
      this.attrs.delete(k);
    }
    appendChild(ch) {
      ch.parentElement = this;
      ch.isConnected = this.isConnected;
      this.children.push(ch);
      return ch;
    }
    insertBefore(ch, ref) {
      ch.parentElement = this;
      ch.isConnected = this.isConnected;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(ch);
      else this.children.splice(idx, 0, ch);
      return ch;
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx !== -1) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
      this.isConnected = false;
    }
    contains(other) {
      if (other === this) return true;
      return this.children.some((c) => c.contains(other));
    }
    getBoundingClientRect() {
      return this._rect;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesSimpleSelector(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelector(sel) {
      if (sel.startsWith(':scope > ')) {
        const sub = sel.slice(':scope > '.length);
        return this.children.find((c) => matchesSimpleSelector(c, sub)) || null;
      }
      return this.querySelectorAll(sel)[0] || null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (matchesSimpleSelector(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
  }

  function matchesSingleSelector(el, raw) {
    const s = raw.trim();
    if (!s) return false;
    if (s.includes('[data-agy-gauge-owned="1"]')) {
      if (el.getAttribute('data-agy-gauge-owned') !== '1') return false;
    }
    if (s.startsWith('.agy-sl-bar')) return el.classList.contains('agy-sl-bar');
    if (s.startsWith('.agy-sl-indicator')) return el.classList.contains('agy-sl-indicator');
    if (s === '[data-agy-sidebar-list]') return el.getAttribute('data-agy-sidebar-list') !== null;
    if (s === '[data-agy-task-id]') return el.getAttribute('data-agy-task-id') !== null;
    if (s === '[data-conversation-id]') return el.getAttribute('data-conversation-id') !== null;
    if (s === '[data-cascade-id]') return el.getAttribute('data-cascade-id') !== null;
    if (s === 'a[href*="/c/"]') return el.tagName === 'A' && (el.getAttribute('href') || '').includes('/c/');
    if (s === '[role="dialog"]') return el.getAttribute('role') === 'dialog';
    if (s === '[aria-modal="true"]') return el.getAttribute('aria-modal') === 'true';
    if (s === '[data-agy-gauge-owned="1"]') return el.getAttribute('data-agy-gauge-owned') === '1';
    if (s === '[data-testid="settings-button"]') return el.getAttribute('data-testid') === 'settings-button';
    if (/^[a-z]+$/i.test(s)) return el.tagName === s.toUpperCase();
    return false;
  }

  function matchesSimpleSelector(el, sel) {
    return sel.split(',').some((part) => matchesSingleSelector(el, part));
  }

  const head = new MockNode('HEAD');
  const body = new MockNode('BODY');
  const html = new MockNode('HTML');
  html.appendChild(head);
  html.appendChild(body);

  const sidebarList = new MockNode('DIV', { 'data-agy-sidebar-list': '' });
  sidebarList._rect = { left: 0, top: 40, width: 230, height: 420 };
  const row1 = new MockNode('A', { href: '/c/id-run-1' });
  row1.textContent = 'Implement Sidebar Loading';
  const row2Wrap = new MockNode('DIV');
  row2Wrap._rect = { left: 8, top: 44, width: 220, height: 34 };
  const row2 = new MockNode('BUTTON');
  row2.textContent = 'Review Release Notes';
  row2Wrap.appendChild(row2);
  const row3 = new MockNode('A', { href: '/c/id-idle-3' });
  row3.textContent = 'Old Idle Task';
  sidebarList.appendChild(row1);
  sidebarList.appendChild(row2Wrap);
  sidebarList.appendChild(row3);
  body.appendChild(sidebarList);

  const listeners = new Map();
  const mockWin = {
    location: { origin: 'http://127.0.0.1:18765', pathname: '/c/id-run-1', search: '' },
    innerHeight: 800,
    __AGY_GAUGE_CONFIG__: { apiBaseUrl: 'http://127.0.0.1:18765', uiToken: '' },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    removeEventListener: (ev, fn) => {
      const list = listeners.get(ev);
      if (list) listeners.set(ev, list.filter((f) => f !== fn));
    },
    getComputedStyle: (el) => ({
      display: el === row1 || el === row2Wrap ? 'flex' : 'block',
      position: el.style.position || 'static',
      paddingLeft: el.style.paddingLeft || (el === row2Wrap ? '12px' : '0px'),
      paddingRight: el.style.paddingRight || '10px',
      backgroundColor: 'rgb(255, 255, 255)',
    }),
    requestAnimationFrame: (fn) => {
      fn();
      return 1;
    },
    cancelAnimationFrame: () => {},
  };

  const mockDoc = {
    documentElement: html,
    head,
    body,
    visibilityState: 'visible',
    createElement: (tag) => new MockNode(tag),
    getElementById: (id) => {
      const all = [html, ...html.querySelectorAll('style, div, a, button')];
      return all.find((n) => n.id === id) || null;
    },
    querySelector: (sel) => html.querySelector(sel),
    querySelectorAll: (sel) => html.querySelectorAll(sel),
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const ctx = {
    window: mockWin,
    document: mockDoc,
    URLSearchParams,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    fetch: async () => ({
      ok: true,
      json: async () => ({
        showSidebarLoading: true,
        themeMode: 'light',
        tasks: [
          { id: 'id-run-1', title: 'Implement Sidebar Loading', summary: '', state: 'running' },
          { id: 'id-wait-2', title: 'Review Release Notes', summary: '', state: 'waiting' },
        ],
      }),
    }),
    setTimeout: () => 1,
    clearTimeout: () => {},
  };

  vm.runInNewContext(sidebarSrc, ctx);
  await new Promise((r) => setImmediate(r));

  // Verify row1 matched by href ID (running, flex inline) & gets safe paddingLeft clearance (>= 10px)
  assert.equal(row1.getAttribute('data-agy-gauge-task-state'), 'running');
  assert.equal(row1.style.paddingLeft, '10px');
  assert.ok(row1.querySelector(':scope > .agy-sl-bar[data-agy-gauge-owned="1"]'));
  const ind1 = row1.querySelector(':scope > .agy-sl-indicator[data-agy-gauge-owned="1"]');
  assert.ok(ind1);
  assert.equal(ind1.getAttribute('data-state'), 'running');
  assert.equal(ind1.getAttribute('data-agy-gauge-sl-pos'), 'inline');
  assert.ok(ind1.innerHTML.includes('agy-sl-spinner'));

  // Verify row2 (0px inner button) promotes decoration to padded outer single-task row wrapper (row2Wrap, paddingLeft 12px)
  assert.equal(row2.getAttribute('data-agy-gauge-task-state'), null);
  assert.equal(row2Wrap.getAttribute('data-agy-gauge-task-state'), 'waiting');
  assert.equal(row2Wrap.style.paddingLeft, '');
  const ind2 = row2Wrap.querySelector(':scope > .agy-sl-indicator[data-agy-gauge-owned="1"]');
  assert.ok(ind2);
  assert.equal(ind2.getAttribute('data-state'), 'waiting');
  assert.equal(ind2.getAttribute('data-agy-gauge-sl-pos'), 'inline');
  assert.ok(ind2.innerHTML.includes('agy-sl-wait-dot'));

  assert.equal(row3.getAttribute('data-agy-gauge-task-state'), null);

  // Turning off showSidebarLoading via settings event removes decorations & restores styles
  for (const fn of listeners.get('agy-gauge:settings-updated') || []) {
    fn({ detail: { showSidebarLoading: false } });
  }
  assert.equal(row1.getAttribute('data-agy-gauge-task-state'), null);
  assert.equal(row1.style.paddingLeft, '');
  assert.equal(row2Wrap.getAttribute('data-agy-gauge-task-state'), null);
  assert.equal(mockWin.__AGY_GAUGE_SIDEBAR__.getState().decoratedCount, 0);

  // Re-enabling restores decorations, and destroy removes style + state
  for (const fn of listeners.get('agy-gauge:settings-updated') || []) {
    fn({ detail: { showSidebarLoading: true, themeMode: 'dark' } });
  }
  assert.equal(row1.getAttribute('data-agy-gauge-sl-theme'), 'dark');
  mockWin.__AGY_GAUGE_SIDEBAR__.destroy();
  assert.equal(mockWin.__AGY_GAUGE_SIDEBAR__, null);
  assert.equal(mockDoc.getElementById('agy-gauge-sidebar-loading-style'), null);
  assert.equal(row1.getAttribute('data-agy-gauge-task-state'), null);
});

test('resolveDownloadAcceptHeader avoids HTTP 415 on GitHub API zipball_url while supporting release assets', () => {
  assert.equal(
    resolveDownloadAcceptHeader('https://api.github.com/repos/zhyx01/agy-gauge/zipball/v0.5.1'),
    'application/vnd.github+json',
  );
  assert.equal(
    resolveDownloadAcceptHeader('https://codeload.github.com/zhyx01/agy-gauge/legacy.zip/refs/tags/v0.5.1'),
    '*/*',
  );
  assert.equal(
    resolveDownloadAcceptHeader('https://github.com/zhyx01/agy-gauge/releases/download/v0.5.1/agy-gauge-0.5.1.zip'),
    '*/*',
  );
  assert.equal(
    resolveDownloadAcceptHeader('https://release-assets.githubusercontent.com/github-production-release-asset/123'),
    '*/*',
  );
  assert.equal(
    resolveDownloadAcceptHeader('https://api.github.com/repos/zhyx01/agy-gauge/releases/assets/12345'),
    'application/octet-stream',
  );
});
