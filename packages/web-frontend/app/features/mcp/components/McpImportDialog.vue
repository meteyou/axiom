<template>
  <Dialog :open="open" @update:open="(v: boolean) => { if (!v) emit('close') }">
    <DialogContent class="max-w-2xl">
      <DialogHeader>
        <DialogTitle>{{ $t('mcp.import.title') }}</DialogTitle>
        <DialogDescription>{{ $t('mcp.import.description') }}</DialogDescription>
      </DialogHeader>

      <Alert v-if="error" variant="destructive">
        <AlertDescription>{{ error }}</AlertDescription>
      </Alert>

      <div v-if="!preview" class="flex flex-col gap-1.5">
        <Label for="mcp-import-snippet">{{ $t('mcp.import.snippetLabel') }}</Label>
        <textarea
          id="mcp-import-snippet"
          v-model="snippet"
          rows="12"
          spellcheck="false"
          class="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          :placeholder="placeholder"
        />
      </div>

      <div v-else class="flex max-h-96 flex-col gap-2 overflow-y-auto">
        <div
          v-for="entry in preview"
          :key="entry.name"
          class="rounded-md border border-border p-3 text-sm"
        >
          <div class="flex items-center gap-2">
            <span class="font-semibold">{{ entry.name }}</span>
            <Badge v-if="entry.kind" variant="muted">{{ entry.kind }}</Badge>
            <Badge :variant="statusVariant(entry)">{{ $t(`mcp.import.status.${entry.status}`) }}</Badge>
          </div>
          <p v-if="entry.status === 'invalid' && entry.error" class="mt-1 text-xs text-destructive">{{ entry.error }}</p>
          <label v-if="entry.status === 'exists' || entry.status === 'replace'" class="mt-2 flex items-center gap-2 text-xs">
            <input v-model="replace" type="checkbox" :value="entry.name">
            {{ $t('mcp.import.replace') }}
          </label>
          <p v-if="entry.placeholders.length > 0" class="mt-1 text-xs text-muted-foreground">
            {{ $t('mcp.import.placeholders', { names: entry.placeholders.join(', ') }) }}
          </p>
        </div>
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" @click="preview ? (preview = null) : emit('close')">
          {{ preview ? $t('common.back') : $t('common.cancel') }}
        </Button>
        <Button v-if="!preview" type="button" :disabled="!snippet.trim() || pending" @click="loadPreview">
          {{ $t('mcp.import.preview') }}
        </Button>
        <Button v-else type="button" :disabled="importableCount === 0 || pending" @click="confirm">
          {{ $t('mcp.import.confirm', { count: importableCount }) }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import type { McpImportResult } from '~/api/mcp'
import { useMcpApi } from '~/api/mcp'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ close: []; imported: [count: number] }>()

const mcpApi = useMcpApi()
const snippet = ref('')
const preview = ref<McpImportResult[] | null>(null)
const replace = ref<string[]>([])
const error = ref<string | null>(null)
const pending = ref(false)

const placeholder = '{\n  "mcpServers": {\n    "github": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-github"],\n      "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" }\n    }\n  }\n}'

const importableCount = computed(() => preview.value?.filter(entry =>
  entry.status === 'create' || (entry.status === 'exists' && replace.value.includes(entry.name)),
).length ?? 0)

watch(() => props.open, (open) => {
  if (!open) return
  snippet.value = ''
  preview.value = null
  replace.value = []
  error.value = null
})

function statusVariant(entry: McpImportResult): 'success' | 'warning' | 'destructive' {
  if (entry.status === 'invalid') return 'destructive'
  if (entry.status === 'exists') return 'warning'
  return 'success'
}

async function loadPreview() {
  pending.value = true
  error.value = null
  try {
    preview.value = (await mcpApi.importServers(snippet.value, { dryRun: true })).results
    replace.value = []
  } catch (err) {
    error.value = (err as Error).message
  } finally {
    pending.value = false
  }
}

async function confirm() {
  pending.value = true
  error.value = null
  try {
    const { results } = await mcpApi.importServers(snippet.value, { replace: replace.value })
    emit('imported', results.filter(entry => entry.status === 'create' || entry.status === 'replace').length)
  } catch (err) {
    error.value = (err as Error).message
  } finally {
    pending.value = false
  }
}
</script>
