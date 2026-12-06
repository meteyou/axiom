# MCP Servers

The MCP servers page is where admins connect [MCP servers](../concepts/mcp) whose tools the agent can call from codemode scripts.

> **Admin only.** Regular users don't see this page.

## Server list

One row per configured server:

| Column | What it shows |
|---|---|
| **Name** | The server name. Its tools are named `mcp__<name>__<tool>`. |
| **Command** | The command and arguments Axiom starts. |
| **State** | **Connected**, **Connecting**, **Disconnected**, **Failed** or **Disabled**. A failed server shows the error text below the badge. |
| **Tools** | Number of tools the server offers while it is connected. |

While a server is connecting, the list refreshes on its own until the state settles.

Click a row to edit the server. The row menu also offers **Enable**/**Disable** and **Delete**.

## Adding or editing a server

Click **Add server** and fill in:

- **Name** — letters, digits, `_` and `-`. It may not differ from an existing name only in `-` and `_`.
- **Description for the agent** — optional, up to 250 characters. Shown in the agent's system prompt so it knows what the server is for; without one, the agent only sees the server name. Changes apply from the next session.
- **Command** — the program to start, for example `npx`. Required.
- **Arguments** — one argument per line.
- **Environment** — variables passed to the server, such as an access token. Values are used literally.
- **Working directory** — optional; relative paths resolve against the workspace.
- **Enabled** — disabled servers stay configured but are not started.

Saving applies the change immediately: a new server is started, an edited server is restarted, a disabled server is stopped and its tools disappear from the agent's tool search. Deleting a server stops it and removes it from the configuration file.

Invalid input is rejected with a message that names the problem, for example an invalid server name, a name that clashes with an existing one, or a missing command.
