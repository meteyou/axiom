# Core Concepts

The architectural reference for Axiom's behavior. Each page here explains *how* a part of the system works — the data model, the lifecycle, the contracts — rather than *which button to click* (that's [Web UI](../web-ui/)) or *which value to set* (that's [Settings](../settings/)).

Read these when you want to understand *why* the agent behaves the way it does, debug something that's not doing what you expected, or write a skill or instruction file that plays nicely with the existing machinery.

## Pages

| Page | What it covers |
|---|---|
| [Agent Instructions](./instructions) | `AGENTS.md`, `HEARTBEAT.md`, `CONSOLIDATION.md` — the plain-Markdown files that shape day-to-day behavior. |
| [Context Compaction](./compaction) | How long chats and tasks stay inside the model's context window: triggers, the summary format, budgets, `/compact`. |
| [Built-in Tools](./tools) | The tool registry: which tools the agent has in every session, which are opt-in, what each one does. |
| [Codemode](./codemode) | The standard scripted-tool-call tool: batching, chaining, filtering; who gets it, the cronjob override, limits and the spill folder. |
| [Multi-User](./multi-user) | Isolation level and its limits, private vs. shared data, admin role, recommended setup. |
| [Image Generation](./image-generation) | Image models per provider, the default image model, the `image_generate` tool, output files, real cost tracking. |
| [MCP Servers](./mcp) | Connecting Model Context Protocol servers: stdio and HTTP servers, credential modes, OAuth sign-in, tool names, connections, security, the config file. |
| [Memory System](./memory) | The file-based memory tiers (`SOUL.md`, `MEMORY.md`, daily, users, wiki, sources) plus the SQLite fact store. |
| [Skills](./skills) | How skills are discovered, indexed, loaded on demand, and built-in vs. user-installed. |
| [System Prompt](./system-prompt) | The full layered system prompt — every block the model sees before your message. |
| [Tasks & Cronjobs](./tasks-and-cronjobs) | Background jobs, scheduled work, one-shot reminders — lifecycle, isolation, the scheduler. |

## Where to next?

- New to Axiom? Read [Memory System](./memory) and [Skills](./skills) first — they're the load-bearing concepts everything else builds on.
- Want to tune behavior? Concepts → [Agent Instructions](./instructions), then [Settings](../settings/) for the knobs.
- Building a skill or task? [Skills](./skills) and [Tasks & Cronjobs](./tasks-and-cronjobs) describe the contracts.
