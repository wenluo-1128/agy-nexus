# AGY Nexus

> Self-hosted remote control console, PWA, and native Android client for **Antigravity Desktop App**.  
> 专为 **Antigravity 桌面客户端**打造的私有远程控制中心（Web PWA + 原生 Android 客户端），支持手机/网页远程指挥本地桌面 AI、并行多智能体军团编排，以及多屏幕全屏触控远控。

---

## 核心特性 / Features

- **原生接入 Antigravity 桌面端（非 CLI）**
  - 通过本地官方 Sidecar / Python 桥接对接桌面端 `ConversationService` 与 `agentapi`，手机端发送指令、随时点击红色停止键打断生成（Win32 快捷键秒停 + 高优中断回退）、切换模型、上传图片，PC 桌面端会实时同步同一会话与产物。
  - 实时增量读取长对话（LRU 字节偏移 `seek` + 向前分页按需加载 + 20 会话 SWR 缓存），默认提供**全会话三级过程折叠**（仅展开用户消息与最终正文，中间思考与工具调用按需逐级展开），支持**展开思考块时按需简体中文翻译**（零后台多余开销，支持中/英原文一键切换）与**剪贴板图片/文件直接粘贴发送**。
- **大规模多智能体「军团 / Fleet」与作战室**
  - 内置预设研究/全栈/审校小队或自定义并发 Agent，一键批量派生、同步状态、全局广播、作战室一键切人、总结官一键汇总。
- **超清 VP9 YUV444 全彩实时桌面「监工」与可直控画中画**
  - **VP9 Profile 1 `YUV444` 全彩屏幕文字编码 + WebCodecs 硬件解码 + WebRTC P2P 双引擎**：保留 100% ClearType 亚像素文字色彩锐度（最高 **2560p / q93 原画** 点对点直出，支持 `3 / 30 / 60 fps` 帧率切换，局部打字增量帧仅百字节级，兼容代理/NAT 网络并支持自动降级回退）。
  - **多显示器秒切与全会话可直控悬浮画中画（PiP）**：支持主屏 / 副屏 / 全部屏幕切换（兼容负坐标扩展屏）；画中画浮窗内置独立 **「解锁 / 操控中」** 开关，无需跳转页面即可直接在浮窗内点击、右键、滚轮操控桌面，并支持四角无级缩放与 **「问 AI」** 一键截屏入框。
  - **沉浸全屏模式**：一键铺满全屏（自动提升至 `2560p 原画` 点对点流），顶部悬浮控制栏支持一键切换显示器与清晰度档位、双指捏合最高 `3×` 放大、单指拖拽与常用快捷键。
- **实时动态声波语音输入 + 本地免费 Whisper 转写 + 可选 AI 润色**
  - 极简圆形语音按钮位于发送按钮左侧：开始录音切换为红色圆形 3 竖杠动态声波（原生 25fps `AudioRecord` PCM RMS / 浏览器 `AnalyserNode` 真实音量实时驱动），无任何弹窗或屏幕遮罩。
  - 基于本地桥接 `faster-whisper` (`base` CPU `int8`) 实现零 API Key 免费中文语音识别，并可选接任意 OpenAI 兼容接口进行口语顺滑润色（AES-256-GCM 加密落盘，支持一键撤销）。
- **原生 Android 客户端（零 Gradle 离线构建 + 系统栏任务完成通知）**
  - 不依赖联网下载 Gradle：本地直接使用 JDK 21 + Android SDK 35 编译签名 APK；支持纯静默 `AudioRecord` 采音、切后台保活与任务完成系统任务栏 Heads-Up 弹窗通知，点击通知直达对应会话。
- **纵深安全加固**
  - `scrypt` 密码哈希 + 防爆破限流、AES-256-GCM 加密 TOTP 二次验证 + 90 秒防重放、`SameSite=Strict` 会话 + `jti` 主动吊销、Origin / `Sec-Fetch-Site` / Content-Type CSRF 拦截。
  - 双层 10 分钟桌面触控租约锁 + 危险系统快捷键拦截（`Win+R`、`Alt+F4`、`Ctrl+Alt+Del` 等）+ 工作区文件沙箱与敏感文件名拦截。

---

## 架构概览 / Architecture

```mermaid
flowchart LR
    Mobile["手机 Android 客户端 / 电脑浏览器 PWA"] -->|HTTPS / WSS| Relay["云端中继服务 server/ (127.0.0.1:8790)"]
    Bridge["本机出站 WSS 桥接 bridge/ (Antigravity Sidecar)"] -->|Outbound WSS + Bearer Token| Relay
    Bridge <-->|Local Loopback & Logs| AGY["Windows Antigravity Desktop App"]
    Bridge -->|Win32 SendInput + ImageGrab| Screen["本地多显示器与沙箱工作区"]
```

---

## 目录结构 / Project Layout

```text
agy-nexus/
├── PROTOCOL.md                     # 中继 <-> 本机桥接 WebSocket RPC 协议说明
├── server/                         # 云端 Node.js 中继 + 零依赖前端 PWA
│   ├── src/                        # Auth / TOTP / Hub / HTTP API / 静态资源服务
│   ├── public/                     # HTML/CSS/ESM 前端视图与 Service Worker
│   ├── scripts/setup-secrets.mjs   # 密码哈希与随机密钥生成脚本
│   ├── tests/                      # 服务端、安全、静态防 XSS 守卫测试
│   └── .env.example
├── bridge/                         # 运行在 Windows 本地 PC 的 Antigravity Sidecar 桥接
│   ├── main.py
│   ├── agy_bridge/                 # Antigravity API、日志读取、多屏桌面控制、沙箱文件
│   ├── tests/                      # Python 单元测试
│   ├── bridge-config.example.json
│   └── sidecar.example.json
├── android/                        # 轻量级原生 Android WebView + 语音 + 沉浸全屏客户端
│   ├── AndroidManifest.xml
│   ├── build_apk.py                # 纯 JDK + Android SDK build-tools 构建签名脚本
│   └── java/io/agynexus/app/
└── deploy/                         # Nginx / OpenResty 与 systemd 部署示例
```

---

## 快速开始 / Quick Start

### 1. 部署云端中继服务 (`server/`)

> 环境要求：Node.js >= 20，公网服务器建议配合 Nginx/OpenResty/Caddy 提供 HTTPS/WSS。

```bash
cd server
npm ci

# 生成 AGY_PASSWORD_HASH / AGY_SESSION_SECRET / AGY_BRIDGE_TOKEN
node scripts/setup-secrets.mjs "YourStrongPassword#2026"

# 复制环境变量模板并填入生成的密钥与你的真实域名
cp .env.example .env
chmod 600 .env

# 启动服务（默认仅监听 127.0.0.1:8790）
npm start
```

反向代理与守护进程可参考 [deploy/nginx.example.conf](deploy/nginx.example.conf) 与 [deploy/agy-nexus.service.example](deploy/agy-nexus.service.example)。

---

### 2. 配置本地 Windows 桥接 (`bridge/`)

> 环境要求：Windows 上已运行 Antigravity 桌面端，Python >= 3.10，依赖 `websockets`、`pillow`、`av`（PyAV，用于 VP9 YUV444 / VP8 超清实时桌面视频流）、`aiortc`（可选 WebRTC P2P 直连）、`faster-whisper`（本地免费语音识别）。

```powershell
pip install websockets pillow av aiortc faster-whisper
```

将 `bridge/bridge-config.example.json` 复制到本机 Antigravity 数据目录的 `sidecar_data\agy-nexus\bridge-config.json`（或通过环境变量 `AGY_BRIDGE_CONFIG` 指定），填入你的真实域名与 `bridgeToken`：

```json
{
  "relayWsUrl": "wss://agy.yourdomain.com/ws/bridge",
  "bridgeToken": "与服务端 AGY_BRIDGE_TOKEN 一致",
  "bridgeId": "win-primary",
  "hostname": "My-PC"
}
```

可参考 `bridge/sidecar.example.json` 注册为 Antigravity Sidecar 由桌面端自动拉起，或直接运行测试启动：

```powershell
python bridge/main.py
```

---

### 3. Android 客户端安装或自行编译 (`android/`)

#### 方式 A：直接下载通用版 APK（推荐，免编译）
前往本仓库 **GitHub Releases** 下载最新通用安装包 `AGY-v1.4.2.apk`：
1. 安装后打开，若默认演示地址提示未连接，点击下方 **「设置服务器域名」** 填入你的 HTTPS 域名（如 `https://agy.yourdomain.com`）保存即可。
2. 登录后也可随时在右上角 **「工作台设置 → 连接与桌面主机 → 服务器域名」** 中修改或恢复默认，前台与后台通知服务均全程执行严格 HTTPS 单域安全沙箱隔离。

#### 方式 B：自行离线编译（零 Gradle）

> 环境要求：JDK 21、Android SDK (`platforms;android-35` 与 `build-tools;35.0.1`)、Python `pillow`。

通过环境变量注入你自己的默认服务地址，首次编译会自动在本地 `android/.keystore/`（已被 `.gitignore` 忽略）生成签名密钥并记住：

```powershell
$env:AGY_APP_URL = "https://agy.yourdomain.com/"
python android/build_apk.py
```

编译完成后将生成 `android/dist/AGY-v1.4.2.apk`，放到服务端 `dist/` 目录后即可在「工作台设置 → 移动客户端」登录后下载。

---

## 运行测试 / Tests

```bash
# 服务端 & 前端（含语法检查与零 innerHTML/eval 静态安全守卫）
cd server && npm test

# 本地 Windows 桥接单元测试
python -m unittest discover -s bridge/tests -v
```

---

## 安全提醒 / Security Notes

- 请勿将任何 `.env`、`bridge-config.json`、`.jks`/`.keystore` 或真实密码提交到版本控制。
- 生产环境务必保持 `AGY_SECURE_COOKIE=true`、`AGY_PUBLIC_ORIGINS` 精确绑定真实 HTTPS 域名，并启用设置中的 **TOTP 二次验证**。
- 仅在需要远程点按屏幕时开启 **「解锁触控」**（默认 10 分钟或断开即自动锁回只读）。

## License

[MIT](LICENSE)
