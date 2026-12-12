# MCP Servers

The [Model Context Protocol](https://modelcontextprotocol.io) (MCP) is an open standard for connecting tools to AI agents. An MCP server offers a set of tools — for example a GitHub server with `create_issue` and `list_pull_requests`. Axiom connects to the MCP servers an admin configures and lets the agent call their tools from [codemode](./codemode) scripts.

> Admins manage servers on the [MCP servers page](../web-ui/mcp). Every user sets their own credentials under [Settings → MCP](../settings/mcp). This page explains how it works.

## Server types

- **stdio** — a local program that Axiom starts with a command (for example `npx -y @modelcontextprotocol/server-github` or `uvx mcp-server-fetch`) and talks to over standard input and output. The Docker image ships `npx` and `uvx`. The program runs as the Axiom service user, with the user's workspace as its working directory.
- **HTTP** — a remote server reached by URL over the streamable HTTP transport. The older SSE transport is not supported. HTTP servers authenticate with headers (for example `Authorization: Bearer ${TOKEN}`) or with [OAuth sign-in](#oauth-sign-in).

Only admins can add, change or remove servers.

## How the agent uses MCP tools

MCP tools are not added to the agent's regular tool list. The agent calls them from codemode scripts, so adding servers does not grow every request:

- Each tool is named `mcp__<server>__<tool>`, for example `mcp__github__create_issue`. A `-` in the server name becomes `_`.
- In a script, the agent finds tools with `searchTools()`, inspects one with `describeTool()` and calls it with `await tools.mcp__github__create_issue({ ... })`.
- A call resolves to the server's full result.
- The agent learns which servers exist from the [`<mcp_servers>` block](./system-prompt#mcp-servers-connected-mcp-servers) of its system prompt: one line per server it can use, with the namespace and the description written in the server form. Changes to servers show up there from the next session.
- [Hidden tools](../web-ui/mcp#hiding-tools) are never offered to the agent.

The chat agent and background tasks (user tasks, cronjobs, heartbeat) can use MCP servers. A cronjob that has codemode switched off in its [tool overrides](../web-ui/cronjobs#tool-overrides) cannot. Memory consolidation never can.

## Credentials

Secret values do not belong in the configuration file. Write a placeholder such as `${GITHUB_TOKEN}` in an environment variable (stdio) or header (HTTP) value; the form then asks for its value. Values are stored encrypted in a separate credential store, never shown again in full, and never put into the shell environment of the agent.

### Credential modes

Each server has one of three credential modes:

| Mode | Who uses which credential |
|---|---|
| **One credential for everyone** (`shared`, default) | Every user works with the values the admin sets on the MCP servers page. |
| **Each user sets their own** (`per_user`) | Every user enters their own values under [Settings → MCP](../settings/mcp). A user without their own credential cannot use the server; it is not listed in their prompt, and a call names the settings tab. |
| **Own credential, otherwise the shared one** (`per_user_or_shared`) | Users may enter their own values; everyone else works with the shared values. |

- A server without placeholders and without OAuth needs no credential and behaves as `shared` in every mode.
- A personal credential counts only when it is complete: all placeholders have a value, or the OAuth sign-in has finished.
- Background tasks and cronjobs use their owner's credentials. A run that belongs to no user only uses shared credentials; `per_user` servers are unavailable there.
- Admins see how many users have set their own credential for a server, never the values.
- Changing a server's mode to `shared` removes the personal credentials and sign-ins of all users for it. Changing an HTTP server's URL removes all its OAuth sign-ins, shared and personal: tokens are never sent to a different URL. Deleting a server removes its shared and personal credentials. Deleting a user removes that user's personal credentials.
- Credentials set or changed mid-session apply from the next script.
- A personal credential that can no longer be decrypted (for example after `ENCRYPTION_KEY` changed) makes the server fail with an error for that user. Axiom does not fall back to the shared credential; set the personal one again.

### OAuth sign-in

HTTP servers without an `Authorization` header sign in with OAuth. Axiom registers itself with the service as "Axiom" automatically. For services that do not allow that, the admin enters a pre-registered client ID, an optional client secret and an optional scope in the server form.

- In `shared` mode the admin signs in once on the MCP servers page, on behalf of the instance.
- In the personal modes every user signs in with their own account under [Settings → MCP](../settings/mcp).
- Axiom stores the tokens encrypted and refreshes them on its own. When a token can no longer be refreshed, the server shows **Needs sign-in** until someone signs in again.

How the browser returns to Axiom depends on how you reach it:

- **HTTPS or `localhost`** — the sign-in page redirects back to Axiom and the dialog completes on its own.
- **Plain HTTP on another address** (for example `http://192.168.1.20:3000`) — services do not accept such redirect addresses, so the sign-in redirects to `http://127.0.0.1/callback`, which does not load. Copy the full URL from the address bar of that tab and paste it into the sign-in dialog (**Redirected URL**), then click **Complete sign-in**.

## Connections

- Shared connections of enabled servers are started in the background when Axiom starts. Any server is also started on first use.
- Servers in a personal mode get one connection per user, with that user's credential. Shared servers use one connection for everyone.
- A personal connection that has been idle for 10 minutes is closed and reopened on the next call.
- When a server stops or ends its session, Axiom reconnects on the next call. The call that failed is not repeated, since it may already have had an effect. Short network errors are retried.
- Each request may take 60 seconds by default; the server form changes that per server.
- Changes on the MCP servers page apply immediately, without a restart: adding a server starts it, editing restarts it, disabling stops it and removes its tools, deleting stops and removes it.
- A server that fails to start is shown as **Failed** with the error. The agent gets an error naming the server if it calls one of its tools.

## Security

- **A stdio server is arbitrary command execution** as the operating-system user Axiom runs as, with access to the same files as the agent's shell. Add only servers you trust, from sources you trust. `npx -y` and `uvx` download the latest package version on start; pin a version (`package@1.2.3`) if that matters to you.
- **Credentials of stdio servers are not secret from users with shell access.** A stdio server receives its credential in its environment, and every user can run shell commands as the same operating-system user (see [Multi-User](./multi-user)). This applies to personal credentials too: while a user's personal stdio connection is open (up to 10 idle minutes), other users can read its environment. Personal credentials only stay private for HTTP servers, which receive them as request headers or OAuth tokens. For sensitive services, use an HTTP server in a personal credential mode.
- Tool results come from an external service and may contain text that looks like instructions. Hide destructive tools you don't want the agent to call.

## Configuration file

Servers are stored in `/data/config/mcp-servers.json` in the common `mcpServers` format, so entries can be copied from other MCP clients — or pasted into the [import dialog](../web-ui/mcp#importing-servers):

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_TOKEN}" },
      "credentialMode": "per_user",
      "description": "GitHub issues and pull requests of our repos"
    },
    "linear": {
      "type": "http",
      "url": "https://mcp.linear.app/mcp"
    }
  }
}
```

| Field | Meaning |
|---|---|
| `command` | Program to start (stdio). |
| `args` | Arguments, as a list (stdio). |
| `env` | Environment variables (stdio). `${NAME}` is a placeholder for a credential. |
| `cwd` | Working directory (stdio). Relative paths resolve against the workspace. |
| `url` | Endpoint of an HTTP server. `type: "http"` is optional when `url` is set. |
| `headers` | HTTP headers. `${NAME}` is a placeholder for a credential. |
| `oauth` | `{ "clientId", "scope" }` of a pre-registered OAuth client (HTTP). The client secret is kept in the credential store. |
| `credentialMode` | `shared` (default), `per_user` or `per_user_or_shared`. |
| `hiddenTools` | Tools the agent may not use: names, patterns with `*`, or `!name` to keep a tool a pattern hides. |
| `timeout` | Request timeout in seconds. Default 60. |
| `enabled` | `false` keeps the server configured but stopped. |
| `description` | Shown to the agent in `<mcp_servers>`; cut at 250 characters. |

Server names may contain letters, digits, `_` and `-`, up to 48 characters; longer names would cut the server name out of long tool names. Two names that differ only in `-` and `_` (such as `my-server` and `my_server`) are not allowed, because they would produce the same tool names. Values starting with `!` (command substitution in some clients) are not supported.

Credentials live in `/data/config/mcp-credentials.json` (shared) and in each user's `mcp-credentials.json` (personal), see [File Paths](../reference/file-paths).

The web UI keeps fields it does not manage when it saves an entry. If you edit the file by hand, changes take effect after a restart.
