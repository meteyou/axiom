import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { __setPiCatalogForTests, __setRadiusCatalogForTests, addOAuthProvider, addProvider, getAvailableModels, ImageProviderAuthError, initDatabase, loadProviders, updateProvider, updateProviderModel } from '@axiom/core'
import { mapProvidersListResponse } from './mapper.js'
import {
  createProvidersService,
  ProvidersNotFoundError,
  ProvidersValidationError,
} from './service.js'

let tempDataDir: string
let previousDataDir: string | undefined

beforeAll(() => {
  previousDataDir = process.env.DATA_DIR
})

afterAll(() => {
  if (previousDataDir === undefined) {
    delete process.env.DATA_DIR
  } else {
    process.env.DATA_DIR = previousDataDir
  }
})

beforeEach(() => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-providers-service-'))
  process.env.DATA_DIR = tempDataDir
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(tempDataDir, { recursive: true, force: true })
})

describe('getLiveModels (dynamic catalog)', () => {
  function createOpenRouterProvider() {
    return addProvider({
      name: 'OpenRouter',
      providerType: 'openrouter',
      apiKey: 'sk-openrouter-test',
      enabledModels: [],
    })
  }

  it('returns the live /models list, sorted and deduped, replacing the curated catalog', async () => {
    const provider = createOpenRouterProvider()

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ data: [{ id: 'z/model-two' }, { id: 'a/model-one' }, { id: 'a/model-one' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const service = createProvidersService()
    const models = await service.getLiveModels(provider.id)

    expect(models).toEqual([
      { id: 'a/model-one', name: 'a/model-one' },
      { id: 'z/model-two', name: 'z/model-two' },
    ])
  })

  it('maps display name, context window and per-1M-token cost from the live response', async () => {
    const provider = createOpenRouterProvider()

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {
              id: 'a/model-one',
              name: 'Model One',
              context_length: 1048576,
              pricing: {
                prompt: '0.0000001',
                completion: '0.0000004',
                input_cache_read: '0.00000001',
                input_cache_write: '0.000000125',
              },
            },
            { id: 'b/no-metadata', pricing: { prompt: '-1', completion: '-1' } },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const service = createProvidersService()
    const models = await service.getLiveModels(provider.id)

    expect(models).toEqual([
      {
        id: 'a/model-one',
        name: 'Model One',
        contextWindow: 1048576,
        cost: { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.125 },
      },
      { id: 'b/no-metadata', name: 'b/no-metadata' },
    ])
  })

  it('falls back to the curated catalog when the live fetch fails', async () => {
    const provider = createOpenRouterProvider()

    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'))

    const service = createProvidersService()
    const models = await service.getLiveModels(provider.id)

    expect(models).toEqual(getAvailableModels('openrouter'))
    expect(models.length).toBeGreaterThan(0)
  })

  it('serves a custom provider catalog live from its base URL', async () => {
    const provider = addProvider({
      name: 'Custom',
      providerType: 'custom-openai-completions',
      baseUrl: 'https://llm.example.com/v1',
      apiKey: 'sk-custom',
      enabledModels: [],
    })

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'local/model' }] }), { status: 200 }),
    )

    const service = createProvidersService()
    const models = await service.getLiveModels(provider.id)

    expect(models).toEqual([{ id: 'local/model', name: 'local/model' }])
    expect(fetchSpy.mock.calls[0]?.[0]).toBe('https://llm.example.com/v1/models')
  })

  it('maps LiteLLM-style token limits and skips non-chat models', async () => {
    const provider = addProvider({
      name: 'LiteLLM',
      providerType: 'custom-openai-completions',
      baseUrl: 'https://llm.example.com/v1',
      enabledModels: [],
    })

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({
        data: [
          { id: 'DeepSeek-V4-Flash', mode: 'chat', max_input_tokens: 1_000_000, max_output_tokens: 393_216 },
          { id: 'text-embedding-3', mode: 'embedding', max_input_tokens: 8191 },
        ],
      }), { status: 200 }),
    )

    const models = await createProvidersService().getLiveModels(provider.id)

    expect(models).toEqual([
      { id: 'DeepSeek-V4-Flash', name: 'DeepSeek-V4-Flash', contextWindow: 1_000_000, maxTokens: 393_216 },
    ])
  })

  it('lists anthropic-style custom providers via /v1/models with x-api-key', async () => {
    const provider = addProvider({
      name: 'Anthropic proxy',
      providerType: 'custom-anthropic-messages',
      baseUrl: 'https://proxy.example.com/anthropic',
      apiKey: 'sk-proxy',
      enabledModels: [],
    })

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'claude-x', display_name: 'Claude X', type: 'model' }] }), { status: 200 }),
    )

    const models = await createProvidersService().getLiveModels(provider.id)

    expect(models).toEqual([{ id: 'claude-x', name: 'Claude X' }])
    const [url, init] = fetchSpy.mock.calls[0]!
    expect(url).toBe('https://proxy.example.com/anthropic/v1/models')
    expect((init as RequestInit).headers).toMatchObject({ 'x-api-key': 'sk-proxy', 'anthropic-version': '2023-06-01' })
  })

  it('propagates the live fetch error when there is no catalog to fall back to', async () => {
    const provider = addProvider({
      name: 'Custom',
      providerType: 'custom-openai-completions',
      baseUrl: 'https://llm.example.com/v1',
      enabledModels: [],
    })

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('nope', { status: 401 }))

    const service = createProvidersService()
    await expect(service.getLiveModels(provider.id)).rejects.toThrow('HTTP 401')
  })

  it('rejects provider types that do not use a dynamic catalog', async () => {
    const provider = addProvider({
      name: 'OpenAI',
      providerType: 'openai',
      apiKey: 'sk-openai-test',
      enabledModels: [],
    })

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const service = createProvidersService()

    await expect(service.getLiveModels(provider.id)).rejects.toBeInstanceOf(ProvidersValidationError)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('rejects an unknown provider id', async () => {
    const service = createProvidersService()
    await expect(service.getLiveModels('does-not-exist')).rejects.toBeInstanceOf(ProvidersNotFoundError)
  })
})

describe('getModelsByProviderType (Radius)', () => {
  const kimi = {
    id: 'kimi-k3',
    name: 'Kimi K3',
    reasoning: true,
    input: ['text'] as ('text' | 'image')[],
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
  }
  const staleAuthenticatedCatalog = {
    checkedAt: Date.now() - 7 * 60 * 60 * 1000,
    baseUrl: 'https://radius.pi.dev/v1',
    models: [kimi, { ...kimi, id: 'org/private-model', name: 'Private' }],
    authenticated: true,
  }

  afterEach(() => {
    __setRadiusCatalogForTests(undefined)
  })

  it('uses the configured Radius provider credential for the refresh', async () => {
    addProvider({ name: 'Radius', providerType: 'radius-api-key', apiKey: 'org-key', enabledModels: [] })
    __setRadiusCatalogForTests(staleAuthenticatedCatalog)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ baseUrl: 'https://radius.pi.dev/v1', models: [kimi] }), { status: 200 }),
    )

    const models = await createProvidersService().getModelsByProviderType('radius')

    expect(models.map(m => m.id)).toEqual(['kimi-k3'])
    const headers = (fetchSpy.mock.calls[0]![1] as RequestInit).headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer org-key')
  })

  it('falls back to the cached catalog when the refresh fails', async () => {
    __setRadiusCatalogForTests(staleAuthenticatedCatalog)
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const models = await createProvidersService().getModelsByProviderType('radius')

    expect(models.map(m => m.id)).toEqual(['kimi-k3', 'org/private-model'])
  })

  it('fails when the refresh fails and no catalog is cached', async () => {
    __setRadiusCatalogForTests(null)
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'))

    await expect(createProvidersService().getModelsByProviderType('radius')).rejects.toThrow(/network down/)
  })
})

describe('refreshModelCatalogs', () => {
  afterEach(() => __setPiCatalogForTests(undefined))

  it('refreshes each pi catalog once and reports new and missing models per provider', async () => {
    __setPiCatalogForTests(undefined)
    addProvider({ name: 'Anthropic API', providerType: 'anthropic', apiKey: 'sk-ant', enabledModels: ['custom-model'] })
    addOAuthProvider({
      name: 'Claude Max',
      providerType: 'anthropic-oauth',
      enabledModels: ['claude-sonnet-4-6', 'claude-retired-1'],
      oauthCredentials: { access: 'a', refresh: 'r', expires: Date.now() + 60_000 },
    })
    addProvider({ name: 'Local', providerType: 'custom-openai-completions', baseUrl: 'http://localhost:1234/v1', enabledModels: ['x'] })

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify([
      {
        id: 'claude-future-9', name: 'Claude Future 9', api: 'anthropic-messages', provider: 'anthropic',
        baseUrl: 'https://api.anthropic.com', reasoning: true, input: ['text'], contextWindow: 1, maxTokens: 1,
        cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      },
    ]), { status: 200, headers: { 'Last-Modified': new Date().toUTCString() } }))

    const results = await createProvidersService().refreshModelCatalogs()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(results.map(r => r.providerName)).toEqual(['Anthropic API', 'Claude Max'])
    expect(results[0]).toMatchObject({ status: 'updated', addedModelIds: ['claude-future-9'], missingModelIds: [] })
    expect(results[1]).toMatchObject({ status: 'updated', missingModelIds: ['claude-retired-1'] })
  })
})

describe('image generation models', () => {
  const PNG_BASE64 = Buffer.from('png-bytes').toString('base64')

  function createOpenRouterProvider(enabledImageModels: string[] = []) {
    const provider = addProvider({
      name: 'OpenRouter',
      providerType: 'openrouter',
      apiKey: 'test-key',
      enabledModels: ['qwen/qwen3.8-flash'],
    })
    if (enabledImageModels.length === 0) return provider
    return updateProvider(provider.id, { enabledImageModels })
  }

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  }

  it('lists the image catalog per provider type', () => {
    const service = createProvidersService()
    expect(service.getImageModelsByProviderType('openrouter').map(m => m.id)).toContain('recraft/recraft-v4.1-vector')
    expect(service.getImageModelsByProviderType('anthropic')).toEqual([])
  })

  it('hides image-only models from the live text model list', async () => {
    const provider = createOpenRouterProvider()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({
      data: [
        { id: 'openai/gpt-5-image-mini' },
        { id: 'google/gemini-3-pro-image' },
        { id: 'qwen/qwen3.8-flash' },
        { id: 'recraft/recraft-v4.1' },
        { id: 'vendor/brand-new-image-model', architecture: { output_modalities: ['image'] } },
      ],
    }))

    const models = await createProvidersService().getLiveModels(provider.id)

    expect(models.map(m => m.id)).toEqual(['google/gemini-3-pro-image', 'openai/gpt-5-image-mini', 'qwen/qwen3.8-flash'])
  })

  it('lists image models live and falls back to the bundled catalog when that fails', async () => {
    const provider = createOpenRouterProvider()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({
      data: [{ id: 'vendor/fresh-image', name: 'Fresh', architecture: { input_modalities: ['text'], output_modalities: ['image'] } }],
    }))
    const service = createProvidersService()

    expect(await service.getLiveImageModels(provider.id)).toEqual([{ id: 'vendor/fresh-image', name: 'Fresh', input: ['text'], output: ['image'] }])
    expect(String(fetchSpy.mock.calls[0]![0])).toBe('https://openrouter.ai/api/v1/models?output_modalities=image')

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchSpy.mockResolvedValueOnce(jsonResponse({ error: 'down' }, 503))
    expect((await service.getLiveImageModels(provider.id)).map(m => m.id)).toContain('recraft/recraft-v4.1-vector')
  })

  it('reports a rejected API key instead of falling back to the bundled image catalog', async () => {
    const provider = createOpenRouterProvider()
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({ error: 'unauthorized' }, 401))

    await expect(createProvidersService().getLiveImageModels(provider.id)).rejects.toBeInstanceOf(ImageProviderAuthError)
  })

  it('lists the ChatGPT image model of a Codex login without a request and rejects providers without images', async () => {
    const codex = addOAuthProvider({
      name: 'ChatGPT',
      providerType: 'openai-codex',
      enabledModels: [],
      oauthCredentials: { access: 'token', refresh: 'refresh', expires: Date.now() + 3_600_000 },
    })
    const anthropic = addProvider({ name: 'Claude', providerType: 'anthropic', apiKey: 'k', enabledModels: ['claude-sonnet-4-5'] })
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const service = createProvidersService()

    expect((await service.getLiveImageModels(codex.id)).map(m => m.id)).toEqual(['gpt-image-2'])
    expect(fetchSpy).not.toHaveBeenCalled()
    await expect(service.getLiveImageModels(anthropic.id)).rejects.toBeInstanceOf(ProvidersValidationError)
  })

  it('stores the enabled image models of a provider', () => {
    const provider = createOpenRouterProvider()
    const service = createProvidersService()

    service.updateProvider(provider.id, { enabledImageModels: ['recraft/recraft-v4.1'] })

    expect(loadProviders().providers.find(p => p.id === provider.id)!.enabledImageModels).toEqual(['recraft/recraft-v4.1'])
  })

  it('runs the free availability check instead of a chat request for image models', async () => {
    const provider = createOpenRouterProvider(['recraft/recraft-v4.1-vector'])
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).endsWith('/key')
      ? jsonResponse({ data: {} })
      : jsonResponse({ data: { architecture: { output_modalities: ['image'] }, endpoints: [{ name: 'Recraft' }] } }))

    const result = await createProvidersService().testProvider(provider.id, { modelId: 'recraft/recraft-v4.1-vector', modelType: 'image' })

    expect(result).toMatchObject({ success: true, modelId: 'recraft/recraft-v4.1-vector' })
    expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual(expect.arrayContaining([
      'https://openrouter.ai/api/v1/models/recraft/recraft-v4.1-vector/endpoints',
      'https://openrouter.ai/api/v1/key',
    ]))
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/chat/completions'))).toBe(false)
    expect(loadProviders().providers[0]!.modelStatuses?.['recraft/recraft-v4.1-vector']).toBe('connected')
  })

  it('rejects image checks for models that are not enabled as image models', async () => {
    const provider = createOpenRouterProvider()
    await expect(createProvidersService().testProvider(provider.id, { modelId: 'qwen/qwen3.8-flash', modelType: 'image' }))
      .rejects.toBeInstanceOf(ProvidersValidationError)
    await expect(createProvidersService().testImageModel(provider.id, 'recraft/recraft-v4.1'))
      .rejects.toBeInstanceOf(ProvidersValidationError)
  })

  it('generates a paid test image, returns a preview with the billed cost and books it on the user', async () => {
    const provider = createOpenRouterProvider(['recraft/recraft-v4.1'])
    const db = initDatabase(path.join(tempDataDir, 'test.db'))
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({
      id: 'gen-1',
      data: [{ b64_json: PNG_BASE64, media_type: 'image/webp' }],
      usage: { prompt_tokens: 10, completion_tokens: 100, total_tokens: 110, cost: 0.035 },
    }))

    const result = await createProvidersService({ db }).testImageModel(provider.id, 'recraft/recraft-v4.1', 7)

    expect(result).toMatchObject({
      success: true,
      modelId: 'recraft/recraft-v4.1',
      mimeType: 'image/webp',
      dataUrl: `data:image/webp;base64,${PNG_BASE64}`,
      costUsd: 0.035,
    })
    expect(db.prepare('SELECT model, estimated_cost, kind, user_id FROM token_usage').get()).toEqual({ model: 'recraft/recraft-v4.1', estimated_cost: 0.035, kind: 'image', user_id: 7 })
    db.close()
  })

  it('exposes image model specs and the preset capability in the list response', () => {
    createOpenRouterProvider(['recraft/recraft-v4.1-vector'])
    const { masked, decrypted } = createProvidersService().listProviders()
    const response = mapProvidersListResponse(masked, decrypted)

    expect(response.providers[0]!.enabledImageModels).toEqual(['recraft/recraft-v4.1-vector'])
    expect(response.providers[0]!.imageModelSpecs?.['recraft/recraft-v4.1-vector']).toMatchObject({ name: 'Recraft: Recraft V4.1 Vector', output: ['image'] })
    expect(response.providers[0]!.modelSpecs).not.toHaveProperty('recraft/recraft-v4.1-vector')
    expect(response.presets.openrouter).toMatchObject({ supportsImageModels: true, imageBilling: 'reported', liveImageCatalog: true, customImageModels: true })
    expect(response.presets.openai).toMatchObject({ supportsImageModels: true, imageBilling: 'estimated', liveImageCatalog: true })
    expect(response.presets['openai-codex']).toMatchObject({ supportsImageModels: true, imageBilling: 'subscription', liveImageCatalog: false, customImageModels: true })
    expect(response.presets.anthropic!.supportsImageModels).toBe(false)
    expect(response.presets.anthropic).not.toHaveProperty('imageBilling')
  })

  it('exposes model defaults without the own values the effective specs contain', () => {
    const provider = addProvider({ name: 'OpenAI', providerType: 'openai', apiKey: 'sk', enabledModels: ['gpt-5.5', 'brand-new'] })
    const list = () => {
      const { masked, decrypted } = createProvidersService().listProviders()
      return mapProvidersListResponse(masked, decrypted).providers.find(p => p.id === provider.id)!
    }
    const before = list().modelDefaults!['gpt-5.5']!
    updateProviderModel(provider.id, 'gpt-5.5', { contextWindow: 1_000, cost: { input: 99 } })

    const after = list()
    expect(after.modelSpecs!['gpt-5.5']!.contextWindow).toBe(1_000)
    expect(after.modelDefaults!['gpt-5.5']).toEqual(before)
    expect(after.modelDefaults!['brand-new']).toMatchObject({
      name: 'brand-new', contextWindow: 128_000, maxTokens: 16_384, reasoning: false, cost: { input: 0, output: 0 },
    })
  })

  it('exposes stored modalities, output prices and the average cost in the image model specs', () => {
    const provider = createOpenRouterProvider(['vendor/fresh-image', 'recraft/recraft-v4.1'])
    updateProviderModel(provider.id, 'vendor/fresh-image', { name: 'Fresh', input: ['text'], output: ['image', 'text'], cost: { output: 8.38 } })
    const openai = addProvider({ name: 'OpenAI', providerType: 'openai', apiKey: 'sk', enabledModels: ['gpt-5.5'] })
    updateProvider(openai.id, { enabledImageModels: ['gpt-image-1'] })
    const averages = vi.fn((providerName: string, model: string) =>
      providerName === 'openrouter' && model === 'recraft/recraft-v4.1' ? { usd: 0.035, images: 4 } : null)

    const { masked, decrypted } = createProvidersService().listProviders()
    const response = mapProvidersListResponse(masked, decrypted, undefined, averages)

    const openRouterSpecs = response.providers.find(p => p.id === provider.id)!.imageModelSpecs!
    expect(openRouterSpecs['vendor/fresh-image']).toEqual({ name: 'Fresh', input: ['text'], output: ['image', 'text'], outputCostPerMillion: 8.38 })
    expect(openRouterSpecs['recraft/recraft-v4.1']).toMatchObject({ averageCost: { usd: 0.035, images: 4 } })
    expect(openRouterSpecs['recraft/recraft-v4.1']).not.toHaveProperty('outputCostPerMillion')
    expect(response.providers.find(p => p.id === openai.id)!.imageModelSpecs?.['gpt-image-1'])
      .toMatchObject({ name: 'GPT Image 1', outputCostPerMillion: 40 })
  })

  it('stores custom ChatGPT image model ids and sends them as the request model', async () => {
    const accessToken = `h.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-1' } })).toString('base64url')}.s`
    const codex = addOAuthProvider({
      name: 'ChatGPT',
      providerType: 'openai-codex',
      enabledModels: [],
      oauthCredentials: { access: accessToken, refresh: 'refresh', expires: Date.now() + 3_600_000 },
    })
    const service = createProvidersService()
    service.updateProvider(codex.id, { enabledImageModels: ['gpt-image-2', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'] })
    updateProviderModel(codex.id, 'gpt-image-2.6-flare', { name: 'GPT Image 2.6 Flare' })

    const stored = loadProviders().providers.find(p => p.id === codex.id)!
    expect(stored.enabledImageModels).toEqual(['gpt-image-2', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'])
    expect(stored.enabledModels).toEqual([])
    const { masked, decrypted } = service.listProviders()
    const specs = mapProvidersListResponse(masked, decrypted).providers.find(p => p.id === codex.id)!.imageModelSpecs!
    expect(specs['gpt-image-2.6-flare']).toEqual({ name: 'GPT Image 2.6 Flare', input: ['text', 'image'], output: ['image'] })
    expect(specs['gpt-image-2.6-sunburst']).toEqual({ name: 'gpt-image-2.6-sunburst', input: ['text', 'image'], output: ['image'] })

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: PNG_BASE64 }],
      output_format: 'png',
      usage: { input_tokens: 20, output_tokens: 500 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }))

    const result = await service.testImageModel(codex.id, 'gpt-image-2.6-flare')

    expect(result).toMatchObject({ success: true, billing: 'subscription', costUsd: 0 })
    const [url, init] = fetchSpy.mock.calls[0]!
    expect(String(url)).toBe('https://chatgpt.com/backend-api/codex/images/generations')
    expect(JSON.parse(String(init!.body))).toMatchObject({ model: 'gpt-image-2.6-flare' })
  })

  it('returns billing, notes and the usage summary of a ChatGPT test image', async () => {
    const accessToken = `h.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-1' } })).toString('base64url')}.s`
    const codex = addOAuthProvider({
      name: 'ChatGPT',
      providerType: 'openai-codex',
      enabledModels: [],
      oauthCredentials: { access: accessToken, refresh: 'refresh', expires: Date.now() + 3_600_000 },
    })
    updateProvider(codex.id, { enabledImageModels: ['gpt-image-2'] })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: PNG_BASE64 }],
      output_format: 'png',
      usage: { input_tokens: 20, output_tokens: 500 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-codex-active-limit': 'imagegen_premium', 'x-codex-primary-used-percent': '4' },
    }))

    const result = await createProvidersService().testImageModel(codex.id, 'gpt-image-2')

    expect(result).toMatchObject({
      success: true,
      billing: 'subscription',
      costUsd: 0,
      mimeType: 'image/png',
      usageNote: 'ChatGPT image limit: 4% used.',
    })
  })
})

describe('active provider', () => {
  it('announces the provider that becomes active with its first chat model', () => {
    const provider = addProvider({ name: 'OpenAI', providerType: 'openai', apiKey: 'sk', enabledModels: [] })
    const onActiveProviderChanged = vi.fn()
    const service = createProvidersService({ onActiveProviderChanged })

    service.updateProvider(provider.id, { name: 'Renamed' })
    expect(onActiveProviderChanged).not.toHaveBeenCalled()

    service.updateProvider(provider.id, { enabledModels: ['gpt-4o'] })
    expect(loadProviders().activeProvider).toBe(provider.id)
    expect(onActiveProviderChanged).toHaveBeenCalledTimes(1)
  })
})

describe('voice models', () => {
  function createDeepgramProvider() {
    return addProvider({ name: 'Deepgram', providerType: 'deepgram', apiKey: 'dg-key', enabledModels: [] })
  }

  it('creates a voice-only provider without making it the active chat provider', () => {
    createDeepgramProvider()
    expect(loadProviders().activeProvider).toBeUndefined()
    const presets = mapProvidersListResponse(loadProviders(), loadProviders()).presets
    expect(presets.deepgram).toMatchObject({ voiceOnly: true, supportsVoiceModels: true })
    expect(presets.anthropic).toMatchObject({ supportsVoiceModels: false })
  })

  it('lists live voice models and rejects provider types without voice support', async () => {
    const deepgram = createDeepgramProvider()
    const anthropic = addProvider({ name: 'Anthropic', providerType: 'anthropic', apiKey: 'sk', enabledModels: ['claude'] })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ stt: [{ canonical_name: 'nova-3', languages: ['en'] }], tts: [] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ))

    const service = createProvidersService()
    expect(await service.getLiveVoiceModels(deepgram.id, 'stt')).toEqual([{ id: 'nova-3', name: 'nova-3', languages: ['en'] }])
    await expect(service.getLiveVoiceModels(anthropic.id, 'tts')).rejects.toBeInstanceOf(ProvidersValidationError)
    expect(await service.getTtsVoices(deepgram.id, 'aura-2-thalia-en')).toBeNull()
  })

  it('checks STT availability against the live list and records the model status', async () => {
    const provider = createDeepgramProvider()
    updateProvider(provider.id, { enabledSttModels: ['nova-3', 'nova-legacy'] })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      JSON.stringify({ stt: [{ canonical_name: 'nova-3', languages: ['en'] }], tts: [] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ))

    const service = createProvidersService()
    expect(await service.testProvider(provider.id, { modelId: 'nova-3', modelType: 'stt' })).toMatchObject({ success: true })
    expect(await service.testProvider(provider.id, { modelId: 'nova-legacy', modelType: 'stt' })).toMatchObject({ success: false })
    await expect(service.testProvider(provider.id, { modelId: 'nova-3', modelType: 'tts' })).rejects.toBeInstanceOf(ProvidersValidationError)
    expect(loadProviders().providers[0]!.modelStatuses).toEqual({ 'nova-3': 'connected', 'nova-legacy': 'error' })
  })

  it('synthesizes a TTS test clip for an enabled model only', async () => {
    const provider = createDeepgramProvider()
    updateProvider(provider.id, { enabledTtsModels: ['aura-2-thalia-en'] })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array([1, 2, 3])))

    const service = createProvidersService()
    const result = await service.testTtsModel(provider.id, { modelId: 'aura-2-thalia-en' })
    expect(result).toMatchObject({ contentType: 'audio/mpeg', extension: 'mp3' })
    expect(String(fetchSpy.mock.calls[0]![0])).toContain('/v1/speak?model=aura-2-thalia-en&encoding=mp3')
    await expect(service.testTtsModel(provider.id, { modelId: 'aura-asteria-en' })).rejects.toBeInstanceOf(ProvidersValidationError)
  })

  describe('selected voice models in the settings', () => {
    const settingsPath = () => path.join(tempDataDir, 'config', 'settings.json')
    const readVoiceSelection = () => {
      const settings = JSON.parse(fs.readFileSync(settingsPath(), 'utf-8')) as { stt: { model: string }; tts: { model: string } }
      return { stt: settings.stt.model, tts: settings.tts.model }
    }

    function selectVoiceModels(providerType: 'deepgram' | 'openai' = 'deepgram') {
      const provider = addProvider({ name: 'Voice', providerType, apiKey: 'key', enabledModels: [] })
      updateProvider(provider.id, { enabledSttModels: ['stt-a', 'stt-b'], enabledTtsModels: ['tts-a'] })
      fs.writeFileSync(settingsPath(), JSON.stringify({ stt: { model: `${provider.id}:stt-a` }, tts: { model: `${provider.id}:tts-a` } }), 'utf-8')
      return provider
    }

    it('clears the selection of a removed voice model and keeps the others', () => {
      const provider = selectVoiceModels()
      const onProviderReferencesReset = vi.fn()

      createProvidersService({ onProviderReferencesReset }).updateProvider(provider.id, { enabledSttModels: ['stt-b'] })

      expect(readVoiceSelection()).toEqual({ stt: '', tts: `${provider.id}:tts-a` })
      expect(onProviderReferencesReset).toHaveBeenCalledTimes(1)
    })

    it('keeps the selection when an update leaves the selected models in place', () => {
      const provider = selectVoiceModels()
      const onProviderReferencesReset = vi.fn()

      createProvidersService({ onProviderReferencesReset }).updateProvider(provider.id, { name: 'Renamed', enabledSttModels: ['stt-a'] })

      expect(readVoiceSelection()).toEqual({ stt: `${provider.id}:stt-a`, tts: `${provider.id}:tts-a` })
      expect(onProviderReferencesReset).not.toHaveBeenCalled()
    })

    it('clears the selection when the provider type loses voice support', () => {
      const provider = selectVoiceModels('openai')

      createProvidersService().updateProvider(provider.id, { providerType: 'anthropic' })

      expect(readVoiceSelection()).toEqual({ stt: '', tts: '' })
    })

    it('clears the selection when the provider is deleted', () => {
      const provider = selectVoiceModels()

      createProvidersService().deleteProvider(provider.id)

      expect(readVoiceSelection()).toEqual({ stt: '', tts: '' })
    })
  })

  it('books the TTS test clip on the requesting user', async () => {
    const provider = createDeepgramProvider()
    updateProvider(provider.id, { enabledTtsModels: ['aura-2-thalia-en'] })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array([1, 2, 3])))
    const db = initDatabase(path.join(tempDataDir, 'test.db'))

    await createProvidersService({ db }).testTtsModel(provider.id, { modelId: 'aura-2-thalia-en', text: 'Hello' }, 7)

    expect(db.prepare('SELECT kind, units, user_id, session_id FROM token_usage').get()).toEqual({ kind: 'tts', units: 5, user_id: 7, session_id: null })
    db.close()
  })
})
