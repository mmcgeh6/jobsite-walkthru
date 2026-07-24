// Conventional Commits enforcement. Shared by the local commit-msg hook
// (.husky/commit-msg) and the PR-title CI check (.github/workflows/pr-title.yml).
// Root is CommonJS (no "type": "module"), so this is a .cjs module.
module.exports = {
  extends: ["@commitlint/config-conventional"],
};
