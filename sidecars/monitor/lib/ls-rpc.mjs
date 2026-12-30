import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const DEFAULT_SERVICE = 'exa.language_server_pb.LanguageServerService';

export function getLsConfig() {
  const address = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = (
    process.env.ANTIGRAVITY_CSRF_TOKEN ||
    process.env.ANTIGRAVITY_LS_CSRF_TOKEN ||
    ''
  ).trim();

  if (!address) {
    return { available: false, host: '', port: 0, address: '', csrfToken };
  }

  const lastColon = address.lastIndexOf(':');
  const host = lastColon > 0 ? address.slice(0, lastColon).replace(/^\[|\]$/g, '') : '127.0.0.1';
  const port = lastColon > 0 ? Number(address.slice(lastColon + 1)) : 0;

  return {
    available: Boolean(host && Number.isFinite(port) && port > 0),
    host,
    port,
    address,
    csrfToken,
  };
}

function sendConnectRequest({
  protocol,
  host,
  port,
  service = DEFAULT_SERVICE,
  method,
  body,
  csrfToken,
  timeoutMs,
}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body ?? {});
    const transport = protocol === 'https' ? https : http;
    const req = transport.request(
      {
        hostname: host,
        port,
        path: `/${service}/${method}`,
        method: 'POST',
        timeout: timeoutMs,
        rejectUnauthorized: false, // Antigravity loopback LS uses a self-signed cert
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'Connect-Protocol-Version': '1',
          ...(csrfToken
            ? {
                'X-Codeium-Csrf-Token': csrfToken,
                'x-antigravity-csrf-token': csrfToken,
              }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(text ? JSON.parse(text) : {});
            } catch (err) {
              reject(new Error(`Invalid JSON from ${method}: ${err.message}`));
            }
          } else {
            reject(new Error(`RPC ${method} failed with HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`RPC ${method} timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

export class LsRpcClient {
  constructor(options = {}) {
    this.timeoutMs = options.timeoutMs ?? 4_000;
    this.ttlMap = {
      GetUserStatus: 5_000,
      RetrieveUserQuotaSummary: 10_000,
      GetAvailableModels: 10_000,
      GetAllCascadeTrajectories: 2_000,
      ListConversations: 2_000,
      GetCascadeTrajectorySteps: 2_000,
      GetCascadeTrajectoryGeneratorMetadata: 2_000,
      ...(options.ttlMap || {}),
    };
    this.preferredProtocol = null; // auto-detected on first call
    this.cache = new Map();
    this.inflight = new Map();
  }

  invalidate(method) {
    if (!method) {
      this.cache.clear();
      return;
    }
    for (const key of this.cache.keys()) {
      if (key.startsWith(`${method}:`)) {
        this.cache.delete(key);
      }
    }
  }

  async call(method, body = {}, { bypassCache = false, service = DEFAULT_SERVICE } = {}) {
    const cfg = getLsConfig();
    if (!cfg.available) {
      throw new Error('ANTIGRAVITY_LS_ADDRESS is not set');
    }

    const cacheKey = `${service === DEFAULT_SERVICE ? '' : `${service}/`}${method}:${JSON.stringify(body)}`;
    const ttl = this.ttlMap[method] ?? 0;

    if (!bypassCache && ttl > 0) {
      const hit = this.cache.get(cacheKey);
      if (hit && Date.now() - hit.ts < ttl) {
        return hit.data;
      }
    }

    if (this.inflight.has(cacheKey)) {
      return this.inflight.get(cacheKey);
    }

    const promise = (async () => {
      const protocols = this.preferredProtocol
        ? [this.preferredProtocol, this.preferredProtocol === 'https' ? 'http' : 'https']
        : ['https', 'http'];

      let lastErr = null;
      for (const protocol of protocols) {
        try {
          const data = await sendConnectRequest({
            protocol,
            host: cfg.host,
            port: cfg.port,
            service,
            method,
            body,
            csrfToken: cfg.csrfToken,
            timeoutMs: this.timeoutMs,
          });
          this.preferredProtocol = protocol;
          if (ttl > 0) {
            this.cache.set(cacheKey, { ts: Date.now(), data });
          }
          return data;
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error(`RPC ${method} failed`);
    })();

    this.inflight.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      this.inflight.delete(cacheKey);
    }
  }
}

/**
 * Exit cleanly if the parent Antigravity Language Server disappears
 * (prevents orphan sidecar processes on Windows/macOS).
 */
export function watchLanguageServerLifecycle({ onExit, intervalMs = 5_000, maxFailures = 2 } = {}) {
  const cfg = getLsConfig();
  if (!cfg.available) {
    return { active: false, stop() {} };
  }

  let consecutiveFailures = 0;
  const timer = setInterval(() => {
    const socket = net.createConnection({ host: cfg.host, port: cfg.port, timeout: 2_000 });
    const fail = () => {
      socket.destroy();
      consecutiveFailures += 1;
      if (consecutiveFailures >= maxFailures) {
        clearInterval(timer);
        if (typeof onExit === 'function') {
          onExit();
        } else {
          process.exit(0);
        }
      }
    };
    socket.once('connect', () => {
      consecutiveFailures = 0;
      socket.end();
    });
    socket.once('timeout', fail);
    socket.once('error', fail);
  }, intervalMs);

  timer.unref();
  return {
    active: true,
    stop() {
      clearInterval(timer);
    },
  };
}
