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
          <p class="text-xs text-muted-foreground">{{ $t('mcp.form.envHelp') }}</p>
        </div>

        <div class="flex flex-col gap-1.5">
          <Label for="mcp-cwd">{{ $t('mcp.form.cwd') }}</Label>
          <Input id="mcp-cwd" v-model="form.cwd" class="font-mono" />
          <p class="text-xs text-muted-foreground">{{ $t('mcp.form.cwdHelp') }}</p>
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
import type { McpServer, McpServerPayload } from '~/api/mcp'

const props = defineProps<{
  open: boolean
  mode: 'create' | 'edit'
  server?: McpServer | null
  loading?: boolean
}>()

const emit = defineEmits<{
  close: []
  submit: [payload: McpServerPayload]
}>()

const form = reactive({
  name: '',
  command: '',
  args: '',
  env: [] as { key: string; value: string }[],
  cwd: '',
  enabled: true,
})

watch(() => [props.open, props.server] as const, ([isOpen, server]) => {
  if (!isOpen) return
  const source = props.mode === 'edit' ? server : null
  form.name = source?.name ?? ''
  form.command = source?.command ?? ''
  form.args = source?.args.join('\n') ?? ''
  form.env = Object.entries(source?.env ?? {}).map(([key, value]) => ({ key, value }))
  form.cwd = source?.cwd ?? ''
  form.enabled = source?.enabled ?? true
}, { immediate: true })

function handleSubmit() {
  const env: Record<string, string> = {}
  for (const row of form.env) {
    const key = row.key.trim()
    if (key) env[key] = row.value
  }
  emit('submit', {
    name: form.name.trim(),
    command: form.command.trim(),
    args: form.args.split('\n').map(arg => arg.trim()).filter(Boolean),
    env,
    ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}),
    enabled: form.enabled,
  })
}
</script>
