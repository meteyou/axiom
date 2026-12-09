import type { McpCredentialValues, McpUserServer } from '~/api/mcp'

/** Placeholder names the user enters a value for; shared servers are read-only. */
export function personalCredentialInputs(server: Pick<McpUserServer, 'credentialMode' | 'placeholders'>): string[] {
  if (server.credentialMode === 'shared') return []
  return server.placeholders.map(placeholder => placeholder.name)
}

/** Only the fields the user typed into; empty fields keep the stored value. */
export function personalCredentialPayload(inputs: Record<string, string>, names: readonly string[]): McpCredentialValues {
  const values: McpCredentialValues = {}
  for (const name of names) {
    if (inputs[name]) values[name] = inputs[name]!
  }
  return values
}
