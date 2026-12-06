"""sparkenv: the one SPARK_PORT lookup every script shares."""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import sparkenv  # noqa: E402


def test_read_missing_file_is_empty(tmp_path):
    assert sparkenv.read(str(tmp_path / "nope.env")) == {}


def test_read_handles_comments_quotes_and_junk(tmp_path):
    env = tmp_path / "spark.env"
    env.write_text(
        "# machine settings\n"
        "SPARK_PORT=8081\n"
        'SPARK_CTX="32768"   # quoted\n'
        "\n"
        "not a setting\n"
        "SPARK_EXTRA_ARGS=-nr -ub 1024\n"
    )
    values = sparkenv.read(str(env))
    assert values["SPARK_PORT"] == "8081"
    assert values["SPARK_CTX"] == "32768"
    assert values["SPARK_EXTRA_ARGS"] == "-nr -ub 1024"
    assert "not a setting" not in values


def test_get_prefers_environment_then_file(monkeypatch):
    monkeypatch.setattr(sparkenv, "read", lambda path=sparkenv.ENV_FILE: {"SPARK_PORT": "8081"})
    monkeypatch.delenv("SPARK_PORT", raising=False)
    assert sparkenv.get("SPARK_PORT") == "8081"
    monkeypatch.setenv("SPARK_PORT", "9999")
    assert sparkenv.get("SPARK_PORT") == "9999"
    assert sparkenv.get("SPARK_MISSING", "fallback") == "fallback"


def test_base_url_follows_the_port(monkeypatch):
    monkeypatch.setattr(sparkenv, "read", lambda path=sparkenv.ENV_FILE: {"SPARK_PORT": "8081"})
    monkeypatch.delenv("SPARK_PORT", raising=False)
    assert sparkenv.port() == "8081"
    assert sparkenv.base() == "http://127.0.0.1:8081"
