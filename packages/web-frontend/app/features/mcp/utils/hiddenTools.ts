/** Mirrors `isMcpToolHidden` in core: an exact entry or `!name` wins over a `*` pattern. */
export function isToolHidden(hiddenTools: readonly string[], toolName: string): boolean {
  if (hiddenTools.includes(`!${toolName}`)) return false
  if (hiddenTools.includes(toolName)) return true
  return hiddenTools.some(entry => entry.includes('*') && !entry.startsWith('!') && patternRegExp(entry).test(toolName))
}

function patternRegExp(pattern: string): RegExp {
  return new RegExp(`^${pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
}

export function setToolHidden(hiddenTools: readonly string[], toolName: string, hidden: boolean): string[] {
  let next = hiddenTools.filter(entry => entry !== toolName && entry !== `!${toolName}`)
  if (isToolHidden(next, toolName) !== hidden) next = [...next, hidden ? toolName : `!${toolName}`]
  return next
}
