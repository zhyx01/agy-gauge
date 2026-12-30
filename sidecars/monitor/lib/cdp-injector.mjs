import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const DEFAULT_CDP_PORTS = [9222, 58321, 9229, 9333, 19222];

function getDefaultDevToolsActivePortPaths() {
  const home = os.homedir();
  const paths = [];
  if (process.platform === 'win32') {
    if (process.env.APPDATA) {
      paths.push(path.join(process.env.APPDATA, 'Antigravity', 'DevToolsActivePort'));
    }
    if (process.env.LOCALAPPDATA) {
      paths.push(path.join(process.env.LOCALAPPDATA, 'Antigravity', 'DevToolsActivePort'));
    }
    paths.push(path.join(home, 'AppData', 'Roaming', 'Antigravity', 'DevToolsActivePort'));
  } else if (process.platform === 'darwin') {
    paths.push(path.join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'));
  } else {
    paths.push(path.join(home, '.config', 'Antigravity', 'DevToolsActivePort'));
  }
  return Array.from(new Set(paths));
}

export function detectDevToolsActivePort(candidatePaths = null) {
  const files = candidatePaths || getDefaultDevToolsActivePortPaths();
  for (const filePath of files) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const firstLine = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)[0]?.trim() || '';
      const port = Number(firstLine);
      if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
        return port;
      }
    } catch {
      // ignore unreadable candidate path
    }
  }
  return null;
}

function httpGetJson(url, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('CDP HTTP timeout')));
    req.on('error', reject);
  });
}

async function detectRunningAntigravityCdpPort() {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='Antigravity.exe'\" | Select-Object -ExpandProperty CommandLine",
      ],
      { timeout: 3_000, windowsHide: true },
    );
    const m = (stdout || '').match(/--remote-debugging-port=(\d{2,5})/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function cdpSendCommands(wsUrl, commands, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const u = new URL(wsUrl);
    const host = u.hostname || '127.0.0.1';
    const port = Number(u.port || 80);
    const pathAndQuery = `${u.pathname}${u.search}`;
    const key = crypto.randomBytes(16).toString('base64');

    const socket = net.createConnection({ host, port, timeout: timeoutMs });
    let upgraded = false;
    let recvBuf = Buffer.alloc(0);
    const pendingIds = new Set(commands.map((_, i) => i + 1));
    const results = new Map();

    const cleanup = (err) => {
      socket.destroy();
      if (err) reject(err);
    };

    const sendFrame = (text) => {
      const payload = Buffer.from(text, 'utf8');
      const mask = crypto.randomBytes(4);
      const len = payload.length;
      let header;
      if (len < 126) {
        header = Buffer.alloc(2);
        header[0] = 0x81;
        header[1] = 0x80 | len;
      } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(len, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(len), 2);
      }
      const masked = Buffer.alloc(len);
      for (let i = 0; i < len; i++) {
        masked[i] = payload[i] ^ mask[i & 3];
      }
      socket.write(Buffer.concat([header, mask, masked]));
    };

    const parseFrames = () => {
      while (recvBuf.length >= 2) {
        const b0 = recvBuf[0];
        const b1 = recvBuf[1];
        const opcode = b0 & 0x0f;
        const isMasked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (recvBuf.length < 4) return;
          payloadLen = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (recvBuf.length < 10) return;
          payloadLen = Number(recvBuf.readBigUInt64BE(2));
          offset = 10;
        }

        const maskLen = isMasked ? 4 : 0;
        if (recvBuf.length < offset + maskLen + payloadLen) return;

        let payload = recvBuf.subarray(offset + maskLen, offset + maskLen + payloadLen);
        if (isMasked) {
          const maskKey = recvBuf.subarray(offset, offset + 4);
          const unmasked = Buffer.alloc(payloadLen);
          for (let i = 0; i < payloadLen; i++) {
            unmasked[i] = payload[i] ^ maskKey[i & 3];
          }
          payload = unmasked;
        }
        recvBuf = recvBuf.subarray(offset + maskLen + payloadLen);

        if (opcode === 0x08) {
          socket.end();
          return;
        }
        if (opcode === 0x01) {
          try {
            const msg = JSON.parse(payload.toString('utf8'));
            if (msg.id && pendingIds.has(msg.id)) {
              pendingIds.delete(msg.id);
              results.set(msg.id, msg);
              if (pendingIds.size === 0) {
                socket.end();
                resolve(results);
              }
            }
          } catch {
            // ignore non-JSON frame
          }
        }
      }
    };

    socket.on('connect', () => {
      const handshake = [
        `GET ${pathAndQuery} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n');
      socket.write(handshake);
    });

    socket.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      if (!upgraded) {
        const headerEnd = recvBuf.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const headerText = recvBuf.subarray(0, headerEnd).toString('utf8');
        if (!headerText.includes(' 101 ')) {
          return cleanup(new Error(`CDP WebSocket upgrade failed: ${headerText.split('\r\n')[0]}`));
        }
        upgraded = true;
        recvBuf = recvBuf.subarray(headerEnd + 4);
        commands.forEach((cmd, idx) => {
          sendFrame(JSON.stringify({ id: idx + 1, method: cmd.method, params: cmd.params || {} }));
        });
      }
      parseFrames();
    });

    socket.on('timeout', () => cleanup(new Error('CDP WebSocket timeout')));
    socket.on('error', cleanup);
  });
}

export function buildBootstrapScript({ apiBaseUrl, uiToken, bootVersion = '0.2.0' }) {
  const safeBase = JSON.stringify(apiBaseUrl);
  const safeToken = JSON.stringify(uiToken || '');
  const safeVer = JSON.stringify(String(bootVersion || '0.2.0'));
  return `(() => {
    try {
      const BASE = ${safeBase};
      const TOKEN = ${safeToken};
      const VER = ${safeVer};
      // Clean up any legacy agy-quota-guard or old bottom-left floating trigger DOM elements on upgrade
      for (const legacyId of [
        'agy-quota-guard-pill-host',
        'agy-quota-guard-popover-host',
        'agy-quota-guard-settings-trigger',
        'agy-quota-guard-settings-popover',
        'agy-quota-guard-below-bar',
        'agy-quota-settings-loader',
        'agy-quota-guard-loader',
        'agy-gauge-settings-trigger',
        'agy-gauge-settings-popover',
      ]) {
        const el = document.getElementById(legacyId);
        if (el) el.remove();
      }
      const prev = window.__AGY_GAUGE_CONFIG__ || null;
      if (window.__AGY_GAUGE_LOADED__) {
        if (prev && prev.apiBaseUrl === BASE && prev.uiToken === TOKEN && prev.bootVersion === VER) {
          return 'already-loaded';
        }
        window.__AGY_GAUGE_CONFIG__ = { apiBaseUrl: BASE, uiToken: TOKEN, bootVersion: VER };
        if (prev && prev.bootVersion === VER && typeof window.__AGY_GAUGE_RECONNECT__ === 'function') {
          window.__AGY_GAUGE_RECONNECT__({ apiBaseUrl: BASE, uiToken: TOKEN, bootVersion: VER });
          return 'reconnected';
        }
        if (typeof window.__AGY_GAUGE_DESTROY__ === 'function') {
          try { window.__AGY_GAUGE_DESTROY__(); } catch {}
        }
        for (const oldId of ['agy-gauge-settings-loader', 'agy-gauge-overlay-loader', 'agy-gauge-sidebar-loader']) {
          const oldEl = document.getElementById(oldId);
          if (oldEl) oldEl.remove();
        }
        window.__AGY_GAUGE_LOADED__ = false;
        window.__AGY_GAUGE_SETTINGS__ = null;
        window.__AGY_GAUGE_SIDEBAR__ = null;
      }
      window.__AGY_GAUGE_CONFIG__ = { apiBaseUrl: BASE, uiToken: TOKEN, bootVersion: VER };
      const q = (TOKEN ? '?token=' + encodeURIComponent(TOKEN) + '&v=' : '?v=') + Date.now();
      const loadScript = (id, path) => {
        const existing = document.getElementById(id);
        if (existing) existing.remove();
        const s = document.createElement('script');
        s.id = id;
        s.src = BASE + path + q;
        s.async = false;
        (document.head || document.documentElement).appendChild(s);
      };
      loadScript('agy-gauge-settings-loader', '/settings-modal.js');
      loadScript('agy-gauge-overlay-loader', '/composer-overlay.js');
      loadScript('agy-gauge-sidebar-loader', '/sidebar-loading.js');
      return 'injected';
    } catch (e) {
      return 'error:' + (e && e.message);
    }
  })();`;
}

export class CdpInjector {
  constructor({
    apiBaseUrl,
    uiToken = '',
    bootVersion = '0.2.0',
    ports = null,
    intervalMs = 5_000,
    devToolsActivePortPaths = null,
  }) {
    this.apiBaseUrl = apiBaseUrl;
    this.uiToken = uiToken;
    this.bootVersion = bootVersion;
    this.ports = ports || this.resolvePorts();
    this.devToolsActivePortPaths = devToolsActivePortPaths;
    this.intervalMs = intervalMs;
    this.timer = null;
    this.attachedTargets = new Map();
    this.lastStatus = { connected: false, port: null, injectedPages: 0, lastError: null };
  }

  resolvePorts() {
    const envPort = Number(process.env.ANTIGRAVITY_CDP_PORT || 0);
    const list = [];
    if (Number.isFinite(envPort) && envPort > 0) list.push(envPort);
    for (const p of DEFAULT_CDP_PORTS) {
      if (!list.includes(p)) list.push(p);
    }
    return list;
  }

  async discoverTargets() {
    const portsToTry = [...this.ports];
    const detected = await detectRunningAntigravityCdpPort();
    if (detected && !portsToTry.includes(detected)) {
      portsToTry.unshift(detected);
    }
    const activePort = detectDevToolsActivePort(this.devToolsActivePortPaths);
    if (activePort) {
      const idx = portsToTry.indexOf(activePort);
      if (idx !== -1) portsToTry.splice(idx, 1);
      portsToTry.unshift(activePort);
    }
    for (const port of portsToTry) {
      try {
        const targets = await httpGetJson(`http://127.0.0.1:${port}/json`, 1200);
        if (Array.isArray(targets)) {
          return { port, targets };
        }
      } catch {
        // try next port
      }
    }
    return { port: null, targets: [] };
  }

  isAntigravityRenderer(target) {
    if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
    const url = String(target.url || '');
    if (
      !url ||
      url.startsWith('devtools://') ||
      url.startsWith('data:') ||
      url.startsWith('about:') ||
      url.startsWith('chrome://') ||
      url.includes(this.apiBaseUrl)
    ) {
      return false;
    }
    return true;
  }

  async tick() {
    const { port, targets } = await this.discoverTargets();
    if (!port) {
      this.lastStatus = {
        connected: false,
        port: null,
        injectedPages: 0,
        lastError: '已作为内置插件运行，完全退出并重新打开 Antigravity 即可自动注入',
      };
      return this.lastStatus;
    }

    const pages = targets.filter((t) => this.isAntigravityRenderer(t));
    const activeIds = new Set(pages.map((p) => p.id));
    for (const id of Array.from(this.attachedTargets.keys())) {
      if (!activeIds.has(id)) this.attachedTargets.delete(id);
    }

    const sig = `${this.apiBaseUrl}|${this.uiToken}|${this.bootVersion}`;
    const bootstrap = buildBootstrapScript({
      apiBaseUrl: this.apiBaseUrl,
      uiToken: this.uiToken,
      bootVersion: this.bootVersion,
    });

    let injectedCount = 0;
    for (const page of pages) {
      if (this.attachedTargets.get(page.id) === sig) {
        injectedCount += 1;
        continue;
      }
      try {
        await cdpSendCommands(page.webSocketDebuggerUrl, [
          { method: 'Page.enable' },
          { method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: bootstrap } },
          { method: 'Runtime.evaluate', params: { expression: bootstrap, returnByValue: true } },
        ]);
        this.attachedTargets.set(page.id, sig);
        injectedCount += 1;
      } catch (err) {
        this.lastStatus.lastError = err.message;
      }
    }

    this.lastStatus = {
      connected: true,
      port,
      injectedPages: injectedCount,
      lastError: null,
    };
    return this.lastStatus;
  }

  start() {
    if (this.timer) return;
    this.tick().catch(() => {});
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, this.intervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
