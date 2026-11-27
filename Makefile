# Trial — experiment protocols as code for Flagsmith
#
# Everything is one command. `make up` brings a self-hosted Flagsmith with
# experimentation enabled, bootstraps the org/project/environments, connects
# the warehouse, seeds the demo experiment, and binds the official Flagsmith
# CLI to the project.
#
#   make up        bring the stack up and seed it (idempotent)
#   make verify    prove the stack can run experiments end to end
#   make demo      run the demo app on :5173
#   make readout   print the current experiment results
#   make tokenlog  measure the skill's token usage
#   make down      stop everything (volumes are kept)

SHELL := /bin/bash
COMPOSE := docker compose
NODE := node
API := http://localhost:8000

.PHONY: up down clean bootstrap seed verify demo readout simulate tokenlog fmt help

help:
	@grep -E '^#   ' $(MAKEFILE_LIST) | sed 's/^#   //'

## --- stack ---------------------------------------------------------------

up: install stack bootstrap seed traffic verify
	@echo ""
	@echo "  Flagsmith     $(API)"
	@echo "  dashboard     $(API)  (admin@example.com / TrialDevPassword123!)"
	@echo "  demo app      make demo"
	@echo "  results       make readout"
	@echo ""

stack:
	@echo "→ starting self-hosted Flagsmith"
	@$(COMPOSE) up -d postgres migrate-db flagsmith flagsmith-task-processor
	@bash scripts/wait-for-api.sh

down:
	@$(COMPOSE) down

clean:
	@$(COMPOSE) down -v
	@rm -f .env.local flagsmith.json trial.config.json audit.jsonl flagsmith.env demo-app/.env.local
	@rm -rf experiments/.locks

## --- setup ---------------------------------------------------------------

install:
	@echo "→ installing dependencies"
	@npm --prefix tooling install --silent
	@npm --prefix demo-app install --silent

bootstrap:
	@echo "→ bootstrapping org, project, environments, warehouse"
	@$(NODE) scripts/bootstrap.ts

seed:
	@echo "→ seeding the demo experiment"
	@$(NODE) tooling/src/cli.ts apply --yes
	@$(NODE) tooling/src/cli.ts enroll --yes

## Seed the demo result the first time only, so a fresh clone opens on a
## dashboard with the same numbers this README quotes. Deterministic seeds.
traffic:
	@echo "→ seeding demo traffic (this takes about a minute the first time)"
	@$(NODE) tooling/src/cli.ts simulate --users 14000 --seed 42 --base-rate 0.042 --true-lift 0.18 --guardrail-rate 0.002 --if-empty
	@$(NODE) tooling/src/cli.ts simulate --users 10000 --seed 7 --base-rate 0.042 --true-lift 0.18 --guardrail-rate 0.002 --if-empty

verify:
	@echo "→ verifying the stack"
	@$(NODE) scripts/verify.ts

## --- daily use -----------------------------------------------------------

demo:
	@npm --prefix demo-app run dev

## Serve the demo app from the stack instead of the dev server.
demo-docker:
	@set -a; . ./.env.local; set +a; \
		FLAGSMITH_ENVIRONMENT_KEY=$$FLAGSMITH_ENVIRONMENT_KEY \
		$(COMPOSE) --profile demo up -d --build demo-app
	@echo "  demo app  http://localhost:5173/?debug=1"

readout:
	@$(NODE) tooling/src/cli.ts readout

simulate:
	@$(NODE) tooling/src/cli.ts simulate --mode=synthetic --users 2400

## Clear simulated events and the cached readout so a run can be repeated
## from scratch. Leaves the flag, metrics and experiment in place.
reset-traffic:
	@echo "→ clearing events and cached results"
	@docker exec trial_postgres psql -U postgres -d flagsmith -q -c \
		"truncate table experimentation_sdkexperimentationevent; \
		 truncate table experimentation_experimentexposures; \
		 truncate table experimentation_experimentresults;"
	@echo "  cleared — run: make simulate && make readout"

status:
	@$(NODE) tooling/src/cli.ts status

tokenlog:
	@$(NODE) skills/flagsmith-experiment-lifecycle/scripts/token_log.py --help >/dev/null 2>&1 \
		&& python3 skills/flagsmith-experiment-lifecycle/scripts/token_log.py summary \
		|| echo "python3 required for token_log.py"

lint:
	@python3 skills/flagsmith-experiment-lifecycle/scripts/lint_setup.py --root .

## Prove the central claim: each documented silent failure is caught.
prove:
	@./scripts/prove-silent-failures.sh

test:
	@echo "→ lifecycle logic"
	@node --test --experimental-strip-types "tooling/test/*.test.ts"
	@echo "→ demo app types"
	@cd demo-app && npx tsc --noEmit
	@echo "→ instrumentation"
	@python3 skills/flagsmith-experiment-lifecycle/scripts/lint_setup.py --root .
