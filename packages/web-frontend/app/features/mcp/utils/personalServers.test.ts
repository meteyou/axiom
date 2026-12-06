import { describe, expect, it } from 'vitest'
import { personalCredentialInputs, personalCredentialPayload } from './personalServers'

const placeholders = [{ name: 'TOKEN', configured: false, maskedValue: '' }, { name: 'ORG', configured: true, maskedValue: 'ac…me' }]

describe('personal MCP servers', () => {
  it('shows shared servers read-only', () => {
    expect(personalCredentialInputs({ credentialMode: 'shared', placeholders })).toEqual([])
  })

  it('offers one input per placeholder of a per_user server', () => {
    expect(personalCredentialInputs({ credentialMode: 'per_user', placeholders })).toEqual(['TOKEN', 'ORG'])
    expect(personalCredentialInputs({ credentialMode: 'per_user', placeholders: [] })).toEqual([])
  })

  it('sends only filled-in values', () => {
    expect(personalCredentialPayload({ TOKEN: 'abc', ORG: '' }, ['TOKEN', 'ORG'])).toEqual({ TOKEN: 'abc' })
  })
})
