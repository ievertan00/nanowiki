# Nanowiki

Nanowiki is a local-first personal knowledge compiler that turns questions and external sources into an Obsidian-compatible Markdown knowledge graph.

## Technology

- Node.js 18+ using native ES modules.
- Commander provides the CLI; OpenAI-compatible providers supply CLI generation.
- Agent skills provide a second, API-key-free frontend.
- Python is optional and used for YouTube transcript retrieval.

## Project Structure

- `bin/wiki.js` — CLI entry point and command orchestration.
- `src/` — generation, validation, ingestion, retrieval, vault, and maintenance logic.
- `skills/` — self-contained native-agent implementations of wiki operations.
- `tests/` — Node test suite using mock LLM clients and disposable vaults.
- `evals/` — deterministic structured-output evaluations.
- `scripts/` — skill installation and repository maintenance utilities.
- `CLAUDE.md` — detailed architecture, invariants, and design rationale.
- `README.md` — installation and user-facing workflows.

## Development Commands

- Run tests: `npm test`
- Run structured-output evaluations: `npm run eval`
- Run all verification: `npm run check`
- Install bundled skills: `npm run skills:install`

## Critical Invariants

- The CLI and corresponding `skills/wiki-*` implementations are two frontends for the same vault contract. Keep their behavior synchronized.
- All CLI note writes must pass through `saveNote` in `src/note.js`; direct writes bypass validation, dead-link handling, collision protection, and date updates.
- Preserve `## Human Insight` verbatim during every rewrite or update.
- Vault notes remain flat under `notes/`. Files under `moc/` and most of `meta/` are derived and must not be maintained manually.
- Shared skill assets are intentionally duplicated because each skill must install independently. Keep `note-schema.md`, `wiki-maintain.mjs`, and `WIKI.template.md` copies byte-identical where required.
- When changing note schemas or shared assets, update both implementation surfaces and run `tests/skill-sync.test.js`.
- Keep CLI and skill file/URL resolution rules synchronized.
- Treat source code and tests as authoritative when older design documents disagree.

## Verification

Run `npm run check` for every behavioral change. Add or update the nearest regression test whenever changing `src/`, CLI orchestration, schemas, or skill behavior.
