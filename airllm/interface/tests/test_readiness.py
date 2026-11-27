"""Tight regression loop for the Server-chat loading race.

Before the fix, service_chat() fires /v1/chat/completions immediately and gets
HTTP 503 "Loading model". After the fix it waits for /health to report ok.
"""
import json
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import server  # noqa: E402

START = time.monotonic()
READY_AFTER = 1.6


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _loading(self):
        return time.monotonic() - START < READY_AFTER

    def _reply(self, code, payload):
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if urllib.parse.urlparse(self.path).path == "/health":
            if self._loading():
                self._reply(503, {"error": {"message": "Loading model"}})
            else:
                self._reply(200, {"status": "ok"})
            return
        self._reply(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        self.rfile.read(length)
        if self._loading():
            self._reply(503, {"error": {"message": "Loading model"}})
        else:
            self._reply(200, {"choices": [{"message": {"content": "READY ANSWER"}}]})


class FakeService:
    def __init__(self, host, port):
        self.host = host
        self.port = port
        self.kind = "llama"
        self.model_id = "mock-model"
        self.logs = []

    def log(self, text):
        self.logs.append(str(text))


def main():
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    sid = "test-readiness"
    server.SERVICES[sid] = FakeService("127.0.0.1", httpd.server_address[1])
    try:
        result = server.service_chat(sid, {"prompt": "hello", "max_tokens": 8, "timeout": 10})
        assert result["text"] == "READY ANSWER", result
        assert any("Ready" in line for line in server.SERVICES[sid].logs), server.SERVICES[sid].logs
        print("PASS: service_chat waited for readiness and got an answer")
    finally:
        server.SERVICES.pop(sid, None)
        httpd.shutdown()


if __name__ == "__main__":
    main()
