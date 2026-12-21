BUILD_ID := $(shell git rev-parse --short=6 HEAD)-$(shell date +%H%M%S)
LDFLAGS := -X main.version=$(BUILD_ID) -X main.commit=$(shell git rev-parse --short HEAD)

.PHONY: dev dev-backend dev-frontend build docker sidecar-deps sidecar-test web-deps

# Dev mode: backend on :8080 (auth disabled, data in ./data) + Vite dev server.
# Prefer two terminals — `make dev-backend` and `make dev-frontend` —
# or use `make dev`, which backgrounds the backend with `&` and runs the
# frontend dev server in the foreground (Ctrl-C stops both).
dev: sidecar-deps web-deps
	@V1_AUTH_DISABLED=true V1_DATA_DIR=./data go run -ldflags "$(LDFLAGS)" ./cmd/v1 & \
	cd web && npm run dev

dev-backend: sidecar-deps
	V1_AUTH_DISABLED=true V1_DATA_DIR=./data go run -ldflags "$(LDFLAGS)" ./cmd/v1

dev-frontend: web-deps
	cd web && npm run dev

# Dependencies for the pi-durable chat harness sidecar (the default harness).
# Plain ESM — no build step — so this is only needed to run it or its tests.
# `dev`, `dev-backend` and `build` depend on it: v1 will not start without it.
# Skip `npm ci` when node_modules already matches the lockfile: reinstalling on
# every restart made an update feel like a multi-minute startup.
sidecar-deps:
	@if [ -d sidecar/node_modules ] && [ -f sidecar/node_modules/.package-lock.json ] && \
		[ sidecar/node_modules/.package-lock.json -nt sidecar/package-lock.json ] && \
		[ sidecar/node_modules/.package-lock.json -nt sidecar/package.json ]; then \
		echo "sidecar dependencies up to date"; \
	else \
		echo "installing sidecar dependencies..."; \
		cd sidecar && npm ci; \
	fi

web-deps:
	@if [ -d web/node_modules ] && [ -f web/node_modules/.package-lock.json ] && \
		[ web/node_modules/.package-lock.json -nt web/package-lock.json ] && \
		[ web/node_modules/.package-lock.json -nt web/package.json ]; then \
		echo "web dependencies up to date"; \
	else \
		echo "installing web dependencies..."; \
		cd web && npm ci; \
	fi

# Syntax check + the bridge test suite (spawns the real sidecar and speaks the
# JSON-RPC protocol to it).
sidecar-test: sidecar-deps
	cd sidecar && npm run check && npm test

# Production build: frontend -> internal/server/dist (embedded) -> bin/v1
build: sidecar-deps web-deps
	cd web && npm run build
	mkdir -p internal/server/dist
	cp -R web/dist/. internal/server/dist/
	go build -ldflags "$(LDFLAGS)" -o bin/v1 ./cmd/v1

# Local docker build (multi-arch + push is handled by the release workflow)
docker:
	docker build --build-arg VERSION=$(BUILD_ID) --build-arg COMMIT=$(shell git rev-parse --short HEAD) -t v1:local .
