"""Shared test helpers and offline fakes for AGY Nexus bridge tests."""

from __future__ import annotations

import os
import sys
from pathlib import Path

BRIDGE_DIR = Path(__file__).resolve().parent.parent
if str(BRIDGE_DIR) not in sys.path:
    sys.path.insert(0, str(BRIDGE_DIR))
