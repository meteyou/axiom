<template>
  <Dialog :open="!!server" @update:open="(v: boolean) => { if (!v) close() }">
    <DialogContent class="max-w-lg">
      <DialogHeader>
        <DialogTitle>{{ $t('mcp.signIn.title', { name: server?.name ?? '' }) }}</DialogTitle>
        <DialogDescription>{{ $t(personal ? 'mcp.signIn.personalDescription' : 'mcp.signIn.description') }}</DialogDescription>
      </DialogHeader>

      <Alert v-if="error" variant="destructive">
        <AlertDescription>{{ error }}</AlertDescription>
      </Alert>

      <div v-if="!login" class="py-4 text-sm text-muted-foreground">{{ $t('common.loading') }}</div>

      <div v-else class="flex flex-col gap-4">
        <Button as="a" :href="login.authUrl" target="_blank" rel="noopener noreferrer">
          <AppIcon name="externalLink" class="mr-1 h-4 w-4" />
          {{ $t('mcp.signIn.open') }}
        </Button>

        <p v-if="login.usesCallback" class="text-sm text-muted-foreground">{{ $t('mcp.signIn.waiting') }}</p>

        <form v-else class="flex flex-col gap-1.5" @submit.prevent="submitPasted">
          <Label for="mcp-sign-in-url">{{ $t('mcp.signIn.pasteLabel') }}</Label>
          <Input id="mcp-sign-in-url" v-model="pastedUrl" class="font-mono" placeholder="http://127.0.0.1/callback?code=…" />
          <p class="text-xs text-muted-foreground">{{ $t('mcp.signIn.pasteHelp') }}</p>
          <div>
            <Button type="submit" size="sm" :disabled="!pastedUrl.trim() || submitting">{{ $t('mcp.signIn.complete') }}</Button>
          </div>
        </form>
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" @click="close">{{ $t('common.cancel') }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import type { McpServer } from '~/api/mcp'
import { useMcpApi } from '~/api/mcp'

const POLL_INTERVAL_MS = 1500

const props = defineProps<{ server: Pick<McpServer, 'name'> | null; personal?: boolean }>()
const emit = defineEmits<{ close: []; signedIn: [] }>()

const mcpApi = useMcpApi()
const api = computed(() => props.personal
  ? { start: mcpApi.startOwnSignIn, status: mcpApi.getOwnSignInStatus, complete: mcpApi.completeOwnSignIn }
  : { start: mcpApi.startSignIn, status: mcpApi.getSignInStatus, complete: mcpApi.completeSignIn })
const login = ref<{ loginId: string; authUrl: string; usesCallback: boolean } | null>(null)
const error = ref<string | null>(null)
const pastedUrl = ref('')
const submitting = ref(false)
let pollTimer: ReturnType<typeof setTimeout> | null = null

function stopPolling() {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = null
}

function close() {
  stopPolling()
  emit('close')
}

function finish() {
  stopPolling()
  emit('signedIn')
}

async function poll(loginId: string) {
  try {
    const status = await api.value.status(loginId)
    if (login.value?.loginId !== loginId) return
    if (status.status === 'completed') return finish()
    if (status.status === 'error') {
      error.value = status.error
      return
    }
  } catch (err) {
    error.value = (err as Error).message
    return
  }
  pollTimer = setTimeout(() => { void poll(loginId) }, POLL_INTERVAL_MS)
}

watch(() => props.server, async (server) => {
  stopPolling()
  login.value = null
  error.value = null
  pastedUrl.value = ''
  if (!server) return
  try {
    const start = await api.value.start(server.name)
    if (props.server !== server) return
    if (start.status === 'completed') return finish()
    login.value = start
    if (start.usesCallback) void poll(start.loginId)
  } catch (err) {
    error.value = (err as Error).message
  }
}, { immediate: true })

async function submitPasted() {
  if (!props.server || !login.value) return
  submitting.value = true
  error.value = null
  try {
    await api.value.complete(props.server.name, login.value.loginId, pastedUrl.value.trim())
    finish()
  } catch (err) {
    error.value = (err as Error).message
  } finally {
    submitting.value = false
  }
}

onBeforeUnmount(stopPolling)
</script>
