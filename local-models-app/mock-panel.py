"""Temporary mock of the internal Flask panel API for proxy verification."""
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

JOB = {"id": "mock-job-1", "kind": "infer", "title": "Mock job", "status": "running",
       "logs": ["line 1", "line 2"]}

class H(BaseHTTPRequestHandler):
    def _json(self, obj, code=200):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.path == '/api/info':
            return self._json({"repo": "mock", "gguf_models": [], "colibri": {"commands": {}, "version": "mock"}, "loop9b": {"commands": {}, "docs": []}})
        if self.path == '/api/jobs':
            return self._json({"jobs": [JOB]})
        if self.path == '/api/job/mock-job-1':
            return self._json(JOB)
        if self.path.startswith('/api/stream'):
            self.send_response(200)
            self.send_header('content-type', 'text/event-stream')
            self.end_headers()
            for i in range(3):
                self.wfile.write(f"data: {{\"token\":\"t{i}\"}}\n\n".encode())
                self.wfile.flush()
            return
        self._json({"path": self.path, "method": "GET"})

    def do_POST(self):
        n = int(self.headers.get('content-length', '0'))
        raw = self.rfile.read(n)
        try:
            body = json.loads(raw or b'{}')
        except Exception:
            body = {"raw": raw.decode('utf-8', 'replace')}
        return self._json({"path": self.path, "method": "POST", "echo": body})

    def do_DELETE(self):
        return self._json({"path": self.path, "method": "DELETE", "ok": True})

    def log_message(self, *args):
        pass

ThreadingHTTPServer(('127.0.0.1', 8770), H).serve_forever()
