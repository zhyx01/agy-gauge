import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const WIN_CRED_CLASSIC_TARGET = 'gemini:antigravity';
const WIN_CRED_UNIFIED_TARGET = 'gemini:antigravity-unified';
const WIN_CRED_CLASSIC_USER = 'antigravity';
const WIN_CRED_UNIFIED_USER = 'antigravity-unified';
const GO_KEYRING_B64_PREFIX = 'go-keyring-base64:';
const PENDING_SWITCH_TTL_MS = 5 * 60 * 1000;
const PENDING_ADD_TTL_MS = 15 * 60 * 1000;

/**
 * Strict whitelist for Antigravity Google OAuth Windows Credential Manager targets.
 * Explicitly excludes plugin OAuth tokens (e.g. antigravity.plugins:*) and mesh identities.
 */
export function isAntigravityAuthTarget(targetName) {
  if (!targetName || typeof targetName !== 'string') return false;
  return /^gemini:antigravity(?:-unified)?(?:-[A-Za-z0-9._-]{1,64})?$/i.test(targetName.trim());
}

function defaultTokenFilePaths(homeDir = os.homedir()) {
  return [
    path.join(homeDir, '.gemini', 'jetski-standalone-oauth-token'),
    path.join(homeDir, '.gemini', 'jetski-standalone-oauth-token-unified'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    path.join(homeDir, '.gemini', 'oauth_creds.json'),
    path.join(homeDir, '.gemini', 'antigravity', 'oauth_creds.json'),
  ];
}

function defaultStateDbPaths(homeDir = os.homedir(), appDataDir = process.env.APPDATA || '') {
  const candidates = [];
  if (appDataDir) {
    candidates.push(
      path.join(appDataDir, 'Antigravity', 'User', 'globalStorage', 'state.vscdb'),
      path.join(appDataDir, 'Antigravity', 'globalStorage', 'state.vscdb'),
      path.join(appDataDir, 'Google Antigravity', 'User', 'globalStorage', 'state.vscdb'),
      path.join(appDataDir, 'Antigravity IDE', 'User', 'globalStorage', 'state.vscdb'),
    );
  }
  candidates.push(
    path.join(homeDir, '.config', 'Antigravity', 'User', 'globalStorage', 'state.vscdb'),
    path.join(homeDir, '.config', 'Antigravity IDE', 'User', 'globalStorage', 'state.vscdb'),
  );
  return candidates;
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function extractEmailFromText(text) {
  if (!text || typeof text !== 'string') return '';
  const m = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  return m ? m[0] : '';
}

function decodeJwtEmail(jwtStr) {
  if (!jwtStr || typeof jwtStr !== 'string') return '';
  const parts = jwtStr.split('.');
  if (parts.length < 2) return '';
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (typeof payload?.email === 'string' && payload.email.includes('@')) {
      return payload.email.trim();
    }
  } catch {
    // ignore malformed jwt
  }
  return '';
}

function hashShort(input) {
  if (!input) return '';
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input).trim(), 'utf8');
  if (buf.length === 0) return '';
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
}

function unwrapCredentialText(text, depth = 0) {
  if (!text || depth > 2) return '';
  const trimmed = String(text).trim();
  if (trimmed.startsWith(GO_KEYRING_B64_PREFIX)) {
    const inner = trimmed.slice(GO_KEYRING_B64_PREFIX.length).trim();
    if (!inner) return '';
    try {
      const decoded = Buffer.from(inner, 'base64').toString('utf8');
      return unwrapCredentialText(decoded, depth + 1);
    } catch {
      return '';
    }
  }
  return trimmed;
}

export function parseCredentialBlobMeta(b64) {
  if (!b64 || typeof b64 !== 'string') {
    return { parsed: null, email: '', hasUsableToken: false, isUnified: false, refreshHash: '', credHash: '' };
  }
  try {
    const rawBytes = Buffer.from(b64, 'base64');
    const credHash = hashShort(rawBytes);
    const text = unwrapCredentialText(rawBytes.toString('utf8'), 0);
    if (!text) {
      return { parsed: null, email: '', hasUsableToken: false, isUnified: false, refreshHash: '', credHash };
    }
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') {
      return {
        parsed: null,
        email: extractEmailFromText(text),
        hasUsableToken: text.length > 10,
        isUnified: false,
        refreshHash: '',
        credHash,
      };
    }
    let email =
      (typeof parsed.id_token_email === 'string' && parsed.id_token_email.includes('@')
        ? parsed.id_token_email.trim()
        : '') ||
      decodeJwtEmail(parsed.id_token) ||
      (typeof parsed.email === 'string' && parsed.email.includes('@') ? parsed.email.trim() : '');
    let refreshToken =
      (parsed.token && typeof parsed.token === 'object' ? parsed.token.refresh_token : '') ||
      (typeof parsed.refresh_token === 'string' ? parsed.refresh_token : '');
    let accessToken =
      (parsed.token && typeof parsed.token === 'object' ? parsed.token.access_token : '') ||
      (typeof parsed.access_token === 'string' ? parsed.access_token : '');
    let isUnified = Boolean(parsed.unified === true);

    // Support nested base64-encoded token wrapper if present
    if ((!email || !refreshToken) && typeof parsed.token === 'string' && parsed.token.length > 16) {
      try {
        const innerMeta = parseCredentialBlobMeta(parsed.token);
        if (!email && innerMeta.email) email = innerMeta.email;
        if (!refreshToken && innerMeta.refreshHash) {
          return {
            parsed,
            email,
            hasUsableToken: true,
            isUnified: isUnified || innerMeta.isUnified,
            refreshHash: innerMeta.refreshHash,
            credHash,
          };
        }
      } catch {
        // ignore nested wrapper
      }
    }

    const hasUsableToken = Boolean(refreshToken || accessToken);
    const refreshHash = refreshToken ? hashShort(refreshToken) : '';
    return { parsed, email, hasUsableToken, isUnified, refreshHash, credHash };
  } catch {
    return {
      parsed: null,
      email: '',
      hasUsableToken: b64.length > 16,
      isUnified: false,
      refreshHash: '',
      credHash: hashShort(b64),
    };
  }
}

function getCredentialUserScopePaths(homeDir = os.homedir(), appDataDir = process.env.APPDATA || '') {
  const candidates = [];
  if (appDataDir) {
    candidates.push(
      path.join(appDataDir, 'Antigravity', 'credential-user-scope'),
      path.join(appDataDir, 'Google Antigravity', 'credential-user-scope'),
    );
  }
  candidates.push(path.join(homeDir, '.gemini', 'antigravity', 'credential-user-scope'));
  return Array.from(new Set(candidates));
}

export function clearCredentialUserScope(appDataDir = process.env.APPDATA || '', homeDir = os.homedir()) {
  let removed = 0;
  for (const p of getCredentialUserScopePaths(homeDir, appDataDir)) {
    try {
      if (fs.existsSync(p)) {
        fs.unlinkSync(p);
        removed += 1;
      }
    } catch {
      // non-fatal
    }
  }
  return removed;
}

function readCredentialUserScope(homeDir = os.homedir(), appDataDir = process.env.APPDATA || '') {
  const candidates = [];
  if (appDataDir) {
    candidates.push(path.join(appDataDir, 'Antigravity', 'credential-user-scope'));
  }
  candidates.push(path.join(homeDir, '.gemini', 'antigravity', 'credential-user-scope'));
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, 'utf8').trim();
      if (raw && /^[A-Za-z0-9._-]{1,64}$/.test(raw)) {
        return raw;
      }
    } catch {
      // ignore
    }
  }
  return '';
}

function getUnifiedSessionFlagPaths(homeDir = os.homedir(), scope = '') {
  const list = [
    path.join(homeDir, '.gemini', 'antigravity-unified-session'),
    path.join(homeDir, '.gemini', 'jetski-standalone-oauth-token-unified-session'),
    path.join(homeDir, '.gemini', 'antigravity', 'antigravity-unified-session'),
  ];
  if (scope) {
    list.push(path.join(homeDir, '.gemini', `antigravity-${scope}-unified-session`));
    list.push(path.join(homeDir, '.gemini', 'antigravity', `antigravity-${scope}-unified-session`));
  }
  return Array.from(new Set(list));
}

function isUnifiedSessionActive(homeDir = os.homedir(), scope = '') {
  return getUnifiedSessionFlagPaths(homeDir, scope).some((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
}

function syncUnifiedSessionFlags(homeDir, scope, active) {
  const paths = getUnifiedSessionFlagPaths(homeDir, scope);
  if (active) {
    const primary = paths[0];
    try {
      if (!fs.existsSync(primary)) {
        writeAtomic(primary, '');
      }
      const appDataFlag = path.join(homeDir, '.gemini', 'antigravity', 'antigravity-unified-session');
      if (fs.existsSync(path.dirname(appDataFlag)) && !fs.existsSync(appDataFlag)) {
        writeAtomic(appDataFlag, '');
      }
    } catch {
      // non-fatal
    }
    return;
  }
  for (const p of paths) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // non-fatal
    }
  }
}

function getAppStorageCandidates(appDataDir = process.env.APPDATA || '') {
  if (!appDataDir) return [];
  return [
    path.join(appDataDir, 'Antigravity', 'app_storage.json'),
    path.join(appDataDir, 'Google Antigravity', 'app_storage.json'),
  ];
}

function readAppStorageOnboarding(appDataDir = process.env.APPDATA || '') {
  for (const p of getAppStorageCandidates(appDataDir)) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
      const obj = JSON.parse(raw);
      const direct =
        obj?.['agy.onboarding.lastLoginUsername'] ||
        obj?.['jetski.onboarding.lastLoginUsername'] ||
        obj?.jetski?.onboarding?.lastLoginUsername ||
        obj?.lastLoginUsername ||
        obj?.email ||
        '';
      const rawTos = obj?.['agy.onboarding.lastLoginIsGcpTos'] ?? obj?.['jetski.onboarding.lastLoginIsGcpTos'];
      const isGcpTos =
        rawTos === true || rawTos === 'true' ? true : rawTos === false || rawTos === 'false' ? false : null;
      return {
        path: p,
        email: typeof direct === 'string' && direct.includes('@') ? direct.trim() : '',
        isGcpTos,
      };
    } catch {
      // ignore malformed file
    }
  }
  return { path: '', email: '', isGcpTos: null };
}

function readAppStorageEmail(appDataDir = process.env.APPDATA || '') {
  return readAppStorageOnboarding(appDataDir).email;
}

/**
 * Non-destructively update ONLY the lastLoginUsername (+ optional isGcpTos) field(s)
 * inside app_storage.json, preserving all conversation layouts, themes, projects, and aux-pane state.
 */
export function syncAppStorageLastLoginEmail(appDataDir, email, { isGcpTos = null } = {}) {
  if (!appDataDir || !email || !email.includes('@')) return false;
  let updated = false;
  for (const p of getAppStorageCandidates(appDataDir)) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      let changed = false;
      for (const key of ['agy.onboarding.lastLoginUsername', 'jetski.onboarding.lastLoginUsername']) {
        if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== email) {
          obj[key] = email;
          changed = true;
        }
      }
      if (typeof isGcpTos === 'boolean') {
        const tosStr = String(isGcpTos);
        for (const key of ['agy.onboarding.lastLoginIsGcpTos', 'jetski.onboarding.lastLoginIsGcpTos']) {
          if (Object.prototype.hasOwnProperty.call(obj, key) && String(obj[key]) !== tosStr) {
            obj[key] = tosStr;
            changed = true;
          }
        }
      }
      if (changed) {
        writeAtomic(p, JSON.stringify(obj, null, 2) + '\n');
        updated = true;
      }
    } catch {
      // ignore malformed app_storage.json
    }
  }
  return updated;
}

function syncGoogleAccountsFile(homeDir, email) {
  if (!email || !email.includes('@')) return;
  const geminiDir = path.join(homeDir, '.gemini');
  if (!fs.existsSync(geminiDir)) return;
  const gaPath = path.join(geminiDir, 'google_accounts.json');
  try {
    let prev = { active: '', old: [] };
    if (fs.existsSync(gaPath)) {
      const parsed = JSON.parse(fs.readFileSync(gaPath, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object') {
        prev = {
          active: typeof parsed.active === 'string' ? parsed.active : '',
          old: Array.isArray(parsed.old) ? parsed.old.filter(Boolean) : [],
        };
      }
    }
    const oldList = prev.old.slice();
    if (prev.active && prev.active.toLowerCase() !== email.toLowerCase() && !oldList.includes(prev.active)) {
      oldList.push(prev.active);
    }
    writeAtomic(gaPath, JSON.stringify({ active: email, old: oldList }, null, 2) + '\n');
  } catch {
    // non-fatal
  }
}

async function readStateDbAuthEntries(dbPath) {
  if (!fs.existsSync(dbPath)) return null;

  try {
    const sqlite = await import('node:sqlite');
    if (sqlite && typeof sqlite.DatabaseSync === 'function') {
      const db = new sqlite.DatabaseSync(dbPath, { open: true, readOnly: true });
      try {
        const rows = db
          .prepare(
            "SELECT key, value FROM ItemTable WHERE key IN ('antigravityUnifiedStateSync.oauthToken','antigravityUnifiedStateSync.userStatus','antigravityAuthStatus','jetski.authToken','jetski.onboarding.lastLoginUsername') OR key LIKE '%antigravity%auth%' OR key LIKE '%antigravity%oauth%'",
          )
          .all();
        const entries = {};
        for (const r of rows) {
          if (r && r.key && typeof r.value === 'string') {
            entries[r.key] = r.value;
          }
        }
        return Object.keys(entries).length > 0 ? entries : null;
      } finally {
        db.close();
      }
    }
  } catch {
    // fall through
  }

  for (const pyBin of ['python', 'python3', 'py']) {
    try {
      const pyCode = [
        'import json, sqlite3, sys',
        'con = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)',
        'cur = con.execute("SELECT key, value FROM ItemTable WHERE key IN (\'antigravityUnifiedStateSync.oauthToken\',\'antigravityUnifiedStateSync.userStatus\',\'antigravityAuthStatus\',\'jetski.authToken\',\'jetski.onboarding.lastLoginUsername\') OR key LIKE \'%antigravity%auth%\' OR key LIKE \'%antigravity%oauth%\'")',
        'print(json.dumps({k: v for k, v in cur.fetchall() if isinstance(v, str)}))',
      ].join('; ');
      const { stdout } = await execFileAsync(pyBin, ['-c', pyCode, dbPath], {
        timeout: 4_000,
        windowsHide: true,
      });
      const parsed = JSON.parse((stdout || '{}').trim());
      if (parsed && Object.keys(parsed).length > 0) return parsed;
    } catch {
      // try next python binary
    }
  }

  return null;
}

async function writeStateDbAuthEntries(dbPath, entries) {
  if (!fs.existsSync(dbPath) || !entries || typeof entries !== 'object') return false;
  const writable = Object.entries(entries).filter(([k, v]) => !k.startsWith('__') && typeof v === 'string');
  if (writable.length === 0) return false;

  try {
    const sqlite = await import('node:sqlite');
    if (sqlite && typeof sqlite.DatabaseSync === 'function') {
      const db = new sqlite.DatabaseSync(dbPath);
      try {
        const stmt = db.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)');
        for (const [k, v] of writable) {
          stmt.run(k, v);
        }
        return true;
      } finally {
        db.close();
      }
    }
  } catch {
    // fall through
  }

  const payloadJson = JSON.stringify(Object.fromEntries(writable));
  for (const pyBin of ['python', 'python3', 'py']) {
    try {
      const ok = await new Promise((resolve) => {
        const pyCode = [
          'import json, sqlite3, sys',
          'data = json.loads(sys.stdin.read())',
          'con = sqlite3.connect(sys.argv[1])',
          'con.executemany("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)", list(data.items()))',
          'con.commit(); con.close()',
        ].join('; ');
        const child = spawn(pyBin, ['-c', pyCode, dbPath], {
          windowsHide: true,
          stdio: ['pipe', 'ignore', 'ignore'],
        });
        child.on('error', () => resolve(false));
        child.on('close', (code) => resolve(code === 0));
        child.stdin.end(payloadJson);
      });
      if (ok) return true;
    } catch {
      // try next
    }
  }
  return false;
}

/**
 * Windows Credential Manager bridge using native advapi32.dll via PowerShell.
 * Supports Read, Enumerate, Write, and Delete across classic & unified slots.
 */
const WIN_CRED_CS = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class AgyWinCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credentialPtr);

  [DllImport("advapi32.dll", EntryPoint = "CredEnumerateW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredEnumerate(string filter, uint flags, out uint count, out IntPtr pCredentials);

  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWrite(ref CREDENTIAL credential, uint flags);

  [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredDelete(string target, uint type, uint flags);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern void CredFree(IntPtr buffer);

  public static string ReadBase64(string target) {
    IntPtr ptr;
    if (!CredRead(target, 1, 0, out ptr)) return "";
    try {
      var cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      if (cred.CredentialBlobSize == 0 || cred.CredentialBlob == IntPtr.Zero) return "";
      byte[] bytes = new byte[cred.CredentialBlobSize];
      Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);
      return Convert.ToBase64String(bytes);
    } finally {
      CredFree(ptr);
    }
  }

  public static string EnumMatching() {
    uint count;
    IntPtr pCreds;
    if (!CredEnumerate(null, 0, out count, out pCreds)) return "";
    var lines = new List<string>();
    try {
      for (int i = 0; i < count; i++) {
        IntPtr ptr = Marshal.ReadIntPtr(pCreds, i * IntPtr.Size);
        var cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
        if (cred.Type != 1 || string.IsNullOrEmpty(cred.TargetName)) continue;
        string lower = cred.TargetName.ToLowerInvariant();
        if (!(lower == "gemini:antigravity" || lower.StartsWith("gemini:antigravity-") || lower == "gemini:antigravity-unified" || lower.StartsWith("gemini:antigravity-unified-"))) continue;
        if (cred.CredentialBlobSize == 0 || cred.CredentialBlob == IntPtr.Zero) continue;
        byte[] bytes = new byte[cred.CredentialBlobSize];
        Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);
        lines.Add(cred.TargetName + "\\t" + (cred.UserName ?? "") + "\\t" + Convert.ToBase64String(bytes));
      }
    } finally {
      CredFree(pCreds);
    }
    return string.Join("\\n", lines);
  }

  public static bool WriteBase64(string target, string userName, string b64) {
    byte[] bytes = Convert.FromBase64String(b64);
    IntPtr blob = Marshal.AllocHGlobal(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, blob, bytes.Length);
      var cred = new CREDENTIAL {
        Type = 1,
        TargetName = target,
        UserName = string.IsNullOrEmpty(userName) ? "antigravity" : userName,
        CredentialBlobSize = (uint)bytes.Length,
        CredentialBlob = blob,
        Persist = 2
      };
      return CredWrite(ref cred, 0);
    } finally {
      Marshal.FreeHGlobal(blob);
    }
  }

  public static bool Delete(string target) {
    if (CredDelete(target, 1, 0)) return true;
    int err = Marshal.GetLastWin32Error();
    return err == 1168; // ERROR_NOT_FOUND
  }
}
`;

async function readWindowsCredential(target = WIN_CRED_CLASSIC_TARGET) {
  if (process.platform !== 'win32') return null;
  const script = `
Add-Type -TypeDefinition @'
${WIN_CRED_CS}
'@
[Console]::Out.Write([AgyWinCred]::ReadBase64('${target.replace(/'/g, "''")}'))
`;
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 5_000, windowsHide: true },
    );
    const trimmed = (stdout || '').trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

async function enumWindowsCredentials() {
  if (process.platform !== 'win32') return {};
  const script = `
Add-Type -TypeDefinition @'
${WIN_CRED_CS}
'@
[Console]::Out.Write([AgyWinCred]::EnumMatching())
`;
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 6_000, windowsHide: true },
    );
    const out = {};
    for (const line of (stdout || '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [target, userName, b64] = line.split('\t');
      if (target && b64) {
        out[target] = { userName: userName || WIN_CRED_CLASSIC_USER, b64 };
      }
    }
    return out;
  } catch {
    return {};
  }
}

async function writeWindowsCredential(b64Blob, userName = WIN_CRED_CLASSIC_USER, target = WIN_CRED_CLASSIC_TARGET) {
  if (process.platform !== 'win32' || !b64Blob) return false;
  const script = `
Add-Type -TypeDefinition @'
${WIN_CRED_CS}
'@
$b64 = [Console]::In.ReadToEnd().Trim()
$ok = [AgyWinCred]::WriteBase64('${target.replace(/'/g, "''")}', '${String(userName).replace(/'/g, "''")}', $b64)
if (-not $ok) { exit 1 }
`;
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
    child.stdin.end(b64Blob);
  });
}

async function deleteWindowsCredential(target) {
  if (process.platform !== 'win32' || !target) return true;
  const script = `
Add-Type -TypeDefinition @'
${WIN_CRED_CS}
'@
$ok = [AgyWinCred]::Delete('${target.replace(/'/g, "''")}')
if (-not $ok) { exit 1 }
`;
  try {
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: 5_000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Safely relaunch Antigravity Desktop via a detached temporary PowerShell helper
 * so killing the parent Antigravity process does NOT terminate the relaunch script
 * before the HTTP response finishes or before Antigravity starts back up.
 */
export async function restartAntigravityDesktopWindows() {
  if (process.platform !== 'win32') {
    return { restarted: false, reason: 'non-windows' };
  }

  const scriptPath = path.join(os.tmpdir(), `agy-gauge-relaunch-${process.pid}-${Date.now()}.ps1`);
  const portFile = process.env.APPDATA
    ? path.join(process.env.APPDATA, 'Antigravity', 'DevToolsActivePort')
    : '';

  const psContent = `
$ErrorActionPreference = 'SilentlyContinue'
Start-Sleep -Milliseconds 500
try {
  $exe = $null
  $rawProcs = @(Get-CimInstance Win32_Process -Filter "Name = 'Antigravity.exe'" | Select-Object ProcessId, ExecutablePath, CommandLine)
  foreach ($p in $rawProcs) {
    if ($p.ExecutablePath -and (Test-Path -LiteralPath $p.ExecutablePath)) {
      $exe = $p.ExecutablePath
      break
    }
  }
  if (-not $exe) {
    $candidates = @(
      (Join-Path $env:LOCALAPPDATA "Programs\\antigravity\\Antigravity.exe"),
      (Join-Path $env:LOCALAPPDATA "Programs\\Antigravity\\Antigravity.exe"),
      (Join-Path $env:LOCALAPPDATA "Programs\\Google Antigravity\\Antigravity.exe"),
      (Join-Path $env:LOCALAPPDATA "Antigravity\\Antigravity.exe")
    )
    foreach ($c in $candidates) {
      if (Test-Path -LiteralPath $c) { $exe = $c; break }
    }
  }
  if (-not $exe -or -not (Test-Path -LiteralPath $exe)) { exit 2 }

  $installDir = Split-Path -Parent $exe
  foreach ($p in $rawProcs) {
    $gp = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
    if ($gp -and $gp.MainWindowHandle -ne 0) {
      [void]$gp.CloseMainWindow()
    }
  }

  $deadline = (Get-Date).AddSeconds(6)
  while ((Get-Date) -lt $deadline) {
    $alive = @(Get-CimInstance Win32_Process -Filter "Name = 'Antigravity.exe'" | Where-Object { $_.ExecutablePath -ieq $exe })
    if ($alive.Count -eq 0) { break }
    Start-Sleep -Milliseconds 250
  }

  $left = @(Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -ieq 'Antigravity.exe' -and $_.ExecutablePath -ieq $exe) -or
    ($_.Name -like 'language_server*.exe' -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith($installDir, [System.StringComparison]::OrdinalIgnoreCase))
  })
  foreach ($p in $left) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  }

  $forceDeadline = (Get-Date).AddSeconds(3)
  while ((Get-Date) -lt $forceDeadline) {
    $still = @(Get-CimInstance Win32_Process -Filter "Name = 'Antigravity.exe'" | Where-Object { $_.ExecutablePath -ieq $exe })
    if ($still.Count -eq 0) { break }
    Start-Sleep -Milliseconds 200
  }

  $portFile = '${portFile.replace(/'/g, "''")}'
  if ($portFile -and (Test-Path -LiteralPath $portFile)) {
    Remove-Item -LiteralPath $portFile -Force -ErrorAction SilentlyContinue
  }

  Start-Sleep -Milliseconds 400
  Start-Process -FilePath $exe -ArgumentList "--remote-debugging-port=0"
} finally {
  Remove-Item -LiteralPath '${scriptPath.replace(/'/g, "''")}' -Force -ErrorAction SilentlyContinue
}
`;

  try {
    fs.writeFileSync(scriptPath, '\uFEFF' + psContent, 'utf8');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    child.unref();
    return { restarted: true, reason: 'detached-relaunch-scheduled' };
  } catch (err) {
    try {
      if (fs.existsSync(scriptPath)) fs.unlinkSync(scriptPath);
    } catch {
      // ignore
    }
    return { restarted: false, reason: err.message };
  }
}

function resolveAntigravityExeWindows() {
  const candidates = [];
  if (process.env.LOCALAPPDATA) {
    candidates.push(
      path.join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'Antigravity.exe'),
      path.join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity', 'Antigravity.exe'),
      path.join(process.env.LOCALAPPDATA, 'Programs', 'Google Antigravity', 'Antigravity.exe'),
      path.join(process.env.LOCALAPPDATA, 'Antigravity', 'Antigravity.exe'),
    );
  }
  const home = os.homedir();
  candidates.push(path.join(home, 'AppData', 'Local', 'Programs', 'antigravity', 'Antigravity.exe'));
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c)) return c;
    } catch {
      // ignore
    }
  }
  return '';
}

async function detectAntigravityExeAndCdpArgWindows() {
  let exe = '';
  let cdpArg = '--remote-debugging-port=9222';
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "Get-CimInstance Win32_Process -Filter \"Name='Antigravity.exe'\" | Select-Object -First 1 ExecutablePath, CommandLine | ConvertTo-Json -Compress",
        ],
        { timeout: 3_500, windowsHide: true },
      );
      const parsed = JSON.parse((stdout || '{}').trim() || '{}');
      if (parsed?.ExecutablePath && fs.existsSync(parsed.ExecutablePath)) {
        exe = parsed.ExecutablePath;
      }
      const m = String(parsed?.CommandLine || '').match(/--remote-debugging-port=(\d{1,5})/);
      if (m) cdpArg = `--remote-debugging-port=${m[1]}`;
    } catch {
      // fallback to standard path search
    }
  }
  if (!exe) exe = resolveAntigravityExeWindows();
  return { exe, cdpArg };
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sweepStaleRelaunchJobFiles(dataDir) {
  if (!dataDir || !fs.existsSync(dataDir)) return;
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(dataDir)) {
      if (!/^relaunch-job-[a-f0-9-]+\.json$/i.test(name)) continue;
      const fp = path.join(dataDir, name);
      try {
        const st = fs.statSync(fp);
        if (now - st.mtimeMs > 120_000) fs.unlinkSync(fp);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function buildCleanWorkerSpawnEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      upper === 'ELECTRON_RUN_AS_NODE' ||
      upper === 'NODE_OPTIONS' ||
      upper === 'ANTIGRAVITY_LS_ADDRESS' ||
      upper === 'ANTIGRAVITY_CSRF_TOKEN' ||
      upper === 'ANTIGRAVITY_LS_CSRF_TOKEN' ||
      upper.startsWith('ANTIGRAVITY_SIDECAR_')
    ) {
      delete env[key];
    }
  }
  return env;
}

async function waitForWorkerAck(ackPath, nonce, timeoutMs = 6_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (fs.existsSync(ackPath)) {
        const ack = JSON.parse(fs.readFileSync(ackPath, 'utf8'));
        if (ack && ack.nonce === nonce) {
          if (ack.state === 'failed') {
            throw new Error(`安全重启失败：${ack.reason || 'unknown'}`);
          }
          return ack;
        }
      }
    } catch (err) {
      if (String(err?.message || '').startsWith('安全重启失败')) throw err;
    }
    await sleepMs(120);
  }
  return null;
}

async function spawnOutsideJobViaWmi(nodeExe, workerPath, jobPath) {
  const cmdLine = `"${nodeExe}" "${workerPath}" "${jobPath}"`;
  const psScript = `
$cmd = $env:AGY_WMI_CMD
$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }
if (-not $res -or $res.ReturnValue -ne 0) { exit 1 }
Write-Output $res.ProcessId
`;
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    {
      timeout: 5_000,
      windowsHide: true,
      env: { ...buildCleanWorkerSpawnEnv(process.env), AGY_WMI_CMD: cmdLine },
    },
  );
  return Number((stdout || '').trim()) || null;
}

async function spawnDeferredRelaunchWorker(jobPayload, dataDir) {
  const workerPath = path.join(__dirname, 'relaunch-worker.mjs');
  const cmdPath = path.join(__dirname, 'relaunch-antigravity.cmd');
  if (!fs.existsSync(workerPath)) {
    throw new Error('缺少独立重启脚本 relaunch-worker.mjs');
  }

  sweepStaleRelaunchJobFiles(dataDir);

  const nonce = crypto.randomUUID();
  const standardDataDir = path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'sidecar_data',
    'agy-gauge',
    'monitor',
    'data',
  );
  const isStandardDir =
    process.platform === 'win32' &&
    path.resolve(dataDir).toLowerCase() === path.resolve(standardDataDir).toLowerCase();

  // Use fixed relaunch-job.json so explorer.exe can invoke relaunch-antigravity.cmd without extra args
  // and spawn the worker completely OUTSIDE Antigravity's Windows Job Object.
  const jobPath = isStandardDir
    ? path.join(dataDir, 'relaunch-job.json')
    : path.join(dataDir, `relaunch-job-${nonce}.json`);
  const ackPath = path.join(dataDir, 'relaunch-ack.json');
  const logPath = path.join(dataDir, 'relaunch-worker.log');
  const fullJob = {
    format: 1,
    nonce,
    requestedAt: Date.now(),
    ackPath,
    logPath,
    ...jobPayload,
  };

  writeAtomic(jobPath, JSON.stringify(fullJob, null, 2) + '\n');

  const cleanupOwnJob = () => {
    try {
      if (fs.existsSync(jobPath)) {
        const cur = JSON.parse(fs.readFileSync(jobPath, 'utf8'));
        if (cur?.nonce === nonce) fs.unlinkSync(jobPath);
      }
    } catch {
      // ignore
    }
  };

  // Strategy 1 (preferred on Windows): explorer.exe -> relaunch-antigravity.cmd (escapes Job Object cleanly)
  if (process.platform === 'win32' && isStandardDir && fs.existsSync(cmdPath)) {
    try {
      const explorerExe =
        process.env.SystemRoot && fs.existsSync(path.join(process.env.SystemRoot, 'explorer.exe'))
          ? path.join(process.env.SystemRoot, 'explorer.exe')
          : 'explorer.exe';
      const child = spawn(explorerExe, [cmdPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: buildCleanWorkerSpawnEnv(process.env),
      });
      child.unref();
      const ack = await waitForWorkerAck(ackPath, nonce, 6_000);
      if (ack) {
        return { restarted: true, deferred: true, launchMethod: 'explorer-cmd', reason: 'deferred-worker-ready', nonce };
      }
    } catch (err) {
      if (String(err?.message || '').startsWith('安全重启失败')) {
        cleanupOwnJob();
        throw err;
      }
    }
  }

  // Strategy 2 (Windows fallback): WMI Win32_Process.Create (spawns under wmiprvse.exe, also outside Job Object)
  if (process.platform === 'win32') {
    try {
      await spawnOutsideJobViaWmi(process.execPath, workerPath, jobPath);
      const ack = await waitForWorkerAck(ackPath, nonce, 5_000);
      if (ack) {
        return { restarted: true, deferred: true, launchMethod: 'wmi-create', reason: 'deferred-worker-ready', nonce };
      }
    } catch (err) {
      if (String(err?.message || '').startsWith('安全重启失败')) {
        cleanupOwnJob();
        throw err;
      }
    }
  }

  cleanupOwnJob();
  throw new Error('无法脱离宿主进程树启动安全重启进程，未修改系统凭据；请关闭“自动重启”后手动退出再重启 Antigravity');
}

function inferOAuthSlotFromCreds({ winCreds = {}, unifiedSessionActive = false } = {}) {
  const keys = Object.keys(winCreds);
  const hasUnifiedKey = keys.some((k) => k.toLowerCase().startsWith(WIN_CRED_UNIFIED_TARGET));
  const hasClassicKey = keys.some(
    (k) =>
      k.toLowerCase() === WIN_CRED_CLASSIC_TARGET ||
      (k.toLowerCase().startsWith(`${WIN_CRED_CLASSIC_TARGET}-`) && !k.toLowerCase().startsWith(WIN_CRED_UNIFIED_TARGET)),
  );
  if (unifiedSessionActive && hasUnifiedKey) return 'unified';
  if (hasUnifiedKey && !hasClassicKey) return 'unified';
  for (const item of Object.values(winCreds)) {
    const meta = parseCredentialBlobMeta(item?.b64);
    if (meta.isUnified) return 'unified';
  }
  return 'classic';
}

export class AccountManager {
  constructor({
    dataDir,
    homeDir = os.homedir(),
    appDataDir = process.env.APPDATA || '',
    credBridge = null,
    relaunchFn = null,
    useDeferredWorker = null,
  } = {}) {
    this.dataDir = dataDir;
    this.homeDir = homeDir;
    this.appDataDir = appDataDir;
    this.keyPath = path.join(this.dataDir, '.vault.key');
    this.vaultPath = path.join(this.dataDir, 'accounts_vault.json');
    this.backupDir = path.join(this.dataDir, 'backups');
    this.credBridge = credBridge || {
      read: readWindowsCredential,
      enumAll: enumWindowsCredentials,
      write: writeWindowsCredential,
      remove: deleteWindowsCredential,
    };
    this.relaunchFn = relaunchFn || restartAntigravityDesktopWindows;
    this.useDeferredWorker =
      typeof useDeferredWorker === 'boolean'
        ? useDeferredWorker
        : process.platform === 'win32' && !credBridge && !relaunchFn;
    this.vault = this.loadVault();
    sweepStaleRelaunchJobFiles(this.dataDir);
    this.sessionCache = { ts: 0, value: null };
    this.inFlightSwitch = false;
    this.autoCaptureAttempted = false;
    this.lastSwitchNotice = null;
  }

  getOrCreateKey() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (fs.existsSync(this.keyPath)) {
      const hex = fs.readFileSync(this.keyPath, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        return Buffer.from(hex, 'hex');
      }
    }
    const key = crypto.randomBytes(32);
    writeAtomic(this.keyPath, key.toString('hex') + '\n');
    return key;
  }

  encryptSecret(obj) {
    const key = this.getOrCreateKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  decryptSecret(packed) {
    if (typeof packed !== 'string' || !packed.startsWith('v1:')) {
      throw new Error('Unsupported vault secret format');
    }
    const [, ivB64, tagB64, dataB64] = packed.split(':');
    const key = this.getOrCreateKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(dataB64, 'base64')),
      decipher.final(),
    ]);
    return JSON.parse(plain.toString('utf8'));
  }

  loadVault() {
    try {
      if (!fs.existsSync(this.vaultPath)) {
        return { activeAccountId: null, pendingSwitch: null, pendingAdd: null, accounts: [] };
      }
      const raw = fs.readFileSync(this.vaultPath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      return {
        activeAccountId: parsed.activeAccountId || null,
        pendingSwitch: parsed.pendingSwitch && typeof parsed.pendingSwitch === 'object' ? parsed.pendingSwitch : null,
        pendingAdd: parsed.pendingAdd && typeof parsed.pendingAdd === 'object' ? parsed.pendingAdd : null,
        accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
      };
    } catch {
      return { activeAccountId: null, pendingSwitch: null, pendingAdd: null, accounts: [] };
    }
  }

  saveVault() {
    writeAtomic(this.vaultPath, JSON.stringify(this.vault, null, 2) + '\n');
  }

  listPublicAccounts(currentSession = null) {
    const now = Date.now();
    const pendingSwitch =
      this.vault.pendingSwitch && now - Number(this.vault.pendingSwitch.atMs || 0) < PENDING_SWITCH_TTL_MS
        ? {
            targetId: this.vault.pendingSwitch.targetId,
            targetEmail: this.vault.pendingSwitch.targetEmail,
            atMs: this.vault.pendingSwitch.atMs,
          }
        : null;
    const pendingAdd =
      this.vault.pendingAdd && now - Number(this.vault.pendingAdd.atMs || 0) < PENDING_ADD_TTL_MS
        ? {
            label: this.vault.pendingAdd.label || '',
            prevEmail: this.vault.pendingAdd.prevEmail || '',
            atMs: this.vault.pendingAdd.atMs,
          }
        : null;

    return {
      activeAccountId: this.vault.activeAccountId,
      currentSession,
      pendingSwitch,
      pendingAdd,
      switchNotice: this.lastSwitchNotice,
      accounts: this.vault.accounts.map((a) => ({
        id: a.id,
        label: a.label,
        email: a.email,
        planName: a.planName || 'Google AI Plan',
        oauthSlot: a.oauthSlot || 'classic',
        lastQuota: a.lastQuota || null,
        updatedAt: a.updatedAt,
        hasWinCred: Boolean(a.hasWinCred),
        hasStateDb: Boolean(a.hasStateDb),
        fileCount: a.fileCount || 0,
      })),
    };
  }

  async readCurrentCredentials() {
    const scope = readCredentialUserScope(this.homeDir, this.appDataDir);
    const unifiedActive = isUnifiedSessionActive(this.homeDir, scope);
    const onboarding = readAppStorageOnboarding(this.appDataDir);
    const files = {};
    let detectedEmail = onboarding.email;

    for (const filePath of defaultTokenFilePaths(this.homeDir)) {
      try {
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const text = fs.readFileSync(filePath, 'utf8');
          files[filePath] = text;
          if (!detectedEmail) {
            detectedEmail = extractEmailFromText(text);
          }
        }
      } catch {
        // ignore unreadable path
      }
    }

    const stateDbs = {};
    for (const dbPath of defaultStateDbPaths(this.homeDir, this.appDataDir)) {
      const entries = await readStateDbAuthEntries(dbPath);
      if (entries) {
        stateDbs[dbPath] = entries;
        if (!detectedEmail) {
          for (const val of Object.values(entries)) {
            const em = extractEmailFromText(val);
            if (em) {
              detectedEmail = em;
              break;
            }
          }
        }
      }
    }

    const rawEnumCreds =
      typeof this.credBridge.enumAll === 'function' ? { ...(await this.credBridge.enumAll()) } : {};
    const winCreds = {};
    for (const [targetName, item] of Object.entries(rawEnumCreds)) {
      if (isAntigravityAuthTarget(targetName) && item && item.b64) {
        winCreds[targetName] = item;
      }
    }

    const explicitTargets = [
      { target: WIN_CRED_CLASSIC_TARGET, user: WIN_CRED_CLASSIC_USER },
      { target: WIN_CRED_UNIFIED_TARGET, user: WIN_CRED_UNIFIED_USER },
    ];
    if (scope) {
      explicitTargets.push(
        { target: `${WIN_CRED_CLASSIC_TARGET}-${scope}`, user: `${WIN_CRED_CLASSIC_USER}-${scope}` },
        { target: `${WIN_CRED_UNIFIED_TARGET}-${scope}`, user: `${WIN_CRED_UNIFIED_USER}-${scope}` },
      );
    }

    if (typeof this.credBridge.read === 'function') {
      for (const item of explicitTargets) {
        if (!winCreds[item.target]) {
          const b64 = await this.credBridge.read(item.target);
          if (b64) {
            winCreds[item.target] = { userName: item.user, b64 };
          }
        }
      }
    }

    let hasUsableWinToken = false;
    let credEmail = '';
    let refreshHash = '';
    let credHash = '';
    const primaryTarget = unifiedActive ? WIN_CRED_UNIFIED_TARGET : WIN_CRED_CLASSIC_TARGET;

    for (const [targetName, item] of Object.entries(winCreds)) {
      const meta = parseCredentialBlobMeta(item?.b64);
      if (meta.hasUsableToken) hasUsableWinToken = true;
      const isPrimary = targetName.toLowerCase() === primaryTarget;
      if (meta.email && (!credEmail || isPrimary)) credEmail = meta.email;
      if (meta.refreshHash && (!refreshHash || isPrimary)) refreshHash = meta.refreshHash;
      if (meta.credHash && (!credHash || isPrimary)) credHash = meta.credHash;
      if (meta.email && (!detectedEmail || isPrimary)) {
        detectedEmail = meta.email;
      }
      if (!detectedEmail && item?.userName && item.userName.includes('@')) {
        detectedEmail = item.userName;
      }
    }

    const oauthSlot = inferOAuthSlotFromCreds({ winCreds, unifiedSessionActive: unifiedActive });
    const primaryWinCred =
      (oauthSlot === 'unified' ? winCreds[WIN_CRED_UNIFIED_TARGET]?.b64 : winCreds[WIN_CRED_CLASSIC_TARGET]?.b64) ||
      winCreds[WIN_CRED_CLASSIC_TARGET]?.b64 ||
      winCreds[WIN_CRED_UNIFIED_TARGET]?.b64 ||
      Object.values(winCreds)[0]?.b64 ||
      null;

    return {
      files,
      stateDbs,
      winCreds,
      winCredB64: primaryWinCred,
      hasUsableWinToken,
      credEmail,
      refreshHash,
      credHash,
      oauthSlot,
      unifiedSessionActive: unifiedActive,
      credentialUserScope: scope || null,
      appStoragePath: onboarding.path || '',
      appStorageEmail: onboarding.email,
      isGcpTos: onboarding.isGcpTos,
      detectedEmail,
    };
  }

  /**
   * Reconcile pendingSwitch / pendingAdd state and optionally auto-capture
   * the first account (or newly signed-in 2nd account) when live email is confirmed.
   */
  async reconcileLiveSession({ email = '', planName = '', quotaSummary = null, lsAddress = '' } = {}) {
    const cleanEmail = String(email || '').trim();
    if (!cleanEmail || !cleanEmail.includes('@')) return { status: 'no-email' };

    const now = Date.now();
    const pending = this.vault.pendingSwitch;
    if (pending) {
      const expired = now - Number(pending.atMs || 0) >= PENDING_SWITCH_TTL_MS;
      const matchedTarget =
        pending.targetEmail && cleanEmail.toLowerCase() === pending.targetEmail.toLowerCase();
      const prevLs = String(pending.fromLsAddress || '').trim();
      const curLs = String(lsAddress || '').trim();
      const newSession = Boolean(prevLs && curLs && prevLs !== curLs);

      let ackApplied = false;
      let ackFailed = false;
      if (pending.switchId) {
        try {
          const ackPath = path.join(this.dataDir, 'relaunch-ack.json');
          if (fs.existsSync(ackPath)) {
            const ack = JSON.parse(fs.readFileSync(ackPath, 'utf8'));
            ackApplied = ack?.appliedSwitchId === pending.switchId;
            ackFailed = ack?.failedSwitchId === pending.switchId;
          }
        } catch {
          // ignore unreadable ack
        }
      }

      if (ackFailed) {
        this.vault.pendingSwitch = null;
        this.lastSwitchNotice = `切号重启未能写入凭据，当前仍登录 ${cleanEmail}`;
        this.syncActiveFromLiveEmail(cleanEmail, { ignorePendingLock: true });
        this.saveVault();
        return { status: 'switch-failed' };
      }

      if (matchedTarget) {
        this.vault.pendingSwitch = null;
        this.lastSwitchNotice = null;
        this.syncActiveFromLiveEmail(cleanEmail, { ignorePendingLock: true });
        this.saveVault();
      } else if (newSession || ackApplied || expired) {
        this.vault.pendingSwitch = null;
        if (!expired) {
          this.lastSwitchNotice = `切号未生效：目标为 ${pending.targetEmail}，当前登录仍为 ${cleanEmail}（请重试或重新保存目标账号凭据）`;
        }
        this.syncActiveFromLiveEmail(cleanEmail, { ignorePendingLock: true });
        this.saveVault();
        return { status: 'switch-mismatch' };
      } else {
        // Still inside the old Antigravity process right before restart; ignore stale polls
        return { status: 'pending-switch-ignored', skipped: true };
      }
    }

    // Auto-capture newly signed-in 2nd account after prepareAddAccount
    const pendingAdd = this.vault.pendingAdd;
    if (pendingAdd) {
      if (now - Number(pendingAdd.atMs || 0) >= PENDING_ADD_TTL_MS) {
        this.vault.pendingAdd = null;
        this.saveVault();
      } else if (!pendingAdd.prevEmail || cleanEmail.toLowerCase() !== pendingAdd.prevEmail.toLowerCase()) {
        try {
          await this.captureActive({
            label: pendingAdd.label || '',
            email: cleanEmail,
            planName,
            quotaSummary,
          });
          this.vault.pendingAdd = null;
          this.lastSwitchNotice = `已自动保存新账号：${cleanEmail}`;
          this.saveVault();
          return { status: 'auto-captured-new' };
        } catch {
          // retry on next poll if WinCred isn't flushed yet
        }
      }
    }

    // Auto-capture primary account on first run if vault is empty
    if (this.vault.accounts.length === 0 && !this.autoCaptureAttempted) {
      this.autoCaptureAttempted = true;
      try {
        await this.captureActive({ email: cleanEmail, planName, quotaSummary });
        return { status: 'auto-captured-initial' };
      } catch {
        // non-fatal; user can still click save manually
      }
    }

    this.syncActiveFromLiveEmail(cleanEmail);
    return { status: 'synced' };
  }

  /**
   * Keep activeAccountId in sync with the live signed-in email reported by Language Server.
   */
  syncActiveFromLiveEmail(email, { ignorePendingLock = false } = {}) {
    if (!email || !this.vault.accounts.length) return;
    if (!ignorePendingLock && this.vault.pendingSwitch) {
      const expired = Date.now() - Number(this.vault.pendingSwitch.atMs || 0) >= PENDING_SWITCH_TTL_MS;
      if (!expired && email.toLowerCase() !== String(this.vault.pendingSwitch.targetEmail || '').toLowerCase()) {
        return;
      }
    }
    const match = this.vault.accounts.find(
      (a) => a.email && a.email.toLowerCase() === email.toLowerCase(),
    );
    if (match && this.vault.activeAccountId !== match.id) {
      this.vault.activeAccountId = match.id;
      this.saveVault();
    }
  }

  /**
   * Inspect currently signed-in desktop session (cached briefly for UI display).
   */
  async inspectCurrentSession({ detectedEmail = '', detectedPlan = '', quotaSummary = null, bypassCache = false } = {}) {
    const now = Date.now();
    if (!bypassCache && this.sessionCache.value && now - this.sessionCache.ts < 12_000) {
      const resolved = detectedEmail || this.sessionCache.value.email;
      const isSaved = Boolean(
        resolved &&
          this.vault.accounts.some((a) => a.email && a.email.toLowerCase() === resolved.toLowerCase()),
      );
      return {
        ...this.sessionCache.value,
        email: resolved,
        planName: detectedPlan || this.sessionCache.value.planName,
        lastQuota: quotaSummary || this.sessionCache.value.lastQuota,
        isSaved,
      };
    }

    const creds = await this.readCurrentCredentials();
    const sources = [];
    if (Object.keys(creds.winCreds).length > 0) {
      sources.push(creds.oauthSlot === 'unified' ? 'WinCred(unified)' : 'WinCred(classic)');
    }
    if (Object.keys(creds.stateDbs).length > 0) sources.push('state.vscdb');
    if (creds.appStorageEmail) sources.push('app_storage');
    if (Object.keys(creds.files).length > 0) sources.push('.gemini');

    const resolvedEmail = detectedEmail || creds.detectedEmail || '';
    if (resolvedEmail) {
      this.syncActiveFromLiveEmail(resolvedEmail);
    }

    const isSaved = Boolean(
      resolvedEmail &&
        this.vault.accounts.some((a) => a.email && a.email.toLowerCase() === resolvedEmail.toLowerCase()),
    );

    const session = {
      email: resolvedEmail || (sources.length > 0 ? '已登录本地账号' : ''),
      planName: detectedPlan || 'Google AI Plan',
      oauthSlot: creds.oauthSlot,
      lastQuota: quotaSummary,
      sources,
      hasCredentials:
        Object.keys(creds.winCreds).length > 0 ||
        Object.keys(creds.stateDbs).length > 0 ||
        Object.keys(creds.files).length > 0,
      isSaved,
    };
    this.sessionCache = { ts: now, value: session };
    return session;
  }

  async captureActive({ label = '', email = '', planName = '', quotaSummary = null } = {}) {
    const creds = await this.readCurrentCredentials();
    const fileKeys = Object.keys(creds.files);
    const dbKeys = Object.keys(creds.stateDbs);
    const winCredKeys = Object.keys(creds.winCreds);

    if (fileKeys.length === 0 && dbKeys.length === 0 && winCredKeys.length === 0 && !creds.winCredB64) {
      throw new Error(
        '未检测到本机 Antigravity 登录凭据（已扫描 Windows 凭据管理器、state.vscdb 与 ~/.gemini）',
      );
    }

    const cleanEmail = String(email || creds.detectedEmail || '').trim();
    // Guard against saving mismatched WinCred under another account's email
    if (cleanEmail && creds.credEmail && cleanEmail.toLowerCase() !== creds.credEmail.toLowerCase()) {
      throw new Error(
        `凭据串号保护：系统凭据属于 ${creds.credEmail}，与当前界面账号 ${cleanEmail} 不一致，请先重启客户端后再保存`,
      );
    }

    const id = cleanEmail
      ? `acc_${crypto.createHash('sha1').update(cleanEmail.toLowerCase()).digest('hex').slice(0, 10)}`
      : `acc_${crypto.randomBytes(5).toString('hex')}`;

    const displayLabel =
      String(label || '').trim() ||
      (cleanEmail ? cleanEmail.split('@')[0] : `账号 ${this.vault.accounts.length + 1}`);

    const encryptedPayload = this.encryptSecret({
      files: creds.files,
      stateDbs: creds.stateDbs,
      winCreds: creds.winCreds,
      winCredB64: creds.winCredB64,
      oauthSlot: creds.oauthSlot,
      unifiedSessionActive: creds.unifiedSessionActive,
      isGcpTos: creds.isGcpTos,
    });
    const nowIso = new Date().toISOString();

    const existingIdx = this.vault.accounts.findIndex(
      (a) => a.id === id || (cleanEmail && a.email && a.email.toLowerCase() === cleanEmail.toLowerCase()),
    );

    const record = {
      id,
      label: displayLabel,
      email: cleanEmail || `account-${this.vault.accounts.length + 1}`,
      planName: planName || 'Google AI Plan',
      oauthSlot: creds.oauthSlot,
      credHash: creds.credHash || '',
      refreshHash: creds.refreshHash || '',
      isGcpTos: creds.isGcpTos,
      lastQuota: quotaSummary,
      hasWinCred: winCredKeys.length > 0 || Boolean(creds.winCredB64),
      hasStateDb: dbKeys.length > 0,
      fileCount: fileKeys.length,
      encryptedPayload,
      updatedAt: nowIso,
    };

    if (existingIdx >= 0) {
      this.vault.accounts[existingIdx] = {
        ...this.vault.accounts[existingIdx],
        ...record,
        label: String(label || '').trim() || this.vault.accounts[existingIdx].label || displayLabel,
      };
    } else {
      this.vault.accounts.push(record);
    }
    this.vault.activeAccountId = record.id;
    this.sessionCache.ts = 0;
    this.saveVault();
    return this.listPublicAccounts();
  }

  syncActiveQuotaSnapshot(email, quotaSummary, planName) {
    if (!this.vault.accounts.length) return;
    if (this.vault.pendingSwitch) {
      const expired = Date.now() - Number(this.vault.pendingSwitch.atMs || 0) >= PENDING_SWITCH_TTL_MS;
      if (!expired && email && email.toLowerCase() !== String(this.vault.pendingSwitch.targetEmail || '').toLowerCase()) {
        return;
      }
    }
    let target = email
      ? this.vault.accounts.find((a) => a.email && a.email.toLowerCase() === email.toLowerCase())
      : null;
    if (!target) {
      target = this.vault.accounts.find((a) => a.id === this.vault.activeAccountId);
    }
    if (!target) return;
    target.lastQuota = quotaSummary;
    if (planName) target.planName = planName;
    target.updatedAt = new Date().toISOString();
    this.saveVault();
  }

  buildSwitchArtifacts(targetCreds, targetEmail) {
    const scope = readCredentialUserScope(this.homeDir, this.appDataDir);
    const targetSlot =
      targetCreds.oauthSlot ||
      inferOAuthSlotFromCreds({
        winCreds: targetCreds.winCreds || {},
        unifiedSessionActive: Boolean(targetCreds.unifiedSessionActive),
      });

    const rawEntries =
      targetCreds.winCreds && typeof targetCreds.winCreds === 'object'
        ? Object.entries(targetCreds.winCreds).filter(([name, v]) => isAntigravityAuthTarget(name) && v && v.b64)
        : [];

    const winCredEntries = [];
    if (rawEntries.length > 0) {
      for (const [targetName, item] of rawEntries) {
        const defaultUser = targetName.toLowerCase().startsWith(WIN_CRED_UNIFIED_TARGET)
          ? WIN_CRED_UNIFIED_USER
          : WIN_CRED_CLASSIC_USER;
        winCredEntries.push({
          target: targetName,
          userName: item.userName || defaultUser,
          b64: item.b64,
        });
      }
    } else if (targetCreds.winCredB64) {
      winCredEntries.push({
        target: targetSlot === 'unified' ? WIN_CRED_UNIFIED_TARGET : WIN_CRED_CLASSIC_TARGET,
        userName: targetSlot === 'unified' ? WIN_CRED_UNIFIED_USER : WIN_CRED_CLASSIC_USER,
        b64: targetCreds.winCredB64,
      });
    }

    const writtenNames = new Set(winCredEntries.map((e) => e.target.toLowerCase()));
    const opposingBase = targetSlot === 'unified' ? WIN_CRED_CLASSIC_TARGET : WIN_CRED_UNIFIED_TARGET;
    const deleteTargets = [opposingBase];
    if (scope) deleteTargets.push(`${opposingBase}-${scope}`);
    const filteredDeleteTargets = deleteTargets.filter((t) => !writtenNames.has(t.toLowerCase()));

    const classicFile = path.join(this.homeDir, '.gemini', 'jetski-standalone-oauth-token');
    const unifiedFile = `${classicFile}-unified`;
    const opposingFile = targetSlot === 'unified' ? classicFile : unifiedFile;
    const deleteFiles = !targetCreds.files?.[opposingFile] ? [opposingFile] : [];

    return {
      scope,
      targetSlot,
      winCredEntries,
      deleteTargets: filteredDeleteTargets,
      clearScopePaths: getCredentialUserScopePaths(this.homeDir, this.appDataDir),
      unifiedFlagPaths: getUnifiedSessionFlagPaths(this.homeDir, scope),
      deleteFiles,
      appStoragePath: readAppStorageOnboarding(this.appDataDir).path || '',
      targetEmail,
      targetIsGcpTos: typeof targetCreds.isGcpTos === 'boolean' ? targetCreds.isGcpTos : null,
    };
  }

  async applyCredentialPayload(targetCreds, targetEmail) {
    const plan = this.buildSwitchArtifacts(targetCreds, targetEmail);

    // 1. Write whitelisted Windows Credential Manager slot(s) and remove opposing slot(s)
    let wroteWinCred = false;
    for (const entry of plan.winCredEntries) {
      const ok = await this.credBridge.write(entry.b64, entry.userName, entry.target);
      if (!ok) {
        throw new Error(`写入系统凭据 ${entry.target} 失败`);
      }
      wroteWinCred = true;
    }
    if (wroteWinCred && typeof this.credBridge.remove === 'function') {
      for (const delName of plan.deleteTargets) {
        await this.credBridge.remove(delName);
      }
    }

    // 2. Clear credential-user-scope so Antigravity re-binds cleanly to the switched account
    clearCredentialUserScope(this.appDataDir, this.homeDir);

    // 3. Sync unified session flag files so Antigravity picks the matching keyring slot
    syncUnifiedSessionFlags(this.homeDir, plan.scope, plan.targetSlot === 'unified');

    // 4. Non-destructively patch ONLY lastLoginUsername (+ isGcpTos) inside app_storage.json
    const syncedAppStorage = syncAppStorageLastLoginEmail(this.appDataDir, targetEmail, {
      isGcpTos: plan.targetIsGcpTos,
    });

    // 5. Restore token files (skipping legacy whole app_storage.json snapshots)
    let writtenFiles = 0;
    if (targetCreds.files && typeof targetCreds.files === 'object') {
      for (const [filePath, content] of Object.entries(targetCreds.files)) {
        if (typeof content !== 'string') continue;
        if (path.basename(filePath).toLowerCase() === 'app_storage.json') continue;
        writeAtomic(filePath, content);
        writtenFiles += 1;
      }
    }

    for (const fp of plan.deleteFiles) {
      if (fs.existsSync(fp)) {
        try {
          fs.unlinkSync(fp);
        } catch {
          // non-fatal
        }
      }
    }

    syncGoogleAccountsFile(this.homeDir, targetEmail);

    // 6. Restore IDE / Desktop state.vscdb auth entries if present
    let writtenStateDbs = 0;
    if (targetCreds.stateDbs && typeof targetCreds.stateDbs === 'object') {
      for (const [dbPath, entries] of Object.entries(targetCreds.stateDbs)) {
        if (await writeStateDbAuthEntries(dbPath, entries)) {
          writtenStateDbs += 1;
        }
      }
    }

    return { wroteWinCred, writtenFiles, writtenStateDbs, syncedAppStorage, targetSlot: plan.targetSlot };
  }

  async restoreSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return false;
    try {
      await this.applyCredentialPayload(snap, snap.appStorageEmail || snap.detectedEmail || '');
      return true;
    } catch {
      return false;
    }
  }

  backupCurrentBeforeMutation(preSnap, targetId = null) {
    // Refresh current active account snapshot only if live credentials belong to that same account
    if (this.vault.activeAccountId && this.vault.activeAccountId !== targetId) {
      const currentAcc = this.vault.accounts.find((a) => a.id === this.vault.activeAccountId);
      const liveEmail = preSnap.credEmail || preSnap.detectedEmail || '';
      const sameEmail =
        currentAcc &&
        (!liveEmail || !currentAcc.email || liveEmail.toLowerCase() === currentAcc.email.toLowerCase());
      const collidesWithOther =
        Boolean(preSnap.refreshHash) &&
        this.vault.accounts.some(
          (o) => o.id !== currentAcc?.id && o.refreshHash && o.refreshHash === preSnap.refreshHash,
        );
      if (
        sameEmail &&
        !collidesWithOther &&
        (Object.keys(preSnap.winCreds).length > 0 ||
          Object.keys(preSnap.stateDbs).length > 0 ||
          Object.keys(preSnap.files).length > 0)
      ) {
        currentAcc.encryptedPayload = this.encryptSecret({
          files: preSnap.files,
          stateDbs: preSnap.stateDbs,
          winCreds: preSnap.winCreds,
          winCredB64: preSnap.winCredB64,
          oauthSlot: preSnap.oauthSlot,
          unifiedSessionActive: preSnap.unifiedSessionActive,
          isGcpTos: preSnap.isGcpTos,
        });
        currentAcc.oauthSlot = preSnap.oauthSlot;
        if (preSnap.credHash) currentAcc.credHash = preSnap.credHash;
        if (preSnap.refreshHash) currentAcc.refreshHash = preSnap.refreshHash;
        if (typeof preSnap.isGcpTos === 'boolean') currentAcc.isGcpTos = preSnap.isGcpTos;
        currentAcc.updatedAt = new Date().toISOString();
      }
    }

    // Persist encrypted rollback backup before mutating credentials
    try {
      if (
        Object.keys(preSnap.winCreds).length > 0 ||
        Object.keys(preSnap.files).length > 0 ||
        Object.keys(preSnap.stateDbs).length > 0
      ) {
        fs.mkdirSync(this.backupDir, { recursive: true });
        writeAtomic(
          path.join(this.backupDir, 'last_before_switch.json'),
          JSON.stringify({ ts: new Date().toISOString(), encrypted: this.encryptSecret(preSnap) }, null, 2),
        );
      }
    } catch {
      // non-fatal
    }
  }

  async switchTo(targetId, { restartDesktop = false, lsAddress = '' } = {}) {
    if (this.inFlightSwitch) {
      throw new Error('正在执行切号，请稍候再试');
    }
    const target = this.vault.accounts.find((a) => a.id === targetId);
    if (!target) {
      throw new Error(`未找到账号：${targetId}`);
    }

    this.inFlightSwitch = true;
    let preSnap = null;
    try {
      const targetCreds = this.decryptSecret(target.encryptedPayload);
      const hasTargetMaterial = Boolean(
        (targetCreds.winCreds && Object.keys(targetCreds.winCreds).length > 0) ||
          targetCreds.winCredB64 ||
          (targetCreds.stateDbs && Object.keys(targetCreds.stateDbs).length > 0) ||
          (targetCreds.files &&
            Object.keys(targetCreds.files).some((p) => path.basename(p).toLowerCase() !== 'app_storage.json')),
      );
      if (!hasTargetMaterial) {
        throw new Error(`账号 ${target.label} 缺少有效的登录凭据，请先登录该账号后重新保存`);
      }

      preSnap = await this.readCurrentCredentials();
      this.backupCurrentBeforeMutation(preSnap, targetId);

      // Deferred post-exit switch on Windows when auto-restarting: closes Antigravity & LS FIRST,
      // then writes WinCred + clears credential-user-scope + patches app_storage.json, then relaunches!
      if (restartDesktop && this.useDeferredWorker) {
        const { exe, cdpArg } = await detectAntigravityExeAndCdpArgWindows();
        if (!exe) {
          throw new Error('未找到 Antigravity.exe 安装路径，请关闭“自动重启”后手动重启生效');
        }
        const plan = this.buildSwitchArtifacts(targetCreds, target.email);
        const switchId = crypto.randomUUID();
        const prevPending = this.vault.pendingSwitch;
        this.vault.pendingSwitch = {
          switchId,
          targetId: target.id,
          targetEmail: target.email,
          atMs: Date.now(),
          fromLsAddress: lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS || '',
        };
        this.vault.pendingAdd = null;
        this.lastSwitchNotice = null;
        this.saveVault();

        const devToolsPortFile = this.appDataDir
          ? path.join(this.appDataDir, 'Antigravity', 'DevToolsActivePort')
          : '';

        let restartInfo;
        try {
          restartInfo = await spawnDeferredRelaunchWorker(
            {
              mode: 'switch',
              switchId,
              targetExe: exe,
              launchArgs: [cdpArg],
              targetEmail: target.email,
              targetIsGcpTos: plan.targetIsGcpTos,
              targetSlot: plan.targetSlot,
              winCredEntries: plan.winCredEntries,
              deleteTargets: plan.deleteTargets,
              clearScopePaths: plan.clearScopePaths,
              unifiedFlagPaths: plan.unifiedFlagPaths,
              files: targetCreds.files || {},
              deleteFiles: plan.deleteFiles,
              stateDbs: targetCreds.stateDbs || {},
              appStoragePath: plan.appStoragePath,
              homeDir: this.homeDir,
              devToolsPortFile,
            },
            this.dataDir,
          );
        } catch (err) {
          this.vault.pendingSwitch = prevPending;
          this.saveVault();
          throw err;
        }

        this.vault.activeAccountId = target.id;
        this.sessionCache.ts = 0;
        this.saveVault();

        return {
          switchedTo: {
            id: target.id,
            label: target.label,
            email: target.email,
            oauthSlot: plan.targetSlot,
          },
          deferred: true,
          wroteWinCred: plan.winCredEntries.length > 0,
          writtenFiles: Object.keys(targetCreds.files || {}).length,
          writtenStateDbs: Object.keys(targetCreds.stateDbs || {}).length,
          syncedAppStorage: Boolean(plan.appStoragePath),
          restartInfo,
          ...this.listPublicAccounts(),
        };
      }

      // Immediate apply path (manual restart or unit tests with mock credBridge)
      let applyRes;
      try {
        applyRes = await this.applyCredentialPayload(targetCreds, target.email);
      } catch (writeErr) {
        if (preSnap) {
          await this.restoreSnapshot(preSnap);
        }
        throw new Error(`切换凭据失败（已自动回滚）：${writeErr.message}`);
      }

      this.vault.activeAccountId = target.id;
      this.vault.pendingSwitch = null;
      this.vault.pendingAdd = null;
      this.lastSwitchNotice = null;
      this.sessionCache.ts = 0;
      this.saveVault();

      let restartInfo = { restarted: false, reason: 'not-requested' };
      if (restartDesktop) {
        restartInfo = await this.relaunchFn();
      }

      return {
        switchedTo: {
          id: target.id,
          label: target.label,
          email: target.email,
          oauthSlot: applyRes.targetSlot,
        },
        writtenFiles: applyRes.writtenFiles,
        writtenStateDbs: applyRes.writtenStateDbs,
        wroteWinCred: applyRes.wroteWinCred,
        syncedAppStorage: applyRes.syncedAppStorage,
        restartInfo,
        ...this.listPublicAccounts(),
      };
    } finally {
      this.inFlightSwitch = false;
    }
  }

  /**
   * Safely back up the currently logged-in account, then clear active Antigravity OAuth
   * credentials and relaunch to the login screen so the user can sign into a 2nd Pro account.
   */
  async prepareAddAccount({ label = '', email = '', planName = '', quotaSummary = null, restartDesktop = true } = {}) {
    if (this.inFlightSwitch) {
      throw new Error('正在执行账号操作，请稍候再试');
    }
    this.inFlightSwitch = true;
    try {
      // Step 1: Force-capture current account FIRST so it is 100% protected in vault
      const preSnap = await this.readCurrentCredentials();
      const hasLiveCreds =
        Object.keys(preSnap.winCreds).length > 0 ||
        Object.keys(preSnap.files).length > 0 ||
        Object.keys(preSnap.stateDbs).length > 0;
      let prevEmail = String(email || preSnap.detectedEmail || '').trim();
      if (hasLiveCreds) {
        await this.captureActive({
          email: prevEmail,
          planName,
          quotaSummary,
        });
        const active = this.vault.accounts.find((a) => a.id === this.vault.activeAccountId);
        if (active?.email) prevEmail = active.email;
      }

      const scope = readCredentialUserScope(this.homeDir, this.appDataDir);
      const targetsToClear = [WIN_CRED_CLASSIC_TARGET, WIN_CRED_UNIFIED_TARGET];
      if (scope) {
        targetsToClear.push(`${WIN_CRED_CLASSIC_TARGET}-${scope}`, `${WIN_CRED_UNIFIED_TARGET}-${scope}`);
      }
      for (const k of Object.keys(preSnap.winCreds)) {
        if (isAntigravityAuthTarget(k) && !targetsToClear.includes(k)) {
          targetsToClear.push(k);
        }
      }
      const classicFile = path.join(this.homeDir, '.gemini', 'jetski-standalone-oauth-token');
      const deleteFiles = [classicFile, `${classicFile}-unified`];
      const clearScopePaths = getCredentialUserScopePaths(this.homeDir, this.appDataDir);
      const unifiedFlagPaths = getUnifiedSessionFlagPaths(this.homeDir, scope);

      this.vault.pendingAdd = {
        label: String(label || '').trim().slice(0, 32),
        prevEmail,
        atMs: Date.now(),
      };
      this.vault.pendingSwitch = null;
      this.lastSwitchNotice = null;
      this.saveVault();

      if (restartDesktop && this.useDeferredWorker) {
        const { exe, cdpArg } = await detectAntigravityExeAndCdpArgWindows();
        if (!exe) {
          throw new Error('未找到 Antigravity.exe 安装路径，请先手动退出当前账号并登录第 2 个账号');
        }
        const devToolsPortFile = this.appDataDir
          ? path.join(this.appDataDir, 'Antigravity', 'DevToolsActivePort')
          : '';
        const restartInfo = await spawnDeferredRelaunchWorker(
          {
            mode: 'logout-for-add',
            targetExe: exe,
            launchArgs: [cdpArg],
            deleteTargets: targetsToClear,
            clearScopePaths,
            unifiedFlagPaths,
            deleteFiles,
            devToolsPortFile,
          },
          this.dataDir,
        );
        return {
          ok: true,
          backedUpEmail: prevEmail,
          restartInfo,
          ...this.listPublicAccounts(),
        };
      }

      // Immediate logout-for-add (manual restart or mock tests)
      if (typeof this.credBridge.remove === 'function') {
        for (const t of targetsToClear) {
          await this.credBridge.remove(t);
        }
      }
      clearCredentialUserScope(this.appDataDir, this.homeDir);
      syncUnifiedSessionFlags(this.homeDir, scope, false);
      for (const fp of deleteFiles) {
        try {
          if (fs.existsSync(fp)) fs.unlinkSync(fp);
        } catch {
          // non-fatal
        }
      }
      let restartInfo = { restarted: false, reason: 'not-requested' };
      if (restartDesktop) {
        restartInfo = await this.relaunchFn();
      }
      this.sessionCache.ts = 0;
      return {
        ok: true,
        backedUpEmail: prevEmail,
        restartInfo,
        ...this.listPublicAccounts(),
      };
    } finally {
      this.inFlightSwitch = false;
    }
  }

  renameAccount(targetId, nextLabel) {
    const clean = String(nextLabel || '').trim().slice(0, 32);
    if (!clean) throw new Error('账号简称不能为空');
    const target = this.vault.accounts.find((a) => a.id === targetId);
    if (!target) throw new Error(`未找到账号：${targetId}`);
    target.label = clean;
    target.updatedAt = new Date().toISOString();
    this.saveVault();
    return this.listPublicAccounts();
  }

  deleteAccount(targetId) {
    const before = this.vault.accounts.length;
    this.vault.accounts = this.vault.accounts.filter((a) => a.id !== targetId);
    if (this.vault.activeAccountId === targetId) {
      this.vault.activeAccountId = this.vault.accounts[0]?.id || null;
    }
    if (this.vault.accounts.length !== before) {
      this.sessionCache.ts = 0;
      this.saveVault();
    }
    return this.listPublicAccounts();
  }
}

export function buildMockAccounts(activeId = 'mock_acc_1') {
  const now = Date.now();
  const q1 = {
    fiveHourPercent: 64,
    weeklyPercent: 78,
    groups: [
      {
        group: 'Gemini Models',
        family: 'gemini',
        fiveHourPercent: 64,
        fiveHourResetTime: new Date(now + 2 * 3600 * 1000).toISOString(),
        weeklyPercent: 78,
        weeklyResetTime: new Date(now + 54 * 3600 * 1000).toISOString(),
      },
      {
        group: 'Claude and GPT models',
        family: 'third_party',
        fiveHourPercent: 24,
        fiveHourResetTime: new Date(now + 54 * 60 * 1000).toISOString(),
        weeklyPercent: 52,
        weeklyResetTime: new Date(now + 86 * 3600 * 1000).toISOString(),
      },
    ],
  };
  const q2 = {
    fiveHourPercent: 98,
    weeklyPercent: 95,
    groups: [
      {
        group: 'Gemini Models',
        family: 'gemini',
        fiveHourPercent: 98,
        fiveHourResetTime: new Date(now + 4 * 3600 * 1000).toISOString(),
        weeklyPercent: 95,
        weeklyResetTime: new Date(now + 132 * 3600 * 1000).toISOString(),
      },
      {
        group: 'Claude and GPT models',
        family: 'third_party',
        fiveHourPercent: 100,
        fiveHourResetTime: null,
        weeklyPercent: 100,
        weeklyResetTime: null,
      },
    ],
  };
  return {
    activeAccountId: activeId,
    pendingSwitch: null,
    pendingAdd: null,
    switchNotice: null,
    currentSession: {
      email: activeId === 'mock_acc_2' ? 'backup@example.com' : 'primary@example.com',
      planName: 'Google AI Pro',
      oauthSlot: 'classic',
      lastQuota: activeId === 'mock_acc_2' ? q2 : q1,
      sources: ['WinCred(classic)', 'app_storage'],
      hasCredentials: true,
      isSaved: true,
    },
    accounts: [
      {
        id: 'mock_acc_1',
        label: '主力 Pro',
        email: 'primary@example.com',
        planName: 'Google AI Pro',
        oauthSlot: 'classic',
        lastQuota: q1,
        updatedAt: new Date().toISOString(),
        hasWinCred: true,
        hasStateDb: false,
        fileCount: 0,
      },
      {
        id: 'mock_acc_2',
        label: '备用 Pro',
        email: 'backup@example.com',
        planName: 'Google AI Pro',
        oauthSlot: 'classic',
        lastQuota: q2,
        updatedAt: new Date().toISOString(),
        hasWinCred: true,
        hasStateDb: false,
        fileCount: 0,
      },
    ],
  };
}
