<template>
  <Dialog :open="open" @update:open="(v: boolean) => { if (!v) emit('close') }">
    <DialogContent class="max-h-[95vh] max-w-xl overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{{ $t('providers.editModelDialogTitle') }}</DialogTitle>
        <DialogDescription>
          {{ $t('providers.editModelDialogDescription', { provider: provider?.name ?? '' }) }}
        </DialogDescription>
        <div class="flex items-center justify-between gap-3">
          <span class="truncate font-mono text-xs text-muted-foreground">{{ modelId }}</span>
          <button type="button" class="shrink-0 text-xs text-primary hover:underline" @click="showImport = !showImport">
            {{ $t(showImport ? 'providers.editModelImportBack' : 'providers.editModelImportToggle') }}
          </button>
        </div>
      </DialogHeader>

      <!-- pi models.json import -->
      <div v-if="showImport" class="flex flex-col gap-1.5">
        <Label for="model-import">{{ $t('providers.editModelImportLabel') }}</Label>
        <textarea
          id="model-import"
          v-model="importText"
          rows="12"
          class="flex w-full resize-none rounded-md border border-input bg-background px-3 py-2 font-mono text-xs ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          :placeholder="$t('providers.editModelImportPlaceholder')"
        />
        <div class="flex items-center justify-between gap-2">
          <span :class="['text-xs', importError ? 'text-destructive' : 'text-muted-foreground']">
            {{ importError || $t('providers.editModelImportHint') }}
          </span>
          <Button type="button" size="sm" variant="outline" :disabled="!importText.trim()" @click="applyImport">
            {{ $t('providers.editModelImportApply') }}
          </Button>
        </div>
      </div>

      <template v-else>
        <ModelSettingsTabs v-model:form="form" :defaults="defaults" />
        <p class="mt-3 text-xs text-muted-foreground">{{ $t('providers.editModelOverrideHint') }}</p>
      </template>

      <p v-if="saveError" class="mt-3 break-words text-xs text-destructive">{{ saveError }}</p>

      <DialogFooter>
        <Button
          v-if="ownFields.size > 0"
          variant="ghost"
          class="sm:-ml-3 sm:mr-auto"
          :disabled="saving"
          @click="resetAll"
        >
          {{ $t('providers.editModelReset') }}
        </Button>
        <Button variant="outline" :disabled="saving" @click="emit('close')">
          {{ $t('providers.cancel') }}
        </Button>
        <Button :disabled="!canSave || saving" @click="handleSave">
          <span
            v-if="saving"
            class="mr-1.5 h-3.5 w-3.5 animate-spin rounded-full border-2 border-primary-foreground/30 border-t-primary-foreground"
          />
          {{ $t('providers.editModelSave') }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import type { Provider } from '~/features/providers/composables/useProviders'
import { parsePiModelSpec } from '~/utils/modelSpecForm'
import {
  applyImportedSpec,
  buildModelPatch,
  createModelSettingsForm,
  fallbackModelDefaults,
  invalidModelFields,
  ownModelFields,
  resetModelField,
  type ModelSettingsForm,
} from '~/utils/modelSettingsForm'

const props = defineProps<{
  open: boolean
  provider: Provider | null
  modelId: string | null
}>()

const emit = defineEmits<{
  close: []
  saved: []
}>()

const { error, updateProviderModel } = useProviders()
const { t } = useI18n()

const form = ref<ModelSettingsForm>(createModelSettingsForm(undefined, fallbackModelDefaults('')))
const saving = ref(false)
const saveError = ref('')
const showImport = ref(false)
const importText = ref('')
const importError = ref('')

const entry = computed(() => props.provider?.models?.find(m => m.id === props.modelId))
const defaults = computed(() =>
  props.provider?.modelDefaults?.[props.modelId ?? ''] ?? fallbackModelDefaults(props.modelId ?? ''),
)
const ownFields = computed(() => ownModelFields(form.value, defaults.value))

const canSave = computed(() =>
  Boolean(props.provider && props.modelId)
  && !showImport.value
  && invalidModelFields(form.value).size === 0,
)

async function handleSave() {
  if (!props.provider || !props.modelId) return
  saving.value = true
  saveError.value = ''
  try {
    const patch = buildModelPatch(form.value, entry.value, defaults.value)
    const result = await updateProviderModel(props.provider.id, props.modelId, patch)
    if (result) {
      emit('saved')
      emit('close')
    } else {
      saveError.value = error.value ?? ''
    }
  } finally {
    saving.value = false
  }
}

function resetAll() {
  for (const field of ownFields.value) resetModelField(form.value, field, defaults.value)
}

function applyImport() {
  if (!props.modelId) return
  const imported = parsePiModelSpec(importText.value, props.modelId)
  if (!imported) {
    importError.value = t('providers.editModelImportError', { id: props.modelId })
    return
  }
  applyImportedSpec(form.value, imported)
  importError.value = ''
  importText.value = ''
  showImport.value = false
}

watch(
  () => [props.open, props.provider?.id, props.modelId] as const,
  ([isOpen]) => {
    if (!isOpen) return
    form.value = createModelSettingsForm(entry.value, defaults.value)
    saveError.value = ''
    showImport.value = false
    importText.value = ''
    importError.value = ''
  },
  { immediate: true },
)
</script>
