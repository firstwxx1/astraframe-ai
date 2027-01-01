# 星映工坊 AstraFrame AI

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.5](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933.svg)](https://nodejs.org/)
[![Desktop Release v1.0.2](https://img.shields.io/badge/Windows%20Desktop-v1.0.2-6366F1.svg)](https://github.com/firstwxx1/astraframe-ai/releases/latest)

**星映工坊 AstraFrame AI** 是一套开源的全栈 AI 视频与图像创作工作台、批量生图工厂、开放 API 与企业级商业计费平台，包含 Web 控制台、Node.js + SQLite 后端服务以及 Electron Windows 桌面客户端源码。

---

## 核心特性

1. **Flow 工作室（导演级视频创作工作台）**
   - 支持 **文生视频（Text-to-Video）**、**首尾帧动画（Frames-to-Video）**、**素材生视频（Ingredients-to-Video）**、**镜头续写（Extend）** 与 **跳切（Jump To）**。
   - 内置 **AI 剧本拆镜**、**分镜时间轴（Scenebuilder）**、**0 延迟单帧截取** 与 **防塌缩高画质审片灯箱**，支持时间轴 MP4 合成导出与 ZIP 分镜包导出。
2. **批量生图工厂（Batch Studio）**
   - 支持 **1–50 路云端受控并发** 生图与垫图编辑、自动识别提示词画幅、单条提示词复用多张生成。
   - 支持 **TXT / CSV 批量导入**、单任务失败自动重试与全额退费，以及一键 **ZIP 打包下载**（附带防公式注入的 `manifest.csv`）。
3. **作品库（Works Library）**
   - 统一沉淀与管理所有生成图像与视频成片，支持 **收藏标记**、**自定义文件夹归类**、**回收站恢复/彻底清理** 以及 **一键转为 Flow 参考素材**。
4. **开放 API 与交互式文档（`/docs`）**
   - 提供 **OpenAI 兼容及原生 `/api/v1/*` 接口**（`/api/v1/images/generations`、`/api/v1/images/edits`、`/api/v1/videos/generations`、`/api/v1/videos/tasks/:taskId`、`/api/v1/models`、`/api/v1/account/balance`）。
   - 内置交互式文档页，支持 **在线免扣积分连通性测试**、多语言（cURL / Python / Node.js）代码示例生成与 **HMAC-SHA256 Webhook 签名验签**。
5. **企业级积分/额度账本与安全治理**
   - 基于 SQLite WAL 模式与 `BEGIN IMMEDIATE` **整数原子事务防超支**（零浮点误差、视频按秒冻结与多退少补、定向模型资源包防倒挂优先抵扣）。
   - 支持 **纯激活码兑换模式（`REDEEM_ONLY_MODE`）**、多上游图片/视频渠道自动探测与差量同步、**AES-256-GCM** 上游密钥加密、RFC 6238 **TOTP 2FA**、Double-Submit **CSRF** 与严格 **SSRF** 纵深防护。
6. **Windows 桌面客户端（Electron 35 + NSIS）**
   - `desktop/` 目录完整开源桌面端封装与打包脚本，同时在 GitHub Releases 提供开箱即用的预编译安装包 `AstraFrame-AI-Setup-1.0.2.exe`。

---

## 技术栈

- **后端**：Node.js `>= 22.5`（原生 `node:sqlite` + `node:crypto`）、TypeScript (ESM)、Express 5、Zod、Sharp
- **前端**：React 18、TypeScript、Vite 6、Tailwind CSS、React Router、Lucide Icons
- **桌面端**：Electron 35 + NSIS Windows 安装程序
- **可选多媒体组件**：`FFmpeg` / `ffprobe`（用于视频 MP4 `faststart` 优化、首帧封面提取、服务端精准抽帧与 Flow 分镜 MP4 合成导出）

---

## 目录结构

```text
.
├── server/          # Node.js + Express 5 + SQLite 后端源码与集成测试
├── web/             # React + Vite + Tailwind CSS 前端工作台与管理后台
├── desktop/         # Electron 35 + NSIS Windows 桌面客户端源码与打包配置
├── deploy/          # 生产部署模板（systemd 服务、OpenResty/Nginx 反代、SQLite 备份脚本）
├── docs/            # 后端 API 接口契约文档（API_CONTRACT.md）
├── tests-e2e/       # 端到端验收测试套件
├── .env.example     # 完整环境变量配置示例
└── LICENSE          # MIT 开源许可证
```

---

## 快速开始（Quick Start）

### 环境要求

- **Node.js `>= 22.5.0`**（推荐 Node.js 22 LTS 或 24 LTS，后端直接依赖内置 `node:sqlite`）
- **FFmpeg / ffprobe（可选）**：推荐安装并加入系统 `PATH`（或在 `.env` 中通过 `FFMPEG_PATH` / `FFPROBE_PATH` 指定），用于视频 `faststart` 流式优化、首帧封面提取与 Flow 时间轴 MP4 导出；未安装时基础生成功能与分镜 ZIP 导出仍可正常使用。

### 1. 安装依赖与准备配置

#### macOS / Linux

```bash
cp .env.example .env
npm install
npm --prefix web install
```

#### Windows PowerShell

> 提示：若 Windows PowerShell 执行策略限制了 `npm.ps1`，可将下方命令中的 `npm` 替换为 `npm.cmd`。

```powershell
Copy-Item .env.example .env
npm.cmd install
npm.cmd --prefix web install
```

### 2. 开发模式运行

在两个终端中分别启动后端（`http://127.0.0.1:4000`）和前端（`http://127.0.0.1:5173`）：

```bash
# 终端 1：启动后端热重载服务
npm run dev:server

# 终端 2：启动前端 Vite 开发服务器
npm run dev:web
```

### 3. 全栈编译与单端口托管

编译前后端后，后端在 `web/dist` 存在时会自动托管前端静态资源并支持 SPA 路由回落：

```bash
# 同时构建后端与前端
npm run build:all

# 启动全栈服务（默认监听 http://127.0.0.1:4000）
npm start
```

### 4. 类型检查与后端测试

```bash
npm run typecheck
npm run test:server
```

### 开发环境预置演示账号（仅限开发模式）

> **安全说明**：以下默认账号与体验兑换码**仅在 `NODE_ENV=development` 且 `ALLOW_DEMO_ACCOUNTS=true` 时自动创建**。生产模式（`NODE_ENV=production`）默认禁用全部演示数据与沙箱支付，并在空库首次启动时强制校验高熵密钥与管理员强密码。

| 角色 | 邮箱 | 默认密码 | 说明 |
| --- | --- | --- | --- |
| 超级管理员 | `admin@prismforge.ai` | `Admin#Prism2026!` | 运营管理后台（`/admin`） |
| 演示机构账号 | `org@stellar-media.cn` | `Org#Stellar2026!` | 预置体验积分与示例记录 |

- 开发环境体验兑换码：`PRISM-DEMO-100Y`、`PRISM-VIP-500Y`

---

## 生产部署（Production Deployment）

1. **配置生产环境变量**：复制 [`.env.example`](./.env.example) 为 `.env`，并完成以下核心配置：
   - 设置 `NODE_ENV=production`、`TRUST_PROXY=true`、`COOKIE_SECURE=true`、`REDEEM_ONLY_MODE=true`、`ALLOW_DEMO_ACCOUNTS=false`、`ALLOW_SANDBOX_PAY=false`。
   - 使用 `openssl rand -hex 32` 生成高熵随机密钥填入 `APP_MASTER_KEY` 与 `MEDIA_SIGNING_SECRET`。
   - 首次初始化空库时设置强密码 `ADMIN_INIT_EMAIL` 与 `ADMIN_INIT_PASSWORD`（≥10 位含大小写、数字与特殊字符）。
   - 将 `DESKTOP_DOWNLOAD_URL` 指向你的公开站点或发布页地址（例如 `https://your-domain.example.com/`）。
2. **构建前后端产物**：在服务器部署目录执行 `npm ci && npm --prefix web ci && npm run build:all`。
3. **配置 systemd 守护进程**：参考 [`deploy/prismforge.service`](./deploy/prismforge.service) 配置独立低权限运行用户、环境变量文件与内核安全加固选项。
4. **配置 OpenResty / Nginx HTTPS 反向代理**：
   - 参考 [`deploy/openresty-site.example.conf`](./deploy/openresty-site.example.conf)，将 `your-domain.example.com` 及证书/日志路径替换为你的实际域名配置。
   - 将 [`deploy/openresty-proxy-root.conf`](./deploy/openresty-proxy-root.conf) 放入站点的 `proxy/` 目录，已针对大文件素材上传、`/api/v1/*` 推理长连接与 `/api/media/*` 媒体流完成超时与缓冲调优。
5. **配置 SQLite 定时热备份**：通过 cron 定期执行 [`deploy/prismforge-backup.sh`](./deploy/prismforge-backup.sh)，自动使用 SQLite `.backup` 热备份、`PRAGMA integrity_check` 校验、gzip 压缩并按保留天数轮转清理。

---

## Windows 桌面客户端（Desktop Client）

- **直接下载体验**：前往 [GitHub Releases](https://github.com/firstwxx1/astraframe-ai/releases) 下载预编译 Windows 安装包 `AstraFrame-AI-Setup-1.0.2.exe`。
  > **提示**：预编译的 `v1.0.2` Release 安装包默认连接官方在线演示实例。
- **自部署自定义封装**：如需将桌面客户端连接到你自建的后端域名（如 `https://your-domain.example.com`），可在 `desktop/config.json` 中修改服务地址，或通过环境变量 `ASTRAFRAME_URL` 指定目标站点，并按照 [`desktop/README.md`](./desktop/README.md) 中的构建说明打包你自己的 Windows 安装程序。

---

## 相关文档

- 完整后端 API 契约与计费/风控规范：[`docs/API_CONTRACT.md`](./docs/API_CONTRACT.md)
- 全量环境变量说明与默认值参考：[`.env.example`](./.env.example)

---

## 开源协议（License）

本项目基于 [MIT License](./LICENSE) 开源，欢迎自由使用、二次开发与商业部署。
