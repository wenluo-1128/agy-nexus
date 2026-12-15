# AGY Nexus

> Self-hosted remote control console, PWA, and native Android client for **Antigravity Desktop App**.  
> 专为 **Antigravity 桌面客户端**打造的私有远程控制中心（Web PWA + 原生 Android 客户端），支持手机/网页远程指挥本地桌面 AI、并行多智能体军团编排，以及多屏幕全屏触控远控。

---

## 核心特性 / Features

- **原生接入 Antigravity 桌面端（非 CLI）**
  - 通过本地官方 Sidecar / Python 桥接对接桌面端 `ConversationService` 与 `agentapi`，手机端发送指令、切换模型、上传图片，PC 桌面端会实时同步同一会话与产物。
  - 实时读取完整对话记录、Execution Spine 工具执行链折叠、`thought-translator` 思考过程双语对照，并自动折叠上下文压缩节点与内部回调杂讯。
- **大规模多智能体「军团 / Fleet」与作战室**
  - 内置预设研究/全栈/审校小队或自定义并发 Agent，一键批量派生、同步状态、全局广播、作战室一键切人、总结官一键汇总。
- **多屏幕桌面「监工」与自由缩放浮窗**
  - 按需低功耗抓屏与直连触控：支持 **多显示器切换**（主屏 / 副屏 / 全部屏幕，兼容负坐标扩展屏）。
  - **沉浸全屏模式**：一键铺满全屏（Android 客户端自动切换沉浸横屏），支持双指捏合最高 `3×` 放大、单指拖拽、可收起半透明悬浮控制栏、悬浮键盘输入、常用快捷键与 **「截屏问 AI」**。
  - **可调大小悬浮画中画（PiP）**：切回聊天时桌面小窗常驻，支持四角无级拖拽缩放与一键切换小/中/大尺寸。
- **「纸 · 墨 · 朱印 · 机芯」无 AI 味极简设计**
  - 默认暖陶纸（`#F7F5F0`）+ 徕卡炭黑（`#141413`）暗黑模式，聊天记录图片缩略图与大图灯箱预览、模型按家族收拢 + 行内思考强度一键选择。
- **原生 Android 客户端（零 Gradle 离线构建）**
  - 不依赖联网下载 Gradle：本地直接使用 JDK 21 + Android SDK 35 编译签名 APK。
  - 接入 Android 系统原生无界面 `SpeechRecognizer` + 实时音量波形录音浮层（国内网络可用），支持沉浸横屏、文件上传/下载与单域安全沙箱校验。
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

> 环境要求：Windows 上已运行 Antigravity 桌面端，Python >= 3.10，依赖 `websockets`、`pillow`。

```powershell
pip install websockets pillow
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

### 3. 可选：编译专属 Android 客户端 (`android/`)

> 环境要求：JDK 21、Android SDK (`platforms;android-35` 与 `build-tools;35.0.1`)、Python `pillow`。

通过环境变量注入你自己的服务地址，首次编译会自动在本地 `android/.keystore/`（已被 `.gitignore` 忽略）生成签名密钥并记住：

```powershell
$env:AGY_APP_URL = "https://agy.yourdomain.com/"
python android/build_apk.py
```

编译完成后将生成 `android/dist/AGY-v1.3.0.apk`，放到服务端 `dist/` 目录后即可在「工作台设置 → 移动客户端」登录后下载。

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
