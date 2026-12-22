import {
  FALLBACK_MODEL_LIMITS,
  type ModelThinkingLevelMapContract,
  type ProviderModelContract,
  type ProviderModelDefaultsContract,
  type ProviderModelUpdatePayloadContract,
} from '@axiom/core/contracts'
import {
  rowsToThinkingMap,
  thinkingMapsEqual,
  thinkingMapToRows,
  type ImportedModelSpec,
  type ThinkingLevelRow,
} from './modelSpecForm'

export const LIMIT_FIELDS = ['contextWindow', 'maxTokens'] as const
export const COST_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const
type LimitField = (typeof LIMIT_FIELDS)[number]
type CostField = (typeof COST_FIELDS)[number]
export type ModelNumberField = LimitField | CostField
export type ModelSettingsField = ModelNumberField | 'name' | 'imageInput' | 'reasoning' | 'thinking'

export interface ModelSettingsForm {
  name: string
  description: string
  /** Raw input text; empty means "use the default". */
  numbers: Record<ModelNumberField, string>
  imageInput: boolean
  reasoning: boolean
  thinkingRows: ThinkingLevelRow[]
  /** `off` entry of the thinking level map; not editable, but must survive a save. */
  thinkingOff: string | null | undefined
}

export function fallbackModelDefaults(name: string): ProviderModelDefaultsContract {
  return {
    name,
    ...FALLBACK_MODEL_LIMITS,
    reasoning: false,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
}

const toText = (value: number | undefined) => (value === undefined ? '' : String(value))

function thinkingState(map: ModelThinkingLevelMapContract | undefined) {
  return { thinkingRows: thinkingMapToRows(map), thinkingOff: map?.off }
}

function normalizedThinkingMap(state: Pick<ModelSettingsForm, 'thinkingRows' | 'thinkingOff'>): ModelThinkingLevelMapContract {
  return rowsToThinkingMap(state.thinkingRows, { off: state.thinkingOff }) ?? {}
}

export function createModelSettingsForm(
  entry: ProviderModelContract | undefined,
  defaults: ProviderModelDefaultsContract,
): ModelSettingsForm {
  return {
    name: entry?.name ?? '',
    description: entry?.description ?? '',
    numbers: {
      contextWindow: toText(entry?.contextWindow),
      maxTokens: toText(entry?.maxTokens),
      input: toText(entry?.cost?.input),
      output: toText(entry?.cost?.output),
      cacheRead: toText(entry?.cost?.cacheRead),
      cacheWrite: toText(entry?.cost?.cacheWrite),
    },
    imageInput: (entry?.input ?? defaults.input).includes('image'),
    reasoning: entry?.reasoning ?? defaults.reasoning,
    ...thinkingState(entry?.thinkingLevelMap ?? defaults.thinkingLevelMap),
  }
}

/** The new id may be unknown to every catalog, so the source's effective values become own values. */
export function createDuplicateModelForm(
  source: ModelSettingsForm,
  defaults: ProviderModelDefaultsContract,
): ModelSettingsForm {
  const numbers = { ...source.numbers }
  for (const field of LIMIT_FIELDS) numbers[field] ||= String(defaults[field])
  for (const field of COST_FIELDS) numbers[field] ||= defaults.cost[field] > 0 ? String(defaults.cost[field]) : ''
  return { ...source, name: '', numbers, thinkingRows: source.thinkingRows.map(row => ({ ...row })) }
}

export function invalidModelFields(form: ModelSettingsForm): Set<ModelNumberField> {
  const invalid = new Set<ModelNumberField>()
  for (const field of LIMIT_FIELDS) {
    const text = form.numbers[field].trim()
    if (text && !(Number.isInteger(Number(text)) && Number(text) > 0)) invalid.add(field)
  }
  for (const field of COST_FIELDS) {
    const text = form.numbers[field].trim()
    if (text && !(Number.isFinite(Number(text)) && Number(text) >= 0)) invalid.add(field)
  }
  return invalid
}

/** Fields that do not follow the defaults. */
export function ownModelFields(form: ModelSettingsForm, defaults: ProviderModelDefaultsContract): Set<ModelSettingsField> {
  const own = new Set<ModelSettingsField>()
  if (form.name.trim()) own.add('name')
  for (const field of [...LIMIT_FIELDS, ...COST_FIELDS]) {
    if (form.numbers[field].trim()) own.add(field)
  }
  if (form.imageInput !== defaults.input.includes('image')) own.add('imageInput')
  if (form.reasoning !== defaults.reasoning) own.add('reasoning')
  const defaultMap = normalizedThinkingMap(thinkingState(defaults.thinkingLevelMap))
  if (!thinkingMapsEqual(normalizedThinkingMap(form), defaultMap)) own.add('thinking')
  return own
}

export function resetModelField(
  form: ModelSettingsForm,
  field: ModelSettingsField,
  defaults: ProviderModelDefaultsContract,
): void {
  switch (field) {
    case 'name': form.name = ''; break
    case 'imageInput': form.imageInput = defaults.input.includes('image'); break
    case 'reasoning': form.reasoning = defaults.reasoning; break
    case 'thinking': Object.assign(form, thinkingState(defaults.thinkingLevelMap)); break
    default: form.numbers[field] = ''
  }
}

export function applyImportedSpec(form: ModelSettingsForm, spec: ImportedModelSpec): void {
  if (spec.name) form.name = spec.name
  for (const field of LIMIT_FIELDS) {
    if (spec[field] !== undefined) form.numbers[field] = String(spec[field])
  }
  for (const field of COST_FIELDS) {
    if (spec.cost?.[field] !== undefined) form.numbers[field] = String(spec.cost[field])
  }
  if (spec.input) form.imageInput = spec.input.includes('image')
  if (spec.reasoning !== undefined) form.reasoning = spec.reasoning
  if (spec.thinkingLevelMap) Object.assign(form, thinkingState(spec.thinkingLevelMap))
}

/** `null` removes a stored value; `undefined` means nothing to send. */
function valueChange<T>(next: T | undefined, stored: T | undefined): T | null | undefined {
  if (next === undefined) return stored === undefined ? undefined : null
  return next === stored ? undefined : next
}

function numberValue(form: ModelSettingsForm, field: ModelNumberField): number | undefined {
  const text = form.numbers[field].trim()
  return text ? Number(text) : undefined
}

export function buildModelPatch(
  form: ModelSettingsForm,
  entry: ProviderModelContract | undefined,
  defaults: ProviderModelDefaultsContract,
): ProviderModelUpdatePayloadContract {
  const own = ownModelFields(form, defaults)
  const patch: ProviderModelUpdatePayloadContract = { description: form.description }

  const name = form.name.trim()
  if (name !== (entry?.name ?? '')) patch.name = name

  for (const field of LIMIT_FIELDS) {
    const change = valueChange(numberValue(form, field), entry?.[field])
    if (change !== undefined) patch[field] = change
  }

  const cost: NonNullable<ProviderModelUpdatePayloadContract['cost']> = {}
  for (const field of COST_FIELDS) {
    const change = valueChange(numberValue(form, field), entry?.cost?.[field])
    if (change !== undefined) cost[field] = change
  }
  if (Object.keys(cost).length > 0) patch.cost = cost

  const imageInput = valueChange(own.has('imageInput') ? form.imageInput : undefined, entry?.input?.includes('image'))
  if (imageInput !== undefined) patch.input = imageInput === null ? null : imageInput ? ['text', 'image'] : ['text']

  const reasoning = valueChange(own.has('reasoning') ? form.reasoning : undefined, entry?.reasoning)
  if (reasoning !== undefined) patch.reasoning = reasoning

  if (!own.has('thinking')) {
    if (entry?.thinkingLevelMap) patch.thinkingLevelMap = null
  } else if (form.reasoning) {
    // An empty map is a real value here: it turns off levels the catalog maps.
    const map = normalizedThinkingMap(form)
    const stored = entry?.thinkingLevelMap && normalizedThinkingMap(thinkingState(entry.thinkingLevelMap))
    if (!stored || !thinkingMapsEqual(map, stored)) patch.thinkingLevelMap = map
  }
  return patch
}

/** Sends every field, so leftovers of a previously removed model with the same id cannot leak in. */
export function buildDuplicateModelPatch(form: ModelSettingsForm): ProviderModelUpdatePayloadContract {
  const number = (field: ModelNumberField) => numberValue(form, field) ?? null
  return {
    name: form.name.trim(),
    description: form.description,
    contextWindow: number('contextWindow'),
    maxTokens: number('maxTokens'),
    input: form.imageInput ? ['text', 'image'] : ['text'],
    reasoning: form.reasoning,
    thinkingLevelMap: form.reasoning ? normalizedThinkingMap(form) : null,
    cost: { input: number('input'), output: number('output'), cacheRead: number('cacheRead'), cacheWrite: number('cacheWrite') },
  }
}
