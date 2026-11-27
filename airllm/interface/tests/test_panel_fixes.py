"""Tight RED->GREEN regression loop for the control-panel fixes.

Run:  python interface/tests/test_panel_fixes.py
Each test asserts one exact reported symptom; all fail before the fixes.
"""
from __future__ import annotations

import io
import re
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))

import server  # noqa: E402
import model_manager  # noqa: E402


class FakeProc:
    """Minimal Popen stand-in with real iterable stdout/stderr."""

    def __init__(self, out="", err="", rc=0):
        self.stdout = io.StringIO(out)
        self.stderr = io.StringIO(err)
        self._rc = rc
        self.returncode = rc
        self.kwargs = None

    def wait(self, *a, **kw):
        return self._rc

    def poll(self):
        return self._rc

    def terminate(self):
        pass


class GGUFFixes(unittest.TestCase):
    def test_no_log_disable_validation_stderr_extra_args(self):
        model = r"C:\models\tiny.gguf"
        seen = {}

        def fake_popen(cmd, **kw):
            seen["cmd"] = cmd
            seen["kw"] = kw
            return FakeProc("hello from stdout\n", "[stderr] warning line\n", rc=3)

        source = Path(server.__file__).read_text(encoding="utf-8")
        body = source.split("def run_gguf(", 1)[1].split("\ndef ", 1)[0]
        for call in ("wait_for_ready(", "watch_exit("):
            self.assertFalse(call in body, call)

        job = server.Job("gguf", "test")
        with patch.object(server, "validate_gguf", return_value={"path": model, "size_bytes": 16}) as val, \
             patch.object(server.subprocess, "Popen", side_effect=fake_popen):
            result = server.run_gguf(job, {
                "gguf_model": model, "llama_cli": str(server.discover_llama_cli()),
                "prompt": "hi", "max_new_tokens": "8", "extra_args": "--no-perf --seed 7",
            })
        val.assert_called_once_with(model)
        self.assertNotIn("--log-disable", seen["cmd"])
        self.assertIn("--seed", seen["cmd"])
        self.assertIn("7", seen["cmd"])
        self.assertIn("warning line", "\n".join(job.logs))
        self.assertTrue(any("ERROR" in line and "3" in line for line in job.logs), job.logs)
        self.assertFalse(result["ok"])

    def test_template_extra_args_default(self):
        html = (HERE / "templates" / "index.html").read_text(encoding="utf-8")
        self.assertFalse("--no-perf -np 1" in html)
        self.assertIn("--no-perf", html)


class Loop9BFixes(unittest.TestCase):
    def test_env_injection_and_logging(self):
        seen = {}

        def fake_popen(cmd, **kw):
            seen["kw"] = kw
            return FakeProc("ok\n", "", 0)

        with patch.object(server.subprocess, "Popen", side_effect=fake_popen):
            server.run_loop9b(server.Job("loop9b", "test"), {
                "command": "build",
                "fields": {"TARGET": "master", "WORK": "~/src/loop9b-work",
                           "LLAMA_SENSENOVA_FUSED_MHC": "1"},
                "extra_args": "",
            })
        env = seen["kw"]["env"]
        self.assertEqual(env["WORK_DIR"], "/c/Users/One/src/loop9b-work")
        self.assertEqual(env["TARGET"], "master")
        self.assertEqual(env["LLAMA_SENSENOVA_FUSED_MHC"], "1")

    def test_scripts_lf(self):
        scripts = sorted((Path(r"C:\Users\One\loop9b-turbo") / "scripts").glob("*.sh"))
        self.assertTrue(scripts)
        crlf = [str(p) for p in scripts if b"\r" in p.read_bytes()]
        self.assertEqual(crlf, [], f"CRLF found in: {crlf}")


class BackendFixes(unittest.TestCase):
    def test_ollama_strip_and_tag_validation(self):
        calls = []
        fake = FakeProc("pulling\n", "", 0)

        def popen(cmd, **kw):
            calls.append(cmd)
            return fake

        with patch.object(model_manager, "_ollama_daemon_up", return_value=True), \
             patch.object(model_manager.subprocess, "Popen", side_effect=popen):
            model_manager.ollama_pull(server.Job("dl", "test"), {"model": "OLlama pull llama3:8b"})
        self.assertEqual(calls[0], ["ollama", "pull", "llama3:8b"])

        for bad in ("ollama pull ollama pull llama3", "llama3 bad tag", "../evil"):
            with patch.object(model_manager, "_ollama_daemon_up", return_value=True):
                with self.assertRaises(ValueError, msg=bad):
                    model_manager.ollama_pull(server.Job("dl", "test"), {"model": bad})

    def test_ollama_offline_clear_error(self):
        with patch.object(model_manager, "_ollama_daemon_up", return_value=False), \
             patch.object(model_manager.subprocess, "Popen", side_effect=FileNotFoundError("no")):
            with self.assertRaises(RuntimeError) as ctx:
                model_manager.ollama_pull(server.Job("dl", "test"), {"model": "llama3"})
        self.assertIn("Ollama daemon not running on 127.0.0.1:11434", str(ctx.exception))

    def test_hf_validation_and_resume(self):
        snap = MagicMock(return_value=r"C:\Users\One\.local\models\org__model")
        with patch.dict(sys.modules, {"huggingface_hub": MagicMock(snapshot_download=snap)}):
            for bad in ("../evil", "missing-slash", "org/../x"):
                with self.assertRaises(ValueError, msg=bad):
                    model_manager.hf_download(server.Job("dl", "test"), {"repo_id": bad})
            with self.assertRaises(ValueError):
                model_manager.hf_download(server.Job("dl", "test"),
                                          {"repo_id": "org/model", "filename": "bad.exe"})
            job = server.Job("dl", "test")
            model_manager.hf_download(job, {"repo_id": "org/model", "filename": "model.gguf"})
        self.assertTrue(snap.called)
        kw = snap.call_args.kwargs
        self.assertTrue(kw["resume_download"])
        self.assertFalse(kw["local_dir_use_symlinks"])
        self.assertIn(".local", kw["local_dir"].replace("\\", "/"))

    def test_download_clear_endpoints(self):
        src = Path(server.__file__).read_text(encoding="utf-8")
        for needle in ('/api/model/downloads/<job_id>', '/api/model/downloads/clear'):
            self.assertTrue(needle in src, needle)


class LocalStudioFixes(unittest.TestCase):
    def test_manager_module_and_routes(self):
        path = HERE / "local_studio.py"
        self.assertTrue(path.is_file(), "interface/local_studio.py missing")
        self.assertLess(len(path.read_text(encoding="utf-8").splitlines()), 300)
        import local_studio
        self.assertEqual(local_studio.HOST, "127.0.0.1")
        self.assertEqual(local_studio.PORT, 3210)
        self.assertTrue(local_studio.APP_DIR.is_dir())
        src = Path(server.__file__).read_text(encoding="utf-8")
        for route in ("/api/local-studio/status", "/api/local-studio/start", "/api/local-studio/stop"):
            self.assertTrue(route in src, route)

    def test_start_never_deadlocks_on_status(self):
        import local_studio
        mgr = local_studio.LocalStudioManager()
        with patch.object(mgr, "probe", return_value=False), \
             patch.object(local_studio.subprocess, "Popen", side_effect=FileNotFoundError("no node")), \
             patch.object(local_studio.time, "sleep", return_value=None):
            result = []
            worker = threading.Thread(target=lambda: result.append(mgr.start(timeout=1)), daemon=True)
            worker.start()
            worker.join(timeout=5)
            self.assertFalse(worker.is_alive(), "local studio start() deadlocked")
        self.assertEqual(result[0]["state"], "error")


if __name__ == "__main__":
    unittest.main(verbosity=2)
