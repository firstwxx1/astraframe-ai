# 星映工坊 AstraFrame AI · Electron 桌面客户端

面向自托管部署的轻量级 Electron 桌面外壳，提供原生窗口体验、严格安全隔离与离线诊断能力。

## 目录结构

```text
desktop/
├── package.json                  # Electron 应用清单与启动脚本
├── main.js                       # 主进程入口（安全加固、窗口持久化、下载与更新）
├── offline.html                  # 断网/异常诊断与一键重连页面
├── icon.png                      # 应用窗口与系统通知图标
├── config.example.json           # 自托管服务端地址配置模板
├── installer/
│   ├── astra-icon.ico            # Windows 安装包与卸载程序图标
│   └── astra-installer.nsi       # 参数化 NSIS Windows 安装程序脚本
└── README.md
```

## 本地开发运行

1. 安装依赖：

```bash
cd desktop
npm install
```

2. 连接本地启动的服务端（开发态支持 `https:` 以及 `http://127.0.0.1` / `http://localhost`）：

- **macOS / Linux / Git Bash**：
  ```bash
  ASTRAFRAME_URL=http://127.0.0.1:4000 npm start
  ```
- **Windows PowerShell**：
  ```powershell
  $env:ASTRAFRAME_URL = "http://127.0.0.1:4000"
  npm start
  ```

> 同时也兼容 `PRISM_URL` 环境变量（仅在未打包的开发模式下生效）。

## 自定义目标服务端（`config.json`）

复制配置模板并填写您自己的 HTTPS 服务地址：

```bash
cp config.example.json config.json
```

编辑 `config.json`：

```json
{
  "serverUrl": "https://your-domain.example.com"
}
```

### 服务地址解析优先级

1. **开发模式环境变量**（仅 `!app.isPackaged` 生效）：`ASTRAFRAME_URL` > `PRISM_URL`
2. **配置文件 `config.json`**：
   - 打包后优先读取用户数据目录覆写配置（`%APPDATA%\AstraFrame AI\config.json`），其次读取随包内嵌的 `config.json`
   - 开发模式优先读取 `desktop/config.json`，其次读取用户数据目录配置
3. **默认占位回退**：`https://your-domain.example.com`

> 安全约束：打包运行状态下仅接受严格 `https:` 地址，拒绝明文 `http:` 或携带凭据的 URL。

## 构建自定义 Windows NSIS 安装包

1. 准备暂存目录（如 `staging/`），放入 Electron 精简运行时（重命名主程序为 `AstraFrame.exe`）及 `resources/app/`（包含 `package.json`、`main.js`、`offline.html`、`icon.png` 与已配置的 `config.json`）。
2. 安装 [NSIS 3](https://nsis.sourceforge.io/) 后，在 `desktop/` 目录执行编译：

```bash
makensis /INPUTCHARSET UTF8 \
  /DAPP_URL=https://your-domain.example.com \
  /DSTAGE_DIR=../staging \
  installer/astra-installer.nsi
```

常用编译参数：
- `/DAPP_URL=<url>`：写入 Windows 应用列表「关于链接」的服务地址（默认 `https://your-domain.example.com`）
- `/DSTAGE_DIR=<dir>`：待打包客户端文件目录，相对于 `installer/astra-installer.nsi` 或绝对路径（默认 `staging`）

编译完成后将在 `installer/` 目录输出 `AstraFrame-AI-Setup-1.0.2.exe`。

## 安全与体验特性

- **渲染进程严格隔离**：启用 `contextIsolation`、`sandbox`、`webSecurity`，禁用 `nodeIntegration`、`webviewTag` 与拖拽导航；打包后禁止打开 DevTools 与调试快捷键。
- **HTTPS 与同源白名单**：`certificate-error` 严格拒绝无效证书；`will-navigate`、`will-redirect`、权限请求均限制在配置的同源服务与本地离线诊断页，外部链接统一交由系统默认浏览器打开。
- **多屏安全的窗口状态记忆**：自动防抖持久化窗口位置、尺寸与最大化状态，按窗口中心点匹配显示器工作区，防止外接屏拔出后窗口丢失。
- **原生下载进度与通知**：任务栏实时聚合显示多任务下载进度，完成后推送系统原生通知并支持一键定位文件所在目录。
- **完整中文菜单与右键菜单**：提供文件/编辑/视图/帮助中文菜单、缩放快捷键、前进/后退导航与图片复制/另存为上下文菜单。
- **轻量更新检查**：启动后自动请求 `<APP_ORIGIN>/api/public/desktop-version`，支持语义化版本比较、强制最低版本提醒与跳过指定版本。
- **断网诊断与一键重连**：内置严格 CSP 离线页面，按 Chromium 网络错误码（DNS、代理、TLS、超时等）给出针对性排查指引，支持按 `F5` / `Enter` 快速重连。
