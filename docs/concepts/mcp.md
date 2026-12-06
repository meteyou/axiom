# MCP Servers

The [Model Context Protocol](https://modelcontextprotocol.io) (MCP) is an open standard for connecting tools to AI agents. An MCP server is a program that offers a set of tools — for example a GitHub server with `create_issue` and `list_pull_requests`. Axiom connects to the MCP servers an admin configures and lets the agent call their tools.

> Manage servers on the [MCP servers page](../web-ui/mcp). This page explains how they work.

## Supported servers

Axiom currently supports **stdio** servers: local programs that Axiom starts with a command (for example `npx -y @modelcontextprotocol/server-github`) and talks to over standard input and output.

A stdio server is arbitrary command execution as the operating-system user Axiom runs as. That is why only admins can add, change or remove servers.

## How the agent uses MCP tools

MCP tools are not added to the agent's regular tool list. The agent calls them from [codemode](./codemode) scripts, so adding servers does not grow every request:

- Each tool is named `mcp__<server>__<tool>`, for example `mcp__github__create_issue`. A `-` in the server name becomes `_`.
- In a script, the agent finds tools with `searchTools()`, inspects one with `describeTool()` and calls it with `await tools.mcp__github__create_issue({ ... })`.
- A call resolves to the server's full result.
- The agent learns which servers exist from the [`<mcp_servers>` block](./system-prompt#mcp-servers-connected-mcp-servers) of its system prompt: one line per usable server with its namespace and the description written in the server form. Changes to servers show up there from the next session.

## Connections

- Enabled servers are started in the background when Axiom starts. A server is also started on first use.
- When a server stops, Axiom reconnects on the next call.
- Changes on the MCP servers page apply immediately, without a restart: adding a server starts it, editing restarts it, disabling stops it and removes its tools, deleting stops and removes it.
- A server that fails to start is shown as **Failed** with the error. The agent gets an error naming the server if it calls one of its tools.

## Configuration file

Servers are stored in `/data/config/mcp-servers.json` in the common `mcpServers` format, so entries can be copied from other MCP clients:

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_..." },
      "enabled": true
    }
  }
}
```

| Field | Meaning |
|---|---|
| `command` | Program to start. Required. |
| `args` | Arguments, as a list. |
| `env` | Environment variables for the server. Values are used literally. |
| `cwd` | Working directory. Relative paths resolve against the workspace. |
| `enabled` | `false` keeps the server configured but stopped. |
| `description` | Shown to the agent in `<mcp_servers>`; cut at 250 characters. |

Server names may contain letters, digits, `_` and `-`. Two names that differ only in `-` and `_` (such as `my-server` and `my_server`) are not allowed, because they would produce the same tool names.

The web UI keeps fields it does not manage when it saves an entry. If you edit the file by hand, changes take effect after a restart.
