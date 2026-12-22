import { describe, expect, it } from 'vitest'
import type { ProviderModelDefaultsContract } from '@axiom/core/contracts'
import {
  applyImportedSpec,
  buildDuplicateModelPatch,
  buildModelPatch,
  createDuplicateModelForm,
  createModelSettingsForm,
  fallbackModelDefaults,
  invalidModelFields,
  ownModelFields,
  resetModelField,
} from './modelSettingsForm'

const defaults: ProviderModelDefaultsContract = {
  name: 'Claude',
  contextWindow: 1_000_000,
  maxTokens: 64_000,
  reasoning: true,
  input: ['text', 'image'],
  thinkingLevelMap: { off: null, xhigh: 'xhigh' },
  cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 },
}

describe('buildModelPatch', () => {
  it('sends only the description for an untouched form', () => {
    const form = createModelSettingsForm(undefined, defaults)
    expect(ownModelFields(form, defaults).size).toBe(0)
    expect(buildModelPatch(form, undefined, defaults)).toEqual({ description: '' })
  })

  it('sends changed fields and null for cleared ones', () => {
    const entry = { id: 'c', name: 'Mine', maxTokens: 5, cost: { input: 1, output: 3 } }
    const form = createModelSettingsForm(entry, defaults)
    form.name = ''
    form.numbers.contextWindow = '200000'
    form.numbers.maxTokens = ''
    form.numbers.input = ''
    form.imageInput = false
    expect(buildModelPatch(form, entry, defaults)).toEqual({
      description: '',
      name: '',
      contextWindow: 200_000,
      maxTokens: null,
      input: ['text'],
      cost: { input: null },
    })
  })

  it('sends an empty map when a level only the catalog enables is unticked', () => {
    const catalog = { ...defaults, thinkingLevelMap: { xhigh: 'xhigh' } }
    const form = createModelSettingsForm(undefined, catalog)
    form.thinkingRows.find(row => row.level === 'xhigh')!.supported = false
    expect(buildModelPatch(form, undefined, catalog).thinkingLevelMap).toEqual({})
  })

  it('keeps the off entry of the catalog map', () => {
    const form = createModelSettingsForm(undefined, defaults)
    form.thinkingRows.find(row => row.level === 'max')!.supported = true
    expect(buildModelPatch(form, undefined, defaults).thinkingLevelMap).toEqual({ off: null, xhigh: 'xhigh', max: 'max' })
  })

  it('drops stored switches that match the defaults again', () => {
    const entry = { id: 'c', reasoning: false, input: ['text' as const], thinkingLevelMap: { max: 'max' } }
    const form = createModelSettingsForm(entry, defaults)
    for (const field of ownModelFields(form, defaults)) resetModelField(form, field, defaults)
    expect(ownModelFields(form, defaults).size).toBe(0)
    expect(buildModelPatch(form, entry, defaults)).toEqual({ description: '', reasoning: null, input: null, thinkingLevelMap: null })
  })
})

describe('duplicate', () => {
  it('turns the effective values of the source into own values', () => {
    const source = createModelSettingsForm({ id: 'c', name: 'Mine', description: 'Digest', cost: { input: 1 } }, defaults)
    const form = createDuplicateModelForm(source, defaults)
    expect(buildDuplicateModelPatch(form)).toEqual({
      name: '',
      description: 'Digest',
      contextWindow: 1_000_000,
      maxTokens: 64_000,
      reasoning: true,
      input: ['text', 'image'],
      thinkingLevelMap: { off: null, xhigh: 'xhigh' },
      cost: { input: 1, output: 10, cacheRead: 0.2, cacheWrite: null },
    })
  })
})

it('flags numbers the API would reject', () => {
  const form = createModelSettingsForm(undefined, defaults)
  form.numbers.contextWindow = '1.5'
  form.numbers.maxTokens = '0'
  form.numbers.input = '0'
  form.numbers.output = '-1'
  expect([...invalidModelFields(form)]).toEqual(['contextWindow', 'maxTokens', 'output'])
})

it('fills the form from an imported spec including the off level', () => {
  const unknown = fallbackModelDefaults('x')
  const form = createModelSettingsForm(undefined, unknown)
  applyImportedSpec(form, { maxTokens: 9, reasoning: true, input: ['text'], thinkingLevelMap: { off: null, max: 'max' }, cost: { input: 0 } })
  expect(buildModelPatch(form, undefined, unknown)).toEqual({
    description: '', maxTokens: 9, reasoning: true, input: ['text'], thinkingLevelMap: { off: null, max: 'max' }, cost: { input: 0 },
  })
})
