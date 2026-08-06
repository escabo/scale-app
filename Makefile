SCALE ?= 5

.DEFAULT_GOAL := help

.PHONY: help install up watch scale-up scale-down down clean

help: ## Show this help
	@echo "Run targets in order to walk through the demo (watch requires a dedicated terminal):"
	@echo ""
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-12s\033[0m %s\n", $$1, $$2}'

install: ## Install app dependencies inside the container (run once)
	docker compose run --rm app npm install

up: ## Start the stack with a single app instance (detached)
	docker compose up -d

watch: ## Poll the load balancer every second to observe replica rotation
	watch -n 1 curl -s --max-time 2 localhost

scale-up: ## Start the stack with $(SCALE) app replicas (override: make scale-up SCALE=3)
	docker compose up -d --scale app=$(SCALE)

scale-down: ## Scale the app back to a single replica
	docker compose up -d --scale app=1 --no-recreate

down: ## Stop and remove all containers
	docker compose down

clean: ## Remove node_modules, stopped containers, and pulled images
	docker compose down --rmi all
	rm -rf app/node_modules
