import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import runtimeErrorOverlay from "@replit/vite-plugin-runtime-error-modal";
import { sentryVitePlugin } from "@sentry/vite-plugin";

const rawPort = process.env.PORT;

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const basePath = process.env.BASE_PATH;

if (!basePath) {
  throw new Error(
    "BASE_PATH environment variable is required but was not provided.",
  );
}

export default defineConfig({
  base: basePath,
  plugins: [
    react(),
    tailwindcss(),
    runtimeErrorOverlay(),
    ...(process.env.NODE_ENV !== "production" &&
    process.env.REPL_ID !== undefined
      ? [
          await import("@replit/vite-plugin-cartographer").then((m) =>
            m.cartographer({
              root: path.resolve(import.meta.dirname, ".."),
            }),
          ),
          await import("@replit/vite-plugin-dev-banner").then((m) =>
            m.devBanner(),
          ),
        ]
      : []),
    // Sentry source-map upload (ClickUp 86bba0335). Upload happens ONLY when
    // SENTRY_AUTH_TOKEN is present — the Render build env, with a token
    // scoped to the tme-frontend project only. Local builds are unaffected.
    // deleteFilesAfterUpload keeps the maps out of the deployed bundle, so
    // readable stack traces exist in Sentry without shipping source publicly.
    sentryVitePlugin({
      org: "the-ai-consulting-lab",
      project: "tme-frontend",
      authToken: process.env.SENTRY_AUTH_TOKEN,
      disable: !process.env.SENTRY_AUTH_TOKEN,
      telemetry: false,
      release: process.env.RENDER_GIT_COMMIT
        ? { name: `tme-frontend@${process.env.RENDER_GIT_COMMIT}` }
        : undefined,
      sourcemaps: {
        // Rooted on this file's dir, not process.cwd(): the build is invoked
        // via pnpm --filter from the repo root on Render. (coderabbit)
        filesToDeleteAfterUpload: [
          path.resolve(import.meta.dirname, "dist/public/**/*.map"),
        ],
      },
    }),
  ],
  // The deploy commit, embedded so runtime events carry the same release the
  // uploaded source maps were registered under. When Render's var is absent
  // (local/dev builds) this inlines the literal `undefined`, and the typeof
  // guard in lib/observability.ts falls back to "dev". (review)
  define: {
    __SENTRY_RELEASE__: JSON.stringify(process.env.RENDER_GIT_COMMIT),
  },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      "@assets": path.resolve(
        import.meta.dirname,
        "..",
        "..",
        "attached_assets",
      ),
    },
    dedupe: ["react", "react-dom"],
  },
  root: path.resolve(import.meta.dirname),
  build: {
    outDir: path.resolve(import.meta.dirname, "dist/public"),
    emptyOutDir: true,
    // Maps exist ONLY when the Sentry upload will consume (and then delete)
    // them. "hidden" alone is not enough: with the plugin disabled (no
    // token), filesToDeleteAfterUpload never runs and a static deploy would
    // serve the .map files. (codex)
    sourcemap: process.env.SENTRY_AUTH_TOKEN ? "hidden" : false,
  },
  server: {
    port,
    strictPort: true,
    host: "0.0.0.0",
    allowedHosts: true,
    fs: {
      strict: true,
    },
    // The generated API client requests /api relative to the page origin. On
    // Replit the deployment router forwarded that to the API server; locally
    // the dev server has to proxy it. Unset in CI/build, where it is unused.
    ...(process.env.API_PROXY_TARGET
      ? {
          proxy: {
            "/api": {
              target: process.env.API_PROXY_TARGET,
              changeOrigin: true,
              // Video analysis can run for several minutes.
              timeout: 15 * 60 * 1000,
              proxyTimeout: 15 * 60 * 1000,
            },
          },
        }
      : {}),
  },
  preview: {
    port,
    host: "0.0.0.0",
    allowedHosts: true,
  },
});
