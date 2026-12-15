"""Offline unit tests for fleet_orchestrator: parallel launch, broadcast, and synthesizer."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from _test_helpers import BRIDGE_DIR  # noqa: F401

try:
    from agy_bridge.antigravity_api import AntigravityError
    from agy_bridge.fleet_orchestrator import FleetOrchestrator
    from agy_bridge.transcript_reader import TranscriptReader

    IMPORT_ERROR = None
except ImportError as exc:  # pragma: no cover - expected during RED phase
    IMPORT_ERROR = exc


class FakeConversationClient:
    def __init__(self, fail_roles: set[str] | None = None) -> None:
        self.created: list[dict] = []
        self.fail_roles = fail_roles or set()
        self._seq = 0

    async def create_conversation(
        self,
        *,
        project_id: str = "",
        title: str = "",
        model: str = "",
        tags: list[str] | None = None,
        prompt: list[dict] | None = None,
        environment_id: str = "",
    ) -> dict:
        tags = tags or []
        for t in tags:
            if t.startswith("role:") and t[5:] in self.fail_roles:
                raise AntigravityError("CREATE_FAILED", f"failed role {t[5:]}")
        self._seq += 1
        cid = f"conv-fleet-{self._seq}"
        record = {
            "id": cid,
            "metadata": {
                "projectId": project_id,
                "createTime": "2026-12-15T12:00:00Z",
                "tags": list(tags),
            },
            "annotations": {"title": title},
            "state": {
                "summary": title,
                "runState": "RUN_STATE_RUNNING",
                "updateTime": "2026-12-15T12:00:00Z",
            },
            "_prompt": prompt,
            "_model": model,
        }
        self.created.append(record)
        return record


class FakeAgentApi:
    def __init__(self, fail_ids: set[str] | None = None) -> None:
        self.sent: list[dict] = []
        self.fail_ids = fail_ids or set()

    async def send_message(
        self,
        conversation_id: str,
        content: str,
        *,
        model: str = "",
        attachments: list[dict] | None = None,
    ) -> dict:
        if conversation_id in self.fail_ids:
            raise AntigravityError("AGENTAPI_ERROR", f"cannot send to {conversation_id}")
        self.sent.append({"conversationId": conversation_id, "content": content, "model": model})
        return {"ok": True, "conversationId": conversation_id, "method": "agentapi"}


class FleetOrchestratorTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        if IMPORT_ERROR is not None:
            self.fail(f"agy_bridge.fleet_orchestrator not implemented yet: {IMPORT_ERROR}")

    async def test_fleet_launch_spawns_parallel_conversations_with_tags_and_context(self) -> None:
        conv_client = FakeConversationClient()
        agent_api = FakeAgentApi()
        with tempfile.TemporaryDirectory() as tmp:
            reader = TranscriptReader(brain_dir=Path(tmp) / "brain")
            orch = FleetOrchestrator(
                conv_client=conv_client,
                agent_api=agent_api,
                transcript_reader=reader,
                id_fn=lambda: "abcd1234",
                now_iso=lambda: "2026-12-15T12:00:00Z",
            )
            res = await orch.launch(
                {
                    "name": "AGY Nexus Launch",
                    "goal": "Build server and bridge concurrently",
                    "projectId": "proj-main",
                    "defaultModel": "gemini-4-neon-high",
                    "agents": [
                        {"role": "backend", "title": "Server Dev", "prompt": "Build relay server"},
                        {"role": "frontend", "title": "PWA Dev", "prompt": "Build mobile UI", "model": "pro"},
                    ],
                }
            )
            fleet = res["fleet"]
            self.assertEqual(fleet["id"], "fleet-abcd1234")
            self.assertEqual(fleet["status"], "running")
            self.assertEqual(len(fleet["agents"]), 2)
            self.assertEqual(fleet["agents"][0]["status"], "running")
            self.assertTrue(fleet["agents"][0]["conversationId"].startswith("conv-fleet-"))
            self.assertEqual(fleet["agents"][1]["model"], "pro")

            # Verify tags & rich context header
            first = conv_client.created[0]
            self.assertIn("agy-nexus", first["metadata"]["tags"])
            self.assertIn("fleet:fleet-abcd1234", first["metadata"]["tags"])
            self.assertIn("role:backend", first["metadata"]["tags"])
            prompt_text = first["_prompt"][0]["text"]
            self.assertIn("AGY Nexus Launch", prompt_text)
            self.assertIn("Build server and bridge concurrently", prompt_text)
            self.assertIn("frontend", prompt_text)
            self.assertIn("Build relay server", prompt_text)

    async def test_fleet_launch_handles_partial_failure(self) -> None:
        conv_client = FakeConversationClient(fail_roles={"qa"})
        with tempfile.TemporaryDirectory() as tmp:
            orch = FleetOrchestrator(
                conv_client=conv_client,
                agent_api=FakeAgentApi(),
                transcript_reader=TranscriptReader(brain_dir=Path(tmp) / "brain"),
                id_fn=lambda: "part0001",
            )
            res = await orch.launch(
                {
                    "name": "Partial Fleet",
                    "goal": "Test resilience",
                    "projectId": "proj-1",
                    "agents": [
                        {"role": "dev", "prompt": "Code"},
                        {"role": "qa", "prompt": "Test"},
                    ],
                }
            )
            fleet = res["fleet"]
            self.assertEqual(fleet["status"], "partial")
            self.assertEqual(fleet["agents"][0]["status"], "running")
            self.assertEqual(fleet["agents"][1]["status"], "error")
            self.assertIn("failed role qa", fleet["agents"][1]["error"])

    async def test_fleet_broadcast_collects_per_conversation_results(self) -> None:
        agent_api = FakeAgentApi(fail_ids={"c-2"})
        with tempfile.TemporaryDirectory() as tmp:
            orch = FleetOrchestrator(
                conv_client=FakeConversationClient(),
                agent_api=agent_api,
                transcript_reader=TranscriptReader(brain_dir=Path(tmp) / "brain"),
            )
            res = await orch.broadcast(
                {
                    "fleetId": "fleet-1",
                    "conversationIds": ["c-1", "c-2", "c-3"],
                    "prompt": "Status update please",
                    "model": "flash",
                }
            )
            by_id = {r["conversationId"]: r for r in res["results"]}
            self.assertTrue(by_id["c-1"]["ok"])
            self.assertFalse(by_id["c-2"]["ok"])
            self.assertIn("cannot send", by_id["c-2"]["error"])
            self.assertTrue(by_id["c-3"]["ok"])

    async def test_fleet_synthesize_reads_member_transcripts_and_creates_commander(self) -> None:
        import json

        with tempfile.TemporaryDirectory() as tmp:
            brain = Path(tmp) / "brain"
            for cid, summary_text, art in [
                ("m-1", "Backend API endpoints implemented and tested.", "backend_report.md"),
                ("m-2", "PWA interface built with dark theme.", "ui_preview.png"),
            ]:
                log_dir = brain / cid / ".system_generated" / "logs"
                log_dir.mkdir(parents=True)
                (log_dir / "transcript_full.jsonl").write_text(
                    json.dumps(
                        {
                            "step_index": 3,
                            "source": "MODEL",
                            "type": "PLANNER_RESPONSE",
                            "status": "DONE",
                            "content": summary_text,
                        }
                    )
                    + "\n",
                    encoding="utf-8",
                )
                (brain / cid / art).write_text("artifact", encoding="utf-8")

            conv_client = FakeConversationClient()
            orch = FleetOrchestrator(
                conv_client=conv_client,
                agent_api=FakeAgentApi(),
                transcript_reader=TranscriptReader(brain_dir=brain),
            )
            res = await orch.synthesize(
                {
                    "fleetId": "fleet-xyz",
                    "name": "Nexus Mission",
                    "goal": "Ship v1",
                    "projectId": "proj-1",
                    "model": "pro",
                    "conversationIds": ["m-1", "m-2"],
                    "agents": [
                        {"role": "backend", "title": "Server", "conversationId": "m-1"},
                        {"role": "frontend", "title": "PWA", "conversationId": "m-2"},
                    ],
                }
            )
            self.assertIn("conversation", res)
            self.assertEqual(len(conv_client.created), 1)
            synth_req = conv_client.created[0]
            self.assertIn("role:synthesizer", synth_req["metadata"]["tags"])
            self.assertIn("fleet:fleet-xyz", synth_req["metadata"]["tags"])
            synth_prompt = synth_req["_prompt"][0]["text"]
            self.assertIn("Backend API endpoints implemented", synth_prompt)
            self.assertIn("PWA interface built", synth_prompt)
            self.assertIn("backend_report.md", synth_prompt)
            self.assertIn("ui_preview.png", synth_prompt)


if __name__ == "__main__":
    unittest.main()
