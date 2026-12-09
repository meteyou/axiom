<template>
  <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
    <div class="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <Alert v-if="errorMessage" variant="destructive" class="mb-4">
        <AlertDescription class="flex items-center justify-between">
          <span>{{ errorMessage }}</span>
          <button
            type="button"
            class="ml-2 opacity-70 transition-opacity hover:opacity-100"
            :aria-label="$t('aria.closeAlert')"
            @click="clearMessages"
          >
            <AppIcon name="close" class="h-4 w-4" />
          </button>
        </AlertDescription>
      </Alert>

      <Alert v-if="successMessage" variant="success" class="mb-4">
        <AlertDescription class="flex items-center justify-between">
          <span>{{ successMessage }}</span>
          <button
            type="button"
            class="ml-2 opacity-70 transition-opacity hover:opacity-100"
            :aria-label="$t('aria.closeAlert')"
            @click="clearMessages"
          >
            <AppIcon name="close" class="h-4 w-4" />
          </button>
        </AlertDescription>
      </Alert>

      <div v-if="loading && servers.length === 0" class="flex flex-1 items-center justify-center py-20 text-sm text-muted-foreground">
        {{ $t('common.loading') }}
      </div>

      <div v-else-if="servers.length === 0" class="flex flex-1 flex-col items-center justify-center gap-3 py-20 text-center text-muted-foreground">
        <AppIcon name="server" size="xl" class="opacity-40" />
        <p class="text-sm">{{ $t('mcp.empty') }}</p>
        <Button @click="openCreate">
          <AppIcon name="add" class="mr-1 h-4 w-4" />
          {{ $t('mcp.addServer') }}
        </Button>
      </div>

      <div v-else class="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
        <div class="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow class="hover:bg-transparent">
                <TableHead>{{ $t('mcp.columns.name') }}</TableHead>
                <TableHead>{{ $t('mcp.columns.command') }}</TableHead>
                <TableHead>{{ $t('mcp.columns.state') }}</TableHead>
                <TableHead>{{ $t('mcp.columns.tools') }}</TableHead>
                <TableHead class="w-12" />
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow v-for="server in servers" :key="server.name" class="cursor-pointer" @click="openEdit(server)">
                <TableCell>
                  <div class="font-semibold text-foreground">{{ server.name }}</div>
                  <div v-if="server.ownCredentialCount !== null" class="text-xs text-muted-foreground">
                    {{ $t('mcp.ownCredentialCount', { count: server.ownCredentialCount }, server.ownCredentialCount) }}
                  </div>
                </TableCell>
                <TableCell class="max-w-xs truncate font-mono text-xs" :title="commandLine(server)">
                  {{ commandLine(server) }}
                </TableCell>
                <TableCell>
                  <Badge :variant="stateVariant(server)">{{ stateLabel(server) }}</Badge>
                  <Button
                    v-if="server.enabled && server.state === 'needs_sign_in'"
                    size="sm"
                    variant="outline"
                    class="mt-1 ml-2"
                    @click.stop="signInTarget = server"
                  >
                    {{ $t('mcp.signIn.action') }}
                  </Button>
                  <p v-if="server.error && server.state !== 'needs_sign_in'" class="mt-1 max-w-xs break-words text-xs text-destructive">{{ server.error }}</p>
                </TableCell>
                <TableCell class="text-sm text-muted-foreground">
                  {{ server.state === 'connected' ? server.toolCount : '—' }}
                </TableCell>
                <TableCell class="text-right" @click.stop>
                  <DropdownMenu>
                    <DropdownMenuTrigger as-child>
                      <Button variant="ghost" size="icon-sm" :aria-label="$t('mcp.serverMenu')">
                        <AppIcon name="moreVertical" class="h-4 w-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem @click="openEdit(server)">
                        <AppIcon name="edit" class="h-4 w-4" />
                        {{ $t('common.edit') }}
                      </DropdownMenuItem>
                      <DropdownMenuItem @click="toggleEnabled(server)">
                        <AppIcon :name="server.enabled ? 'powerOff' : 'power'" class="h-4 w-4" />
                        {{ server.enabled ? $t('mcp.disable') : $t('mcp.enable') }}
                      </DropdownMenuItem>
                      <DropdownMenuItem v-if="server.oauth && server.enabled" @click="signInTarget = server">
                        <AppIcon name="key" class="h-4 w-4" />
                        {{ server.oauth.signedIn ? $t('mcp.signIn.again') : $t('mcp.signIn.action') }}
                      </DropdownMenuItem>
                      <DropdownMenuItem v-if="server.oauth?.signedIn" @click="handleSignOut(server)">
                        <AppIcon name="lock" class="h-4 w-4" />
                        {{ $t('mcp.signIn.signOut') }}
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem destructive @click="deleteTarget = server">
                        <AppIcon name="trash" class="h-4 w-4" />
                        {{ $t('common.delete') }}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </div>
      </div>
    </div>

    <McpServerFormDialog
      :open="showDialog"
      :mode="formMode"
      :server="editingServer"
      :loading="actionPending"
      @close="closeDialog"
      @submit="handleSubmit"
    />

    <McpImportDialog :open="showImport" @close="showImport = false" @imported="handleImported" />

    <McpSignInDialog :server="signInTarget" @close="signInTarget = null" @signed-in="handleSignedIn" />

    <ConfirmDialog
      :open="!!deleteTarget"
      :title="$t('mcp.deleteTitle')"
      :description="$t('mcp.deleteConfirm', { name: deleteTarget?.name ?? '' })"
      :confirm-label="$t('common.delete')"
      :loading="actionPending"
      destructive
      @confirm="handleDelete"
      @cancel="deleteTarget = null"
    />
  </div>
</template>

<script setup lang="ts">
import type { McpCredentialValues, McpServer, McpServerPayload } from '~/api/mcp'
import { useMcpServers } from '../composables/useMcpServers'
import McpServerFormDialog from './McpServerFormDialog.vue'
import McpImportDialog from './McpImportDialog.vue'
import McpSignInDialog from './McpSignInDialog.vue'

const { t } = useI18n()
const { servers, loading, error, fetchServers, createServer, updateServer, setEnabled, deleteServer, signOut } = useMcpServers()

const showDialog = ref(false)
const formMode = ref<'create' | 'edit'>('create')
const editingServer = ref<McpServer | null>(null)
const deleteTarget = ref<McpServer | null>(null)
const signInTarget = ref<McpServer | null>(null)
const showImport = ref(false)
const actionPending = ref(false)
const successMessage = ref<string | null>(null)
const localError = ref<string | null>(null)

const errorMessage = computed(() => localError.value || error.value)

onMounted(() => fetchServers())

defineExpose({ openCreate, openImport })

function openImport() {
  clearMessages()
  showImport.value = true
}

async function handleImported(count: number) {
  showImport.value = false
  await fetchServers({ silent: true })
  showSuccess(t('mcp.import.success', { count }))
}

function commandLine(server: McpServer): string {
  if (server.kind === 'http') return server.url ?? ''
  return [server.command, ...server.args].join(' ')
}

function stateLabel(server: McpServer): string {
  return server.enabled ? t(`mcp.state.${server.state}`) : t('mcp.state.disabled')
}

function stateVariant(server: McpServer): 'success' | 'warning' | 'destructive' | 'muted' {
  if (!server.enabled) return 'muted'
  if (server.state === 'connected') return 'success'
  if (server.state === 'connecting') return 'warning'
  if (server.state === 'failed') return 'destructive'
  if (server.state === 'needs_credential' || server.state === 'needs_sign_in') return 'warning'
  return 'muted'
}

function clearMessages() {
  localError.value = null
  successMessage.value = null
  error.value = null
}

function showSuccess(message: string) {
  successMessage.value = message
  setTimeout(() => { successMessage.value = null }, 3000)
}

function openCreate() {
  clearMessages()
  formMode.value = 'create'
  editingServer.value = null
  showDialog.value = true
}

function openEdit(server: McpServer) {
  clearMessages()
  formMode.value = 'edit'
  editingServer.value = server
  showDialog.value = true
}

function closeDialog() {
  showDialog.value = false
  editingServer.value = null
}

async function handleSubmit(payload: McpServerPayload, credentials: McpCredentialValues) {
  clearMessages()
  actionPending.value = true
  const creating = formMode.value === 'create'
  const ok = creating
    ? await createServer(payload, credentials)
    : editingServer.value
      ? await updateServer(editingServer.value.name, payload, credentials)
      : false
  if (ok) {
    closeDialog()
    showSuccess(creating ? t('mcp.createSuccess') : t('mcp.updateSuccess'))
  } else {
    localError.value = error.value || t('common.saveFailed')
  }
  actionPending.value = false
}

async function toggleEnabled(server: McpServer) {
  clearMessages()
  if (!await setEnabled(server.name, !server.enabled)) {
    localError.value = error.value || t('common.saveFailed')
  }
}

async function handleSignedIn() {
  signInTarget.value = null
  clearMessages()
  await fetchServers({ silent: true })
  showSuccess(t('mcp.signIn.success'))
}

async function handleSignOut(server: McpServer) {
  clearMessages()
  if (await signOut(server.name)) showSuccess(t('mcp.signIn.signedOut'))
  else localError.value = error.value || t('common.saveFailed')
}

async function handleDelete() {
  if (!deleteTarget.value) return
  clearMessages()
  actionPending.value = true
  if (await deleteServer(deleteTarget.value.name)) {
    deleteTarget.value = null
    showSuccess(t('mcp.deleteSuccess'))
  } else {
    localError.value = error.value || t('common.deleteFailed')
  }
  actionPending.value = false
}
</script>
