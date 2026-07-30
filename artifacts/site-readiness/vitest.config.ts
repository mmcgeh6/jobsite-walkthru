import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "path";

// A SEPARATE config from vite.config.ts, deliberately, and it must stay that
// way. vite.config.ts throws at module load when PORT or BASE_PATH is unset,
// because a dev server and a production build both genuinely need them. Tests
// need neither. Vitest resolves vitest.config.* ahead of vite.config.* and
// ignores the latter once this file exists, so the throw never runs.
//
// Do not "simplify" this by moving the `test` block into vite.config.ts. That
// makes `pnpm run test` require a populated .env for every developer, and it
// fails outright in CI, where neither variable is set.
//
// The cost of the split is that the `@` alias and the React plugin are declared
// twice. If you add a resolve alias to vite.config.ts, add it here too.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
    },
    // Same reason as the app build: two copies of React in one render tree
    // breaks hooks, and the workspace can hoist a second one.
    dedupe: ["react", "react-dom"],
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test/setup.ts"],
    // Matches the api-server config: describe/it/expect are imported, not
    // ambient. The one consequence is that testing-library's automatic
    // cleanup does not register itself, so setup.ts does it by hand.
    globals: false,
    // Undo vi.stubGlobal between tests. The fetch stub in src/test/utils.tsx
    // relies on this, so a test that forgets to clean up cannot leak its
    // stub into the next one.
    unstubGlobals: true,
  },
});
