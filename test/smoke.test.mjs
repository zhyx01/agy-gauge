import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { AccountManager } from '../sidecars/monitor/lib/account-manager.mjs';
import {
  buildBootstrapScript,
  CdpInjector,
  detectDevToolsActivePort,
} from '../sidecars/monitor/lib/cdp-injector.mjs';
import { parseContextAndCache, resolveActiveConversationId } from '../sidecars/monitor/lib/context-parser.mjs';
import {
  mergeQuotaSources,
  parseCliUsageOutput,
  parseUserStatusQuota,
} from '../sidecars/monitor/lib/quota-parser.mjs';
import { LocalStore, migrateLegacyDataIfNeeded } from '../sidecars/monitor/lib/store.mjs';
import { createServer } from '../sidecars/monitor/server.mjs';

test('LocalStore persists and clamps custom thresholds, toggles, and themeMode', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gauge-test-'));
  const store = new LocalStore(tmpDir);
  assert.equal(store.getSettings().pollIntervalSeconds, 5);
  const updated = store.updateSettings({
    contextWarnTokens: 90_000,
    contextDangerTokens: 80_000,
    showComposerPill: true,
    showQuotaSegment: false,
    autoRestartOnSwitch: false,
    themeMode: 'dark',
  });
  assert.equal(updated.contextWarnTokens, 90_000);
  assert.equal(updated.contextDangerTokens, 110_000);
  assert.equal(updated.showQuotaSegment, false);
  assert.equal(updated.autoRestartOnSwitch, false);
  assert.equal(updated.themeMode, 'dark');

  const invalidTheme = store.updateSettings({ themeMode: 'neon' });
  assert.equal(invalidTheme.themeMode, 'dark');

  const reloaded = new LocalStore(tmpDir);
  assert.equal(reloaded.getSettings().contextWarnTokens, 90_000);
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
      for (const tab of ['general', 'thresholds', 'accounts']) {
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

test('composer-overlay.js separates 5H/7D dots, centers pill geometrically with collision guard, and uses Scheme A fonts', () => {
  const overlaySrc = fs.readFileSync(
    path.resolve(process.cwd(), 'sidecars/monitor/ui/composer-overlay.js'),
    'utf8',
  );
  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'sidecars/monitor/ui/settings-modal.js'),
    'utf8',
  );

  // Scheme A font tokens in both overlay & settings
  for (const src of [overlaySrc, modalSrc]) {
    assert.ok(src.includes('--font-ui: var(--font-sans, "Google Sans Flex"'));
    assert.ok(src.includes('--font-num: var(--font-mono, "Google Sans Code"'));
    assert.ok(!src.includes('-apple-system, BlinkMacSystemFont, "Segoe UI"'));
  }

  // Separate 5H and 7D dot elements & compact SVG context ring; no cache timer UI
  assert.ok(overlaySrc.includes('id="q5hDot"'));
  assert.ok(overlaySrc.includes('id="q7dDot"'));
  assert.ok(overlaySrc.includes('id="cRingArc"'));
  assert.ok(!overlaySrc.includes('id="cDot"'));
  assert.ok(!overlaySrc.includes('cRingArc.className ='));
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
    setInterval: () => 1,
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

  // 5. Independent 5H/7D dots, SVG circular context ring, and cache hit dot
  win.__AGY_GAUGE_OVERLAY__.renderAll({
    mode: 'live',
    settings: { quotaWarnPercent: 30, quotaDangerPercent: 15, contextWarnTokens: 80_000, contextDangerTokens: 120_000, showComposerPill: true },
    quota: {
      buckets: [{ group: 'Gemini Models', fiveHourPercent: 95, weeklyPercent: 10 }],
    },
    context: { currentTokens: 42_000, contextLimit: 200_000, latestCacheHitRate: 92 },
    accounts: { accounts: [], currentSession: null },
  });
  const q5hDot = pillHost.shadowRoot.getElementById('q5hDot');
  const q7dDot = pillHost.shadowRoot.getElementById('q7dDot');
  const cSeg = pillHost.shadowRoot.getElementById('cSeg');
  const cRingArc = pillHost.shadowRoot.getElementById('cRingArc');
  const tDot = pillHost.shadowRoot.getElementById('tDot');
  const tHitVal = pillHost.shadowRoot.getElementById('tHitVal');
  assert.equal(pillHost.shadowRoot.getElementById('q5hVal').textContent, '95%');
  assert.equal(pillHost.shadowRoot.getElementById('q7dVal').textContent, '10%');
  assert.equal(q5hDot.className, 'dot'); // healthy green
  assert.equal(q7dDot.className, 'dot danger'); // critical red independently!
  assert.equal(cRingArc.getAttribute('class'), 'ctx-ring-arc');
  assert.ok(Number(cRingArc.getAttribute('stroke-dashoffset')) < 34 && Number(cRingArc.getAttribute('stroke-dashoffset')) > 30);
  assert.ok(cSeg.getAttribute('title').includes('42K / 200K (21%)'));
  assert.equal(tHitVal.textContent, '92%');
  assert.equal(tDot.className, 'dot'); // >= 50% healthy green

  win.__AGY_GAUGE_OVERLAY__.renderAll({
    mode: 'live',
    settings: { quotaWarnPercent: 30, quotaDangerPercent: 15, contextWarnTokens: 80_000, contextDangerTokens: 120_000, showComposerPill: true },
    quota: {
      buckets: [{ group: 'Gemini Models', fiveHourPercent: 25, weeklyPercent: null }],
    },
    context: { currentTokens: 90_000, contextLimit: 200_000, latestCacheHitRate: 35 },
    accounts: { accounts: [], currentSession: null },
  });
  assert.equal(pillHost.shadowRoot.getElementById('q5hVal').textContent, '25%');
  assert.equal(pillHost.shadowRoot.getElementById('q7dVal').textContent, '--');
  assert.equal(q5hDot.className, 'dot warn');
  assert.equal(q7dDot.className, 'dot cold');
  assert.equal(cRingArc.getAttribute('class'), 'ctx-ring-arc warn');
  assert.equal(tHitVal.textContent, '35%');
  assert.equal(tDot.className, 'dot warn'); // 1..49% warn yellow

  win.__AGY_GAUGE_OVERLAY__.renderAll({
    mode: 'live',
    settings: { quotaWarnPercent: 30, quotaDangerPercent: 15, contextWarnTokens: 80_000, contextDangerTokens: 120_000, showComposerPill: true },
    quota: {
      buckets: [{ group: 'Gemini Models', fiveHourPercent: 25, weeklyPercent: null }],
    },
    context: { currentTokens: 140_000, contextLimit: 200_000, latestCacheHitRate: null },
    accounts: { accounts: [], currentSession: null },
  });
  assert.equal(cRingArc.getAttribute('class'), 'ctx-ring-arc danger');
  assert.equal(tHitVal.textContent, '--');
  assert.equal(tDot.className, 'dot cold'); // missing -> cold gray

  win.__AGY_GAUGE_OVERLAY__.renderAll({
    mode: 'live',
    settings: { quotaWarnPercent: 30, quotaDangerPercent: 15, contextWarnTokens: 80_000, contextDangerTokens: 120_000, showComposerPill: true },
    quota: { buckets: [] },
    context: { currentTokens: 0, contextLimit: 200_000, latestCacheHitRate: null },
    accounts: { accounts: [], currentSession: null },
  });
  assert.equal(cRingArc.getAttribute('class'), 'ctx-ring-arc empty');
  assert.equal(cRingArc.getAttribute('stroke-dashoffset'), '40.84');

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
  } finally {
    server.close();
  }
});
