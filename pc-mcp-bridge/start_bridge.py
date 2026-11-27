"""Launch the AlterEgo bridge on loopback with the right env.

Used by the Local Models MCP card's Start/Restart control.
"""
import os
import sys
from pathlib import Path

root = Path(__file__).resolve().parent
agent = root / "pc-agent"
python = agent / "venv" / "Scripts" / "python.exe"
if not python.is_file():
    python = Path(sys.executable)

os.environ["PC_BRIDGE_FULL_ACCESS"] = "1"
os.environ["PC_BRIDGE_FULL_ACCESS_CONFIRM"] = "0"
os.environ["PC_BRIDGE_PERMISSION_MODE"] = "dontAsk"
os.environ["PC_BRIDGE_HOST"] = "127.0.0.1"
os.chdir(agent)
os.execv(str(python), [str(python), "server.py"])
