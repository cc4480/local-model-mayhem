"""warm-primer: the slot cache must follow the primer and the tool schemas."""
import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def load():
    spec = importlib.util.spec_from_file_location("warm_primer", ROOT / "warm-primer.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_key_follows_template_and_tool_schemas(tmp_path, monkeypatch):
    wp = load()
    template = tmp_path / "template.jinja"
    tools = tmp_path / "tools.json"
    template.write_text("primer v1")
    tools.write_text("[]")
    monkeypatch.setattr(wp, "TEMPLATE", str(template))
    monkeypatch.setattr(wp, "TOOLSFILE", str(tools))
    first = wp.fingerprint()
    assert wp.fingerprint() == first, 'stable for unchanged inputs'
    template.write_text("primer v2")
    assert wp.fingerprint() != first, 'an edited primer invalidates the slot'
    template.write_text("primer v1")
    tools.write_text('[{"function": {"name": "codemode_execute"}}]')
    assert wp.fingerprint() != first, 'a changed tool list invalidates the slot'


def test_saved_reports_missing_stale_and_broken(tmp_path, monkeypatch):
    wp = load()
    slots = tmp_path / "slots"
    slots.mkdir()
    monkeypatch.setattr(wp, "SLOTS", str(slots))
    monkeypatch.setattr(wp, "KEYFILE", str(slots / "primer-key.json"))
    monkeypatch.setattr(wp, "fingerprint", lambda: "aaaa")
    assert wp.saved() is None, 'no cache yet'

    (slots / "primer-a.bin").write_bytes(b"x")
    (slots / "primer-key.json").write_text(json.dumps({"file": "primer-a.bin", "key": "aaaa", "tokens": 2027}))
    info = wp.saved()
    assert info["tokens"] == 2027
    assert info["stale"] is False

    (slots / "primer-key.json").write_text(json.dumps({"file": "primer-a.bin", "key": "bbbb"}))
    assert wp.saved()["stale"] is True, "a different key means a stale slot"

    (slots / "primer-key.json").write_text(json.dumps({"file": "gone.bin", "key": "aaaa"}))
    assert wp.saved() is None, 'the .bin disappearing is the same as no cache'

    (slots / "primer-key.json").write_text("{not json")
    assert wp.saved() is None
