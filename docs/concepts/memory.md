# Memory System

Axiom uses a **file-based, plain-Markdown memory system**. Everything the agent remembers lives under `/data/memory/` as readable, hand-editable files. No opaque vector blob — you can `cat`, `grep`, and `git diff` your agent's memory. A small SQLite-backed fact store sits next to the files for atomic facts that the agent searches on demand.

## Why files?

- **Inspectable.** You always know what the agent thinks it knows.
- **Portable.** Back up the volume, you've backed up the memory.
- **User-editable.** Override or correct anything via the web UI's Memory page or by editing the file directly.
- **Diffable.** `git init` the directory and you have full history of how the agent's understanding evolved.

## Memory tiers

The memory directory looks like this:

```text
/data/memory/
├── SOUL.md                  ← personality
├── MEMORY.md                ← long-term curated memory
├── daily/
│   ├── 2025-01-14.md        ← per-day session notes
│   └── …
├── users/
│   ├── admin.md             ← per-user profile
│   └── …
├── wiki/
│   ├── homelab.md           ← agent-maintained knowledge base
│   └── …
└── sources/                 ← immutable raw material the wiki cites
    ├── articles/
    ├── youtube/
    ├── podcasts/
    ├── papers/
    └── notes/
```

Plus one non-file tier: the SQLite **`memories`** table, holding atomic facts the agent searches on demand.

Each tier has a clear role; the next sections walk through them.

### SOUL - `SOUL.md`

`SOUL.md` defines *who the agent is* — its tone, voice, character. It's the most stable file in memory: written by the user, rarely touched by the agent, and intended to be rewritten when you want to change the agent's "vibe". The default template is conservative; customize it. (Note: *concrete* communication rules — "no filler", "use markdown lists" — belong in [`AGENTS.md`](./instructions#agents-md), not here.)

### Core memory - `MEMORY.md`

The agent's long-term scratchpad: learned lessons, recurring patterns, technical decisions, corrections. Included in every prompt, so keep it short and curated.

::: tip Edits apply from the next session
Memory files are read when the [system prompt](./system-prompt#built-once-per-session) is built — once per session, and again after compaction. When you (or the agent) edit `SOUL.md`, `MEMORY.md` or a profile, the running session keeps its prompt; run `/new` to load the new content.
:::

The agent edits it directly with `file_edit` / `file_write` whenever it learns something durable. The nightly consolidation job also promotes content here from daily notes.

### Daily notes - `daily/<date>.md`

Per-day activity log. The agent appends entries during a session when something is worth noting, and the [session-end](#session-end) job adds a short summary when the session times out. The most recent few days are loaded into every prompt as recent context.

Daily files are **append-only source material for consolidation** — the consolidator reads them but never edits them. Older days get folded into `MEMORY.md`, user profiles, or wiki pages by the nightly job, and the dailies are then trimmed.

### User profiles - `users/<username>.md`

One file per user, holding name, location, communication preferences, work context, interests — anything person-specific. Loaded into the prompt only when *that* user is talking to the agent, so multi-user setups stay clean.

The agent maintains the file as it learns about the user.

### Wiki - `wiki/*.md`

The agent's own structured knowledge base: project notes, architecture decisions, key dependencies, evergreen concepts. Pages have an optional YAML frontmatter (`aliases: [Foo, foo-thing]`). They are **not** listed in the system prompt. Instead, a full-text index (path, title, aliases, body) is kept in SQLite and refreshed automatically before every search — new, changed and deleted pages are detected by their modification time, so a page the agent or consolidation just wrote is findable right away. `memory_search` returns matching facts and wiki pages with path, title, aliases and a snippet, and the agent opens relevant pages with `file_read`.

The wiki is shared across all users, so sensitive personal data (health, finances, relationships) belongs in the user profile, not in a wiki page.

The agent maintains the wiki autonomously: it adds new pages, extends existing ones, merges duplicates, fixes stale entries, and keeps cross-links healthy without asking. Only genuine contradictions (new info conflicts with an existing page) get escalated to the user.

For non-trivial wiki work, the agent uses the bundled `wiki` skill (`/data/skills_agent/wiki/SKILL.md`), which carries the canonical conventions for frontmatter, filenames, cross-links, and the `## Sources` section.

### Sources - `sources/**/*.md`

The **immutable, append-only** layer beneath the wiki. Articles, YouTube transcripts, podcasts, papers, hand-captured notes — raw material the wiki cites so factual claims stay verifiable. Subfolders (`articles/`, `youtube/`, `podcasts/`, `papers/`, `notes/`) are created on first use.

Each file follows `<yyyy-mm-dd>-<slug>.md` with YAML frontmatter (`source_type`, `url`, `author`, `captured`) and the raw captured body. The agent archives sources during consolidation or when ingesting external material; it **never rewrites an existing file** — if the upstream changes, it adds a new dated entry. Wiki pages link back to sources in a `## Sources` (or `## Quellen`) section.

### Facts - `memories` table

Not a file — a small SQLite-backed store of atomic, sentence-sized facts ("User prefers `npm` over `yarn`", "The project's PostgreSQL runs on port 5433").

The agent doesn't see this table in its prompt. Instead, it queries it on demand via the **`memory_search`** tool, which supports FTS5 syntax (word matching, `prefix*`, phrase queries, boolean operators). The same call also searches the [wiki](#wiki-wiki-md), so the agent has one place to look for past knowledge and gets two result groups back: facts and wiki pages. This lets long-term memory grow far beyond what fits in a single prompt while keeping the prompt small.

Facts are written automatically by the [session-end fact-extraction job](#session-end). They're per-user and timestamped, so the agent can answer "what did we decide about X?" even months later.

## Multiple users

When several people share one instance, memory is split by privacy:

- **Private per user:** profile, daily notes (session summaries), facts, chat history and workspace. The first account keeps the paths above; every other user gets `/data/users/<username>/` (`PROFILE.md`, `HEARTBEAT.md`, `daily/`) and `/workspace/<username>/`.
- **Shared:** `MEMORY.md`, the wiki, sources and skills. They hold general knowledge only. The agent keeps personal information out of them and writes it to the user's profile.

A session summary always lands in the daily folder of the session's owner and never appears in another user's prompt. `chat_history_read` and `memory_search` only return the caller's own conversations and facts.

## Session end

A session is a continuous chunk of conversation. It ends when either `sessionTimeoutMinutes` of inactivity passes (default 30) or the user runs the `/new` command in the chat. On session end Axiom runs two background jobs in parallel: one writes a summary into the daily note, the other extracts atomic facts. Both have their own provider knob and tuning under [Settings → Memory](./../settings/memory).

### Session summary

A small LLM gets the transcript and writes a short activity-log entry, appended to `memory/daily/<date>.md`. This is what the [nightly consolidation](#memory-consolidation) later reads when it promotes durable content into `MEMORY.md`, user profiles, and the wiki.

If something is still pending when the session ends, the entry closes with an `### Open Threads` list: requested work that is unfinished, background tasks without a confirmed result, decisions the user deferred, and unanswered user questions. Offers the user did not take up are left out. Open threads are end-of-session snapshots, so the agent is told to verify them before reporting them as current status.

The summary provider defaults to the active chat provider; most setups override it with something cheap and fast under [Settings → Memory → Sessions](./../settings/memory#sessions).

### Fact extraction

In parallel, the transcript is fed to an extraction model that pulls out atomic, sentence-sized facts and writes them into the `memories` table. Sessions shorter than `minSessionMessages` are skipped — there's nothing worth extracting from a two-line exchange.

Extraction is incremental. Axiom keeps a per-session cursor and only sends messages that no earlier run has covered, split into chunks of about 12,000 characters at message boundaries. Each chunk also gets the tail of the earlier conversation as read-only context, so the model can resolve references like "yes, use that one". Long sessions are extracted completely instead of only their beginning, and no part of a session is extracted twice. Besides session end, extraction also runs after a turn that compacted the context, so facts from very long sessions show up before the session ends. Each run only covers the messages that existed when it was triggered. If a chunk fails (for example, the provider is down), nothing from it is stored and the cursor stays before it, so the next extraction run of that session starts there. After three failed runs in a row on the same chunk, the next run skips that part of the transcript and logs an error, so one chunk the provider keeps rejecting cannot block extraction for the rest of the session.

Facts are capped at 10 per chunk and reconciled against the user's existing facts. Facts with exactly the same wording are skipped. When a new fact shares keywords with stored facts, a short second LLM call compares them and decides for each new fact whether it is new, a duplicate, or a correction. A correction (*"User now prefers light mode"* after *"User prefers dark mode"*) **supersedes** the old fact: the old row stays in the database with a pointer to its replacement, but it no longer shows up in `memory_search` or on the Facts tab. The agent retrieves the current facts later via [`memory_search`](./tools).

Tune under [Settings → Memory → Fact extraction](./../settings/memory#fact-extraction).

## Memory consolidation

The nightly **memory consolidation** job condenses the last few days of `daily/<date>.md` files into durable entries in `MEMORY.md`, user profiles, and wiki pages — then trims the dailies. This keeps long-term memory rich and the prompt small.

How aggressively it promotes vs. drops is governed by `/data/config/CONSOLIDATION.md` — the prompt the consolidator uses to judge each candidate entry. See [Agent Instructions → CONSOLIDATION.md](./instructions#consolidation-md) for the template and tuning tips.

On instances with several users, consolidation runs **once per user**, sequentially, with the bootstrap admin (the first account) last. A user's run reads only that user's daily notes and chat history and may update their own profile, the shared `MEMORY.md` (general lessons only, no personal data) and the wiki. Users with no daily notes in the lookback window are skipped. The global steps — wiki lint, source coverage and `MEMORY.md` compaction — run only in the admin run. A manual run (admin only) executes the whole sequence, and the consolidation status reflects the combined result. Single-user instances behave as before.

### Snapshots before each run

Consolidation rewrites `MEMORY.md`, profiles, and wiki pages with an LLM, so every run first copies them to `/data/memory-snapshots/<timestamp>/`. A snapshot contains `MEMORY.md`, `memory/users/`, `memory/wiki/`, and the `PROFILE.md` of every other user, stored under the same paths they have below `/data` (for example `memory-snapshots/<timestamp>/memory/MEMORY.md`). Daily notes, sources, and `SOUL.md` are not included: consolidation never writes them.

If the snapshot cannot be written (disk full, permissions), the run is **aborted** before any task starts; the consolidation status and the activity log show `Memory snapshot failed, consolidation aborted: …`. Only the newest snapshots are kept — 7 by default, configurable as [Snapshots to keep](./../settings/memory#snapshots-to-keep). If old snapshots cannot be deleted, the run still continues but is logged as an error with `snapshotPruneError` in the activity log. Deleting a user together with their files also removes their profile from all stored snapshots.

To undo a bad run, copy the files you need back from the snapshot, e.g. `cp /data/memory-snapshots/<timestamp>/memory/MEMORY.md /data/memory/MEMORY.md`. There is no restore button yet.

### Restricted tool set

Consolidation reads conversation content, which can contain text that looks like instructions. Its limits are therefore enforced by the tools, not only by the prompt. A consolidation task gets only file, chat-history, and fact-search tools ([full list](./tools#memory-consolidation-tool-set)): no `shell`, no task, cronjob, email, or web tools, and no codemode. The file tools accept only absolute paths and reject everything outside the locations of the run:

| Run | May write | May also read |
|---|---|---|
| Bootstrap admin (or single-user instance) | `memory/MEMORY.md`, `memory/users/`, `memory/wiki/`, every other user's `PROFILE.md` | the rest of `memory/` (daily notes, `sources/`, `SOUL.md`), the `wiki` skill |
| Any other user | `memory/MEMORY.md`, `memory/wiki/`, their own `PROFILE.md` | `memory/sources/`, their own `/data/users/<name>/` folder (daily notes), the `wiki` skill |

`/data/config/` and `/data/memory-snapshots/` are neither readable nor writable. The content of `AGENTS.md` is included in the consolidation prompt instead, so the run can still prune lessons that `AGENTS.md` already covers. `SOUL.md`, the legacy `memory/AGENTS.md`, `sources/`, daily notes, and skills are never writable. Paths are resolved before the check — `..` segments and symlinks that point outside an allowed location are rejected, as are symlinks with a missing target.

Schedule, lookback window, provider, and snapshot retention are configured under [Settings → Memory](./../settings/memory#memory-consolidation). You can also trigger a consolidation run manually from the Memory page in the web UI.

## See also

- [Agent Instructions](./instructions) — the user-editable `AGENTS.md`, `CONSOLIDATION.md`, and `HEARTBEAT.md` config files. They shape *behavior*, not memory.
- [System Prompt](./system-prompt) — how the memory tiers above are composed into the prompt, built once per session.
- [Settings → Memory](./../settings/memory) — session timeout, fact extraction, and consolidation schedule.
- [Built-in Tools → `memory_search`](./tools) — the tool the agent uses to query the fact store and the wiki.
