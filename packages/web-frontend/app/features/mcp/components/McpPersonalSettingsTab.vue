<template>
  <div>
    <div class="mb-8">
      <h2 class="text-lg font-semibold tracking-tight text-foreground">
        {{ $t('mcp.personal.title') }}
      </h2>
      <p class="mt-1 text-sm text-muted-foreground">
        {{ $t('mcp.personal.description') }}
      </p>
    </div>

    <Alert v-if="error" variant="destructive" class="mb-4">
      <AlertDescription class="flex items-center justify-between">
        <span>{{ error }}</span>
        <button type="button" class="ml-2 opacity-70 transition-opacity hover:opacity-100" :aria-label="$t('aria.closeAlert')" @click="error = null">
          <AppIcon name="close" class="h-4 w-4" />
        </button>
      </AlertDescription>
    </Alert>
    <Alert v-if="notice" variant="success" class="mb-4">
      <AlertDescription>{{ notice }}</AlertDescription>
    </Alert>

    <div v-if="loading" class="flex flex-col gap-4">
      <Skeleton class="h-24 w-full" />
      <Skeleton class="h-24 w-full" />
    </div>

    <p v-else-if="servers.length === 0" class="text-sm text-muted-foreground">{{ $t('mcp.personal.empty') }}</p>

    <div v-else class="flex flex-col gap-4">
      <section v-for="server in servers" :key="server.name" class="flex flex-col gap-3 rounded-lg border border-border px-4 py-3">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <div class="font-semibold text-foreground">{{ server.name }}</div>
            <p v-if="server.description" class="mt-0.5 text-xs text-muted-foreground">{{ server.description }}</p>
          </div>
          <Badge :variant="stateVariant(server)">{{ $t(`mcp.state.${server.state}`) }}</Badge>
        </div>
        <p class="text-xs text-muted-foreground">
          {{ $t(`mcp.personal.mode.${server.credentialMode}`) }} · {{ $t(`mcp.personal.source.${server.credentialSource}`) }}
        </p>

        <form v-if="inputsOf(server).length > 0" class="flex flex-col gap-3" @submit.prevent="save(server)">
          <div v-for="name in inputsOf(server)" :key="name" class="flex flex-col gap-1.5">
            <Label :for="`mcp-own-${server.name}-${name}`" class="font-mono text-xs">{{ '${' + name + '}' }}</Label>
            <Input
              :id="`mcp-own-${server.name}-${name}`"
              v-model="inputs[server.name]![name]"
              type="password"
              autocomplete="new-password"
              class="font-mono"
              :placeholder="statusOf(server, name)?.configured ? statusOf(server, name)!.maskedValue : $t('mcp.form.credentialNotSet')"
            />
          </div>
          <div class="flex justify-end gap-2">
            <Button
              v-if="server.placeholders.some(p => p.configured)"
              type="button"
              variant="outline"
              size="sm"
              :disabled="busy === server.name"
              @click="clear(server)"
            >
              {{ $t('mcp.personal.clear') }}
            </Button>
            <Button type="submit" size="sm" :disabled="busy === server.name || !hasInput(server)">
              {{ $t('common.save') }}
            </Button>
          </div>
        </form>

        <div v-if="server.oauth" class="flex justify-end gap-2">
          <Button
            v-if="server.oauth.signedIn"
            type="button"
            variant="outline"
            size="sm"
            :disabled="busy === server.name"
            @click="signOut(server)"
          >
            {{ $t('mcp.signIn.signOut') }}
          </Button>
          <Button type="button" size="sm" :disabled="busy === server.name" @click="signInTarget = server">
            {{ $t(server.oauth.signedIn ? 'mcp.signIn.again' : 'mcp.signIn.action') }}
          </Button>
        </div>
      </section>
    </div>

    <McpSignInDialog :server="signInTarget" personal @close="signInTarget = null" @signed-in="handleSignedIn" />
  </div>
</template>

<script setup lang="ts">
import type { McpUserServer } from '~/api/mcp'
import { useMcpApi } from '~/api/mcp'
import McpSignInDialog from './McpSignInDialog.vue'
import { personalCredentialInputs, personalCredentialPayload } from '../utils/personalServers'

const { t } = useI18n()
const mcpApi = useMcpApi()

const servers = ref<McpUserServer[]>([])
const inputs = reactive<Record<string, Record<string, string>>>({})
const loading = ref(true)
const busy = ref<string | null>(null)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const signInTarget = ref<McpUserServer | null>(null)

function inputsOf(server: McpUserServer): string[] {
  return personalCredentialInputs(server)
}

function statusOf(server: McpUserServer, name: string) {
  return server.placeholders.find(p => p.name === name)
}

function hasInput(server: McpUserServer): boolean {
  return Object.keys(personalCredentialPayload(inputs[server.name] ?? {}, inputsOf(server))).length > 0
}

function stateVariant(server: McpUserServer): 'success' | 'warning' | 'destructive' | 'muted' {
  if (server.state === 'connected') return 'success'
  if (server.state === 'failed') return 'destructive'
  if (server.state === 'connecting' || server.state === 'needs_credential' || server.state === 'needs_sign_in') return 'warning'
  return 'muted'
}

function resetInputs(server: McpUserServer) {
  inputs[server.name] = Object.fromEntries(inputsOf(server).map(name => [name, '']))
}

function replace(updated: McpUserServer) {
  servers.value = servers.value.map(server => (server.name === updated.name ? updated : server))
  resetInputs(updated)
}

function showNotice(message: string) {
  notice.value = message
  setTimeout(() => { notice.value = null }, 3000)
}

async function load() {
  loading.value = true
  try {
    servers.value = (await mcpApi.listOwnServers()).servers
    for (const server of servers.value) resetInputs(server)
  } catch (err) {
    error.value = (err as Error).message
  } finally {
    loading.value = false
  }
}

async function save(server: McpUserServer) {
  busy.value = server.name
  error.value = null
  try {
    replace((await mcpApi.setOwnCredentials(server.name, personalCredentialPayload(inputs[server.name] ?? {}, inputsOf(server)))).server)
    showNotice(t('mcp.personal.saved'))
  } catch (err) {
    error.value = (err as Error).message
  } finally {
    busy.value = null
  }
}

async function clear(server: McpUserServer) {
  busy.value = server.name
  error.value = null
  try {
    replace((await mcpApi.clearOwnCredentials(server.name)).server)
    showNotice(t('mcp.personal.cleared'))
  } catch (err) {
    error.value = (err as Error).message
  } finally {
    busy.value = null
  }
}

async function handleSignedIn() {
  signInTarget.value = null
  showNotice(t('mcp.signIn.success'))
  try {
    servers.value = (await mcpApi.listOwnServers()).servers
  } catch (err) {
    error.value = (err as Error).message
  }
}

async function signOut(server: McpUserServer) {
  busy.value = server.name
  error.value = null
  try {
    replace((await mcpApi.ownSignOut(server.name)).server)
    showNotice(t('mcp.signIn.signedOut'))
  } catch (err) {
    error.value = (err as Error).message
  } finally {
    busy.value = null
  }
}

onMounted(load)
</script>
