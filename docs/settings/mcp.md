# MCP

The **MCP** tab under **Settings** lists the [MCP servers](../concepts/mcp) your agent can use and lets you enter your own credentials for them. Every user has this tab, admins included.

## Server list

Each enabled server shows its credential mode and which credential your agent uses:

- **Shared credential, managed by the administrator** — nothing to do here.
- **Your own credential** — enter your values, or sign in. Until you do, your agent cannot use the server.
- **Your own credential, otherwise the shared one** — without your own values your agent uses the shared ones.

The status line says **using your credential**, **using the shared credential** or **no credential set**.

## Entering your own credential

Enter one value per field and save. Values are stored encrypted in your personal folder, visible only to you, and never shown again in full; admins only see how many users have set one. **Remove my credential** deletes them. Changes apply from the next script, also in a running chat.

## Signing in

Servers that use OAuth show **Sign in** instead of fields. The sign-in is yours alone: only your agent uses this connection.

1. Click **Sign in**, then **Open the sign-in page**, and sign in with the service in the new tab.
2. Over HTTPS or on `localhost` the dialog completes on its own.
3. Otherwise the tab ends on an address that does not load. Copy its full URL from the address bar, paste it into **Redirected URL** and click **Complete sign-in**.

**Sign out** removes your tokens.

Your background tasks and cronjobs use the same credentials and sign-ins as your chat.
