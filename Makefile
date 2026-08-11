SCALE     ?= 3
JOBS      ?= 100
MOCK_MODE ?= true

.DEFAULT_GOAL := help

.PHONY: help up down seed scale watch reset logs clean

help: ## Show this help
	@echo ""
	@echo "  Demo flow:"
	@echo "    1.  make up              start stack with $(SCALE) workers (no jobs queued yet)"
	@echo "    2.  make seed            push $(JOBS) eval jobs onto the queue"
	@echo "    3.  open http://localhost watch live progress in the browser"
	@echo "    4.  make scale SCALE=10  hot-add workers while the batch runs"
	@echo "    5.  make down            stop everything"
	@echo ""
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-12s\033[0m %s\n", $$1, $$2}'
	@echo ""
	@echo "  Overrides:"
	@echo "    make up    SCALE=1  MOCK_MODE=false  ANTHROPIC_API_KEY=sk-ant-…"
	@echo "    make seed  JOBS=500"
	@echo "    make scale SCALE=20"
	@echo ""

up: ## Start stack with $(SCALE) workers (detached, builds images)
	MOCK_MODE=$(MOCK_MODE) docker compose up -d --scale worker=$(SCALE) --build
	@echo ""
	@echo "  Dashboard → http://localhost"
	@echo "  Run 'make seed' to push jobs, then watch them drain."
	@echo ""

down: ## Stop and remove all containers
	docker compose --profile seed down

seed: ## Push $(JOBS) eval jobs onto the queue (clears previous run first)
	JOB_COUNT=$(JOBS) docker compose --profile seed run --rm seeder

scale: ## Hot-scale workers without restarting anything
	docker compose up -d --scale worker=$(SCALE) --no-recreate
	@echo "  Worker count → $(SCALE)"

watch: ## Poll /api/stats in the terminal every 2 s (requires jq)
	@which jq > /dev/null 2>&1 || (echo "jq not found — install with: brew install jq  |  apt install jq" && exit 1)
	@while true; do \
		printf '\033[2J\033[H'; \
		curl -sf http://localhost/api/stats \
			| jq '{ completed, pending, passRate, throughput, \
			         workers: [.workers[] | {id: .id[-8:], jobs: .jobs_done, avg_ms}] }' \
			2>/dev/null || echo "(waiting for dashboard…)"; \
		sleep 2; \
	done

reset: ## Flush Redis state and re-seed (JOBS=N to override count)
	docker compose exec redis redis-cli FLUSHALL
	$(MAKE) seed JOBS=$(JOBS)

logs: ## Follow worker logs
	docker compose logs -f worker

clean: ## Remove containers, images, and any leftover node_modules
	docker compose --profile seed down --rmi all --remove-orphans
