"""AGY Nexus Local Antigravity Official Sidecar Bridge entrypoint."""

from __future__ import annotations

import asyncio
import logging
import os
import signal
import sys
from pathlib import Path

# Ensure sibling package `agy_bridge` is importable regardless of current working directory
_BRIDGE_ROOT = Path(__file__).resolve().parent
if str(_BRIDGE_ROOT) not in sys.path:
    sys.path.insert(0, str(_BRIDGE_ROOT))

from agy_bridge.antigravity_api import (
    AgentApiClient,
    ConversationServiceClient,
    ProjectRegistry,
)
from agy_bridge.config import BridgeConfig, SingleInstanceLock, load_config
from agy_bridge.conversation_stopper import ConversationStopper
from agy_bridge.deskdive_service import DeskDiveService
from agy_bridge.desktop_control import DesktopController
from agy_bridge.pc_voice_assistant import PcVoiceAssistant, PcVoiceDispatcher
from agy_bridge.fleet_orchestrator import FleetOrchestrator
from agy_bridge.quota import QuotaService
from agy_bridge.runner import (
    BridgeDispatcher,
    BridgeRunner,
    sanitize_url_for_log,
    validate_relay_ws_url,
)
from agy_bridge.thought_translator import AsyncThoughtTranslator
from agy_bridge.transcript_reader import ThoughtTranslationCache, TranscriptReader
from agy_bridge.voice_stt import DEFAULT_LOCAL_STT_PORT, LocalSttLoopbackServer, VoiceSttService
from agy_bridge.workspace_files import WorkspaceFilesService


LOGGER = logging.getLogger("agy_bridge.main")


def build_runner(cfg: BridgeConfig) -> BridgeRunner:
    """Wire all local bridge modules into a ready-to-run BridgeRunner."""
    project_registry = ProjectRegistry(cfg.projects_dir)
    conv_client = ConversationServiceClient(cfg.ls_address, cfg.csrf_token)
    agent_api = AgentApiClient(
        agentapi_exe=cfg.agentapi_exe,
        ls_address=cfg.ls_address,
        csrf_token=cfg.csrf_token,
    )
    brain_dir = cfg.app_data_dir / "brain"
    summaries_db = cfg.app_data_dir / "conversation_summaries.db"
    thought_cache = ThoughtTranslationCache(cfg.thought_cache_db)
    transcript_reader = TranscriptReader(
        brain_dir=brain_dir,
        summaries_db_path=summaries_db,
        thought_cache=thought_cache,
    )
    fleet_orchestrator = FleetOrchestrator(
        conv_client=conv_client,
        agent_api=agent_api,
        transcript_reader=transcript_reader,
        project_map_fn=project_registry.get_project_map,
    )
    files_service = WorkspaceFilesService(project_registry, brain_dir)
    desktop_controller = DesktopController()
    quota_service = QuotaService()
    thought_zh_cache_db = cfg.app_data_dir / "sidecar_data" / "agy-nexus" / "thought-zh-cache.db"
    thought_translator = AsyncThoughtTranslator(
        cache_db_path=thought_zh_cache_db,
        plugin_cache=thought_cache,
    )
    conversation_stopper = ConversationStopper(
        conv_client=conv_client,
        agent_api=agent_api,
    )
    voice_stt = VoiceSttService(
        ls_address=cfg.ls_address,
        csrf_token=cfg.csrf_token,
    )
    deskdive_service = DeskDiveService()

    dispatcher = BridgeDispatcher(
        conv_client=conv_client,
        agent_api=agent_api,
        project_registry=project_registry,
        transcript_reader=transcript_reader,
        fleet_orchestrator=fleet_orchestrator,
        files_service=files_service,
        desktop_controller=desktop_controller,
        quota_service=quota_service,
        hostname=cfg.hostname,
        thought_translator=thought_translator,
        conversation_stopper=conversation_stopper,
        voice_stt=voice_stt,
        deskdive_service=deskdive_service,
    )
    return BridgeRunner(cfg, dispatcher)


async def _run_async(cfg: BridgeConfig) -> None:
    runner = build_runner(cfg)
    loop = asyncio.get_running_loop()

    local_stt_server: LocalSttLoopbackServer | None = None
    stt_service = runner.dispatcher.voice_stt
    raw_port = str(os.environ.get("AGY_LOCAL_STT_PORT", str(DEFAULT_LOCAL_STT_PORT))).strip()
    try:
        stt_port = int(raw_port)
    except ValueError:
        stt_port = DEFAULT_LOCAL_STT_PORT
    if stt_service is not None and stt_port > 0:
        try:
            srv = LocalSttLoopbackServer(stt_service, port=stt_port)
            srv.start()
            local_stt_server = srv
            LOGGER.info("Local STT loopback server listening on http://127.0.0.1:%d", srv.server_address[1])
        except OSError as exc:
            LOGGER.warning("Failed to bind local STT loopback server on 127.0.0.1:%d: %s", stt_port, exc)

    pc_voice: PcVoiceAssistant | None = None
    pc_voice_enabled = os.environ.get("AGY_PC_VOICE_ENABLED", "1").strip().lower() not in (
        "0",
        "false",
        "off",
        "no",
    )
    if sys.platform == "win32" and pc_voice_enabled and stt_service is not None:
        try:
            voice_session_file = cfg.app_data_dir / "sidecar_data" / "agy-nexus" / "pc-voice-session.json"
            pc_dispatcher = PcVoiceDispatcher(
                conv_client=runner.dispatcher.conv_client,
                agent_api=runner.dispatcher.agent_api,
                project_registry=runner.dispatcher.project_registry,
                deskdive_service=runner.dispatcher.deskdive_service,
                session_file=voice_session_file,
            )
            pc_voice = PcVoiceAssistant(stt_service=stt_service, dispatcher=pc_dispatcher)
            pc_voice.start(loop)
            LOGGER.info("PC global voice controller started (F8=listen, Ctrl+Shift+F8=always-on)")
        except Exception as exc:
            LOGGER.warning("Failed to start PC global voice controller: %s", exc)
            pc_voice = None

    def _request_stop(*_args) -> None:
        LOGGER.info("Shutdown signal received, stopping AGY Nexus bridge...")
        runner.stop()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _request_stop)
        except (NotImplementedError, RuntimeError):
            try:
                signal.signal(sig, _request_stop)
            except (ValueError, OSError):
                pass

    try:
        await runner.run_forever()
    finally:
        if pc_voice is not None:
            pc_voice.stop()
        if local_stt_server is not None:
            local_stt_server.stop()
        if runner.dispatcher.deskdive_service is not None:
            await runner.dispatcher.deskdive_service.aclose()


def main() -> int:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        stream=sys.stderr,
    )
    cfg = load_config()
    if not cfg.bridge_token:
        LOGGER.error(
            "AGY_BRIDGE_TOKEN not configured (checked env and %s). Exiting.",
            cfg.config_path,
        )
        return 2

    try:
        validate_relay_ws_url(cfg.relay_ws_url)
    except ValueError as exc:
        LOGGER.error("%s", exc)
        return 2

    lock = SingleInstanceLock(cfg.pid_file)
    replaced = lock.acquire()
    if replaced:
        LOGGER.info("Replaced previous AGY Nexus bridge instance (PID %s)", replaced)

    LOGGER.info(
        "Starting AGY Nexus Bridge (bridgeId=%s, lsAddress=%s, relay=%s)",
        cfg.bridge_id,
        cfg.ls_address or "<unset>",
        sanitize_url_for_log(cfg.relay_ws_url),
    )
    try:
        asyncio.run(_run_async(cfg))
    except KeyboardInterrupt:
        LOGGER.info("Bridge interrupted by user")
    finally:
        lock.release()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
