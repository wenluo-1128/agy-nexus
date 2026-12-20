"""RPC dispatcher and persistent outbound WebSocket runner for AGY Nexus Bridge."""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import sys
import time
import urllib.parse
from dataclasses import dataclass
from typing import Any, Callable

import websockets

from agy_bridge.antigravity_api import (
    AgentApiClient,
    AntigravityError,
    ConversationServiceClient,
    ProjectRegistry,
    append_attachments_to_prompt,
    decode_file_uri,
    format_prompt_for_mode,
    normalize_conversation,
)
from agy_bridge.config import BridgeConfig
from agy_bridge.conversation_stopper import ConversationStopper
from agy_bridge.deskdive_service import DeskDiveService
from agy_bridge.desktop_control import DesktopController
from agy_bridge.webrtc_p2p import DesktopWebRtcManager
from agy_bridge.fleet_orchestrator import FleetOrchestrator
from agy_bridge.quota import QuotaService
from agy_bridge.thought_translator import AsyncThoughtTranslator, is_mostly_chinese
from agy_bridge.transcript_reader import TranscriptReader
from agy_bridge.voice_stt import VoiceSttService
from agy_bridge.workspace_files import WorkspaceFilesService


LOGGER = logging.getLogger("agy_bridge.runner")

BRIDGE_CAPABILITIES: list[str] = [
    "conversations",
    "agentapi",
    "fleet",
    "desktop_view",
    "desktop_control",
    "files",
    "quota",
    "voice",
    "deskdive",
]

BACKOFF_SCHEDULE_SEC: tuple[float, ...] = (1.0, 2.0, 5.0, 10.0)
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
DEFAULT_MAX_CONCURRENT_RPC = 16


def validate_relay_ws_url(url: str) -> str:
    """Enforce wss:// for all non-loopback relay targets; permit ws:// strictly for loopback tests."""
    raw = str(url or "").strip()
    parsed = urllib.parse.urlsplit(raw)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if scheme == "wss" and host:
        return raw
    if scheme == "ws" and host in _LOOPBACK_HOSTS:
        return raw
    raise ValueError(
        f"Refusing insecure relay URL '{sanitize_url_for_log(raw)}': wss:// is required for non-loopback hosts"
    )


def sanitize_url_for_log(url: str) -> str:
    """Strip userinfo, query string, and fragment from URL before writing to logs."""
    raw = str(url or "").strip()
    try:
        parsed = urllib.parse.urlsplit(raw)
        host = parsed.hostname or ""
        if ":" in host and not host.startswith("["):
            host = f"[{host}]"
        netloc = f"{host}:{parsed.port}" if parsed.port else host
        return urllib.parse.urlunsplit((parsed.scheme, netloc, parsed.path, "", ""))
    except ValueError:
        return "<invalid-url>"


@dataclass
class DesktopStreamState:
    enabled: bool = False
    fps: float = 1.5
    quality: int = 84
    max_width: int = 1600
    screen_id: str = "0"
    prefer_vp8: bool = False
    video_codec: str = ""


class BridgeDispatcher:
    """Dispatches PROTOCOL.md RPC calls to local Antigravity services."""

    def __init__(
        self,
        *,
        conv_client: ConversationServiceClient,
        agent_api: AgentApiClient,
        project_registry: ProjectRegistry,
        transcript_reader: TranscriptReader,
        fleet_orchestrator: FleetOrchestrator,
        files_service: WorkspaceFilesService,
        desktop_controller: DesktopController,
        quota_service: QuotaService,
        hostname: str,
        thought_translator: AsyncThoughtTranslator | None = None,
        conversation_stopper: ConversationStopper | None = None,
        voice_stt: VoiceSttService | None = None,
        deskdive_service: DeskDiveService | None = None,
        now_monotonic: Callable[[], float] | None = None,
    ) -> None:
        self.conv_client = conv_client
        self.agent_api = agent_api
        self.project_registry = project_registry
        self.transcript_reader = transcript_reader
        self.fleet_orchestrator = fleet_orchestrator
        self.files_service = files_service
        self.desktop_controller = desktop_controller
        self.quota_service = quota_service
        self.hostname = hostname
        self.thought_translator = thought_translator
        self.voice_stt = voice_stt
        self.deskdive_service = deskdive_service
        self._now_monotonic = now_monotonic or time.monotonic
        self._started_at = self._now_monotonic()

        self.watched_conversation_ids: list[str] = []
        self.watch_wake_event = asyncio.Event()
        self.desktop_stream_state = DesktopStreamState()
        self.desktop_wake_event = asyncio.Event()
        self.desktop_burst_until: float = 0.0
        self.desktop_force_keyframe: bool = True
        self.desktop_last_sent_seq: int = 0
        self.desktop_last_acked_seq: int = 0
        self.desktop_ack_event = asyncio.Event()
        self.webrtc_manager = DesktopWebRtcManager(desktop_controller=desktop_controller)

        if conversation_stopper is not None:
            self.conversation_stopper = conversation_stopper
            if getattr(self.conversation_stopper, "_on_activity", None) is None:
                self.conversation_stopper._on_activity = self.watch_wake_event.set
        else:
            self.conversation_stopper = ConversationStopper(
                conv_client=conv_client,
                agent_api=agent_api,
                on_activity=self.watch_wake_event.set,
            )

        self._handlers: dict[str, Callable[[dict[str, Any]], Any]] = {
            "system.status": self._rpc_system_status,
            "system.quota": self._rpc_system_quota,
            "projects.list": self._rpc_projects_list,
            "conversations.list": self._rpc_conversations_list,
            "conversations.get": self._rpc_conversations_get,
            "conversations.create": self._rpc_conversations_create,
            "conversations.send": self._rpc_conversations_send,
            "conversations.update": self._rpc_conversations_update,
            "conversations.delete": self._rpc_conversations_delete,
            "conversations.stop": self._rpc_conversations_stop,
            "thoughts.translate": self._rpc_thoughts_translate,
            "fleet.launch": self._rpc_fleet_launch,
            "fleet.broadcast": self._rpc_fleet_broadcast,
            "fleet.synthesize": self._rpc_fleet_synthesize,
            "files.list": self._rpc_files_list,
            "files.read": self._rpc_files_read,
            "files.upload": self._rpc_files_upload,
            "desktop.snapshot": self._rpc_desktop_snapshot,
            "desktop.control": self._rpc_desktop_control,
            "desktop.arm": self._rpc_desktop_arm,
            "watch.set": self._rpc_watch_set,
            "desktop.stream": self._rpc_desktop_stream,
            "voice.transcribe": self._rpc_voice_transcribe,
            "deskdive.status": self._rpc_deskdive_status,
            "deskdive.observe": self._rpc_deskdive_observe,
            "deskdive.annotate": self._rpc_deskdive_annotate,
            "deskdive.act": self._rpc_deskdive_act,
            "deskdive.stop": self._rpc_deskdive_stop,
        }

    def trigger_desktop_burst(self, duration_sec: float = 0.6) -> None:
        """Temporarily boost frame stream rate and wake sleep loop right after remote input."""
        until = self._now_monotonic() + max(0.05, float(duration_sec or 0.6))
        if until > self.desktop_burst_until:
            self.desktop_burst_until = until
        self.desktop_wake_event.set()
        self.webrtc_manager.wake_tracks(duration_sec)

    def on_desktop_ack(self, seq: Any) -> None:
        """Advance end-to-end client ACK watermark to prevent cloud proxy bufferbloat."""
        try:
            ack_num = int(seq)
        except (TypeError, ValueError):
            return
        if ack_num > self.desktop_last_acked_seq:
            self.desktop_last_acked_seq = ack_num
        self.desktop_ack_event.set()

    def request_desktop_keyframe(self) -> None:
        self.desktop_force_keyframe = True
        self.desktop_last_acked_seq = self.desktop_last_sent_seq
        self.desktop_ack_event.set()
        self.desktop_wake_event.set()

    def reset_live_streams(self) -> None:
        self.watched_conversation_ids = []
        self.desktop_stream_state.enabled = False
        self.desktop_force_keyframe = True
        self.desktop_last_acked_seq = self.desktop_last_sent_seq
        self.desktop_ack_event.set()
        self.desktop_wake_event.clear()
        self.webrtc_manager.schedule_close_all()
        if hasattr(self.desktop_controller, "reset_stream_reference"):
            self.desktop_controller.reset_stream_reference()
        if hasattr(self.desktop_controller, "disarm"):
            self.desktop_controller.disarm()
        if self.deskdive_service is not None:
            try:
                loop = asyncio.get_running_loop()
                loop.create_task(self.deskdive_service.emergency_cleanup())
            except RuntimeError:
                pass

    async def handle_rpc(
        self,
        req_id: str,
        method: str,
        params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        handler = self._handlers.get(method)
        if handler is None:
            return {
                "type": "rpc.res",
                "id": req_id,
                "ok": False,
                "error": {"code": "METHOD_NOT_FOUND", "message": f"Unknown RPC method: {method}"},
            }
        safe_params = params if isinstance(params, dict) else {}
        try:
            result = await handler(safe_params)
            return {"type": "rpc.res", "id": req_id, "ok": True, "result": result}
        except AntigravityError as exc:
            return {
                "type": "rpc.res",
                "id": req_id,
                "ok": False,
                "error": {"code": exc.code, "message": exc.message},
            }
        except Exception as exc:
            LOGGER.exception("Unhandled error in RPC %s", method)
            return {
                "type": "rpc.res",
                "id": req_id,
                "ok": False,
                "error": {"code": "INTERNAL_ERROR", "message": str(exc)},
            }

    async def _get_normalized_conversations(
        self,
        *,
        page_size: int = 50,
        include_archived: bool = False,
        project_id: str = "",
        search: str = "",
        running_only: bool = False,
    ) -> list[dict[str, Any]]:
        project_map = self.project_registry.get_project_map()
        child_counts = await asyncio.to_thread(self.transcript_reader.get_child_counts)
        raw_res = await self.conv_client.list_conversations(
            page_size=page_size,
            include_archived=include_archived,
            project_id=project_id,
        )
        raw_list = raw_res.get("conversations") if isinstance(raw_res, dict) else []
        items = [
            normalize_conversation(c, project_map=project_map, child_counts=child_counts)
            for c in (raw_list or [])
            if isinstance(c, dict)
        ]

        if running_only:
            items = [c for c in items if c["runState"] == "RUN_STATE_RUNNING"]

        q = (search or "").strip().lower()
        if q:
            filtered = []
            for c in items:
                haystack = " ".join(
                    [c["id"], c["title"], c["summary"], c["projectName"], c["role"], " ".join(c["tags"])]
                ).lower()
                if q in haystack:
                    filtered.append(c)
            items = filtered

        return items

    async def get_subagents_merged(self, conversation_id: str) -> list[dict[str, Any]]:
        """Merge live LS children and SQLite nested subagents without duplicates."""
        merged: dict[str, dict[str, Any]] = {}

        # Read-only SQLite tree (supports direct + nested grandchildren + step counts)
        db_subs = await asyncio.to_thread(self.transcript_reader.get_subagents_from_db, conversation_id)
        for sub in db_subs:
            merged[sub["id"]] = dict(sub)

        # Live LS direct children overlay fresh runState/title/updateTime
        try:
            ls_res = await self.conv_client.list_conversations(
                page_size=100,
                include_archived=True,
                parent_conversation_id=conversation_id,
            )
            for raw in ls_res.get("conversations") or []:
                if not isinstance(raw, dict) or not raw.get("id"):
                    continue
                norm = normalize_conversation(raw)
                cid = norm["id"]
                existing = merged.get(cid)
                if existing:
                    existing["title"] = norm["title"] or existing["title"]
                    existing["runState"] = norm["runState"]
                    existing["updateTime"] = norm["updateTime"] or existing["updateTime"]
                    if norm["role"] and not existing["role"]:
                        existing["role"] = norm["role"]
                else:
                    merged[cid] = {
                        "id": cid,
                        "title": norm["title"] or cid,
                        "runState": norm["runState"],
                        "stepCount": 0,
                        "role": norm["role"],
                        "updateTime": norm["updateTime"],
                        "parentConversationId": norm["parentConversationId"] or conversation_id,
                    }
        except Exception:
            pass

        result = list(merged.values())
        result.sort(key=lambda s: s.get("updateTime") or "", reverse=True)
        return result

    async def _rpc_system_status(self, _params: dict[str, Any]) -> dict[str, Any]:
        projects = self.project_registry.list_projects()
        ls_connected = False
        running_count = 0
        total_conversations = 0
        try:
            convs = await self._get_normalized_conversations(page_size=100, include_archived=False)
            ls_connected = True
            total_conversations = len(convs)
            running_count = sum(1 for c in convs if c["runState"] == "RUN_STATE_RUNNING")
        except Exception:
            ls_connected = await self.conv_client.check_health()

        return {
            "online": True,
            "hostname": self.hostname,
            "lsConnected": ls_connected,
            "lsAddress": self.conv_client.ls_address,
            "runningCount": running_count,
            "totalConversations": total_conversations,
            "projectCount": len(projects),
            "uptimeSec": int(max(0.0, self._now_monotonic() - self._started_at)),
            "desktopSupported": bool(self.desktop_controller.supported),
            "desktopArmed": bool(getattr(self.desktop_controller, "is_armed", False)),
        }

    async def _rpc_system_quota(self, params: dict[str, Any]) -> dict[str, Any]:
        return await self.quota_service.get_quota(force=bool(params.get("force", False)))

    async def _rpc_projects_list(self, _params: dict[str, Any]) -> dict[str, Any]:
        return {"projects": self.project_registry.list_projects()}

    async def _rpc_conversations_list(self, params: dict[str, Any]) -> dict[str, Any]:
        convs = await self._get_normalized_conversations(
            page_size=int(params.get("pageSize") or 50),
            include_archived=bool(params.get("includeArchived", False)),
            project_id=str(params.get("projectId") or ""),
            search=str(params.get("search") or ""),
            running_only=bool(params.get("runningOnly", False)),
        )
        return {"conversations": convs}

    def enrich_steps_with_thoughts(self, cid: str, steps: list[dict[str, Any]]) -> None:
        """Lazy thought enrichment: fill cached/Chinese thoughts without eager background translation."""
        _ = cid
        for step in steps:
            thinking = str(step.get("thinking") or "")
            thinking_zh = step.get("thinkingZh")
            if not thinking.strip():
                step["thinkingTranslating"] = False
                continue
            if thinking_zh:
                step["thinkingTranslating"] = False
                continue
            if is_mostly_chinese(thinking):
                step["thinkingZh"] = thinking
                step["thinkingTranslating"] = False
                continue
            if self.thought_translator is not None:
                cached = self.thought_translator.lookup_cached(thinking)
                if cached:
                    step["thinkingZh"] = cached
                    step["thinkingTranslating"] = False
                else:
                    step["thinkingTranslating"] = False
            else:
                step["thinkingTranslating"] = False

    async def _rpc_conversations_get(self, params: dict[str, Any]) -> dict[str, Any]:
        cid = str(params.get("conversationId") or "").strip()
        if not cid:
            raise AntigravityError("INVALID_ARGUMENT", "conversationId is required", status=400)

        since_raw = params.get("sinceStepIndex")
        since_step_index = (
            int(since_raw)
            if since_raw is not None and not isinstance(since_raw, bool)
            else None
        )
        limit_raw = params.get("limit")
        limit = (
            int(limit_raw)
            if limit_raw is not None and not isinstance(limit_raw, bool)
            else None
        )
        before_raw = params.get("beforeStepIndex")
        before_step_index = (
            int(before_raw)
            if before_raw is not None and not isinstance(before_raw, bool)
            else None
        )

        project_map = self.project_registry.get_project_map()
        child_counts = await asyncio.to_thread(self.transcript_reader.get_child_counts)
        raw_conv = await self.conv_client.get_conversation(cid)
        conv = normalize_conversation(raw_conv, project_map=project_map, child_counts=child_counts)

        transcript = await asyncio.to_thread(
            self.transcript_reader.read_transcript,
            cid,
            since_step_index=since_step_index,
            limit=limit,
            before_step_index=before_step_index,
        )
        self.enrich_steps_with_thoughts(cid, transcript["steps"])
        artifacts = await asyncio.to_thread(self.transcript_reader.list_artifacts, cid)
        subagents = await self.get_subagents_merged(cid)

        workspace_path = ""
        if conv["projectId"]:
            proj = self.project_registry.get_project(conv["projectId"])
            if proj:
                workspace_path = proj.get("folderPath") or ""
        if not workspace_path and hasattr(self.agent_api, "get_conversation_metadata"):
            try:
                meta = await self.agent_api.get_conversation_metadata(cid)
                uris = meta.get("workspaceUris") or meta.get("workspace_uris") or []
                if isinstance(uris, list) and uris:
                    workspace_path = decode_file_uri(str(uris[0]))
            except Exception:
                pass

        return {
            "conversation": conv,
            "steps": transcript["steps"],
            "subagents": subagents,
            "artifacts": artifacts,
            "workspacePath": workspace_path,
            "tokens": transcript["tokens"],
            "totalSteps": transcript["totalSteps"],
            "hasMore": transcript["hasMore"],
            "oldestStepIndex": transcript["oldestStepIndex"],
        }

    async def _rpc_conversations_create(self, params: dict[str, Any]) -> dict[str, Any]:
        project_id = str(params.get("projectId") or "").strip()
        title = str(params.get("title") or "").strip()
        model = str(params.get("model") or "").strip()
        mode = str(params.get("mode") or "normal").strip()
        tags = params.get("tags") if isinstance(params.get("tags"), list) else None
        raw_prompt = str(params.get("prompt") or "")
        attachments = params.get("attachments") if isinstance(params.get("attachments"), list) else None
        formatted = format_prompt_for_mode(raw_prompt, mode)
        formatted = append_attachments_to_prompt(formatted, attachments)
        prompt_items = [{"text": formatted}] if formatted else None

        raw_conv = await self.conv_client.create_conversation(
            project_id=project_id,
            title=title,
            model=model,
            tags=[str(t) for t in tags] if tags else None,
            prompt=prompt_items,
        )
        conv = normalize_conversation(raw_conv, project_map=self.project_registry.get_project_map())
        return {"conversation": conv}

    async def _rpc_conversations_send(self, params: dict[str, Any]) -> dict[str, Any]:
        cid = str(params.get("conversationId") or "").strip()
        prompt = str(params.get("prompt") or "")
        model = str(params.get("model") or "").strip()
        attachments = params.get("attachments") if isinstance(params.get("attachments"), list) else None
        return await self.agent_api.send_message(cid, prompt, model=model, attachments=attachments)

    async def _rpc_conversations_update(self, params: dict[str, Any]) -> dict[str, Any]:
        cid = str(params.get("conversationId") or "").strip()
        annotations = params.get("annotations") if isinstance(params.get("annotations"), dict) else {}
        raw_conv = await self.conv_client.update_conversation(cid, annotations)
        conv = normalize_conversation(raw_conv, project_map=self.project_registry.get_project_map())
        return {"conversation": conv}

    async def _rpc_conversations_delete(self, params: dict[str, Any]) -> dict[str, Any]:
        cid = str(params.get("conversationId") or "").strip()
        return await self.conv_client.delete_conversation(cid)

    async def _rpc_conversations_stop(self, params: dict[str, Any]) -> dict[str, Any]:
        cid = str(params.get("conversationId") or "").strip()
        if not cid:
            raise AntigravityError("INVALID_ARGUMENT", "conversationId is required", status=400)
        return await self.conversation_stopper.stop(cid)

    async def _rpc_thoughts_translate(self, params: dict[str, Any]) -> dict[str, Any]:
        cid = str(params.get("conversationId") or "").strip()
        if not cid:
            raise AntigravityError("INVALID_ARGUMENT", "conversationId is required", status=400)
        if self.thought_translator is None:
            return {"ok": True, "queued": 0}

        force = bool(params.get("force", False))
        raw_indices = params.get("stepIndexes")
        target_indices: set[int] | None = None
        if isinstance(raw_indices, list):
            target_indices = {
                int(x) for x in raw_indices if isinstance(x, int) and not isinstance(x, bool)
            }

        transcript = await asyncio.to_thread(self.transcript_reader.read_transcript, cid)
        queued = 0
        cached_translations: list[dict[str, Any]] = []
        for step in transcript["steps"]:
            idx = step.get("stepIndex")
            if not isinstance(idx, int) or isinstance(idx, bool):
                continue
            if target_indices is not None and idx not in target_indices:
                continue
            thinking = str(step.get("thinking") or "")
            if not thinking.strip():
                continue
            if is_mostly_chinese(thinking):
                cached_translations.append({"stepIndex": idx, "thinkingZh": thinking})
                continue
            if not force:
                existing_zh = step.get("thinkingZh") or self.thought_translator.lookup_cached(thinking)
                if existing_zh:
                    cached_translations.append({"stepIndex": idx, "thinkingZh": str(existing_zh)})
                    continue
            # Explicit on-demand expand/retry always bypasses stale background failure cooldowns
            if self.thought_translator.enqueue(cid, idx, thinking, force=True):
                queued += 1
        return {"ok": True, "queued": queued, "translations": cached_translations}

    async def _rpc_fleet_launch(self, params: dict[str, Any]) -> dict[str, Any]:
        return await self.fleet_orchestrator.launch(params)

    async def _rpc_fleet_broadcast(self, params: dict[str, Any]) -> dict[str, Any]:
        return await self.fleet_orchestrator.broadcast(params)

    async def _rpc_fleet_synthesize(self, params: dict[str, Any]) -> dict[str, Any]:
        return await self.fleet_orchestrator.synthesize(params)

    async def _rpc_files_list(self, params: dict[str, Any]) -> dict[str, Any]:
        return await asyncio.to_thread(
            self.files_service.list_files,
            scope=str(params.get("scope") or "workspace"),
            project_id=str(params.get("projectId") or ""),
            conversation_id=str(params.get("conversationId") or ""),
            rel_path=str(params.get("relPath") or ""),
        )

    async def _rpc_files_read(self, params: dict[str, Any]) -> dict[str, Any]:
        return await asyncio.to_thread(
            self.files_service.read_file,
            scope=str(params.get("scope") or "workspace"),
            project_id=str(params.get("projectId") or ""),
            conversation_id=str(params.get("conversationId") or ""),
            rel_path=str(params.get("relPath") or ""),
            raw=bool(params.get("raw", False)),
        )

    async def _rpc_files_upload(self, params: dict[str, Any]) -> dict[str, Any]:
        return await asyncio.to_thread(
            self.files_service.upload_file,
            project_id=str(params.get("projectId") or ""),
            filename=str(params.get("filename") or ""),
            content_base64=str(params.get("contentBase64") or ""),
        )

    async def _rpc_desktop_snapshot(self, params: dict[str, Any]) -> dict[str, Any]:
        screen_id = str(params.get("screenId") or "").strip() or None
        snap_fn = self.desktop_controller.snapshot
        kwargs: dict[str, Any] = {
            "max_width": int(params.get("maxWidth") or 1280),
            "quality": int(params.get("quality") or 65),
        }
        if screen_id and "screen_id" in inspect.signature(snap_fn).parameters:
            kwargs["screen_id"] = screen_id
        return await asyncio.to_thread(snap_fn, **kwargs)

    async def _rpc_desktop_control(self, params: dict[str, Any]) -> dict[str, Any]:
        action = str(params.get("action") or "").strip().lower()
        if action != "type":
            res = self.desktop_controller.control(params)
        else:
            res = await asyncio.to_thread(self.desktop_controller.control, params)
        self.trigger_desktop_burst(0.6)
        return res

    async def _rpc_desktop_arm(self, params: dict[str, Any]) -> dict[str, Any]:
        armed = bool(params.get("armed", False))
        raw_ttl = params.get("ttlSec", 600 if armed else 0)
        try:
            ttl_sec = int(raw_ttl)
        except (TypeError, ValueError):
            ttl_sec = 0
        if hasattr(self.desktop_controller, "arm"):
            return self.desktop_controller.arm(armed=armed, ttl_sec=ttl_sec)
        return {"ok": True, "armed": False, "ttlSec": 0}

    async def _rpc_watch_set(self, params: dict[str, Any]) -> dict[str, Any]:
        cids_param = params.get("conversationIds")
        watched: list[str] = []
        if isinstance(cids_param, list):
            for item in cids_param:
                s = str(item or "").strip()
                if s and s not in watched:
                    watched.append(s)
        else:
            single = params.get("conversationId")
            if isinstance(single, str) and single.strip():
                watched.append(single.strip())

        self.watched_conversation_ids = watched
        if watched:
            self.watch_wake_event.set()
        else:
            self.watch_wake_event.clear()
        return {"ok": True}

    async def _rpc_desktop_stream(self, params: dict[str, Any]) -> dict[str, Any]:
        webrtc_action = str(params.get("webrtcAction") or "").strip().lower()
        if webrtc_action == "offer":
            fps_req = max(1.0, min(60.0, float(params.get("fps") or 30.0)))
            mw_req = max(480, min(2560, int(params.get("maxWidth") or 1920)))
            sid_req = str(params.get("screenId") or "0").strip() or "0"
            if hasattr(self.desktop_controller, "set_screen"):
                sid_req = self.desktop_controller.set_screen(sid_req)
            return await self.webrtc_manager.accept_offer(
                sdp=str(params.get("sdp") or ""),
                sdp_type=str(params.get("type") or "offer"),
                fps=fps_req,
                max_width=mw_req,
                screen_id=sid_req,
            )
        if webrtc_action == "close":
            await self.webrtc_manager.close_all()
            return {"ok": True}

        enabled = bool(params.get("enabled", False))
        fps = max(0.5, min(60.0, float(params.get("fps") or 1.5)))
        quality = max(20, min(95, int(params.get("quality") or 84)))
        max_width = max(480, min(2560, int(params.get("maxWidth") or 1600)))
        screen_id = str(params.get("screenId") or "0").strip() or "0"
        prefer_vp8 = bool(params.get("preferVp8", False))
        raw_vc = str(params.get("videoCodec") or "").strip().lower()
        video_codec = raw_vc if raw_vc in {"vp9_444", "vp9", "vp8"} else ("vp8" if prefer_vp8 else "")
        if hasattr(self.desktop_controller, "set_screen"):
            screen_id = self.desktop_controller.set_screen(screen_id)

        self.webrtc_manager.update_stream_params(fps=fps, max_width=max_width, screen_id=screen_id)

        prev = self.desktop_stream_state
        need_kf = (
            bool(params.get("forceKeyframe"))
            or (enabled and not prev.enabled)
            or prev.screen_id != screen_id
            or prev.max_width != max_width
            or prev.quality != quality
            or prev.prefer_vp8 != prefer_vp8
            or prev.video_codec != video_codec
        )
        self.desktop_stream_state = DesktopStreamState(
            enabled=enabled,
            fps=fps,
            quality=quality,
            max_width=max_width,
            screen_id=screen_id,
            prefer_vp8=prefer_vp8,
            video_codec=video_codec,
        )
        if enabled:
            if need_kf:
                self.request_desktop_keyframe()
            else:
                self.desktop_wake_event.set()
        else:
            self.desktop_force_keyframe = True
            self.desktop_wake_event.clear()
        return {"ok": True}

    async def _rpc_voice_transcribe(self, params: dict[str, Any]) -> dict[str, Any]:
        if self.voice_stt is None:
            raise AntigravityError("VOICE_STT_UNAVAILABLE", "Local voice STT service is unavailable", status=503)
        return await self.voice_stt.transcribe_base64(
            str(params.get("audioBase64") or ""),
            mime_type=str(params.get("mimeType") or "audio/wav"),
            language=str(params.get("language") or "zh"),
            duration_ms=int(params.get("durationMs") or 0),
        )

    async def _rpc_deskdive_status(self, _params: dict[str, Any]) -> dict[str, Any]:
        if self.deskdive_service is None:
            return {"available": False, "state": "unavailable", "error": "DeskDive service not configured"}
        return await self.deskdive_service.status()

    async def _rpc_deskdive_observe(self, params: dict[str, Any]) -> dict[str, Any]:
        if self.deskdive_service is None:
            raise AntigravityError("DESKDIVE_UNAVAILABLE", "DeskDive service not configured", status=503)
        since_raw = params.get("sinceObservationId")
        since_obs = (
            int(since_raw)
            if since_raw is not None and not isinstance(since_raw, bool)
            else None
        )
        return await self.deskdive_service.observe(
            max_size=params.get("maxSize"),
            monitor_id=str(params.get("monitorId")).strip() if params.get("monitorId") else None,
            roi=params.get("roi") if isinstance(params.get("roi"), dict) else None,
            since_observation_id=since_obs,
        )

    async def _rpc_deskdive_annotate(self, params: dict[str, Any]) -> dict[str, Any]:
        if self.deskdive_service is None:
            raise AntigravityError("DESKDIVE_UNAVAILABLE", "DeskDive service not configured", status=503)
        base_raw = params.get("baseRevision")
        base_rev = (
            int(base_raw)
            if base_raw is not None and not isinstance(base_raw, bool)
            else None
        )
        return await self.deskdive_service.annotate(
            shapes=params.get("shapes"),  # type: ignore[arg-type]
            base_revision=base_rev,
        )

    async def _rpc_deskdive_act(self, params: dict[str, Any]) -> dict[str, Any]:
        if not self.desktop_controller.is_armed:
            raise AntigravityError("DESKTOP_LOCKED", "Desktop control is locked; unlock lease first", status=403)
        if self.deskdive_service is None:
            raise AntigravityError("DESKDIVE_UNAVAILABLE", "DeskDive service not configured", status=503)
        res = await self.deskdive_service.act(
            action=params.get("action") if isinstance(params.get("action"), dict) else None,
            update=params.get("update") if isinstance(params.get("update"), dict) else None,
            envelope=params.get("envelope") if isinstance(params.get("envelope"), dict) else None,
        )
        self.trigger_desktop_burst(0.8)
        return res

    async def _rpc_deskdive_stop(self, params: dict[str, Any]) -> dict[str, Any]:
        if self.deskdive_service is None:
            return {"ok": True, "available": False, "state": "unavailable"}
        return await self.deskdive_service.stop(
            clear_annotations=bool(params.get("clearAnnotations", True)),
        )


class BridgeRunner:
    """Persistent outbound WSS tunnel manager with exponential backoff and push loops."""

    def __init__(
        self,
        config: BridgeConfig,
        dispatcher: BridgeDispatcher,
        *,
        heartbeat_sec: float = 20.0,
        conversations_poll_sec: float = 2.5,
        transcript_poll_sec: float = 0.8,
        max_concurrent_rpc: int = DEFAULT_MAX_CONCURRENT_RPC,
    ) -> None:
        self.config = config
        self.dispatcher = dispatcher
        self.heartbeat_sec = heartbeat_sec
        self.conversations_poll_sec = conversations_poll_sec
        self.transcript_poll_sec = transcript_poll_sec
        self._stop_event = asyncio.Event()
        self._send_lock = asyncio.Lock()
        self._rpc_sem = asyncio.Semaphore(max(1, int(max_concurrent_rpc)))
        self._active_ws: Any | None = None

        translator = self.dispatcher.thought_translator
        if translator is not None:
            prev_cb = translator.on_translated

            async def _chained_on_translated(
                cid: str,
                step_index: int,
                thinking_zh: str | None,
                error_flag: bool,
            ) -> None:
                if prev_cb is not None:
                    res = prev_cb(cid, step_index, thinking_zh, error_flag)
                    if inspect.isawaitable(res):
                        await res
                await self._push_thought_translation(cid, step_index, thinking_zh, error_flag)

            translator.on_translated = _chained_on_translated

    async def _push_thought_translation(
        self,
        cid: str,
        step_index: int,
        thinking_zh: str | None,
        error_flag: bool,
    ) -> None:
        ws = self._active_ws
        if ws is None:
            return
        try:
            await self._send_event(
                ws,
                "transcript.delta",
                {
                    "conversationId": cid,
                    "steps": [
                        {
                            "stepIndex": step_index,
                            "thinkingZh": thinking_zh,
                            "thinkingTranslating": False,
                            "thinkingTranslateError": bool(error_flag),
                        }
                    ],
                },
            )
        except Exception:
            pass

    def stop(self) -> None:
        self._stop_event.set()
        self.dispatcher.webrtc_manager.schedule_close_all()
        if self.dispatcher.thought_translator is not None:
            self.dispatcher.thought_translator.close()

    async def _send_json(self, ws: Any, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload, ensure_ascii=False)
        async with self._send_lock:
            await ws.send(raw)

    async def _send_event(self, ws: Any, event: str, data: dict[str, Any]) -> None:
        await self._send_json(ws, {"type": "event", "event": event, "data": data})

    async def run_forever(self) -> None:
        if not self.config.bridge_token:
            raise RuntimeError("AGY_BRIDGE_TOKEN is missing; configure env or bridge-config.json")
        relay_url = validate_relay_ws_url(self.config.relay_ws_url)
        safe_log_url = sanitize_url_for_log(relay_url)

        backoff_idx = 0
        headers = {"Authorization": f"Bearer {self.config.bridge_token}"}

        while not self._stop_event.is_set():
            connected_at = time.monotonic()
            try:
                LOGGER.info("Connecting to relay %s ...", safe_log_url)
                async with websockets.connect(
                    relay_url,
                    additional_headers=headers,
                    max_size=32 * 1024 * 1024,
                    open_timeout=15,
                    ping_interval=25,
                    ping_timeout=15,
                ) as ws:
                    LOGGER.info("Connected to relay server")
                    await self._run_session(ws)
                    if (time.monotonic() - connected_at) > 15.0:
                        backoff_idx = 0
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                LOGGER.warning("Relay tunnel disconnected: %s", exc)
                if (time.monotonic() - connected_at) > 15.0:
                    backoff_idx = 0

            self.dispatcher.reset_live_streams()
            if self._stop_event.is_set():
                break

            delay = BACKOFF_SCHEDULE_SEC[min(backoff_idx, len(BACKOFF_SCHEDULE_SEC) - 1)]
            backoff_idx = min(backoff_idx + 1, len(BACKOFF_SCHEDULE_SEC) - 1)
            LOGGER.info("Reconnecting in %.1fs...", delay)
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=delay)
            except asyncio.TimeoutError:
                pass

    async def _run_session(self, ws: Any) -> None:
        self._active_ws = ws
        ls_ok = await self.dispatcher.conv_client.check_health()
        await self._send_json(
            ws,
            {
                "type": "bridge.hello",
                "bridgeId": self.config.bridge_id,
                "hostname": self.config.hostname,
                "platform": sys.platform,
                "capabilities": BRIDGE_CAPABILITIES,
                "appDataDir": str(self.config.app_data_dir).replace("\\", "/"),
                "lsConnected": ls_ok,
            },
        )

        tasks = [
            asyncio.create_task(self._recv_loop(ws), name="bridge-recv"),
            asyncio.create_task(self._heartbeat_loop(ws), name="bridge-heartbeat"),
            asyncio.create_task(self._conversations_poll_loop(ws), name="bridge-convs"),
            asyncio.create_task(self._transcript_tail_loop(ws), name="bridge-tail"),
            asyncio.create_task(self._desktop_stream_loop(ws), name="bridge-desktop"),
        ]
        stop_waiter = asyncio.create_task(self._stop_event.wait(), name="bridge-stop")

        try:
            done, pending = await asyncio.wait(
                [*tasks, stop_waiter],
                return_when=asyncio.FIRST_COMPLETED,
            )
            for t in pending:
                t.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            for t in done:
                if t is stop_waiter:
                    continue
                exc = t.exception()
                if exc is not None and not isinstance(exc, asyncio.CancelledError):
                    raise exc
        finally:
            self._active_ws = None
            self.dispatcher.reset_live_streams()
            for t in (*tasks, stop_waiter):
                if not t.done():
                    t.cancel()
            await asyncio.gather(*tasks, stop_waiter, return_exceptions=True)

    async def _recv_loop(self, ws: Any) -> None:
        rpc_tasks: set[asyncio.Task] = set()
        try:
            async for raw in ws:
                try:
                    msg = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(msg, dict):
                    continue
                mtype = msg.get("type")
                if mtype == "ping":
                    await self._send_json(ws, {"type": "pong", "ts": msg.get("ts") or int(time.time() * 1000)})
                elif mtype == "pong":
                    continue
                elif mtype == "desktop.ack":
                    self.dispatcher.on_desktop_ack(msg.get("seq"))
                    continue
                elif mtype == "rpc.req":
                    req_id = str(msg.get("id") or "")
                    method = str(msg.get("method") or "")
                    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
                    if method in ("desktop.arm", "desktop.control", "deskdive.stop"):
                        # Fast-path desktop arm/input/emergency stop inline without waiting on RPC semaphore or worker queue
                        res = await self.dispatcher.handle_rpc(req_id, method, params)
                        if req_id and not req_id.startswith("auto-"):
                            try:
                                await self._send_json(ws, res)
                            except Exception:
                                pass
                        continue
                    task = asyncio.create_task(self._execute_and_reply(ws, req_id, method, params))
                    rpc_tasks.add(task)
                    task.add_done_callback(rpc_tasks.discard)
        finally:
            for t in list(rpc_tasks):
                t.cancel()
            if rpc_tasks:
                await asyncio.gather(*rpc_tasks, return_exceptions=True)

    async def _execute_and_reply(self, ws: Any, req_id: str, method: str, params: dict[str, Any]) -> None:
        async with self._rpc_sem:
            res = await self.dispatcher.handle_rpc(req_id, method, params)
        # Fire-and-forget auto-* commands from hub still tolerate or ignore rpc.res cleanly
        if req_id and not req_id.startswith("auto-"):
            try:
                await self._send_json(ws, res)
            except Exception:
                pass

    async def _heartbeat_loop(self, ws: Any) -> None:
        while not self._stop_event.is_set():
            await asyncio.sleep(self.heartbeat_sec)
            await self._send_json(ws, {"type": "ping", "ts": int(time.time() * 1000)})

    async def _conversations_poll_loop(self, ws: Any) -> None:
        last_sig = ""
        last_ls_ok: bool | None = None
        while not self._stop_event.is_set():
            try:
                convs = await self.dispatcher._get_normalized_conversations(page_size=50, include_archived=False)
                running_count = sum(1 for c in convs if c["runState"] == "RUN_STATE_RUNNING")
                sig = json.dumps(
                    [(c["id"], c["runState"], c["updateTime"], c["title"], c["childCount"]) for c in convs],
                    ensure_ascii=False,
                )
                if last_ls_ok is False:
                    await self._send_event(
                        ws,
                        "bridge.status",
                        {
                            "online": True,
                            "lsConnected": True,
                            "hostname": self.config.hostname,
                            "activeWatchers": len(self.dispatcher.watched_conversation_ids),
                        },
                    )
                last_ls_ok = True
                if sig != last_sig:
                    last_sig = sig
                    await self._send_event(
                        ws,
                        "conversations.updated",
                        {
                            "conversations": convs,
                            "runningCount": running_count,
                            "ts": int(time.time() * 1000),
                        },
                    )
            except asyncio.CancelledError:
                raise
            except Exception:
                if last_ls_ok is not False:
                    last_ls_ok = False
                    try:
                        await self._send_event(
                            ws,
                            "bridge.status",
                            {
                                "online": True,
                                "lsConnected": False,
                                "hostname": self.config.hostname,
                                "activeWatchers": len(self.dispatcher.watched_conversation_ids),
                            },
                        )
                    except Exception:
                        pass
            await asyncio.sleep(self.conversations_poll_sec)

    async def _transcript_tail_loop(self, ws: Any) -> None:
        # cid -> (mtime_ns, size, last_step_index, run_state, subagent_sig, artifact_sig)
        state_cache: dict[str, tuple[int, int, int, str, str, str]] = {}
        while not self._stop_event.is_set():
            watched = list(self.dispatcher.watched_conversation_ids)
            if not watched:
                state_cache.clear()
                self.dispatcher.watch_wake_event.clear()
                if self.dispatcher.watched_conversation_ids:
                    continue
                await self.dispatcher.watch_wake_event.wait()
                continue

            # Drop caches for conversations no longer watched
            for stale in list(state_cache.keys()):
                if stale not in watched:
                    state_cache.pop(stale, None)

            self.dispatcher.watch_wake_event.clear()

            for cid in watched:
                try:
                    mtime_ns, size = await asyncio.to_thread(
                        self.dispatcher.transcript_reader.get_transcript_stat, cid
                    )
                    prev = state_cache.get(cid)
                    run_state = "RUN_STATE_IDLE"
                    try:
                        raw_conv = await self.dispatcher.conv_client.get_conversation(cid)
                        run_state = str(
                            (raw_conv.get("state") or {}).get("runState") or "RUN_STATE_IDLE"
                        )
                    except Exception:
                        if prev is not None:
                            run_state = prev[3]

                    file_changed = prev is None or prev[0] != mtime_ns or prev[1] != size
                    state_changed = prev is None or prev[3] != run_state

                    if not file_changed and not state_changed:
                        continue

                    since_idx = prev[2] if prev is not None else None
                    transcript = await asyncio.to_thread(
                        self.dispatcher.transcript_reader.read_transcript,
                        cid,
                        since_step_index=since_idx,
                    )
                    self.dispatcher.enrich_steps_with_thoughts(cid, transcript["steps"])
                    subagents = await self.dispatcher.get_subagents_merged(cid)
                    artifacts = await asyncio.to_thread(
                        self.dispatcher.transcript_reader.list_artifacts, cid
                    )
                    sub_sig = json.dumps(subagents, ensure_ascii=False)
                    art_sig = json.dumps(artifacts, ensure_ascii=False)

                    should_emit = (
                        prev is None
                        or bool(transcript["steps"])
                        or state_changed
                        or prev[4] != sub_sig
                        or prev[5] != art_sig
                    )
                    last_step = transcript["lastStepIndex"]
                    if prev is not None and last_step < prev[2]:
                        last_step = prev[2]

                    state_cache[cid] = (mtime_ns, size, last_step, run_state, sub_sig, art_sig)
                    if should_emit and prev is not None:
                        await self._send_event(
                            ws,
                            "transcript.delta",
                            {
                                "conversationId": cid,
                                "steps": transcript["steps"],
                                "runState": run_state,
                                "subagents": subagents,
                                "artifacts": artifacts,
                                "tokens": transcript["tokens"],
                            },
                        )
                except asyncio.CancelledError:
                    raise
                except Exception:
                    continue

            try:
                await asyncio.wait_for(
                    self.dispatcher.watch_wake_event.wait(),
                    timeout=self.transcript_poll_sec,
                )
            except asyncio.TimeoutError:
                pass

    async def _desktop_stream_loop(self, ws: Any) -> None:
        """On-demand desktop frame streamer: dirty-rect delta encoding + 2-frame end-to-end ACK flow control."""
        while not self._stop_event.is_set():
            if not self.dispatcher.desktop_stream_state.enabled:
                await self.dispatcher.desktop_wake_event.wait()
                continue

            # End-to-end window = 2 pacing: never accumulate multi-second bufferbloat in Nginx / cloud TCP queues
            in_flight = self.dispatcher.desktop_last_sent_seq - self.dispatcher.desktop_last_acked_seq
            if in_flight >= 2 and not self.dispatcher.desktop_force_keyframe:
                self.dispatcher.desktop_ack_event.clear()
                if (self.dispatcher.desktop_last_sent_seq - self.dispatcher.desktop_last_acked_seq) >= 2:
                    try:
                        await asyncio.wait_for(self.dispatcher.desktop_ack_event.wait(), timeout=2.5)
                    except asyncio.TimeoutError:
                        # Advance watermark on slow link without forcing a large keyframe snowball
                        self.dispatcher.desktop_last_acked_seq = self.dispatcher.desktop_last_sent_seq
                    continue

            self.dispatcher.desktop_wake_event.clear()
            cfg = self.dispatcher.desktop_stream_state
            started = time.monotonic()
            transport = getattr(ws, "transport", None)
            if transport is not None and hasattr(transport, "get_write_buffer_size"):
                try:
                    if int(transport.get_write_buffer_size() or 0) > 512 * 1024:
                        await asyncio.sleep(0.015)
                        continue
                except Exception:
                    pass
            try:
                ctrl = self.dispatcher.desktop_controller
                force_kf = self.dispatcher.desktop_force_keyframe
                if hasattr(ctrl, "stream_frame"):
                    self.dispatcher.desktop_force_keyframe = False
                    sf_fn = ctrl.stream_frame
                    sf_kwargs: dict[str, Any] = {
                        "max_width": cfg.max_width,
                        "quality": cfg.quality,
                        "screen_id": cfg.screen_id,
                        "force_keyframe": force_kf,
                    }
                    if "prefer_vp8" in inspect.signature(sf_fn).parameters:
                        sf_kwargs["prefer_vp8"] = cfg.prefer_vp8
                    if "video_codec" in inspect.signature(sf_fn).parameters:
                        sf_kwargs["video_codec"] = cfg.video_codec
                    frame = await asyncio.to_thread(sf_fn, **sf_kwargs)
                else:
                    snap_fn = ctrl.snapshot
                    snap_params = inspect.signature(snap_fn).parameters
                    snap_kwargs: dict[str, Any] = {
                        "max_width": cfg.max_width,
                        "quality": cfg.quality,
                    }
                    if "screen_id" in snap_params:
                        snap_kwargs["screen_id"] = cfg.screen_id
                    if "fast_encode" in snap_params:
                        snap_kwargs["fast_encode"] = True
                    frame = await asyncio.to_thread(snap_fn, **snap_kwargs)

                if frame is not None:
                    seq_val = frame.get("seq")
                    if isinstance(seq_val, int):
                        self.dispatcher.desktop_last_sent_seq = seq_val
                    await self._send_event(ws, "desktop.frame", frame)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                LOGGER.warning("Desktop frame capture failed: %s", exc)
                await asyncio.sleep(1.0)
                continue

            interval = 1.0 / max(0.5, cfg.fps)
            now = self.dispatcher._now_monotonic()
            if now < self.dispatcher.desktop_burst_until:
                interval = min(interval, 1.0 / 30.0)
            remaining = interval - (time.monotonic() - started)
            if remaining > 0.001:
                try:
                    await asyncio.wait_for(self.dispatcher.desktop_wake_event.wait(), timeout=remaining)
                    await asyncio.sleep(0.008)
                except asyncio.TimeoutError:
                    pass
            else:
                await asyncio.sleep(0)
