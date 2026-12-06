# llamachat: one entry point for the things you actually do.
#   make            what this file can do
#   make check      syntax + config validation, no server needed
#   make test       unit tests (proxy, primer cache, settings); no model needed
#   make doctor     the full health report of a running install
PY ?= python3
NODE ?= node

.PHONY: help build check shellcheck test doctor start stop restart status upgrade preflight clean

help: ## this list
	@grep -hE '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | sed 's/:.*## /	- /'

build: ## bake the primer and app notes into spark-chat-template.jinja
	$(PY) build-template.py

check: ## bash/node/python syntax and config files, no server
	@set -e; for f in *.sh; do bash -n "$$f"; echo "ok  $$f"; done
	$(NODE) --check codemode-expose.mjs && echo 'ok  codemode-expose.mjs'
	$(PY) -m compileall -q alterego-stdio.py llama_alterego.py sparkenv.py build-template.py warm-primer.py tests && echo 'ok  python'
	@set -e; for f in config/*.json; do $(PY) -c 'import json,sys; json.load(open(sys.argv[1]))' "$$f"; echo "ok  $$f"; done

shellcheck: ## real bugs only (needs shellcheck installed)
	shellcheck --severity=error *.sh

test: check ## unit tests
	$(PY) -m pytest
	$(NODE) --test tests/

preflight: ## is this folder ready to start? (settings, model, template, JSON)
	./preflight.sh

doctor: ## health of the running install (./doctor.sh --deep for a tool round trip)
	./doctor.sh

status: ## one screen: ports, model, bridge, primer cache, memory
	./status.sh

start: ## start the bridge, the model and open the chat
	./start-llamachat.sh

stop: ## stop both
	./stop-llamachat.sh

restart: ## stop, then start
	./stop-llamachat.sh && sleep 2 && ./start-llamachat.sh

upgrade: ## pull, rebuild the template, refresh the primer cache, restart, check
	./upgrade.sh

clean: ## drop caches and generated files (keeps spark.env, models, slots)
	rm -rf __pycache__ tests/__pycache__ .pytest_cache
