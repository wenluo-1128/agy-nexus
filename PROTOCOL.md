# AGY Nexus Protocol Contract (v1.2 — Hardened & High-Perf)

Shared protocol between:
1. **Cloud Relay Server** (`agy-nexus/server`, hosted at `https://agy.example.com`)
2. **Local Antigravity Official Sidecar Bridge** (`agy-nexus/bridge`, running on Windows inside Antigravity App)
3. **PWA Web/Mobile Client** (`agy-nexus/server/public`) & **Android App**

---

## 1. WebSocket Endpoints

### A. Bridge Tunnel: `wss://agy.example.com/ws/bridge`
Auth header: `Authorization: Bearer <BRIDGE_TOKEN>` (or `X-Bridge-Token: <BRIDGE_TOKEN>`). Query-string tokens are NOT supported; failed upgrade auth attempts are rate-limited. Non-loopback bridges enforce `wss://`.

On connect, Bridge sends:
```json
{
  "type": "bridge.hello",
  "bridgeId": "win-primary",
  "hostname": "DESKTOP-...",
  "platform": "win32",
  "capabilities": ["conversations", "agentapi", "fleet", "desktop_view", "desktop_control", "files", "quota"],
  "appDataDir": "...",
  "lsConnected": true
}
```
Heartbeat: Server/Bridge exchange `{"type":"ping","ts":...}` / `{"type":"pong","ts":...}` every 20s.

#### Server -> Bridge RPC Call:
```json
{ "type": "rpc.req", "id": "req-uuid", "method": "<method>", "params": { ... } }
```
#### Bridge -> Server RPC Response:
```json
{ "type": "rpc.res", "id": "req-uuid", "ok": true, "result": { ... } }
{ "type": "rpc.res", "id": "req-uuid", "ok": false, "error": { "code": "...", "message": "..." } }
```
#### Bridge -> Server Push Events (broadcast to authenticated UI clients):
- `{"type":"event","event":"conversations.updated","data":{"conversations":[...],"runningCount":2,"ts":...}}`
- `{"type":"event","event":"transcript.delta","data":{"conversationId":"...","steps":[...],"runState":"...","subagents":[...],"artifacts":[...],"tokens":{...}}}` (also pushes incremental async thought translations `{ conversationId, steps: [{ stepIndex, thinkingZh, thinkingTranslating, thinkingTranslateError? }] }`)
- `{"type":"event","event":"fleet.updated","data":{"fleet":{...}}}`
- `{"type":"event","event":"desktop.frame","data":{"jpegBase64":"...","width":1280,"height":720,"screenWidth":1920,"screenHeight":1080,"ts":...}}`
- `{"type":"event","event":"bridge.status","data":{"online":true,"lsConnected":true,"hostname":"...","activeWatchers":1,"desktopArmed":false,"desktopArmedUntil":null}}`
- `{"type":"event","event":"quota.updated","data":{"quotas":[...],"models":[...],"ts":...}}`

### B. Client Live Stream: `wss://agy.example.com/ws/client`
Authenticated via signed `HttpOnly; Secure; SameSite=Strict` session cookie `agy_session` (`jti`-tracked, 24h TTL) and strict `Origin` header validation (max payload 64KB, max 10 concurrent clients; expired or revoked sessions are closed immediately with code `4003`; heartbeat timeout tolerates up to 2 missed pings and closes on the 3rd miss to survive mobile backgrounding).

Client -> Server messages:
- `{"type":"watch.conversation","conversationId":"<id>"}` / `{"type":"unwatch.conversation"}`
- `{"type":"desktop.subscribe","enabled":true,"fps":1.5,"quality":55,"maxWidth":960,"screenId":"0"}`
- `{"type":"desktop.input","action":"move|click|dblclick|rclick|scroll|type|key|hotkey","x":0.5,"y":0.5,"dx":0,"dy":0,"text":"","key":"","keys":[],"screenId":"0"}` (requires active desktop control lease bound to this session's `jti`; rate-limited to 40 events/sec)
- `{"type":"ping","ts":...}`

Server -> Client messages:
- `{"type":"hello","bridge":{"online":true,"hostname":"...","lsConnected":true,"capabilities":[...]},"desktopLock":{"unlocked":false,"expiresAt":null},"latestNotificationSeq":0,"activeRemoteTasksCount":0}`
- `{"type":"event","event":"desktop.locked","data":{"reason":"...","code":"DESKTOP_LOCKED","error":"..."}}`
- `{"type":"event","event":"task.completed","data":{"id":"...","seq":1,"conversationId":"...","title":"...","summary":"...","status":"completed","completedAt":1765860000000}}`
- All bridged `event` messages above (`conversations.updated`, `transcript.delta`, `fleet.updated`, `desktop.frame`, `bridge.status`, `quota.updated`).

---

## 2. Bridge RPC Methods

1. `system.status` -> `{ online, hostname, lsConnected, lsAddress, runningCount, totalConversations, projectCount, uptimeSec, desktopSupported, desktopArmed }`
2. `system.quota` -> `{ quotas: [{ group, label, remainingPercent, resetAt }], models: [{ id, label, tier }], cachedAt }`
3. `projects.list` -> `{ projects: [{ id, name, folderPath, folderUri, isGit }] }`
4. `conversations.list` -> params: `{ projectId?, includeArchived?, pageSize?, search?, runningOnly? }`
   -> `{ conversations: [{ id, projectId, projectName, title, summary, runState, updateTime, createTime, pinned, starred, archived, tags, parentConversationId, rootConversationId, childCount, fleetId, role }] }`
5. `conversations.get` -> params: `{ conversationId, sinceStepIndex?, limit?, beforeStepIndex?, includeFull? }`
   -> `{ conversation, steps: [{ stepIndex, type, source, status, createdAt, model, content, thinking, thinkingZh, thinkingTranslating, thinkingTranslateError?, toolCalls, exitCode, media, tokens }], subagents: [{ id, title, runState, stepCount, role, updateTime }], artifacts: [{ name, path, size, kind, updatedAt }], workspacePath, totalSteps, hasMore, oldestStepIndex, lastStepIndex }`
6. `conversations.create` -> params: `{ projectId, title?, model?, tags?, prompt, mode?: "normal"|"swarm"|"teamwork", attachments?: [{ name, path }] }`
   -> `{ conversation }`
7. `conversations.send` -> params: `{ conversationId, prompt, model?, attachments?: [{ name, path }] }`
   -> `{ ok: true, conversationId, method: "agentapi" }`
8. `conversations.update` -> params: `{ conversationId, annotations: { title?, pinned?, starred?, archived?, tags? } }`
   -> `{ conversation }`
9. `conversations.delete` -> params: `{ conversationId }` -> `{ ok: true }`
10. `fleet.launch` -> params: `{ name, goal, projectId, defaultModel?, agents: [{ role, title, prompt, model?, projectId? }] }`
    -> `{ fleet: { id, name, goal, projectId, createdAt, status, agents: [{ role, title, model, projectId, conversationId, status, error? }] } }`
11. `fleet.broadcast` -> params: `{ fleetId, conversationIds: [...], prompt, model? }`
    -> `{ results: [{ conversationId, ok, error? }] }`
12. `fleet.synthesize` -> params: `{ fleetId, name, goal, projectId, model?, conversationIds: [...] }`
    -> `{ conversation }` (creates a Synthesizer conversation inside Antigravity App referencing all member conversation outputs & transcripts!)
13. `files.list` -> params: `{ projectId?, conversationId?, relPath?, scope?: "workspace"|"artifacts" }`
    -> `{ rootPath, relPath, entries: [{ name, relPath, isDir, size, mtime, ext, previewable }] }`
14. `files.read` -> params: `{ projectId?, conversationId?, relPath, scope?: "workspace"|"artifacts" }`
    -> `{ name, relPath, mime, encoding: "utf8"|"base64", content, size, truncated }`
15. `files.upload` -> params: `{ projectId, filename, contentBase64 }`
    -> `{ savedPath, relPath, size, filename }` (blocks executables & sensitive names, appends 6-char random hex, enforces 200MB directory cap)
16. `desktop.snapshot` -> params: `{ maxWidth?, quality?, screenId? }`
    -> `{ jpegBase64, width, height, screenWidth, screenHeight, screenId, monitors?, ts }`
17. `desktop.arm` -> params: `{ armed: boolean, ttlSec?: number }` (capped `<= 900s`; defaults to locked at startup and disarms immediately on relay disconnect)
    -> `{ ok: true, armed: boolean, ttlSec: number }`
18. `desktop.control` -> params: `{ action, x?, y?, dx?, dy?, text?, key?, keys?, screenId? }` (requires active bridge `desktop.arm` lease; blocks dangerous OS-escape hotkeys with `FORBIDDEN_HOTKEY`)
    -> `{ ok: true }`
19. `watch.set` -> params: `{ conversationId: string | null, conversationIds?: string[] }` -> `{ ok: true }`
20. `desktop.stream` -> params: `{ enabled: boolean, fps?: number, quality?: number, maxWidth?: number, screenId?: string }` -> `{ ok: true }`
21. `conversations.stop` -> params: `{ conversationId }` -> `{ ok: true, stopped, alreadyIdle?, interruptQueued?, runState, method: "noop"|"desktop_hotkey"|"interrupt_message", message? }`
22. `thoughts.translate` -> params: `{ conversationId, stepIndexes?: number[], force?: boolean }` -> `{ ok: true, queued }`

---

## 3. Cloud REST API (Authenticated via `agy_session` cookie; CSRF & JSON Content-Type enforced; Gzip compression enabled for JSON/text static assets `>= 1024B` when `Accept-Encoding` includes `gzip`)

### Public & Auth
- `GET  /api/health` -> public returns `{ ok, ts }`; authenticated or direct loopback returns `{ ok, bridgeOnline, ts }`
- `GET  /api/auth/me` -> unauthenticated returns `{ authenticated: false, username: null }`; authenticated returns `{ authenticated: true, username, totpEnabled, bridge, desktopLock }`
- `POST /api/auth/login` -> `{ username, password, totpCode? }` -> dual per-IP & global rate limit, async scrypt, anti-replay TOTP -> sets `HttpOnly; Secure; SameSite=Strict` 24h `jti` session cookie
- `POST /api/auth/logout` -> revokes caller `jti`, locks desktop lease if owned, closes caller WS connections, clears cookie

### Security & 2FA
- `GET  /api/security/status` -> `{ ok, totpEnabled, sessionEpoch, connectedClients, auditLog }`
- `GET  /api/security/audit` -> `{ ok, auditLog }`
- `POST /api/security/revoke-all` -> bumps `sessionEpoch`, locks desktop, disconnects all WS clients, clears cookie
- `POST /api/security/totp/setup` -> returns `409` if already enabled; generates server-held pending TOTP secret (10m TTL, bound to `session.jti`) -> `{ ok, secret, otpauthUrl }`
- `POST /api/security/totp/enable` -> `{ password, code }` (ignores any client-supplied `secret`); enables AES-256-GCM encrypted TOTP, records used step, bumps `sessionEpoch`, issues fresh session cookie
- `POST /api/security/totp/disable` -> `{ password, code }` (requires both password and fresh un-replayed TOTP code); disables TOTP, bumps `sessionEpoch`, issues fresh session cookie

### App Distribution (Authenticated)
- `GET  /api/app/info` -> `{ ok, androidApkAvailable, filename: "AGY-v1.4.1.apk", sizeBytes }`
- `GET  /api/app/android-apk` -> authenticated download of highest available `AGY-v*.apk` (`Content-Type: application/vnd.android.package-archive`, `Cache-Control: no-store`)

### Conversations, Fleets & Files
- `GET  /api/status` -> bridge status + quota summary
- `GET  /api/quota` -> models + usage quotas
- `GET  /api/projects` -> Antigravity projects
- `GET  /api/conversations` -> list conversations (query filters)
- `POST /api/conversations` -> create conversation (optional swarm/teamwork mode)
- `GET  /api/conversations/:id` -> conversation detail + timeline (`sinceStepIndex`, `limit`, `beforeStepIndex`) + subagents + artifacts
- `POST /api/conversations/:id/messages` -> send follow-up message (`--as-user`)
- `POST /api/conversations/:id/stop` -> stop active conversation turn (Win32 `Ctrl+D` hotkey on desktop or high-priority interrupt fallback)
- `POST /api/conversations/:id/translate-thinking` -> enqueue/retry Chinese thinking translation for conversation steps
- `PATCH /api/conversations/:id` -> update title/pin/star/archive/tags
- `DELETE /api/conversations/:id` -> delete conversation
- `GET  /api/fleets` -> list saved Fleet missions + live statuses merged with conversations
- `POST /api/fleets` -> launch a multi-agent Fleet (spawns N parallel Antigravity App conversations!)
- `POST /api/fleets/:id/broadcast` -> broadcast instruction to selected/all Fleet agents
- `POST /api/fleets/:id/synthesize` -> launch Synthesizer commander conversation for a Fleet
- `DELETE /api/fleets/:id` -> remove fleet record from mission board
- `GET  /api/files` -> list workspace or artifact files
- `GET  /api/files/read` -> read/preview file content
- `GET  /api/files/download` -> download raw file with `Content-Disposition: attachment`, `Cache-Control: no-store`, `X-Frame-Options: DENY`, `Content-Security-Policy: default-src 'none'; sandbox`
- `POST /api/files/upload` -> upload file/image from phone to project workspace (28MB JSON body cap to leave headroom for 32MB bridge WS envelope; all other JSON endpoints capped at 256KB)

### Voice STT, AI Polish & Notifications (Authenticated)
- `POST /api/voice/transcribe` -> `{ audioBase64, mimeType?, language?, durationMs? }` (up to 10MB raw audio / 16MB JSON) -> relays via Bridge RPC `voice.transcribe` (prefers local Antigravity LS `StreamAudioTranscription` loopback API without touching PC input box, automatically falls back to local `faster-whisper` `base` `int8`, with optional cloud Whisper fallback when configured) -> `{ ok, text, durationMs, engine }`
- `GET  /api/voice/config` -> `{ ok, configured, source: "store"|"env"|"none", enabled, autoPolish, baseUrl, model, apiKeyMasked }` (never returns plaintext API key)
- `POST /api/voice/config` -> `{ baseUrl?, model?, apiKey?, clearApiKey?, enabled?, autoPolish? }` -> saves AES-256-GCM encrypted config and returns masked status
- `POST /api/voice/polish` -> `{ text, context? }` -> `{ ok, configured, polished, text, originalText?, model?, reason?, error? }` (graceful passthrough when API key is not configured)
- `GET  /api/notifications/pending?sinceSeq=<n>` -> `{ ok, latestSeq, activeRemoteTasksCount, events: [...] }`

### DeskDive Control & Direct Voice-to-Computer (Authenticated)
- Bridge capabilities include `"deskdive"` and RPC handlers: `deskdive.status`, `deskdive.observe`, `deskdive.annotate`, `deskdive.act` (requires active `desktop.arm` lease), `deskdive.stop` (lease-free emergency fast-lane).
- Local Bridge also exposes an optional loopback-only OpenAI-compatible STT server at `http://127.0.0.1:18791/v1/audio/transcriptions` (`AGY_LOCAL_STT_PORT`, `0` disables) for local tools such as DeskDive.
- `GET  /api/deskdive/status` -> `{ ok, available, state, sessionId?, observationId?, sceneRevision?, envelope? }`
- `POST /api/deskdive/observe` -> `{ maxSize?: [w, h], monitorId?, roi?, sinceObservationId? }` -> HUD-free capture & envelope
- `POST /api/deskdive/annotate` -> `{ shapes: [...], baseRevision? }` -> click-through HUD overlay annotations (allowed while locked; `shapes: []` clears)
- `POST /api/deskdive/act` -> `{ action?, update?, envelope? }` -> requires active desktop lease bound to caller `jti` (`403 DESKTOP_LOCKED` otherwise)
- `POST /api/deskdive/stop` -> `{ clearAnnotations?: boolean }` -> lease-free emergency stop & canvas clear
- `POST /api/deskdive/voice-command` -> `{ audioBase64?, mimeType?, language?, durationMs?, text?, conversationId?, projectId?, model? }` (16MB JSON cap) -> transcribes via Antigravity LS STT (fallback Whisper), returns transcript `{ ok, text, engine, durationMs, dispatched, conversationId }` and immediately dispatches DeskDive-prefixed command to Antigravity without manual input-box confirmation.

### Android Native JS Bridge (`window.AgyNative`, v1.4.1)
- `startVoiceInput()` / `stopVoiceInput()` / `cancelVoiceInput()` -> pure silent `AudioRecord` (16kHz 16-bit mono WAV, 25fps real RMS metered via `window.__agyVoiceRms(level)`, zero `RecognizerIntent` popup dialog)
- `consumeLastVoiceAudioBase64()` -> atomically retrieves recorded WAV Base64 once `window.__agyVoiceAudioReady("audio/wav", durationMs)` fires
- `notifyTaskCompleted(eventId, conversationId, title, body)` -> displays high-priority Heads-Up system notification with deduplication
- `setAuthState(authenticated, activeRemoteTasks, latestSeq)` -> updates native background monitor state
- `consumePendingConversationId()` -> returns and clears pending conversationId from notification tap
- `requestNotificationPermission()` -> triggers Android 13+ `POST_NOTIFICATIONS` prompt
- Frontend lifecycle hooks: `window.__agyOnAppResume()`, `window.__agyOnAppPause()`, `window.__agyOpenConversation(conversationId)`, `window.__agyVoiceAudioReady(mimeType, durationMs)`

### Desktop Live View & Lease-Locked Control
- `GET  /api/desktop/snapshot` -> single desktop screenshot JPEG (on-demand; default `maxWidth=1600`, `quality=86`; optional `screenId`; Bridge encodes JPEG with `4:4:4` subsampling when `quality >= 75`, cap `2560p / q95`)
- `POST /api/desktop/webrtc` -> optional WebRTC P2P SDP offer/answer & session close (`webrtcAction: "offer" | "close"`) with lease-guarded DataChannel input
- `desktop.subscribe` (WS) / `desktop.stream` (RPC) -> negotiates `videoCodec` (`"vp9_444" | "vp9" | "vp8" | ""`) + `preferVp8`, `fps` (`3 / 30 / 60`), presets `1280p / 1600p / 1920p / 2560p` (default client preset `2560p / q93`), paired with end-to-end `desktop.ack` flow control and `desktop.keyframe` recovery
- `GET  /api/desktop/lock-state` -> `{ ok: true, unlocked: boolean, expiresAt: string | null }`
- `POST /api/desktop/unlock` -> grants 10-minute (`600s`) control lease bound to `session.jti`, sends `desktop.arm` (`{ armed: true, ttlSec: 600 }`) to bridge, audits `desktop.unlock` -> `{ ok: true, unlocked: true, expiresAt, ttlSec: 600 }`
- `POST /api/desktop/lock` -> immediately clears lease, sends `desktop.arm` (`{ armed: false, ttlSec: 0 }`) to bridge, audits `desktop.lock` -> `{ ok: true, unlocked: false }`
- `POST /api/desktop/control` -> send mouse/keyboard/shortcut command (requires active lease for caller `jti`, otherwise returns `403 DESKTOP_LOCKED`; audits `type` length & `hotkey` keys)

---

## 4. Optional Environment Variables (v1.2+)
- **Cloud Relay (`server/`)**: `AGY_VOICE_AI_API_KEY`, `AGY_VOICE_AI_BASE_URL` (default `https://api.openai.com/v1`), `AGY_VOICE_AI_MODEL` (default `gpt-4o-mini`), `AGY_VOICE_AI_ENABLED` (default `true`).
- **Local Bridge (`bridge/`)**: `AGY_THOUGHT_OPENAI_BASE_URL`, `AGY_THOUGHT_OPENAI_API_KEY`, `AGY_THOUGHT_OPENAI_MODEL` (default `gpt-4o-mini`), `AGY_THOUGHT_CACHE_DB`.
