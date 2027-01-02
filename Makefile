.PHONY: build cloudflare-build dev cf-dev init refresh test check release update

build:
	uv run python app.py

cloudflare-build:
	npm run build

refresh:
	uv run python app.py --refresh-data

dev: build
	uv run python -m http.server 8050 --bind 127.0.0.1 --directory dist

cf-dev:
	npm run dev

test:
	uv run --frozen python -m unittest discover -s tests

check: test cloudflare-build
	npm run check
	node --check assets/site.js

init:
	npm ci
	uv sync --extra dev
	uv run pre-commit install

update:
	npm update
	uv lock --upgrade
	uv run python scripts/bump_bounds.py
	uv lock

release: update
	if ! git diff --quiet; then \
		git add . && \
		git commit -m "Update files before version bump"; \
	fi && \
	uv version --bump minor && \
	VERSION=$$(uv run python -c "import re; print(re.search(r'version = \"([^\"]+)\"', open('pyproject.toml').read()).group(1))") && \
	git add pyproject.toml uv.lock && \
	git commit -m "Bump version to $$VERSION" && \
	git tag -a "v$$VERSION" -m "Version $$VERSION" && \
	git push && git push --tags
