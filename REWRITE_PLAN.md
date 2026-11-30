# Slusha rewrite

> Agents: Do not edit this document without explicit user confirmation.

## Goal

Maintainable Telegram AI bot on Bun, `pi-durable`, PostgreSQL, and a SolidJS Mini App. Keep conversations reliable with minimal layers and branching. Domain entities own their rules; the agent maintains code, the user owns product decisions.

## Implemented architecture

### Runtime and deployment

- Single Bun process serving Telegram long-polling (`grammY`), Mini App static assets, authenticated `/api/config`, DB/polling-backed `/healthz`, and scheduled backups.
- Containerized (`Dockerfile`, `compose.yml`) and NixOS module (`nix/module.nix`), running non-root with dropped capabilities.

### Single PostgreSQL store

- Drizzle ORM manages all persistent state in PostgreSQL:
    - Telegram state: `users`, `chats`, `chat_members`, `updates`, `events` (with generated `search_text` and trigram/ref/time indexes), `conversations`, `opt_outs`, `settings`, `usage`, `summaries`.
    - Durable agent state: `pi_*` tables backing `PostgresStorage`, a PostgreSQL `Storage` implementation for `@earendil-works/pi-durable`.
    - Chat workspaces: `workspaces` table storing gzipped `just-bash` virtual filesystem snapshots per chat (25 MB uncompressed cap).
- Stored Telegram `events` remain the authoritative record for history search, privacy redaction, and session rebuilds.

### Agent sessions and context

- Single shared `pi-durable` `Harness` over `PostgresStorage` manages one `Conversation` per `(chatId, topicId)` (mapped in a session document).
- Stable context prefix for provider prompt caching: new messages, edits (before/after), and reactions append incrementally; prompt changes append only when modified.
- Rotation triggers at 70% of the model context window or after 10 minutes idle (prompt cache TTL), seeding up to 20 recent eligible messages within 40% of context. Agent uses the `history` tool to search older messages.
- Compact message references (`m<id>`) target replies and reactions.
- Tool output bounded to 20,000 characters (head + tail).
- Per-conversation usage read from `UsageDoc` for user and chat budget accounting.

### Providers and tools

- First-class provider: OpenCode Go via `pi-ai`. No implicit model fallback when images are unsupported; inform the user instead.
- Agent interacts with Telegram only via `send_reply` and `react` tools; long replies chunk cleanly at 4,096 characters.
- `shell` runs `just-bash` in-process over the chat's persisted virtual filesystem (network disabled, optional JS execution).
- `history` browses and searches authorized, non-opted-out chat history with optional `query`, `author`, chronological paging (`beforeRef`/`afterRef`), surrounding context (`aroundRef`), and ISO-8601 `since`/`until` filters, backed by `events.search_text` (`pg_trgm`) and ref/time indexes.
- Optional `web_search` via Radius (`RADIUS_TOKEN`).

### Conversations, UX, and settings

- Private chats reply to batched pending messages; groups reply to mentions, direct replies, character names, configured triggers, and random chance.
- Typing indicator runs while generating; direct triggers notify the user when budget is exhausted.
- Commands registered via `setMyCommands`: `/start`, `/help`, `/character`, `/budget`, `/optout`, `/optin`, `/language`, `/hatemode`, `/shell`, `/forget`, `/lobotomy`.
- 6 locales (`ru`, `en`, `uk`, `pt`, `hi`, `id`) via Fluent `.ftl`.
- Chub.ai character search/selection with LLM-generated aliases, alongside default Slusha persona.
- Telegram-authenticated SolidJS Mini App (`global`, `chat`, `private` scopes with override resolution) exposes model selection, reply/trigger/randomness controls, language, hatemode, shell/JS toggles, all behavioral prompt templates, and global chat whitelist (`allowedChatIds`).

### Session controls, privacy, and budgets

- `/forget` (admins): starts a fresh session generation without earlier context; keeps DB history and workspace files.
- `/lobotomy` (admins, confirmed): resets session and clears the chat's workspace row; keeps DB history.
- `/optout` / `/optin`: prospective per-user opt-out enforced across session inputs, recovery, redaction, and history search; opted-out messages become eligible again only on next rotation after opt-in.
- Weekly user and chat token budgets (input + output + cached reads), shown to users as percentages.

### Ingestion, recovery, and backups

- Updates persist before processing; poison-pill updates dead-letter to `failed` after bounded retries so a bad update cannot wedge a chat; completed `updates` rows prune after 24 hours.
- Non-blocking per-chat startup recovery: resumes interrupted runs within policy (private chats always; groups within `GROUP_REPLY_MAX_AGE_SECONDS`, default 15 min) if no reset/rotation/opt-out invalidates them; otherwise aborts cleanly before scheduling and records partial usage.
- Scheduled `pg_dump --format=custom` backups with tiered retention (recent + hourly + daily) and transactional `pg_restore` CLI (`src/backup/cli.ts`), covering Telegram data, `pi-durable` sessions, and chat workspaces atomically in one dump.

## Verification and remaining beta checklist

- Integration tests cover PostgreSQL `pi-durable` storage conformance, conversations, settings resolution, opt-outs, resets, budgets, sandbox isolation/quota, startup recovery/mismatch/replay, web search, and backup/restore.
- Before beta cutover:
    - Run legacy SQLite user/summary migration (`bun run db:import-legacy`, `src/db/import-legacy.ts`) against production snapshot and validate counts.
    - Run live generation and app E2E tests (`RUN_LIVE_GENERATION_TESTS=1`) against OpenCode Go models.
    - Smoke-test deployed container/NixOS service, Mini App URL, Telegram commands, and restore drill.
- Deferred post-beta: Codex provider, non-image media, long-term memory (`/summary`), user-data deletion command, paid budget tiers.
