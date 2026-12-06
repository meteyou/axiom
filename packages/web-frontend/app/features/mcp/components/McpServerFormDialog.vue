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

        <div v-if="placeholders.length > 0" class="flex flex-col gap-3 rounded-lg border border-border p-3">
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

        <div class="flex items-center justify-between gap-4">
          <div>
            <Label>{{ $t('mcp.form.enabled') }}</Label>
            <p class="text-xs text-muted-foreground">{{ $t('mcp.form.enabledHelp') }}</p>
          </div>
          <Switch :checked="form.enabled" @update:checked="(val: boolean) => (form.enabled = val)" />
        </div>

        <DialogFooter>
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
import type { McpCredentialValues, McpServer, McpServerPayload } from '~/api/mcp'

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
})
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

function handleSubmit() {
  const base = { name: form.name.trim(), enabled: form.enabled, description: form.description.trim() }
  const payload: McpServerPayload = form.kind === 'http'
    ? { ...base, kind: 'http', url: form.url.trim(), headers: toRecord(form.headers), oauth: oauthPayload() }
    : {
        ...base,
        kind: 'stdio',
        command: form.command.trim(),
        args: form.args.split('\n').map(arg => arg.trim()).filter(Boolean),
        env: toRecord(form.env),
        ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}),
      }
  const credentials: McpCredentialValues = {}
  for (const name of placeholders.value) {
    const value = credentialInputs[name]
    if (value) credentials[name] = value
    else if (clearedCredentials.has(name)) credentials[name] = null
  }
  emit('submit', payload, credentials)
}
</script>
