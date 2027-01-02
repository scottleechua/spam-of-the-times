.PHONY: build cloudflare-build dev init refresh test check spec-check release update

build:
	uv run --project site python site/build.py

cloudflare-build:
	npm --prefix site run build

refresh:
	uv run --project site python site/build.py --refresh-data

dev: build
	uv run --project site python -m http.server 8050 --bind 127.0.0.1 --directory site/dist

test:
	uv run --project site --frozen python -m unittest discover -s tests

spec-check:
	node scripts/check-spec.mjs --build

check: test cloudflare-build
	npm --prefix site run check
	node --check site/assets/site.js
	node scripts/check-spec.mjs --build

init:
	npm --prefix site ci
	uv sync --project site --frozen --extra dev
	uv run --project site --frozen --extra dev pre-commit install

update:
	npm --prefix site update
	uv lock --project site --upgrade
	uv run --project site python scripts/bump_bounds.py
	uv lock --project site

release: update
	if ! git diff --quiet; then \
		git add . && \
		git commit -m "Update files before version bump"; \
	fi && \
	uv version --project site --bump minor && \
	VERSION=$$(uv run --project site python -c "import re; print(re.search(r'version = \"([^\"]+)\"', open('site/pyproject.toml').read()).group(1))") && \
	git add site/pyproject.toml site/uv.lock && \
	git commit -m "Bump version to $$VERSION" && \
	git tag -a "v$$VERSION" -m "Version $$VERSION" && \
	git push && git push --tags
