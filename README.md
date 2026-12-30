# agy-gauge (Antigravity Desktop 原生内置插件)

面向 **Antigravity Desktop (Windows)** 的轻量原生内置插件（**零外部 npm 依赖**，纯 Node.js >= 20），安装到 `~/.gemini/config/plugins/agy-gauge`，无需桌面额外快捷方式，不修改 `app.asar`。

## 核心功能

1. **输入框底栏居中三舱胶囊与 M3 经典蓝多 Tab 浮层**：基于输入框几何中心定位（带 `ResizeObserver` 窄屏防重叠保护），采用独立 `5h` / `7d` / `ctx` 浮雕三舱 + 顺圆周羽化过渡圆环 + 轻量缓存命中区（充裕态冷静克制，仅异常舱独立亮起 M3 预警/告急底色，自动跟随当前对话模型池，悬停展示全模型池与重置倒计时卡片）；点击向上展开 Google M3 经典蓝「总览 / Token 用量 / 多账号」三 Tab 浮层（含每秒实时时钟）。
2. **实时 5H / 7D 双窗口模型额度与精确重置时刻**：直连本地 Language Server `RetrieveUserQuotaSummary` 与 `GetUserStatus` RPC（不再依赖外部 `agy` CLI），同时展示 5H 与 7D 剩余比例、独立变色进度条、实时倒计时及精确本地重置时刻。
3. **Token 用量统计与缓存异常诊断（双面板内置）**：使用 Node 内置 `node:sqlite` 只读扫描本机 `~/.gemini/antigravity/conversations/*.db` 并带本地归档缓存，在胶囊浮层与原生 Settings「agy-gauge」面板中同时提供「Token 用量」Tab，支持今日 / 近 7 天 / 近 30 天 / 全部累计、新输入/缓存读取/输出/思考拆分、总缓存命中率、独立「缓存异常」筛选与原因明细视图、按模型占比及每日柱状趋势。
4. **多账号加密池与退出后安全快切（AES-256-GCM）**：严格限定仅操作 Antigravity Google 登录槽位（绝不触碰插件 OAuth），支持 `go-keyring-base64:` 解包与邮箱/refresh_token 串号保护、经 `explorer.exe` 脱离 Windows Job Object 的退出后写凭据重启链路（含 `credential-user-scope` 清理）、以及一键「+ 添加新账号」引导备份与自动入池。
5. **左侧栏运行中任务实时 Loading（方案 B）**：结合本地 Language Server `GetAllCascadeTrajectories` 与 `ConversationService/ListConversations` 双源状态，自动在 Antigravity 左侧栏为「执行中」任务呈现 M3 蓝旋转圆环 + 左侧细蓝条与淡底高亮、为「等待用户确认」任务呈现琥珀色呼吸点与琥珀条，并在设置面板提供一键开关。
6. **原生 Settings 集成与跨机 Release 更新提醒**：不遮挡 Antigravity 原生左下角 Settings 按钮，在原生 Settings 弹窗左侧导航栏自动新增「agy-gauge」设置项（M3 经典蓝风格四 Tab）；内置 GitHub Releases 自动更新检测与安全一键热升级（保留 `sidecar.json` 与用户数据，源码目录自动禁止自覆盖）。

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
