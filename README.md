# agy-gauge (Antigravity Desktop 原生内置插件)

面向 **Antigravity Desktop (Windows)** 的轻量原生内置插件（**零外部 npm 依赖**，纯 Node.js >= 20），安装到 `~/.gemini/config/plugins/agy-gauge`，无需桌面额外快捷方式，不修改 `app.asar`。

## 核心功能

1. **输入框底栏居中状态胶囊**：基于输入框几何中心定位（带 `ResizeObserver` 窄屏防重叠保护），实时展示 `● 5H xx% | ● 7D yy% | ◔ | ● 命中 zz%`，点击向上弹出详情浮层。
2. **实时 5H / 7D 双窗口模型额度**：融合 `GetUserStatus` / `GetAvailableModels(forceRefresh)` 与 `agy usage --json`，5H 与 7D 分别拥有独立状态指示点与进度条，按各自剩余比例独立变色，并在新轮次完成后自动触发刷新。
3. **上下文进度环与缓存命中率**：胶囊条以 14px SVG 小圆圈进度环直观展示上下文占用比例（悬停查看完整 Token 与百分比，展开浮层可调节预警/危险阈值）；基于 `GetCascadeTrajectoryGeneratorMetadata` 展示本轮/累计缓存命中率与读/新 Token 明细。
4. **多账号加密池与一键切换（AES-256-GCM）**：支持 Windows 凭据管理器 Classic / Unified 双槽位与对侧清理、非破坏性同步 `app_storage.json` 登录用户名、事务回滚与独立进程安全重启。
5. **原生 Settings 集成入口**：不遮挡 Antigravity 原生左下角 Settings 按钮，在原生 Settings 弹窗左侧导航栏中自动新增「agy-gauge」设置项，点击后在右侧集中管理显示开关、主题、预警阈值与多账号池。

## 安装与卸载

```powershell
# 安装（自动清理旧版 agy-quota-guard 并保留原数据）
node install.mjs

# 卸载
node install.mjs --uninstall
```

## 本地测试与预览

```powershell
# 运行单元测试
node --test test/smoke.test.mjs

# 启动本地预览服务
node sidecars\monitor\server.mjs
```

打开 `http://127.0.0.1:18765/preview` 即可在浏览器预览胶囊条与原生 Settings 集成效果。
