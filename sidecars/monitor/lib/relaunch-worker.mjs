import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

const JOB_TTL_MS = 120_000;
const TARGET_BASENAME_RE = /^antigravity\.exe$/i;
const CREDENTIAL_WRITER_RE = /^(?:antigravity|language_server(?:[\w.-]*)?|agy)\.exe$/i;
const LANGUAGE_SERVER_RE = /^language_server(?:[\w.-]*)?\.exe$/i;
const ALLOWED_ARG_RE = /^--remote-debugging-port=\d{1,5}$/;
const SCRUB_ENV_KEYS = new Set([
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_LS_CSRF_TOKEN',
  'ANTIGRAVITY_AGENTAPI_EXE',
]);

const WIN_CRED_HELPER_CS = `
using System;
using System.Runtime.InteropServices;

public static class AgyWorkerWinCred {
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

  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWrite(ref CREDENTIAL credential, uint flags);

  [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredDelete(string target, uint type, uint flags);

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
      Array.Clear(bytes, 0, bytes.Length);
      Marshal.FreeHGlobal(blob);
    }
  }

  public static bool Delete(string target) {
    if (CredDelete(target, 1, 0)) return true;
    int err = Marshal.GetLastWin32Error();
    return err == 1168;
  }
}
`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
  }
}

function writeAtomicJson(filePath, data) {
  writeAtomic(filePath, JSON.stringify(data, null, 2) + '\n');
}

function isInsideDir(baseDir, candidate) {
  if (!baseDir || !candidate || typeof candidate !== 'string') return false;
  const rel = path.relative(path.resolve(baseDir), path.resolve(candidate));
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isStrictAuthTarget(targetName) {
  if (!targetName || typeof targetName !== 'string') return false;
  return /^gemini:antigravity(?:-unified)?(?:-[A-Za-z0-9._-]{1,64})?$/i.test(targetName.trim());
}

export function parseTasklistCsv(stdout, { excludePids = new Set(), pattern = CREDENTIAL_WRITER_RE } = {}) {
  const text = String(stdout || '').trim();
  if (!text) return [];
  const pids = [];
  const seen = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^"([^"]+)","(\d+)"/.exec(line);
    if (!match) continue;
    const image = match[1];
    const pid = Number(match[2]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (excludePids.has(pid) || seen.has(pid)) continue;
    if (pattern.test(image)) {
      seen.add(pid);
      pids.push(pid);
    }
  }
  return pids;
}

export function buildCleanLaunchEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (SCRUB_ENV_KEYS.has(upper) || upper.startsWith('ANTIGRAVITY_SIDECAR_')) {
      delete env[key];
    }
  }
  return env;
}

function listPidsByPattern(pattern, excludePids, runCmd = spawnSync) {
  const res = runCmd('tasklist.exe', ['/FO', 'CSV', '/NH'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    timeout: 8_000,
  });
  if (!res || res.error || res.status !== 0) {
    throw new Error('process-list-unavailable');
  }
  return parseTasklistCsv(res.stdout, { excludePids, pattern });
}

function gracefulClosePids(pids) {
  if (!pids.length) return;
  try {
    spawnSync(
      'taskkill.exe',
      pids.flatMap((pid) => ['/PID', String(pid)]),
      { stdio: 'ignore', windowsHide: true, timeout: 5_000 },
    );
  } catch {
    // ignore
  }
}

function forceKillPid(pid) {
  try {
    process.kill(pid);
  } catch {
    // ignore
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function defaultWriteWinCred(b64Blob, userName, target) {
  if (process.platform !== 'win32' || !b64Blob || !isStrictAuthTarget(target)) return false;
  const script = `
Add-Type -TypeDefinition @'
${WIN_CRED_HELPER_CS}
'@
$b64 = [Console]::In.ReadToEnd().Trim()
$ok = [AgyWorkerWinCred]::WriteBase64('${target.replace(/'/g, "''")}', '${String(userName || 'antigravity').replace(/'/g, "''")}', $b64)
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

async function defaultDeleteWinCred(target) {
  if (process.platform !== 'win32' || !isStrictAuthTarget(target)) return true;
  const script = `
Add-Type -TypeDefinition @'
${WIN_CRED_HELPER_CS}
'@
$ok = [AgyWorkerWinCred]::Delete('${target.replace(/'/g, "''")}')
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

function patchAppStorageOnboarding(appStoragePath, email, isGcpTos = null) {
  if (!appStoragePath || !email || !email.includes('@')) return false;
  try {
    if (!fs.existsSync(appStoragePath)) return false;
    const raw = fs.readFileSync(appStoragePath, 'utf8').replace(/^\uFEFF/, '');
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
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
      writeAtomicJson(appStoragePath, obj);
    }
    return changed;
  } catch {
    return false;
  }
}

function syncGoogleAccounts(homeDir, email) {
  if (!homeDir || !email || !email.includes('@')) return;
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
    writeAtomicJson(gaPath, { active: email, old: oldList });
  } catch {
    // non-fatal
  }
}

async function writeStateDbEntries(dbPath, entries) {
  if (!dbPath || !fs.existsSync(dbPath) || !entries || typeof entries !== 'object') return false;
  const pairs = Object.entries(entries).filter(([k, v]) => !k.startsWith('__') && typeof v === 'string');
  if (pairs.length === 0) return false;
  try {
    const sqlite = await import('node:sqlite');
    if (sqlite && typeof sqlite.DatabaseSync === 'function') {
      const db = new sqlite.DatabaseSync(dbPath);
      try {
        const stmt = db.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)');
        for (const [k, v] of pairs) stmt.run(k, v);
        return true;
      } finally {
        db.close();
      }
    }
  } catch {
    // ignore if node:sqlite unavailable
  }
  return false;
}

export function validateWorkerJob(job, { jobPath = '', now = Date.now, exists = fs.existsSync, allowAnyTargetForTest = false } = {}) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return { valid: false, reason: 'invalid-job' };
  if (job.format !== 1) return { valid: false, reason: 'invalid-format' };
  if (job.mode !== 'switch' && job.mode !== 'logout-for-add') return { valid: false, reason: 'invalid-mode' };
  if (typeof job.nonce !== 'string' || !/^[a-f0-9-]{12,64}$/i.test(job.nonce)) return { valid: false, reason: 'invalid-nonce' };
  const nowMs = typeof now === 'function' ? now() : Number(now);
  if (!Number.isFinite(job.requestedAt) || Math.abs(nowMs - job.requestedAt) > JOB_TTL_MS) {
    return { valid: false, reason: 'expired-job' };
  }
  if (typeof job.targetExe !== 'string' || !job.targetExe.trim()) return { valid: false, reason: 'invalid-target' };
  if (!allowAnyTargetForTest && !TARGET_BASENAME_RE.test(path.win32.basename(job.targetExe))) {
    return { valid: false, reason: 'disallowed-target' };
  }
  if (!exists(job.targetExe)) return { valid: false, reason: 'target-not-found' };
  if (typeof job.ackPath !== 'string' || !job.ackPath.trim()) return { valid: false, reason: 'invalid-ack-path' };
  if (jobPath && !isInsideDir(path.dirname(path.resolve(jobPath)), job.ackPath)) {
    return { valid: false, reason: 'ack-path-traversal' };
  }
  const args = Array.isArray(job.launchArgs) ? job.launchArgs : [];
  for (const arg of args) {
    if (typeof arg !== 'string' || !ALLOWED_ARG_RE.test(arg)) {
      return { valid: false, reason: 'disallowed-arg' };
    }
  }
  return { valid: true };
}

export async function runRelaunchWorker(jobPath, deps = {}) {
  if (!jobPath || !fs.existsSync(jobPath)) {
    return { ok: false, reason: 'job-not-found' };
  }

  let job;
  try {
    job = JSON.parse(fs.readFileSync(jobPath, 'utf8'));
  } catch {
    return { ok: false, reason: 'job-parse-error' };
  }

  const cleanupJobFile = () => {
    try {
      if (!fs.existsSync(jobPath)) return;
      const cur = JSON.parse(fs.readFileSync(jobPath, 'utf8'));
      if (!job?.nonce || cur?.nonce === job.nonce) {
        fs.unlinkSync(jobPath);
      }
    } catch {
      // ignore
    }
  };

  const now = deps.now || Date.now;
  const exists = deps.exists || fs.existsSync;
  const allowAnyTargetForTest = Boolean(deps.allowAnyTargetForTest);
  const validation = validateWorkerJob(job, { jobPath, now, exists, allowAnyTargetForTest });
  if (!validation.valid) {
    cleanupJobFile();
    return { ok: false, reason: validation.reason };
  }

  const excludePids = new Set([process.pid, process.ppid].filter((n) => Number.isInteger(n) && n > 0));
  const listAppPids = deps.listAppPids || (() => listPidsByPattern(/^antigravity\.exe$/i, excludePids));
  const listLsPids = deps.listLsPids || (() => listPidsByPattern(LANGUAGE_SERVER_RE, excludePids));
  const listWriterPids = deps.listWriterPids || (() => listPidsByPattern(CREDENTIAL_WRITER_RE, excludePids));
  const gracefulClose = deps.gracefulClose || gracefulClosePids;
  const forceKill = deps.forceKill || forceKillPid;
  const writeWinCred = deps.writeWinCred || defaultWriteWinCred;
  const deleteWinCred = deps.deleteWinCred || defaultDeleteWinCred;
  const spawnProc = deps.spawnProcess || spawn;
  const settleMs = deps.settleMs ?? 350;
  const gracefulTimeoutMs = deps.gracefulTimeoutMs ?? 3_500;
  const forceTimeoutMs = deps.forceTimeoutMs ?? 5_000;
  const writerTimeoutMs = deps.writerTimeoutMs ?? 5_000;
  const postExitSettleMs = deps.postExitSettleMs ?? 400;
  const verifyDelayMs = deps.verifyDelayMs ?? 1_000;
  const pollMs = deps.pollMs ?? 200;

  const appendLog = (msg) => {
    if (!job.logPath) return;
    try {
      fs.mkdirSync(path.dirname(job.logPath), { recursive: true });
      fs.appendFileSync(job.logPath, `${new Date().toISOString()} ${msg}\n`, 'utf8');
    } catch {
      // ignore
    }
  };

  try {
    // 1. Signal readiness immediately so parent HTTP handler confirms launch succeeded
    writeAtomicJson(job.ackPath, {
      nonce: job.nonce,
      pid: process.pid,
      mode: job.mode,
      state: 'ready',
      at: Date.now(),
    });
    appendLog(`worker ready mode=${job.mode} pid=${process.pid}`);

    await sleep(settleMs);

    // 2. Gracefully close Antigravity.exe
    const initApp = listAppPids().filter((p) => !excludePids.has(p));
    if (initApp.length > 0) {
      appendLog(`graceful close app=${initApp.join(',')}`);
      gracefulClose(initApp);
      const deadline = Date.now() + gracefulTimeoutMs;
      while (Date.now() < deadline) {
        if (listAppPids().filter((p) => !excludePids.has(p)).length === 0) break;
        await sleep(pollMs);
      }
    }

    // 3. Force-terminate lingering Antigravity.exe
    const remApp = listAppPids().filter((p) => !excludePids.has(p));
    if (remApp.length > 0) {
      appendLog(`force kill app=${remApp.join(',')}`);
      for (const pid of remApp) forceKill(pid);
      const deadline = Date.now() + forceTimeoutMs;
      while (Date.now() < deadline) {
        if (listAppPids().filter((p) => !excludePids.has(p)).length === 0) break;
        await sleep(pollMs);
      }
    }

    // 4. Close then force-terminate language_server*.exe so stale OAuth TokenSource cannot overwrite WinCred
    const initLs = listLsPids().filter((p) => !excludePids.has(p));
    if (initLs.length > 0) {
      appendLog(`closing language_server=${initLs.join(',')}`);
      gracefulClose(initLs);
      const lsGraceDeadline = Date.now() + Math.min(gracefulTimeoutMs, 1_500);
      while (Date.now() < lsGraceDeadline) {
        if (listLsPids().filter((p) => !excludePids.has(p)).length === 0) break;
        await sleep(pollMs);
      }
      const remLs = listLsPids().filter((p) => !excludePids.has(p));
      if (remLs.length > 0) {
        appendLog(`force kill language_server=${remLs.join(',')}`);
        for (const pid of remLs) forceKill(pid);
        const lsForceDeadline = Date.now() + forceTimeoutMs;
        while (Date.now() < lsForceDeadline) {
          if (listLsPids().filter((p) => !excludePids.has(p)).length === 0) break;
          await sleep(pollMs);
        }
      }
    }

    // 5. Abort before mutating if Antigravity.exe itself refused to exit (e.g. elevated process)
    const stuckApp = listAppPids().filter((p) => !excludePids.has(p));
    if (stuckApp.length > 0) {
      appendLog(`abort: Antigravity still running pids=${stuckApp.join(',')}`);
      writeAtomicJson(job.ackPath, {
        nonce: job.nonce,
        pid: process.pid,
        mode: job.mode,
        state: 'failed',
        ok: false,
        failedSwitchId: job.switchId || undefined,
        reason: 'antigravity-still-running',
        at: Date.now(),
      });
      return { ok: false, reason: 'antigravity-still-running' };
    }

    await sleep(postExitSettleMs);

    // 6. Fail-closed credential writer wait before writing credentials (still relaunch IDE if writers remain!)
    let mutateFailed = false;
    let mutateFailReason = '';
    const writerDeadline = Date.now() + writerTimeoutMs;
    while (true) {
      let writers = [];
      try {
        writers = listWriterPids().filter((p) => !excludePids.has(p));
      } catch (err) {
        mutateFailed = true;
        mutateFailReason = err?.message || 'process-list-unavailable';
        appendLog(`skip credential mutation: ${mutateFailReason}`);
        break;
      }
      if (writers.length === 0) break;
      if (Date.now() >= writerDeadline) {
        mutateFailed = true;
        mutateFailReason = 'credential-writers-still-running';
        appendLog(`skip credential mutation: writers alive=${writers.join(',')}`);
        break;
      }
      await sleep(pollMs);
    }

    // 7. Apply post-exit credential mutation safely
    if (!mutateFailed) {
      try {
        if (job.mode === 'switch') {
          const entries = Array.isArray(job.winCredEntries) ? job.winCredEntries : [];
          for (const entry of entries) {
            if (!isStrictAuthTarget(entry.target) || !entry.b64) continue;
            const ok = await writeWinCred(entry.b64, entry.userName || 'antigravity', entry.target);
            if (!ok) throw new Error(`cred-write-failed:${entry.target}`);
          }
          const delTargets = Array.isArray(job.deleteTargets) ? job.deleteTargets : [];
          for (const target of delTargets) {
            if (isStrictAuthTarget(target)) {
              await deleteWinCred(target);
            }
          }
          // Clear credential-user-scope so Antigravity re-derives scope for the switched account
          for (const scopePath of Array.isArray(job.clearScopePaths) ? job.clearScopePaths : []) {
            try {
              if (scopePath && fs.existsSync(scopePath)) fs.unlinkSync(scopePath);
            } catch {
              // non-fatal
            }
          }
          // Sync unified session flag files
          const flagPaths = Array.isArray(job.unifiedFlagPaths) ? job.unifiedFlagPaths : [];
          if (job.targetSlot === 'unified') {
            if (flagPaths[0] && !fs.existsSync(flagPaths[0])) {
              writeAtomic(flagPaths[0], '');
            }
          } else {
            for (const fp of flagPaths) {
              try {
                if (fp && fs.existsSync(fp)) fs.unlinkSync(fp);
              } catch {
                // non-fatal
              }
            }
          }
          // Restore standalone token files (never overwrite app_storage.json wholesale)
          if (job.files && typeof job.files === 'object') {
            for (const [fp, content] of Object.entries(job.files)) {
              if (typeof content !== 'string') continue;
              if (path.basename(fp).toLowerCase() === 'app_storage.json') continue;
              writeAtomic(fp, content);
            }
          }
          for (const fp of Array.isArray(job.deleteFiles) ? job.deleteFiles : []) {
            try {
              if (fp && fs.existsSync(fp)) fs.unlinkSync(fp);
            } catch {
              // non-fatal
            }
          }
          // Non-destructively patch app_storage.json login username + TOS flag
          if (job.appStoragePath && job.targetEmail) {
            patchAppStorageOnboarding(job.appStoragePath, job.targetEmail, job.targetIsGcpTos ?? null);
          }
          if (job.homeDir && job.targetEmail) {
            syncGoogleAccounts(job.homeDir, job.targetEmail);
          }
          if (job.stateDbs && typeof job.stateDbs === 'object') {
            for (const [dbPath, dbEntries] of Object.entries(job.stateDbs)) {
              await writeStateDbEntries(dbPath, dbEntries);
            }
          }
          appendLog(`credential switch applied switchId=${job.switchId || ''}`);
        } else if (job.mode === 'logout-for-add') {
          for (const target of Array.isArray(job.deleteTargets) ? job.deleteTargets : []) {
            if (isStrictAuthTarget(target)) {
              await deleteWinCred(target);
            }
          }
          for (const scopePath of Array.isArray(job.clearScopePaths) ? job.clearScopePaths : []) {
            try {
              if (scopePath && fs.existsSync(scopePath)) fs.unlinkSync(scopePath);
            } catch {
              // non-fatal
            }
          }
          for (const fp of Array.isArray(job.unifiedFlagPaths) ? job.unifiedFlagPaths : []) {
            try {
              if (fp && fs.existsSync(fp)) fs.unlinkSync(fp);
            } catch {
              // non-fatal
            }
          }
          for (const fp of Array.isArray(job.deleteFiles) ? job.deleteFiles : []) {
            try {
              if (fp && fs.existsSync(fp)) fs.unlinkSync(fp);
            } catch {
              // non-fatal
            }
          }
          appendLog('logout-for-add cleared active credential slot');
        }
      } catch (err) {
        mutateFailed = true;
        mutateFailReason = err?.message || 'credential-mutation-failed';
        appendLog(`mutation error: ${mutateFailReason}`);
      }
    }

    // 8. Remove stale DevToolsActivePort before relaunch
    if (job.devToolsPortFile) {
      try {
        if (fs.existsSync(job.devToolsPortFile)) fs.unlinkSync(job.devToolsPortFile);
      } catch {
        // non-fatal
      }
    }

    // 9. Relaunch Antigravity Desktop with scrubbed environment
    const cleanEnv = buildCleanLaunchEnv(deps.env || process.env);
    const launchArgs = Array.isArray(job.launchArgs) && job.launchArgs.length > 0
      ? job.launchArgs
      : ['--remote-debugging-port=9222'];
    appendLog(`spawning ${job.targetExe} args=${JSON.stringify(launchArgs)}`);

    let child = null;
    let spawnErr = null;
    try {
      child = spawnProc(job.targetExe, launchArgs, {
        cwd: path.dirname(job.targetExe),
        env: cleanEnv,
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child?.on?.('error', (err) => {
        spawnErr = err;
      });
      child?.unref?.();
    } catch (err) {
      spawnErr = err;
    }

    await sleep(verifyDelayMs);
    let launched = false;
    if (!spawnErr) {
      if (child?.pid && isPidAlive(child.pid)) {
        launched = true;
      } else if (!allowAnyTargetForTest) {
        try {
          launched = listAppPids().filter((p) => !excludePids.has(p)).length > 0;
        } catch {
          launched = false;
        }
      } else if (child?.pid) {
        launched = true;
      }
    }

    writeAtomicJson(job.ackPath, {
      nonce: job.nonce,
      pid: process.pid,
      childPid: child?.pid || null,
      mode: job.mode,
      state: 'launched',
      ok: launched && !mutateFailed,
      appliedSwitchId: job.mode === 'switch' && !mutateFailed ? job.switchId : undefined,
      failedSwitchId: job.mode === 'switch' && mutateFailed ? job.switchId : undefined,
      appliedAddPrep: job.mode === 'logout-for-add' && !mutateFailed ? true : undefined,
      reason: mutateFailed ? mutateFailReason : spawnErr ? spawnErr.message : undefined,
      at: Date.now(),
    });
    appendLog(`worker finished launched=${launched} mutateFailed=${mutateFailed}`);

    return {
      ok: launched && !mutateFailed,
      launched,
      mutateFailed,
      reason: mutateFailReason || (spawnErr ? spawnErr.message : null),
      childPid: child?.pid || null,
    };
  } finally {
    // Always scrub temporary job file containing credential payload
    cleanupJobFile();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runRelaunchWorker(process.argv[2]).then(
    (res) => {
      process.exitCode = res?.ok ? 0 : 1;
    },
    () => {
      process.exitCode = 1;
    },
  );
}
