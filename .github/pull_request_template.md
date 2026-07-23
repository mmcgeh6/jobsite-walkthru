<!--
  Keep the PR title in Conventional Commit form — it becomes the squash-merge
  commit message on main. e.g. fix(api-server): preserve video MIME type
-->

## What & why

<!-- One or two sentences: what this changes and the reason. -->

## Linked card

<!-- ClickUp card URL or ID. Use "Closes ..." if it fully resolves the card. -->

## Type of change

- [ ] `feat` — new behavior
- [ ] `fix` — bug fix
- [ ] `chore` / `refactor` / `docs` / `test` / `perf`

## How I verified

<!-- Commands run and what you observed. At minimum: `pnpm run typecheck`. -->

## Checklist

- [ ] `pnpm run typecheck` passes locally
- [ ] No secrets, `.env` values, tokens, or credentials in the diff
- [ ] Generated code (`lib/api-client-react`, `lib/api-zod`) was **not**
      hand-edited — the OpenAPI spec was changed and regenerated instead
- [ ] `pnpm-workspace.yaml` `minimumReleaseAge` is untouched
- [ ] Docs / comments updated if behavior changed
- [ ] PR title is a valid Conventional Commit (it becomes the commit on `main`)
