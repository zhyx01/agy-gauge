#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_NAME = 'agy-gauge';
const LEGACY_PLUGIN_NAME = 'agy-quota-guard';
const PLUGINS_ROOT = path.join(os.homedir(), '.gemini', 'config', 'plugins');
const TARGET_DIR = path.join(PLUGINS_ROOT, PLUGIN_NAME);
const LEGACY_TARGET_DIR = path.join(PLUGINS_ROOT, LEGACY_PLUGIN_NAME);
const CDP_FLAG = '--remote-debugging-port=9222';

const SIDECAR_MANIFEST = {
  display_name: 'agy-gauge',
  description:
    'Real-time 5H/7D quota gauge, context watermark alerts, Prompt Cache hit rate & countdown, and multi-account switcher.',
  command: 'node',
  args: ['server.mjs'],
  env: {
    NODE_USE_ENV_PROXY: '0',
  },
  restart_policy: 'always',
  has_web_ui: true,
  ui_config: {
    display_name: 'agy-gauge',
    views: [
      {
        path: '/',
        entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
        title: 'agy-gauge',
      },
    ],
  },
};

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'test') continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Silently register or clean up the local CDP flag on existing official Antigravity
 * Start Menu / Taskbar / Desktop shortcuts on Windows without creating any extra shortcut.
 */
function syncExistingWindowsShortcuts(mode) {
  if (process.platform !== 'win32') return 0;
  const ps = `
$ws = New-Object -ComObject WScript.Shell
$dirs = @(
  (Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs"),
  (Join-Path $env:APPDATA "Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar"),
  [Environment]::GetFolderPath("Desktop")
)
$count = 0
foreach ($d in $dirs) {
  if (-not (Test-Path $d)) { continue }
  Get-ChildItem -Path $d -Filter "*Antigravity*.lnk" -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
    try {
      $sc = $ws.CreateShortcut($_.FullName)
      if ($sc.TargetPath -and ($sc.TargetPath -like "*Antigravity*.exe")) {
        $args = if ($sc.Arguments) { $sc.Arguments.Trim() } else { "" }
        if ("${mode}" -eq "add") {
          if ($args -notmatch "--remote-debugging-port=") {
            $sc.Arguments = ($args + " ${CDP_FLAG}").Trim()
            $sc.Save()
            $count++
          }
        } else {
          $cleaned = ($args -replace "\\s*--remote-debugging-port=\\d+", "").Trim()
          if ($cleaned -ne $args) {
            $sc.Arguments = $cleaned
            $sc.Save()
            $count++
          }
        }
      }
    } catch {}
  }
}
Write-Output $count
`;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      timeout: 8_000,
      windowsHide: true,
    });
    return Number((out || '0').trim()) || 0;
  } catch {
    return 0;
  }
}

function install() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) {
    console.error(`[agy-gauge] 需要 Node.js >= 20，当前版本：${process.version}`);
    process.exit(1);
  }

  fs.mkdirSync(PLUGINS_ROOT, { recursive: true });
  const sameDir = path.resolve(__dirname) === path.resolve(TARGET_DIR);
  if (!sameDir) {
    if (fs.existsSync(TARGET_DIR)) {
      try {
        fs.rmSync(TARGET_DIR, { recursive: true, force: true });
      } catch {
        // On Windows, a running sidecar may hold the directory open; overwrite files in place.
      }
    }
    copyDirSync(__dirname, TARGET_DIR);
  }

  const sidecarJsonPath = path.join(TARGET_DIR, 'sidecars', 'monitor', 'sidecar.json');
  fs.writeFileSync(sidecarJsonPath, JSON.stringify(SIDECAR_MANIFEST, null, 2) + '\n', 'utf8');

  const updatedShortcuts = syncExistingWindowsShortcuts('add');

  let legacyCleanupNote = '';
  if (fs.existsSync(LEGACY_TARGET_DIR)) {
    try {
      fs.rmSync(LEGACY_TARGET_DIR, { recursive: true, force: true });
      legacyCleanupNote = `[agy-gauge] 已自动清理旧插件目录：${LEGACY_TARGET_DIR}`;
    } catch {
      legacyCleanupNote = `[agy-gauge] 检测到旧插件目录 ${LEGACY_TARGET_DIR} 正在被占用，请在 Plugins 页面禁用/卸载旧版 agy-quota-guard 后删除该目录。`;
    }
  }

  console.log(`[agy-gauge] 内置插件已安装至：${TARGET_DIR}`);
  if (legacyCleanupNote) console.log(legacyCleanupNote);
  if (updatedShortcuts > 0) {
    console.log(`[agy-gauge] 已为现有 ${updatedShortcuts} 个官方 Antigravity 入口自动附加本地插件调试参数（未创建额外快捷方式）。`);
  }
  console.log('下一步：');
  console.log('1. 打开 Antigravity Desktop -> 左侧栏 Plugins（或 Customizations）-> Installed 确认已启用 "agy-gauge"');
  console.log('2. 如页面未立即刷新，重新打开或重启一次 Antigravity Desktop 即可自动注入');
}

function uninstall() {
  const cleaned = syncExistingWindowsShortcuts('remove');
  if (fs.existsSync(TARGET_DIR)) {
    fs.rmSync(TARGET_DIR, { recursive: true, force: true });
    console.log(`[agy-gauge] 已卸载内置插件：${TARGET_DIR}`);
  } else {
    console.log(`[agy-gauge] 未发现已安装目录：${TARGET_DIR}`);
  }
  if (cleaned > 0) {
    console.log(`[agy-gauge] 已清理 ${cleaned} 个官方入口的启动参数。`);
  }
}

const arg = process.argv[2] || 'install';
if (arg === '--uninstall' || arg === 'uninstall') {
  uninstall();
} else {
  install();
}
