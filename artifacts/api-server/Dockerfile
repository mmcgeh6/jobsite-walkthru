# Runtime image for the api-server on Render (ADR 0001 — Render-only).
# Scaffold MVP: this one image runs the whole pipeline in-process (combined
# web+worker). Build context is the REPO ROOT — see `dockerContext: .` in
# render.yaml — because the api-server bundles its workspace deps from source.
#
# NOTE: not built locally (no Docker in the dev WSL). First `docker build` runs
# on Render; treat the first deploy as the integration test for this file.
FROM node:22-bookworm-slim

# ffmpeg provides BOTH `ffmpeg` and `ffprobe`; the frame extractor shells out to
# each from PATH (frame-extractor.ts). `ffmpeg-static` ships ffmpeg only, which
# is why we install the system package. A loud startup preflight for these
# binaries is its own card (86bb2kb14).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# corepack ships with Node 22 and activates the repo's pinned pnpm
# (`packageManager` in the root package.json).
RUN corepack enable

WORKDIR /app

# Copy the whole monorepo (context = repo root). .dockerignore keeps node_modules
# and build output out so the install below is clean and reproducible.
COPY . .

# Install ALL deps (incl. dev). NODE_ENV is intentionally left unset here so pnpm
# keeps devDependencies — esbuild builds the bundle and drizzle-kit runs the
# pre-deploy migration. pdfkit/fontkit and @google/genai stay external in the
# esbuild bundle (ADR 0001 R8), so node_modules must remain in the final image.
RUN pnpm install --frozen-lockfile

# Build the api-server bundle → artifacts/api-server/dist/index.mjs
RUN pnpm --filter @workspace/api-server run build

# Render injects PORT at runtime; index.ts requires it. Keep a sane default so
# the container is runnable outside Render too.
ENV PORT=10000
EXPOSE 10000

WORKDIR /app/artifacts/api-server
CMD ["node", "--enable-source-maps", "./dist/index.mjs"]
