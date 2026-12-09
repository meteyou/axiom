<template>
  <Dialog :open="open" @update:open="(v: boolean) => { if (!v) emit('close') }">
    <DialogContent class="max-w-2xl max-h-[85vh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{{ mode === 'create' ? $t('mcp.addServer') : $t('mcp.editServer') }}</DialogTitle>
        <DialogDescription>{{ $t('mcp.form.description') }}</DialogDescription>
      </DialogHeader>

      <form class="flex flex-col gap-4" @submit.prevent="handleSubmit">
        <div class="flex flex-col gap-1.5">
          <Label for="mcp-name">{{ $t('mcp.form.name') }}</Label>
          <Input id="mcp-name" v-model="form.name" required pattern="[A-Za-z0-9_\-]+" placeholder="github" />
          <p class="text-xs text-muted-foreground">{{ $t('mcp.form.nameHelp') }}</p>
        </div>

        <div class="flex flex-col gap-1.5">
          <Label for="mcp-server-description">{{ $t('mcp.form.serverDescription') }}</Label>
          <textarea
            id="mcp-server-description"
            v-model="form.description"
            rows="2"
            maxlength="250"
            class="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            :placeholder="$t('mcp.form.serverDescriptionPlaceholder')"
          />
          <p class="text-xs text-muted-foreground">{{ $t('mcp.form.serverDescriptionHelp') }}</p>
        </div>

        <div class="flex flex-col gap-1.5">
          <Label>{{ $t('mcp.form.transport') }}</Label>
          <div class="flex gap-2" role="radiogroup" :aria-label="$t('mcp.form.transport')">
            <Button
              v-for="option in (['stdio', 'http'] as const)"
              :key="option"
              type="button"
              size="sm"
              role="radio"
              :aria-checked="form.kind === option"
              :variant="form.kind === option ? 'default' : 'outline'"
              @click="form.kind = option"
            >
              {{ $t(`mcp.form.transports.${option}`) }}
            </Button>
          </div>
        </div>

        <template v-if="form.kind === 'http'">
          <div class="flex flex-col gap-1.5">
            <Label for="mcp-url">{{ $t('mcp.form.url') }}</Label>
            <Input id="mcp-url" v-model="form.url" required type="url" class="font-mono" placeholder="https://example.com/mcp" />
            <p class="text-xs text-muted-foreground">{{ $t('mcp.form.urlHelp') }}</p>
          </div>

          <div class="flex flex-col gap-1.5">
            <Label>{{ $t('mcp.form.headers') }}</Label>
            <div v-for="(row, index) in form.headers" :key="index" class="flex items-center gap-2">
              <Input v-model="row.key" class="font-mono" :placeholder="$t('mcp.form.headerKey')" :aria-label="$t('mcp.form.headerKey')" />
              <Input v-model="row.value" class="font-mono" :placeholder="$t('mcp.form.headerValue')" :aria-label="$t('mcp.form.headerValue')" />
              <Button type="button" variant="ghost" size="icon-sm" :aria-label="$t('mcp.form.removeHeader')" @click="form.headers.splice(index, 1)">
                <AppIcon name="trash" class="h-4 w-4" />
              </Button>
            </div>
            <div>
              <Button type="button" variant="outline" size="sm" @click="form.headers.push({ key: '', value: '' })">
                <AppIcon name="add" class="mr-1 h-4 w-4" />
                {{ $t('mcp.form.addHeader') }}
              </Button>
            </div>
            <p class="text-xs text-muted-foreground">{{ $t('mcp.form.placeholderHelp') }}</p>
          </div>

          <div v-if="usesOAuth" class="flex flex-col gap-3 rounded-lg border border-border p-3">
            <div>
              <Label>{{ $t('mcp.form.oauth') }}</Label>
              <p class="text-xs text-muted-foreground">{{ $t('mcp.form.oauthHelp') }}</p>
            </div>
            <div class="flex flex-col gap-1.5">
              <Label for="mcp-oauth-client-id">{{ $t('mcp.form.oauthClientId') }}</Label>
              <Input id="mcp-oauth-client-id" v-model="form.oauthClientId" class="font-mono" autocomplete="off" />
            </div>
            <div v-if="form.oauthClientId.trim()" class="flex flex-col gap-1.5">
              <Label for="mcp-oauth-client-secret">{{ $t('mcp.form.oauthClientSecret') }}</Label>
              <div class="flex items-center gap-2">
                <Input
                  id="mcp-oauth-client-secret"
                  v-model="form.oauthClientSecret"
                  type="password"
                  autocomplete="new-password"
                  class="font-mono"
                  :placeholder="hasStoredSecret ? '••••••••' : $t('mcp.form.oauthClientSecretOptional')"
                />
                <Button
                  v-if="hasStoredSecret"
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  :aria-label="$t('mcp.form.clearCredential')"
                  @click="clearSecret"
                >
                  <AppIcon name="trash" class="h-4 w-4" />
                </Button>
              </div>
            </div>
            <div class="flex flex-col gap-1.5">
              <Label for="mcp-oauth-scope">{{ $t('mcp.form.oauthScope') }}</Label>
              <Input id="mcp-oauth-scope" v-model="form.oauthScope" class="font-mono" :placeholder="$t('mcp.form.oauthScopePlaceholder')" />
            </div>
          </div>
        </template>

        <template v-else>
          <div class="flex flex-col gap-1.5">
            <Label for="mcp-command">{{ $t('mcp.form.command') }}</Label>
            <Input id="mcp-command" v-model="form.command" required class="font-mono" placeholder="npx" />
          </div>

          <div class="flex flex-col gap-1.5">
            <Label for="mcp-args">{{ $t('mcp.form.args') }}</Label>
            <textarea
              id="mcp-args"
              v-model="form.args"
              rows="3"
              spellcheck="false"
              class="flex w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              placeholder="-y&#10;@modelcontextprotocol/server-github"
            />
            <p class="text-xs text-muted-foreground">{{ $t('mcp.form.argsHelp') }}</p>
          </div>

          <div class="flex flex-col gap-1.5">
            <Label>{{ $t('mcp.form.env') }}</Label>
            <div v-for="(row, index) in form.env" :key="index" class="flex items-center gap-2">
              <Input v-model="row.key" class="font-mono" :placeholder="$t('mcp.form.envKey')" :aria-label="$t('mcp.form.envKey')" />
              <Input v-model="row.value" class="font-mono" :placeholder="$t('mcp.form.envValue')" :aria-label="$t('mcp.form.envValue')" />
              <Button type="button" variant="ghost" size="icon-sm" :aria-label="$t('mcp.form.removeEnv')" @click="form.env.splice(index, 1)">
                <AppIcon name="trash" class="h-4 w-4" />
              </Button>
            </div>
            <div>
              <Button type="button" variant="outline" size="sm" @click="form.env.push({ key: '', value: '' })">
                <AppIcon name="add" class="mr-1 h-4 w-4" />
                {{ $t('mcp.form.addEnv') }}
              </Button>
            </div>
            <p class="text-xs text-muted-foreground">{{ $t('mcp.form.placeholderHelp') }}</p>
          </div>

          <div class="flex flex-col gap-1.5">
            <Label for="mcp-cwd">{{ $t('mcp.form.cwd') }}</Label>
            <Input id="mcp-cwd" v-model="form.cwd" class="font-mono" />
            <p class="text-xs text-muted-foreground">{{ $t('mcp.form.cwdHelp') }}</p>
          </div>
        </template>

        <div class="flex flex-col gap-1.5">
          <Label>{{ $t('mcp.form.credentialMode') }}</Label>
          <div class="flex flex-wrap gap-2" role="radiogroup" :aria-label="$t('mcp.form.credentialMode')">
            <Button
              v-for="option in MCP_CREDENTIAL_MODES"
              :key="option"
              type="button"
              size="sm"
              role="radio"
              :aria-checked="form.credentialMode === option"
              :variant="form.credentialMode === option ? 'default' : 'outline'"
              @click="form.credentialMode = option"
            >
              {{ $t(`mcp.form.credentialModes.${option}`) }}
            </Button>
          </div>
          <p class="text-xs text-warning">{{ $t('mcp.form.sharedShellHint') }}</p>
          <p class="text-xs text-muted-foreground">{{ $t(`mcp.form.credentialModeHelp.${form.credentialMode}`) }}</p>
        </div>

        <div v-if="placeholders.length > 0 && form.credentialMode !== 'per_user'" class="flex flex-col gap-3 rounded-lg border border-border p-3">
          <div>
            <Label>{{ $t('mcp.form.credentials') }}</Label>
            <p class="text-xs text-muted-foreground">{{ $t('mcp.form.credentialsHelp') }}</p>
          </div>
          <div v-for="name in placeholders" :key="name" class="flex flex-col gap-1.5">
            <Label :for="`mcp-cred-${name}`" class="font-mono text-xs">{{ '${' + name + '}' }}</Label>
            <div class="flex items-center gap-2">
              <Input
                :id="`mcp-cred-${name}`"
                v-model="credentialInputs[name]"
                type="password"
                autocomplete="new-password"
                class="font-mono"
                :placeholder="statusOf(name)?.configured && !clearedCredentials.has(name) ? statusOf(name)!.maskedValue : $t('mcp.form.credentialNotSet')"
              />
              <Button
                v-if="statusOf(name)?.configured && !clearedCredentials.has(name)"
                type="button"
                variant="ghost"
                size="icon-sm"
                :aria-label="$t('mcp.form.clearCredential')"
                @click="clearCredential(name)"
              >
                <AppIcon name="trash" class="h-4 w-4" />
              </Button>
            </div>
          </div>
        </div>

        <div class="flex flex-col gap-1.5">
          <Label for="mcp-timeout">{{ $t('mcp.form.timeout') }}</Label>
          <Input id="mcp-timeout" v-model="form.timeout" type="number" min="1" step="1" class="w-32" placeholder="60" />
          <p class="text-xs text-muted-foreground">{{ $t('mcp.form.timeoutHelp') }}</p>
        </div>

        <div class="flex flex-col gap-1.5">
          <Label for="mcp-hidden-tools">{{ $t('mcp.form.hiddenTools') }}</Label>
          <textarea
            id="mcp-hidden-tools"
            v-model="form.hiddenTools"
            rows="2"
            spellcheck="false"
            class="flex w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            placeholder="delete_*"
          />
          <p class="text-xs text-muted-foreground">{{ $t('mcp.form.hiddenToolsHelp') }}</p>
        </div>

        <div v-if="diagnostics" class="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3">
          <Label>{{ $t('mcp.form.diagnostics') }}</Label>
          <p class="whitespace-pre-wrap break-words text-xs text-destructive">{{ diagnostics.error }}</p>
          <template v-if="diagnostics.stderrTail">
            <Label class="text-xs">{{ $t('mcp.form.stderr') }}</Label>
            <pre class="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-mono text-xs">{{ diagnostics.stderrTail }}</pre>
          </template>
        </div>

        <div class="flex flex-col gap-2">
          <div>
            <Label>{{ $t('mcp.form.tools') }}</Label>
            <p class="text-xs text-muted-foreground">{{ tools.length ? $t('mcp.form.toolsHelp') : $t('mcp.form.noTools') }}</p>
          </div>
          <ul v-if="tools.length" class="flex max-h-72 flex-col divide-y divide-border overflow-y-auto rounded-lg border border-border">
            <li v-for="tool in tools" :key="tool.name" class="flex items-start justify-between gap-3 p-2.5">
              <div class="min-w-0" :class="{ 'opacity-50': isToolHidden(hiddenList, tool.name) }">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="font-mono text-sm">{{ tool.name }}</span>
                  <Badge
                    v-for="flag in toolFlags(tool)"
                    :key="flag"
                    :variant="flag === 'destructive' ? 'destructive' : 'muted'"
                  >
                    {{ $t(`mcp.form.annotations.${flag}`) }}
                  </Badge>
                </div>
                <p v-if="tool.description" class="mt-0.5 line-clamp-3 text-xs text-muted-foreground">{{ tool.description }}</p>
              </div>
              <Switch
                :checked="!isToolHidden(hiddenList, tool.name)"
                :aria-label="`${$t('mcp.form.toolVisible')}: ${tool.name}`"
                @update:checked="(val: boolean) => toggleTool(tool.name, val)"
              />
            </li>
          </ul>
        </div>

        <div class="flex items-center justify-between gap-4">
          <div>
            <Label>{{ $t('mcp.form.enabled') }}</Label>
            <p class="text-xs text-muted-foreground">{{ $t('mcp.form.enabledHelp') }}</p>
          </div>
          <Switch :checked="form.enabled" @update:checked="(val: boolean) => (form.enabled = val)" />
        </div>

        <Alert v-if="testResult" :variant="testResult.ok ? 'success' : 'destructive'">
          <AlertDescription class="whitespace-pre-wrap break-words">
            {{ testResult.ok ? $t('mcp.form.testSuccess', { count: testResult.toolCount }) : $t('mcp.form.testFailed', { error: testResult.error }) }}
          </AlertDescription>
        </Alert>

        <DialogFooter>
          <Button type="button" variant="outline" class="sm:mr-auto" :disabled="testing" @click="handleTest">
            <span
              v-if="testing"
              class="mr-1 h-4 w-4 animate-spin rounded-full border-2 border-foreground/30 border-t-foreground"
              aria-hidden="true"
            />
            {{ testing ? $t('mcp.form.testing') : $t('mcp.form.test') }}
          </Button>
          <Button type="button" variant="outline" @click="emit('close')">
            {{ $t('common.cancel') }}
          </Button>
          <Button type="submit" :disabled="loading">
            <span
              v-if="loading"
              class="mr-1 h-4 w-4 animate-spin rounded-full border-2 border-primary-foreground/30 border-t-primary-foreground"
              aria-hidden="true"
            />
            {{ $t('common.save') }}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import type { McpCredentialMode, McpCredentialValues, McpServer, McpServerPayload, McpTestResult, McpToolView } from '~/api/mcp'
import { MCP_CREDENTIAL_MODES, useMcpApi } from '~/api/mcp'
import { isToolHidden, setToolHidden } from '../utils/hiddenTools'

const props = defineProps<{
  open: boolean
  mode: 'create' | 'edit'
  server?: McpServer | null
  loading?: boolean
}>()

const emit = defineEmits<{
  close: []
  submit: [payload: McpServerPayload, credentials: McpCredentialValues]
}>()

const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g

const form = reactive({
  name: '',
  kind: 'stdio' as 'stdio' | 'http',
  command: '',
  args: '',
  env: [] as { key: string; value: string }[],
  cwd: '',
  url: '',
  headers: [] as { key: string; value: string }[],
  enabled: true,
  description: '',
  oauthClientId: '',
  oauthClientSecret: '',
  oauthScope: '',
  timeout: '' as string | number,
  hiddenTools: '',
  credentialMode: 'shared' as McpCredentialMode,
})
const mcpApi = useMcpApi()
const testing = ref(false)
const testResult = ref<McpTestResult | null>(null)

const hiddenList = computed(() => form.hiddenTools.split('\n').map(line => line.trim()).filter(Boolean))
const tools = computed<McpToolView[]>(() => (testResult.value?.ok ? testResult.value.tools : null) ?? (props.mode === 'edit' ? props.server?.tools ?? [] : []))
const diagnostics = computed(() => {
  if (testResult.value) return testResult.value.ok ? null : testResult.value
  const server = props.mode === 'edit' ? props.server : null
  return server?.enabled && server.state === 'failed' && server.error ? { error: server.error, stderrTail: server.stderrTail } : null
})

const ANNOTATION_FLAGS = ['readOnly', 'destructive', 'idempotent', 'openWorld'] as const

function toolFlags(tool: McpToolView) {
  return ANNOTATION_FLAGS.filter(flag => tool.annotations[flag] === true)
}

function toggleTool(name: string, visible: boolean) {
  form.hiddenTools = setToolHidden(hiddenList.value, name, !visible).join('\n')
}
const secretCleared = ref(false)

const usesOAuth = computed(() => !form.headers.some(row => row.key.trim().toLowerCase() === 'authorization'))
const hasStoredSecret = computed(() => props.mode === 'edit' && !!props.server?.oauth?.hasClientSecret && !secretCleared.value)

function clearSecret() {
  secretCleared.value = true
  form.oauthClientSecret = ''
}
const credentialInputs = reactive<Record<string, string>>({})
const clearedCredentials = reactive(new Set<string>())

const placeholders = computed(() => {
  const rows = form.kind === 'http' ? form.headers : form.env
  const names = new Set<string>()
  for (const row of rows) {
    for (const match of row.value.matchAll(PLACEHOLDER)) names.add(match[1]!)
  }
  return [...names]
})

function statusOf(name: string) {
  return props.mode === 'edit' ? props.server?.placeholders.find(p => p.name === name) : undefined
}

function clearCredential(name: string) {
  clearedCredentials.add(name)
  credentialInputs[name] = ''
}

function toRows(record: Record<string, string> | undefined) {
  return Object.entries(record ?? {}).map(([key, value]) => ({ key, value }))
}

watch(() => [props.open, props.server] as const, ([isOpen, server]) => {
  if (!isOpen) return
  const source = props.mode === 'edit' ? server : null
  form.name = source?.name ?? ''
  form.kind = source?.kind ?? 'stdio'
  form.command = source?.command ?? ''
  form.args = source?.args.join('\n') ?? ''
  form.env = toRows(source?.env)
  form.cwd = source?.cwd ?? ''
  form.url = source?.url ?? ''
  form.headers = toRows(source?.headers)
  form.enabled = source?.enabled ?? true
  form.description = source?.description ?? ''
  form.oauthClientId = source?.oauth?.clientId ?? ''
  form.oauthScope = source?.oauth?.scope ?? ''
  form.oauthClientSecret = ''
  form.timeout = source?.timeout ?? ''
  form.hiddenTools = source?.hiddenTools.join('\n') ?? ''
  form.credentialMode = source?.credentialMode ?? 'shared'
  testResult.value = null
  secretCleared.value = false
  for (const key of Object.keys(credentialInputs)) delete credentialInputs[key]
  clearedCredentials.clear()
}, { immediate: true })

function toRecord(rows: { key: string; value: string }[]): Record<string, string> {
  const record: Record<string, string> = {}
  for (const row of rows) {
    const key = row.key.trim()
    if (key) record[key] = row.value
  }
  return record
}

function oauthPayload() {
  const clientId = form.oauthClientId.trim()
  const scope = form.oauthScope.trim()
  if (!usesOAuth.value || (!clientId && !scope)) return null
  const clientSecret = form.oauthClientSecret ? form.oauthClientSecret : secretCleared.value ? null : undefined
  return {
    ...(clientId ? { clientId } : {}),
    ...(scope ? { scope } : {}),
    ...(clientSecret !== undefined ? { clientSecret } : {}),
  }
}

function buildPayload(): McpServerPayload {
  const timeout = Number(form.timeout)
  const base = {
    name: form.name.trim(),
    enabled: form.enabled,
    description: form.description.trim(),
    timeout: form.timeout !== '' && timeout > 0 ? timeout : null,
    hiddenTools: hiddenList.value,
    credentialMode: form.credentialMode,
  }
  return form.kind === 'http'
    ? { ...base, kind: 'http', url: form.url.trim(), headers: toRecord(form.headers), oauth: oauthPayload() }
    : {
        ...base,
        kind: 'stdio',
        command: form.command.trim(),
        args: form.args.split('\n').map(arg => arg.trim()).filter(Boolean),
        env: toRecord(form.env),
        ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}),
      }
}

function buildCredentials(): McpCredentialValues {
  const credentials: McpCredentialValues = {}
  if (form.credentialMode === 'per_user') return credentials
  for (const name of placeholders.value) {
    const value = credentialInputs[name]
    if (value) credentials[name] = value
    else if (clearedCredentials.has(name)) credentials[name] = null
  }
  return credentials
}

function firstLine(text: string): string {
  return (text.split('\n').map(line => line.trim()).find(Boolean) ?? '').slice(0, 250)
}

async function handleTest() {
  testing.value = true
  testResult.value = null
  try {
    const previousName = props.mode === 'edit' ? props.server?.name : undefined
    const result = await mcpApi.testServer(buildPayload(), buildCredentials(), previousName)
    testResult.value = result
    if (result.ok && result.instructions && !form.description.trim()) form.description = firstLine(result.instructions)
  } catch (err) {
    testResult.value = { ok: false, error: (err as Error).message, stderrTail: null }
  } finally {
    testing.value = false
  }
}

function handleSubmit() {
  emit('submit', buildPayload(), buildCredentials())
}
</script>
