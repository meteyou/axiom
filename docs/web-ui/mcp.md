# MCP Servers

The MCP servers page is where admins connect [MCP servers](../concepts/mcp) whose tools the agent can call from codemode scripts.

> **Admin only.** Regular users don't see this page. They set their own credentials under [Settings → MCP](../settings/mcp).

## Server list

One row per configured server:

| Column | What it shows |
|---|---|
| **Name** | The server name. Its tools are named `mcp__<name>__<tool>`. |
| **Command / URL** | The command and arguments Axiom starts, or the URL of an HTTP server. |
| **State** | **Connected**, **Connecting**, **Disconnected**, **Failed**, **Needs credential**, **Needs sign-in** or **Disabled**. A failed server shows the error text below the badge. |
| **Tools** | Number of tools the server offers while it is connected. |

The state is that of the shared connection. A server in the mode "Each user sets their own" has no shared connection; it shows **Connected** while at least one user's connection is open, otherwise **Disconnected**. For servers in a personal credential mode, the row also shows how many users have set their own credential.

While a server is connecting, the list refreshes on its own until the state settles.

Click a row to edit the server. The row menu also offers **Enable**/**Disable** and **Delete**.

## Adding or editing a server

Click **Add server**, choose the **Transport** and fill in:

- **Name** — letters, digits, `_` and `-`, at most 48 characters. It may not differ from an existing name only in `-` and `_`.
- **Description for the agent** — optional, up to 250 characters. Shown in the agent's system prompt so it knows what the server is for; without one, the agent only sees the server name. Changes apply from the next session.
- **Local (stdio)**:
  - **Command** — the program to start, for example `npx` or `uvx`. Required.
  - **Arguments** — one argument per line.
  - **Environment** — variables passed to the server.
  - **Working directory** — optional; relative paths resolve against the workspace.
- **Remote (HTTP)**:
  - **URL** — the streamable HTTP endpoint. Required.
  - **Headers** — for example `Authorization: Bearer ${TOKEN}`. Without an `Authorization` header the server signs in with OAuth.
  - **OAuth client** — only for services that do not let Axiom register itself: client ID, client secret and scope.
- **Credential mode** — see [Credential modes](../concepts/mcp#credential-modes).
- **Credentials** — one field per `${NAME}` placeholder in the environment or headers. Values are stored encrypted and never shown again; an empty field keeps the current value. In the mode "Each user sets their own" there are no shared values to enter.
- **Request timeout** — seconds one request may take. Default 60.
- **Hidden tools** — see [below](#hiding-tools).
- **Enabled** — disabled servers stay configured but are not started.

Write `${NAME}` for every secret instead of the value itself; only then is it stored encrypted and kept out of the configuration file.

::: warning Shared credentials
Users with shell access may be able to read the credentials of stdio servers, shared and personal ones. For sensitive services use an HTTP server in a personal mode. A stdio server runs as the Axiom service user — add only servers you trust. See [Security](../concepts/mcp#security).
:::

**Test connection** connects once with the values in the form, without saving. A server in the mode "Each user sets their own" is tested with your own credential from [Settings → MCP](../settings/mcp). It reports the number of tools or the error, with the server's error output (stderr) for stdio servers.

Saving applies the change immediately: a new server is started, an edited server is restarted, a disabled server is stopped and its tools disappear from the agent's tool search. Deleting a server stops it and removes it and its credentials.

Invalid input is rejected with a message that names the problem, for example an invalid server name, a name that clashes with an existing one, or a missing command.

## Hiding tools

The **Tools** list in the form shows the server's tools with their annotations (read-only, destructive, …) once the server is connected or tested. Switch a tool off to hide it from the agent; changes apply when you save.

**Hidden tools** takes one entry per line:

- a tool name, such as `delete_repository`,
- a pattern with `*`, such as `delete_*`,
- `!name` to keep a tool that a pattern hides.

An exact name wins over a pattern. Hidden tools are not offered to the agent and cannot be called from scripts.

## Signing in with OAuth

HTTP servers without an `Authorization` header show **Sign in**. The admin's sign-in is the shared one: every user without their own sign-in uses it. Users sign in with their own account under [Settings → MCP](../settings/mcp) when the server is in a personal credential mode.

1. Click **Sign in**, then **Open the sign-in page**. Sign in with the service in the new tab.
2. If you reach Axiom over HTTPS or on `localhost`, the dialog completes on its own.
3. Otherwise the new tab ends on an address that does not load (`http://127.0.0.1/callback?...`). Copy the full URL from its address bar, paste it into **Redirected URL** and click **Complete sign-in**.

A sign-in has to be completed within 15 minutes; after that, start it again.

**Sign in again** replaces the tokens, **Sign out** removes them.

## Importing servers

**Import** accepts an `mcpServers` snippet copied from another MCP client (Claude Desktop, Cursor, …). **Preview** shows each entry as **New**, **Replace**, **Already exists** or **Invalid**, with the credential inputs it uses. To overwrite an existing server, tick **Replace the existing server** for it. Imported servers use the shared credential mode; set the values of their placeholders in the server form afterwards. Replacing a server works like editing it: its users' personal credentials are removed when it was in a personal mode, and its OAuth sign-ins when the URL changes. Literal secrets in the snippet are kept as they are — replace them with `${NAME}` placeholders to store them encrypted.
