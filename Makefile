# prompt-slots — slot-based prompt injection for OpenCode.
#
# Toolchain: bun (runtime, bundler, test runner, type checker), eslint, prettier.
# Install dependencies once with `make deps` (or `bun install`).
#
#   make            format check + lint + typecheck + test + build
#   make check      every static check, no build
#   make install    build, install the plugin, install missing templates
#   make help       list every target
#
# Overridable: make install PLUGIN_DIR=... DATA_DIR=...

BUN ?= bun
RUN := $(BUN) run --silent

PLUGIN_DIR ?= $(HOME)/.config/opencode/plugins/prompt-slots
DATA_DIR ?= $(HOME)/.config/opencode/prompt-inject
FORCE ?=

# Bun resolves `bun <script>` to the package script of the same name, so every
# tool invocation lives in package.json and the make targets stay declarative.
SRC := $(shell find src -type f \( -name '*.ts' -o -name '*.tsx' \))
TESTS := $(shell find test -type f -name '*.ts')
DIST := dist/index.js dist/cli.js dist/rpc.js dist/tui.js

.PHONY: all help deps check build install install-plugin install-templates \
	fmt fmt-check lint lint-fix typecheck test test-watch preview clean \
	uninstall

all: check build

help:
	@echo "prompt-slots targets:"
	@echo "  make deps              install dependencies (bun install)"
	@echo "  make check             format check + lint + typecheck + test"
	@echo "  make build             bundle src/ into dist/ (plugin and CLI)"
	@echo "  make install           build, install plugin, install missing templates"
	@echo "  make install-plugin    build and install the plugin only"
	@echo "  make install-templates copy missing templates (FORCE=1 overwrites)"
	@echo "  make fmt               format code, tests, docs and config"
	@echo "  make fmt-check         fail when formatting differs"
	@echo "  make lint              eslint (type-aware)"
	@echo "  make lint-fix          eslint --fix"
	@echo "  make typecheck         bun check (tsc-compatible, no emit)"
	@echo "  make test              bun test"
	@echo "  make test-watch        bun test --watch"
	@echo "  make preview           list resolved slots, flags and sections"
	@echo "  make preview ARGS=\"sections\"        render prompt tiers + token audit"
	@echo "  make preview ARGS=\"render prompt\"    render one slot"
	@echo "  make uninstall         remove the installed plugin (templates are kept)"
	@echo "  make clean             remove dist/"

deps:
	$(BUN) install

check: fmt-check lint typecheck test

# Bundles handlebars and nunjucks on purpose: OpenCode's plugin loader does not
# resolve bare package specifiers from here, so every dependency is inlined
# except the host-provided @opencode/* modules.
build: $(DIST)

$(DIST) &: $(SRC) package.json tsconfig.json
	@$(RUN) build

install: install-plugin install-templates

install-plugin: build
	PROMPT_SLOTS_PLUGIN_DIR=$(PLUGIN_DIR) $(BUN) scripts/install.ts

install-templates:
	PROMPT_SLOTS_DATA_DIR=$(DATA_DIR) $(BUN) scripts/install.ts --templates $(if $(FORCE),--force,)

fmt:
	@$(RUN) fmt

fmt-check:
	@$(RUN) fmt:check

lint:
	@$(RUN) lint

lint-fix:
	@$(RUN) lint:fix

typecheck:
	@$(RUN) typecheck

test:
	@$(BUN) test

test-watch:
	@$(BUN) test --watch

preview:
	@$(RUN) preview $(ARGS)

clean:
	rm -rf dist

uninstall:
	rm -rf $(PLUGIN_DIR)
	@echo "removed $(PLUGIN_DIR) (templates in $(DATA_DIR) are untouched)"
