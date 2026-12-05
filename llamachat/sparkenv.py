"""Where the rest of llamachat finds the server: port and settings from spark.env.

One place for the SPARK_PORT lookup, because on the desktop 8080 belongs to SearXNG: a
wrong default does not fail, it silently answers from the wrong service.
"""
import os

ROOT = os.path.dirname(os.path.abspath(__file__))
ENV_FILE = os.path.join(ROOT, "spark.env")


def read(path=ENV_FILE):
    """KEY=VALUE pairs from spark.env (comments and quotes handled); {} if the file is missing."""
    values = {}
    try:
        with open(path) as f:
            for line in f:
                line = line.split("#", 1)[0].strip()
                if not line or "=" not in line:
                    continue
                key, val = line.split("=", 1)
                values[key.strip()] = val.strip().strip('"')
    except OSError:
        pass
    return values


def get(key, default=None):
    """Environment first, then spark.env, then default."""
    return os.environ.get(key) or read().get(key) or default


def port():
    return get("SPARK_PORT", "8080")


def base():
    return "http://127.0.0.1:" + port()
