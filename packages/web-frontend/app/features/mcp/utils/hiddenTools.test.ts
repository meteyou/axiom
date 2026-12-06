import { describe, expect, it } from 'vitest'
import { isToolHidden, setToolHidden } from './hiddenTools'

describe('hidden MCP tools', () => {
  it('lets an exact name win over a pattern', () => {
    expect(isToolHidden(['delete_*'], 'delete_repo')).toBe(true)
    expect(isToolHidden(['delete_*', '!delete_repo'], 'delete_repo')).toBe(false)
    expect(isToolHidden(['delete_repo'], 'delete_repos')).toBe(false)
  })

  it('toggles a tool with the smallest change to the list', () => {
    expect(setToolHidden([], 'a', true)).toEqual(['a'])
    expect(setToolHidden(['a'], 'a', false)).toEqual([])
    expect(setToolHidden(['a*'], 'ab', false)).toEqual(['a*', '!ab'])
    expect(setToolHidden(['a*', '!ab'], 'ab', true)).toEqual(['a*'])
  })
})
