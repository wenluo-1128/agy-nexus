"""Multi-Agent Fleet Orchestrator: parallel launch, broadcast, and commander synthesis."""

from __future__ import annotations

import asyncio
import uuid
from datetime import datetime, timezone
from typing import Any, Callable

from agy_bridge.antigravity_api import (
    AgentApiClient,
    AntigravityError,
    ConversationServiceClient,
    normalize_conversation,
)
from agy_bridge.transcript_reader import TranscriptReader


def _default_id() -> str:
    return uuid.uuid4().hex[:8]


def _default_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class FleetOrchestrator:
    """Coordinates multi-conversation Antigravity Fleets through official APIs."""

    def __init__(
        self,
        conv_client: ConversationServiceClient,
        agent_api: AgentApiClient,
        transcript_reader: TranscriptReader,
        *,
        project_map_fn: Callable[[], dict[str, str]] | None = None,
        id_fn: Callable[[], str] | None = None,
        now_iso: Callable[[], str] | None = None,
    ) -> None:
        self.conv_client = conv_client
        self.agent_api = agent_api
        self.transcript_reader = transcript_reader
        self._project_map_fn = project_map_fn or (lambda: {})
        self._id_fn = id_fn or _default_id
        self._now_iso = now_iso or _default_now_iso

    def _build_member_prompt(
        self,
        *,
        fleet_id: str,
        fleet_name: str,
        goal: str,
        role: str,
        all_agents: list[dict[str, Any]],
        member_prompt: str,
    ) -> str:
        teammates = [
            f"- {a.get('role') or 'agent'}"
            + (f" ({a.get('title')})" if a.get("title") else "")
            for a in all_agents
        ]
        roster_block = "\n".join(teammates)
        header = (
            f"[AGY Nexus Multi-Agent Fleet]\n"
            f"- Fleet ID: {fleet_id}\n"
            f"- Mission: {fleet_name}\n"
            f"- Overall Goal: {goal}\n"
            f"- Your Role: {role}\n"
            f"- Fleet Roster:\n{roster_block}\n"
            f"---\n"
            f"请专注于你负责的角色边界，完成后给出清晰、结构化的交付结论与产物路径，便于后续汇总指挥官整合。\n\n"
        )
        return header + (member_prompt or "").strip()

    async def launch(self, params: dict[str, Any]) -> dict[str, Any]:
        agents_in = params.get("agents")
        if not isinstance(agents_in, list) or not agents_in:
            raise AntigravityError("INVALID_ARGUMENT", "agents must be a non-empty list", status=400)
        if len(agents_in) > 16:
            raise AntigravityError("INVALID_ARGUMENT", "maximum 16 agents per fleet", status=400)

        fleet_id = f"fleet-{self._id_fn()}"
        name = str(params.get("name") or fleet_id).strip()
        goal = str(params.get("goal") or "").strip()
        default_project = str(params.get("projectId") or "").strip()
        default_model = str(params.get("defaultModel") or "").strip()

        async def _spawn_one(idx: int, spec: dict[str, Any]) -> dict[str, Any]:
            role = str(spec.get("role") or f"agent-{idx + 1}").strip()
            title = str(spec.get("title") or f"[{name}] {role}").strip()
            model = str(spec.get("model") or default_model).strip()
            project_id = str(spec.get("projectId") or default_project).strip()
            raw_prompt = str(spec.get("prompt") or "").strip()
            enriched = self._build_member_prompt(
                fleet_id=fleet_id,
                fleet_name=name,
                goal=goal,
                role=role,
                all_agents=agents_in,
                member_prompt=raw_prompt,
            )
            tags = ["agy-nexus", f"fleet:{fleet_id}", f"role:{role}"]
            try:
                conv = await self.conv_client.create_conversation(
                    project_id=project_id,
                    title=title,
                    model=model,
                    tags=tags,
                    prompt=[{"text": enriched}],
                )
                return {
                    "role": role,
                    "title": title,
                    "model": model,
                    "projectId": project_id,
                    "conversationId": str(conv.get("id") or ""),
                    "status": "running",
                }
            except Exception as exc:
                err_msg = exc.message if isinstance(exc, AntigravityError) else str(exc)
                return {
                    "role": role,
                    "title": title,
                    "model": model,
                    "projectId": project_id,
                    "conversationId": "",
                    "status": "error",
                    "error": err_msg,
                }

        results = await asyncio.gather(
            *(_spawn_one(i, a if isinstance(a, dict) else {}) for i, a in enumerate(agents_in))
        )

        ok_count = sum(1 for r in results if r["status"] == "running")
        if ok_count == len(results):
            fleet_status = "running"
        elif ok_count > 0:
            fleet_status = "partial"
        else:
            fleet_status = "failed"

        return {
            "fleet": {
                "id": fleet_id,
                "name": name,
                "goal": goal,
                "projectId": default_project,
                "defaultModel": default_model,
                "createdAt": self._now_iso(),
                "status": fleet_status,
                "agents": list(results),
            }
        }

    async def broadcast(self, params: dict[str, Any]) -> dict[str, Any]:
        cids = params.get("conversationIds")
        if not isinstance(cids, list) or not cids:
            raise AntigravityError("INVALID_ARGUMENT", "conversationIds is required", status=400)
        prompt = str(params.get("prompt") or "").strip()
        if not prompt:
            raise AntigravityError("INVALID_ARGUMENT", "prompt cannot be empty", status=400)
        model = str(params.get("model") or "").strip()

        async def _send_one(cid: str) -> dict[str, Any]:
            try:
                await self.agent_api.send_message(cid, prompt, model=model)
                return {"conversationId": cid, "ok": True}
            except Exception as exc:
                err_msg = exc.message if isinstance(exc, AntigravityError) else str(exc)
                return {"conversationId": cid, "ok": False, "error": err_msg}

        results = await asyncio.gather(*(_send_one(str(c)) for c in cids if c))
        return {"results": list(results)}

    async def synthesize(self, params: dict[str, Any]) -> dict[str, Any]:
        fleet_id = str(params.get("fleetId") or "fleet").strip()
        name = str(params.get("name") or fleet_id).strip()
        goal = str(params.get("goal") or "").strip()
        project_id = str(params.get("projectId") or "").strip()
        model = str(params.get("model") or "").strip()
        cids = [str(c) for c in (params.get("conversationIds") or []) if c]
        if not cids:
            raise AntigravityError("INVALID_ARGUMENT", "conversationIds is required for synthesis", status=400)

        agent_meta_by_cid: dict[str, dict[str, Any]] = {}
        for item in params.get("agents") or []:
            if isinstance(item, dict) and item.get("conversationId"):
                agent_meta_by_cid[str(item["conversationId"])] = item

        sections: list[str] = []
        for idx, cid in enumerate(cids, 1):
            meta = agent_meta_by_cid.get(cid, {})
            role = str(meta.get("role") or f"member-{idx}")
            title = str(meta.get("title") or cid)
            summary = self.transcript_reader.get_latest_assistant_summary(cid, max_chars=2500)
            artifacts = self.transcript_reader.list_artifacts(cid)
            art_list = ", ".join(a["name"] for a in artifacts) if artifacts else "无"
            body = summary or "(该成员尚无最新助手回复，请按需查看其 transcript 日志)"
            sections.append(
                f"### 成员 {idx}: {role} — {title}\n"
                f"- Conversation ID: `{cid}`\n"
                f"- Artifacts: {art_list}\n"
                f"- 最新结论摘要:\n{body}"
            )

        synth_prompt = (
            f"[AGY Nexus Fleet Synthesizer Commander]\n"
            f"- Fleet ID: {fleet_id}\n"
            f"- Mission: {name}\n"
            f"- Overall Goal: {goal}\n\n"
            f"以下是军团各并行成员的最新执行输出与产物清单：\n\n"
            + "\n\n".join(sections)
            + "\n\n---\n"
            f"请你作为总汇总指挥官：\n"
            f"1. 交叉核对各位成员的产出，指出任何接口不一致、遗漏或冲突；\n"
            f"2. 整合出一份结构清晰、可直接验收的最终统一交付总结；\n"
            f"3. 如发现缺失或需要补齐的步骤，给出明确的下一步清单。"
        )

        raw_conv = await self.conv_client.create_conversation(
            project_id=project_id,
            title=f"[汇总] {name}",
            model=model,
            tags=["agy-nexus", f"fleet:{fleet_id}", "role:synthesizer"],
            prompt=[{"text": synth_prompt}],
        )
        normalized = normalize_conversation(raw_conv, project_map=self._project_map_fn())
        return {"conversation": normalized}
