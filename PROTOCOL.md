# AGY Nexus Protocol Contract (v1.1 — Hardened)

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
- `{"type":"event","event":"transcript.delta","data":{"conversationId":"...","steps":[...],"runState":"...","subagents":[...],"artifacts":[...],"tokens":{...}}}`
- `{"type":"event","event":"fleet.updated","data":{"fleet":{...}}}`
- `{"type":"event","event":"desktop.frame","data":{"jpegBase64":"...","width":1280,"height":720,"screenWidth":1920,"screenHeight":1080,"ts":...}}`
- `{"type":"event","event":"bridge.status","data":{"online":true,"lsConnected":true,"hostname":"...","activeWatchers":1,"desktopArmed":false,"desktopArmedUntil":null}}`
- `{"type":"event","event":"quota.updated","data":{"quotas":[...],"models":[...],"ts":...}}`

### B. Client Live Stream: `wss://agy.example.com/ws/client`
Authenticated via signed `HttpOnly; Secure; SameSite=Strict` session cookie `agy_session` (`jti`-tracked, 24h TTL) and strict `Origin` header validation (max payload 64KB, max 10 concurrent clients; expired or revoked sessions are closed with code `4003`).

Client -> Server messages:
- `{"type":"watch.conversation","conversationId":"<id>"}` / `{"type":"unwatch.conversation"}`
- `{"type":"desktop.subscribe","enabled":true,"fps":1.5,"quality":55,"maxWidth":960}`
- `{"type":"desktop.input","action":"move|click|dblclick|rclick|scroll|type|key|hotkey","x":0.5,"y":0.5,"dx":0,"dy":0,"text":"","key":"","keys":[]}` (requires active desktop control lease bound to this session's `jti`; rate-limited to 40 events/sec)
- `{"type":"ping","ts":...}`

Server -> Client messages:
- `{"type":"hello","bridge":{"online":true,"hostname":"...","lsConnected":true,"capabilities":[...]},"desktopLock":{"unlocked":false,"expiresAt":null}}`
- `{"type":"event","event":"desktop.locked","data":{"reason":"...","code":"DESKTOP_LOCKED","error":"..."}}`
- All bridged `event` messages above (`conversations.updated`, `transcript.delta`, `fleet.updated`, `desktop.frame`, `bridge.status`, `quota.updated`).

---

## 2. Bridge RPC Methods

1. `system.status` -> `{ online, hostname, lsConnected, lsAddress, runningCount, totalConversations, projectCount, uptimeSec, desktopSupported, desktopArmed }`
2. `system.quota` -> `{ quotas: [{ group, label, remainingPercent, resetAt }], models: [{ id, label, tier }], cachedAt }`
3. `projects.list` -> `{ projects: [{ id, name, folderPath, folderUri, isGit }] }`
4. `conversations.list` -> params: `{ projectId?, includeArchived?, pageSize?, search?, runningOnly? }`
   -> `{ conversations: [{ id, projectId, projectName, title, summary, runState, updateTime, createTime, pinned, starred, archived, tags, parentConversationId, rootConversationId, childCount, fleetId, role }] }`
5. `conversations.get` -> params: `{ conversationId, sinceStepIndex?, includeFull? }`
   -> `{ conversation, steps: [{ stepIndex, type, source, status, createdAt, model, content, thinking, thinkingZh, toolCalls, exitCode, media, tokens }], subagents: [{ id, title, runState, stepCount, role, updateTime }], artifacts: [{ name, path, size, kind, updatedAt }], workspacePath }`
6. `conversations.create` -> params: `{ projectId, title?, model?, tags?, prompt, mode?: "normal"|"swarm"|"teamwork" }`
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
16. `desktop.snapshot` -> params: `{ maxWidth?, quality? }`
    -> `{ jpegBase64, width, height, screenWidth, screenHeight, ts }`
17. `desktop.arm` -> params: `{ armed: boolean, ttlSec?: number }` (capped `<= 900s`; defaults to locked at startup and disarms immediately on relay disconnect)
    -> `{ ok: true, armed: boolean, ttlSec: number }`
18. `desktop.control` -> params: `{ action, x?, y?, dx?, dy?, text?, key?, keys? }` (requires active bridge `desktop.arm` lease; blocks dangerous OS-escape hotkeys with `FORBIDDEN_HOTKEY`)
    -> `{ ok: true }`
19. `watch.set` -> params: `{ conversationId: string | null, conversationIds?: string[] }` -> `{ ok: true }`
20. `desktop.stream` -> params: `{ enabled: boolean, fps?: number, quality?: number, maxWidth?: number }` -> `{ ok: true }`

---

## 3. Cloud REST API (Authenticated via `agy_session` cookie; CSRF & JSON Content-Type enforced)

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
- `GET  /api/app/info` -> `{ ok, androidApkAvailable, filename: "AGY-v1.0.0.apk", sizeBytes }`
- `GET  /api/app/android-apk` -> authenticated download of `AGY-v1.0.0.apk` (`Content-Type: application/vnd.android.package-archive`, `Cache-Control: no-store`)

### Conversations, Fleets & Files
- `GET  /api/status` -> bridge status + quota summary
- `GET  /api/quota` -> models + usage quotas
- `GET  /api/projects` -> Antigravity projects
- `GET  /api/conversations` -> list conversations (query filters)
- `POST /api/conversations` -> create conversation (optional swarm/teamwork mode)
- `GET  /api/conversations/:id` -> conversation detail + timeline + subagents + artifacts
- `POST /api/conversations/:id/messages` -> send follow-up message (`--as-user`)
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
- `POST /api/files/upload` -> upload file/image from phone to project workspace (32MB body cap; all other JSON endpoints capped at 256KB)

### Desktop Live View & Lease-Locked Control
- `GET  /api/desktop/snapshot` -> single desktop screenshot JPEG (on-demand)
- `GET  /api/desktop/lock-state` -> `{ ok: true, unlocked: boolean, expiresAt: string | null }`
- `POST /api/desktop/unlock` -> grants 10-minute (`600s`) control lease bound to `session.jti`, sends `desktop.arm` (`{ armed: true, ttlSec: 600 }`) to bridge, audits `desktop.unlock` -> `{ ok: true, unlocked: true, expiresAt, ttlSec: 600 }`
- `POST /api/desktop/lock` -> immediately clears lease, sends `desktop.arm` (`{ armed: false, ttlSec: 0 }`) to bridge, audits `desktop.lock` -> `{ ok: true, unlocked: false }`
- `POST /api/desktop/control` -> send mouse/keyboard/shortcut command (requires active lease for caller `jti`, otherwise returns `403 DESKTOP_LOCKED`; audits `type` length & `hotkey` keys)
