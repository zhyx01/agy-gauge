import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_OWNER = 'zhyx01';
const DEFAULT_REPO = 'agy-gauge';
const CHECK_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const REQUEST_TIMEOUT_MS = 8_000;
const DOWNLOAD_TIMEOUT_MS = 35_000;
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const ALLOWED_GITHUB_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export function parseSemver(raw) {
  const clean = String(raw || '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0];
  const parts = clean.split('.').map((p) => Number(p));
  if (parts.length === 0 || parts.some((n) => !Number.isInteger(n) || n < 0)) return null;
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

export function readInstalledPluginVersion(pluginRoot = path.resolve(__dirname, '..', '..', '..')) {
  try {
    const manifestPath = path.join(pluginRoot, 'plugin.json');
    if (fs.existsSync(manifestPath)) {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
      if (typeof parsed?.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    }
  } catch {
    // fallback
  }
  return '0.3.0';
}

function isAllowedGithubUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return u.protocol === 'https:' && ALLOWED_GITHUB_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function resolveEnvProxyUrl() {
  const raw =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    '';
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u;
  } catch {
    return null;
  }
}

/**
 * Proxy-aware HTTPS GET (works even when NODE_USE_ENV_PROXY=0 is set for local LS RPC):
 * tries direct HTTPS first, and falls back to HTTP CONNECT proxy tunnel if configured.
 */
function httpsGetBufferDirect(urlStr, { headers = {}, timeoutMs = REQUEST_TIMEOUT_MS, maxBytes = MAX_DOWNLOAD_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      {
        hostname: u.hostname,
        port: Number(u.port || 443),
        path: `${u.pathname}${u.search}`,
        method: 'GET',
        timeout: timeoutMs,
        headers: {
          'User-Agent': 'agy-gauge-updater',
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(new Error('Response exceeds max allowed size'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers || {},
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    req.end();
  });
}

function httpsGetBufferViaProxy(
  urlStr,
  proxyUrl,
  { headers = {}, timeoutMs = REQUEST_TIMEOUT_MS, maxBytes = MAX_DOWNLOAD_BYTES } = {},
) {
  return new Promise((resolve, reject) => {
    const target = new URL(urlStr);
    const targetPort = Number(target.port || 443);
    const connectReq = http.request({
      hostname: proxyUrl.hostname,
      port: Number(proxyUrl.port || 80),
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      timeout: timeoutMs,
      headers: {
        Host: `${target.hostname}:${targetPort}`,
      },
    });

    connectReq.on('timeout', () => connectReq.destroy(new Error('Proxy CONNECT timed out')));
    connectReq.on('error', reject);

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed: HTTP ${res.statusCode}`));
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: target.hostname,
      });
      const req = https.request(
        {
          hostname: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: 'GET',
          createConnection: () => tlsSocket,
          timeout: timeoutMs,
          headers: {
            'User-Agent': 'agy-gauge-updater',
            ...headers,
          },
        },
        (innerRes) => {
          const chunks = [];
          let total = 0;
          innerRes.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
              req.destroy(new Error('Response exceeds max allowed size'));
              return;
            }
            chunks.push(chunk);
          });
          innerRes.on('end', () => {
            resolve({
              statusCode: innerRes.statusCode || 0,
              headers: innerRes.headers || {},
              body: Buffer.concat(chunks),
            });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('Proxied HTTPS request timed out')));
      req.on('error', reject);
      req.end();
    });

    connectReq.end();
  });
}

export function resolveDownloadAcceptHeader(urlStr) {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    if (host === 'api.github.com') {
      if (/\/(zipball|tarball)(\/|$)/i.test(u.pathname)) {
        return 'application/vnd.github+json';
      }
      if (/\/releases\/assets\/\d+/i.test(u.pathname)) {
        return 'application/octet-stream';
      }
      return 'application/vnd.github+json';
    }
    return '*/*';
  } catch {
    return '*/*';
  }
}

async function fetchGithubBuffer(urlStr, options = {}, redirectDepth = 0) {
  if (redirectDepth > 5) throw new Error('Too many redirects');
  if (!isAllowedGithubUrl(urlStr)) {
    throw new Error(`Disallowed download URL host: ${urlStr}`);
  }
  const reqOptions = options.dynamicAccept
    ? {
        ...options,
        headers: {
          ...(options.headers || {}),
          Accept: resolveDownloadAcceptHeader(urlStr),
        },
      }
    : options;
  const proxyUrl = resolveEnvProxyUrl();
  let res;
  try {
    res = await httpsGetBufferDirect(urlStr, reqOptions);
  } catch (directErr) {
    if (!proxyUrl) throw directErr;
    res = await httpsGetBufferViaProxy(urlStr, proxyUrl, reqOptions);
  }
  if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
    const nextUrl = new URL(res.headers.location, urlStr).toString();
    return fetchGithubBuffer(nextUrl, options, redirectDepth + 1);
  }
  return res;
}

export function normalizeGithubRelease(raw, { owner = DEFAULT_OWNER, repo = DEFAULT_REPO } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const tagName = String(raw.tag_name || raw.name || '').trim();
  const parsed = parseSemver(tagName);
  if (!parsed) return null;
  const version = parsed.join('.');
  const htmlUrl =
    typeof raw.html_url === 'string' && isAllowedGithubUrl(raw.html_url)
      ? raw.html_url
      : `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(tagName)}`;

  // Prefer explicit .zip release asset if uploaded, otherwise use GitHub zipball_url
  let zipUrl = '';
  if (Array.isArray(raw.assets)) {
    const zipAsset = raw.assets.find(
      (a) =>
        a &&
        typeof a.browser_download_url === 'string' &&
        /\.zip$/i.test(String(a.name || '')) &&
        isAllowedGithubUrl(a.browser_download_url),
    );
    if (zipAsset) zipUrl = zipAsset.browser_download_url;
  }
  if (!zipUrl && typeof raw.zipball_url === 'string' && isAllowedGithubUrl(raw.zipball_url)) {
    zipUrl = raw.zipball_url;
  }
  if (!zipUrl) {
    zipUrl = `https://codeload.github.com/${owner}/${repo}/zip/refs/tags/${encodeURIComponent(tagName)}`;
  }

  const rawBody = String(raw.body || '').trim();
  const summaryLine =
    rawBody
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim())
      .find(Boolean) || '';

  return {
    version,
    tagName,
    name: String(raw.name || tagName).trim(),
    notes: rawBody.slice(0, 1200),
    summaryLine: summaryLine.slice(0, 140),
    htmlUrl,
    zipUrl,
    publishedAt: typeof raw.published_at === 'string' ? raw.published_at : null,
  };
}

function writeAtomicJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function copyRuntimeFilesSync(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'test') continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.name === 'sidecar.json' && fs.existsSync(destPath)) continue;
    if (entry.isDirectory()) {
      copyRuntimeFilesSync(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function findExtractedPluginRoot(extractDir) {
  const direct = path.join(extractDir, 'plugin.json');
  if (fs.existsSync(direct)) return extractDir;
  for (const entry of fs.readdirSync(extractDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const nested = path.join(extractDir, entry.name);
    if (fs.existsSync(path.join(nested, 'plugin.json'))) return nested;
  }
  return '';
}

async function extractZipToDir(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    const ps = `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`;
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      timeout: 25_000,
      windowsHide: true,
    });
    return;
  }
  await execFileAsync('unzip', ['-o', '-q', zipPath, '-d', destDir], { timeout: 25_000 });
}

export class UpdateManager {
  constructor({
    dataDir,
    pluginRoot = path.resolve(__dirname, '..', '..', '..'),
    owner = DEFAULT_OWNER,
    repo = DEFAULT_REPO,
    currentVersion = null,
    fetchReleaseFn = null,
    downloadZipFn = null,
    extractZipFn = null,
    onInstallComplete = null,
  } = {}) {
    this.dataDir = dataDir;
    this.pluginRoot = pluginRoot;
    this.owner = owner;
    this.repo = repo;
    this.currentVersion = currentVersion || readInstalledPluginVersion(pluginRoot);
    this.statePath = this.dataDir ? path.join(this.dataDir, 'update-state.json') : '';
    this.fetchReleaseFn = fetchReleaseFn;
    this.downloadZipFn = downloadZipFn;
    this.extractZipFn = extractZipFn || extractZipToDir;
    this.onInstallComplete = onInstallComplete;
    this.state = this.loadState();
    this.checking = false;
    this.installing = false;
    this.lastError = null;
  }

  loadState() {
    if (!this.statePath || !fs.existsSync(this.statePath)) {
      return { lastCheckedAt: 0, dismissedVersion: '', status: 'idle', latestRelease: null };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8').replace(/^\uFEFF/, ''));
      return {
        lastCheckedAt: Number(parsed?.lastCheckedAt || 0),
        dismissedVersion: typeof parsed?.dismissedVersion === 'string' ? parsed.dismissedVersion : '',
        status: typeof parsed?.status === 'string' ? parsed.status : 'idle',
        latestRelease: parsed?.latestRelease && typeof parsed.latestRelease === 'object' ? parsed.latestRelease : null,
      };
    } catch {
      return { lastCheckedAt: 0, dismissedVersion: '', status: 'idle', latestRelease: null };
    }
  }

  saveState() {
    if (!this.statePath) return;
    try {
      writeAtomicJson(this.statePath, this.state);
    } catch {
      // non-fatal
    }
  }

  getPublicStatus() {
    const latest = this.state.latestRelease;
    const hasUpdate = Boolean(latest?.version && compareSemver(latest.version, this.currentVersion) > 0);
    const dismissed = Boolean(hasUpdate && this.state.dismissedVersion === latest.version);
    const isGitRepo = fs.existsSync(path.join(this.pluginRoot, '.git'));
    return {
      currentVersion: this.currentVersion,
      hasUpdate,
      dismissed,
      checking: this.checking,
      installing: this.installing,
      status: hasUpdate ? 'update-available' : this.state.status || 'up-to-date',
      lastCheckedAt: this.state.lastCheckedAt || null,
      latestRelease: latest || null,
      repoUrl: `https://github.com/${this.owner}/${this.repo}/releases`,
      canSelfInstall: !isGitRepo,
      error: this.lastError,
    };
  }

  async checkForUpdates({ force = false } = {}) {
    if (this.checking) return this.getPublicStatus();
    const now = Date.now();
    if (!force && this.state.lastCheckedAt && now - this.state.lastCheckedAt < CHECK_TTL_MS) {
      return this.getPublicStatus();
    }

    this.checking = true;
    this.lastError = null;
    try {
      let rawRelease = null;
      let notFound = false;
      if (typeof this.fetchReleaseFn === 'function') {
        rawRelease = await this.fetchReleaseFn();
      } else {
        const apiUrl = `https://api.github.com/repos/${this.owner}/${this.repo}/releases/latest`;
        const res = await fetchGithubBuffer(apiUrl, {
          headers: { Accept: 'application/vnd.github+json' },
          timeoutMs: REQUEST_TIMEOUT_MS,
          maxBytes: 1024 * 1024,
        });
        if (res.statusCode === 404) {
          notFound = true;
        } else if (res.statusCode < 200 || res.statusCode >= 300) {
          throw new Error(`GitHub API HTTP ${res.statusCode}`);
        } else {
          rawRelease = JSON.parse(res.body.toString('utf8'));
        }
      }

      if (notFound) {
        this.state.lastCheckedAt = now;
        this.state.status = 'no-release';
        this.state.latestRelease = null;
        this.saveState();
      } else {
        const normalized = normalizeGithubRelease(rawRelease, { owner: this.owner, repo: this.repo });
        this.state.lastCheckedAt = now;
        this.state.latestRelease = normalized;
        this.state.status = normalized
          ? compareSemver(normalized.version, this.currentVersion) > 0
            ? 'update-available'
            : 'up-to-date'
          : 'no-release';
        this.saveState();
      }
    } catch (err) {
      this.lastError = err?.message || '检查更新失败';
      this.state.status = 'error';
    } finally {
      this.checking = false;
    }
    return this.getPublicStatus();
  }

  dismissVersion(version) {
    const clean = String(version || this.state.latestRelease?.version || '').trim().replace(/^v/i, '');
    if (clean) {
      this.state.dismissedVersion = clean;
      this.saveState();
    }
    return this.getPublicStatus();
  }

  async installLatestRelease() {
    if (this.installing) {
      throw new Error('正在下载并安装更新，请稍候');
    }
    if (fs.existsSync(path.join(this.pluginRoot, '.git'))) {
      throw new Error('当前正在源码 Git 目录中运行，请直接使用 git pull 与 node install.mjs 更新');
    }

    let status = this.getPublicStatus();
    if (!status.latestRelease) {
      status = await this.checkForUpdates({ force: true });
    }
    const release = status.latestRelease;
    if (!release || !release.zipUrl) {
      throw new Error('未找到可用的 GitHub Release 安装包');
    }
    if (compareSemver(release.version, this.currentVersion) <= 0) {
      return { ok: true, alreadyLatest: true, message: `当前已是最新版本 v${this.currentVersion}`, ...status };
    }

    this.installing = true;
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gauge-update-'));
    try {
      const zipPath = path.join(tmpBase, 'release.zip');
      const extractDir = path.join(tmpBase, 'extracted');

      if (typeof this.downloadZipFn === 'function') {
        await this.downloadZipFn(release.zipUrl, zipPath);
      } else {
        const dl = await fetchGithubBuffer(release.zipUrl, {
          dynamicAccept: true,
          timeoutMs: DOWNLOAD_TIMEOUT_MS,
          maxBytes: MAX_DOWNLOAD_BYTES,
        });
        if (dl.statusCode < 200 || dl.statusCode >= 300 || dl.body.length < 100) {
          throw new Error(`下载 Release 失败（HTTP ${dl.statusCode}）`);
        }
        fs.writeFileSync(zipPath, dl.body);
      }

      await this.extractZipFn(zipPath, extractDir);
      const srcRoot = findExtractedPluginRoot(extractDir);
      if (!srcRoot) {
        throw new Error('安装包中未找到 plugin.json，已中止更新');
      }

      const manifest = JSON.parse(fs.readFileSync(path.join(srcRoot, 'plugin.json'), 'utf8').replace(/^\uFEFF/, ''));
      if (manifest?.name !== 'agy-gauge') {
        throw new Error(`安装包插件名不匹配（${manifest?.name || 'unknown'}），已中止更新`);
      }
      if (!fs.existsSync(path.join(srcRoot, 'sidecars', 'monitor', 'server.mjs'))) {
        throw new Error('安装包缺少 sidecars/monitor/server.mjs，已中止更新');
      }

      // Copy updated files into installed plugin directory (preserves sidecar.json & all sidecar_data)
      copyRuntimeFilesSync(srcRoot, this.pluginRoot);

      this.currentVersion = String(manifest.version || release.version).trim();
      this.state.status = 'up-to-date';
      this.state.dismissedVersion = '';
      this.saveState();

      if (typeof this.onInstallComplete === 'function') {
        this.onInstallComplete({ installedVersion: this.currentVersion, release });
      }
    } finally {
      this.installing = false;
      try {
        fs.rmSync(tmpBase, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup failure
      }
    }

    return {
      ok: true,
      installedVersion: this.currentVersion,
      message: `已更新至 v${this.currentVersion}，正在热重启插件生效`,
      ...this.getPublicStatus(),
    };
  }
}

export function buildMockUpdateStatus() {
  return {
    currentVersion: '0.3.0',
    hasUpdate: false,
    dismissed: false,
    checking: false,
    installing: false,
    status: 'up-to-date',
    lastCheckedAt: Date.now(),
    latestRelease: null,
    repoUrl: `https://github.com/${DEFAULT_OWNER}/${DEFAULT_REPO}/releases`,
    canSelfInstall: true,
    error: null,
  };
}
