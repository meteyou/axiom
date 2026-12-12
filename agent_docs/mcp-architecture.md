# MCP internals

Contributor notes on MCP server support. User-facing description: `docs/concepts/mcp.md`, `docs/web-ui/mcp.md`, `docs/settings/mcp.md`. The protocol client, transports, OAuth flow and schema helpers come from `@earendil-works/pi-mcp`; Axiom owns config, credentials, connection lifecycle and the codemode bridge.

## Config store (`mcp-config.ts`)

- `/data/config/mcp-servers.json`, standard `mcpServers` shape, validated per entry with pi-mcp's `validateMcpServerConfig`. `parseMcpServers` skips invalid entries with a warning instead of failing the whole file. Skipped: namespace clashes (`-` → `_`), names over 48 characters, `!command` values, invalid `hiddenTools`, unknown `credentialMode`.
- `loadMcpServers`: a missing file means no servers; an unreadable or malformed file throws. The manager logs and starts empty on the first load, and `reload()` rejects while keeping the last valid list, so a broken file never closes healthy connections.
- The 48-character name cap (`mcpServerNameLengthError`) exists because pi-mcp shortens tool names over 64 characters to 55 + hash; `mcp__<name>__` must survive that cut for script resolution and stub tools to find the server.
- Parsed into `McpServerEntry` = `McpStdioServerEntry | McpHttpServerEntry` (`kind`). Axiom-only fields: `credentialMode`, `hiddenTools`, `timeout` (seconds in the file, `timeoutMs` in memory), `description`, `enabled`, `oauth.{clientId,scope}`.
- `saveMcpServer` / rename / delete preserve fields the UI does not manage (`baseEntry`), write atomically, and throw `McpServerConfigError` with a `code` (`invalid`, `conflict`, …) that the backend maps to 400/404/409. `dryRun` validates without writing (used by import preview).
- `${NAME}` in `env` (stdio) or `headers` (HTTP) values is a credential placeholder (`mcpServerPlaceholders`, `applyMcpPlaceholders`). Values never go into this file.
- `mcpServerUsesOAuth`: HTTP server without an `Authorization` header.
- `isMcpToolHidden`: exact name > `!name` exception > `*` pattern.

## Credential store and owner model (`mcp-credential-store.ts`)

A credential **owner** is `'global'` (`MCP_GLOBAL_CREDENTIAL_OWNER`) or a user id string (`mcpCallerFor(user)`).

- `global` → `/data/config/mcp-credentials.json`. A user → `<userDir>/mcp-credentials.json`; the bootstrap admin has no user dir and uses `/data/config/mcp-credentials.own.json` (`mcpUserCredentialStoreOptions`).
- Per server the file holds encrypted `placeholders`, the encrypted pi-mcp `oauth` state JSON (client registration, tokens, pending sign-in) and, for `global` only, `oauthClientSecret`. Mode `0600`, atomic writes.
- **Deliberately separate from `secrets.json`**: general secrets are injected into every shell environment; MCP credentials must never be.
- The owner → store mapping needs the database, so core registers it at runtime: `setMcpOwnerStoreLookup` / `setMcpOwnerStoreList` (from `runtime-composition.ts`). Unknown or deleted users resolve to `null` (no store).
- Cleanup helpers: `deleteMcpCredentialsEverywhere` (server deleted), `renameMcpCredentialsEverywhere` (server renamed), `deleteAllMcpCredentials` (user deleted), and the backend removes personal credentials when a server switches to `shared`.
- APIs never return values: `getMcpPlaceholderStatus` gives masked status; `countMcpOwnCredentials` gives admins a count only.
- Reads take a `strict` flag. Status views read leniently (an undecryptable value is logged and shown as unset). `resolveMcpCredential` reads the caller's own store strictly and throws `McpCredentialUnreadableError`, so `per_user_or_shared` never falls back to the shared account because the own credential is unreadable. `getUsableServers` leaves such servers out of the prompt, `connect` rejects, and the `/me` view shows the server as failed with the error.

### The three modes (`resolveMcpCredential`)

| Mode | Caller is a user | Caller is `global` (no user) |
|---|---|---|
| `shared` | global | global |
| `per_user` | own only; incomplete → unavailable | unavailable |
| `per_user_or_shared` | own if complete (`hasCompleteMcpCredential`), else global | global |

A server without placeholders and without OAuth always resolves to `global`. "Complete" means every placeholder has a value, or the OAuth state has an access token (a started but unfinished sign-in does not count). The result carries the effective `owner`, which keys the connection.

## Connection manager (`mcp-connection-manager.ts`)

One process-wide `McpConnectionManager` (`getMcpConnectionManager`), with one **slot per (server, effective owner)**. Shared servers therefore have a single `global` connection for all users; personal servers one per user.

- `connect(server, caller)` resolves the credential, picks the slot and dedupes concurrent connects (`pending`). Incomplete credential → state `needs_credential` (an open connection of that slot is closed, never reused) and `McpServerUnavailableError` whose text names *Settings → MCP* for personal modes. A 401/auth-required on an OAuth server → `needs_sign_in`.
- `warmUp()` connects `global` slots of enabled non-`per_user` servers in the background at startup; personal slots connect lazily. A failing server is logged and never stops the others (`warmUp`/`reload` also survive a throwing credential lookup).
- The admin view of a `per_user` server uses `getPerUserConnectionInfo`: connected (with tools) while any user's slot is open. Admin **Test connection** of a `per_user` server uses the admin's own credential and OAuth state.
- Personal slots close after `MCP_DEFAULT_IDLE_TIMEOUT_MS` (10 min) without calls; `track()` keeps a slot open while calls run. `global` slots never idle-close.
- `track()` also reacts to failed calls: `McpSessionExpiredError` drops the slot so the next call reconnects; an auth failure closes the connection and sets `needs_sign_in` (OAuth) or `failed`. The failed call is never replayed, since it may have had side effects.
- `reload()` re-reads config and credentials and closes slots whose server entry, effective owner or credential hash changed, or whose credential is no longer complete (an OAuth-only credential has an empty placeholder hash before and after losing its tokens). The backend calls it after every config or credential write, so changes apply without restart and a credential set mid-session works in the next script.
- Transient connect errors (network `TypeError`, retryable HTTP statuses) are retried with backoff. Request timeout = `server.timeoutMs ?? 60 s`.
- stdio servers start with `cwd` relative to the owner's workspace (`resolveWorkspace(owner)`, wired to `UserScope.paths.workspace` in `runtime-composition.ts`; the shared workspace for `global`), and the workspace is announced as MCP root. stderr tail is kept for diagnostics.
- `test(server, values, owner)` opens a temporary, untracked connection for *Test connection*; it never touches saved slots.
- `tools/list_changed` notifications refresh the tool list and fire `onToolsChanged`. One `listTools` runs per connection at a time and at most one more is queued, so a burst cannot pile up requests or let an older answer win.
- `getUsableServers(owner)` = enabled servers whose credential resolves complete for that caller; used for the prompt section.

## Script-only tools and discovery (`mcp-tools.ts`)

MCP tools are never in the provider tool list (prompt cache, request size). `createMcpScriptToolSource(manager, getOwner)` is a `ScriptToolSource` that codemode resolves **per script run**:

- It connects only the servers a script may need: all enabled servers if the source uses a discovery global (`searchTools`, `describeTool`, `describeNamespace`, `ALL_TOOLS`), otherwise those whose namespace appears in the source. Each connect is capped by `connectTimeoutMs`, and the wait is aborted by the run's signal. Codemode counts the wait against the script's `timeout_ms`: it aborts discovery at the deadline and gives the sandbox only the remaining time.
- Tools are adapted to `NamespacedAgentTool`s named `mcp__<server>__<tool>` (pi-mcp `createMcpToolName`, collision-safe) with namespace = server, carrying the admin description and the server's `instructions` for `describeNamespace`. Hidden tools are filtered here, so they are neither discoverable nor callable.
- A failed server yields stub tools for the names the script references that throw `MCP server "x" is unavailable: …`, so the script gets a precise error instead of `undefined is not a function`.
- `execute` reconnects through the manager on every call (handles restarts/reloads), re-checks `hiddenTools` of the current entry (a script may outlive an admin change), and returns limited LLM content plus `structuredContent`.
- `getOwner` returns the caller of the runtime (chat user, task owner, or `global` for runs without a user). Background tasks get the source unless the cronjob's tool override disables `codemode`; memory consolidation never gets codemode.

## Prompt section (`mcp-prompt-section.ts`)

`<mcp_servers>` lists `getUsableServers(owner)` — so a `per_user` server without the user's credential is not listed. Text comes only from admin-written descriptions (never from the server, so a server cannot inject prompt text), cut at 250 chars per server and 4096 for the block, with an overflow line pointing at `searchTools()`. It is part of the session snapshot: changes apply from the next session or compaction (see `session-prompt-and-action-tools.md`). A broken config yields no section instead of a failed prompt build.

## OAuth sign-in (`mcp-oauth.ts`, backend `api/modules/mcp/service.ts`)

- State per (server, owner) lives in that owner's credential store via `createMcpOAuthStore`. The state records the server URL in pi-mcp's canonical form (`String(new URL(url))`), so comparisons go through `canonicalMcpUrl`; `loadMcpOAuthState` ignores state saved for another URL, a store never overwrites state of another URL (a test against a changed URL keeps its state in memory), and changing a server's URL deletes all its OAuth state. Switching a server to `shared` deletes everyone's personal credentials for it; token refreshes are serialized per (server, owner) because rotating refresh tokens break under parallel refresh. Sign-out (`deleteMcpOAuthState`) takes the same lock, so a refresh already running cannot save its tokens after the deletion.
- Client: dynamic client registration as "Axiom", or a pre-registered `oauth.clientId` (+ secret from the `global` store, + scope).
- Two-step flow: `start` returns the authorization URL (or `authorized` if stored tokens refresh), `complete` exchanges the code. The backend keeps the pending sign-in in memory keyed by `loginId` and bound to the starting user. Every lookup (status poll, pasted URL, callback) first drops sign-ins older than 15 minutes.
- Redirect target: `<origin>/api/mcp/oauth/callback` when the browser origin is HTTPS or localhost; otherwise `http://127.0.0.1/callback` and the user pastes the redirected URL (`mcpOAuthResponseFromUrl` checks path and `state`).
- Admin endpoints (`/api/mcp/servers/:name/oauth/*`) sign in as `global`; user endpoints (`/api/mcp/me/servers/:name/oauth/*`) as the user, only for servers in a personal mode.

## Backend surface

`api/modules/mcp`: admin CRUD, enable/disable, credentials, test, import (`dryRun` preview, `replace` list; imported servers are `shared`, OAuth client secrets are dropped from snippets), and `/me/servers` for every user (list, own credentials, own sign-in). Create and update accept `credentials` with the entry and write both before the single `reload()`, so a server never starts with the new config and stale values. Update and import-replace share `reconcileCredentials` (OAuth state of another URL, personal credentials of a now `shared` server). Import marks only `McpServerConfigError`s as invalid entries; file system errors fail the request. Every write ends with `connections().reload()`. User deletion (`routes/users.ts`) removes the user's credential file.

## Deployment

The Docker image ships Node (`npx`) and `uv`/`uvx` in `/usr/local/bin` so common stdio servers start as the service user.

## Tests

`mcp.test.ts` (config, connections, discovery, idle), `mcp-per-user.test.ts` (mode matrix, per-user connections, runs without a user), `mcp-own-or-shared.test.ts`, `mcp-prompt-section.test.ts`, `mcp-resilience.test.ts` (broken config, canonical URLs, sign-out vs. refresh, unreadable credentials, expired sessions, lost auth, hidden-tool recheck, list refresh, cancelled discovery); backend `route.test.ts` and `oauth.test.ts`.
