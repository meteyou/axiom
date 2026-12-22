<template>
  <Dialog :open="open" @update:open="(v: boolean) => { if (!v) emit('close') }">
    <DialogContent class="max-h-[95vh] max-w-xl overflow-y-auto">
      <DialogHeader>
        <DialogTitle>
          {{ $t(isDuplicate ? 'providers.duplicateModelDialogTitle' : 'providers.editModelDialogTitle') }}
        </DialogTitle>
        <DialogDescription>
          {{ isDuplicate
            ? $t('providers.duplicateModelDialogDescription')
            : $t('providers.editModelDialogDescription', { provider: provider?.name ?? '' }) }}
        </DialogDescription>
        <div class="flex items-center justify-between gap-3">
          <span class="truncate font-mono text-xs text-muted-foreground">{{ modelId }}</span>
          <button type="button" class="shrink-0 text-xs text-primary hover:underline" @click="showImport = !showImport">
            {{ $t(showImport ? 'providers.editModelImportBack' : 'providers.editModelImportToggle') }}
          </button>
        </div>
      </DialogHeader>

      <div v-if="isDuplicate" class="mb-4 flex flex-col gap-1.5">
        <Label for="model-duplicate-id">{{ $t('providers.duplicateModelIdLabel') }}</Label>
        <Input
          id="model-duplicate-id"
          v-model="newModelId"
          type="text"
          :placeholder="modelId ?? ''"
          :aria-invalid="idExists"
          class="font-mono"
        />
        <p :class="['text-xs', idExists ? 'text-destructive' : 'text-muted-foreground']">
          {{ $t(idExists ? 'providers.duplicateModelIdExists' : 'providers.duplicateModelIdHint') }}
        </p>
      </div>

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
        <div v-if="!isDuplicate" class="flex gap-1 sm:-ml-3 sm:mr-auto">
          <Button variant="ghost" :disabled="saving" @click="emit('duplicate')">
            <AppIcon name="copy" class="mr-1.5 h-4 w-4" />
            {{ $t('providers.duplicateModelMenu') }}
          </Button>
          <Button v-if="ownFields.size > 0" variant="ghost" :disabled="saving" @click="resetAll">
            {{ $t('providers.editModelReset') }}
          </Button>
        </div>
        <Button variant="outline" :disabled="saving" @click="emit('close')">
          {{ $t('providers.cancel') }}
        </Button>
        <Button :disabled="!canSave || saving" @click="handleSave">
          <span
            v-if="saving"
            class="mr-1.5 h-3.5 w-3.5 animate-spin rounded-full border-2 border-primary-foreground/30 border-t-primary-foreground"
          />
          {{ $t(isDuplicate ? 'providers.duplicateModelButton' : 'providers.editModelSave') }}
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
  buildDuplicateModelPatch,
  buildModelPatch,
  createDuplicateModelForm,
  createModelSettingsForm,
  fallbackModelDefaults,
  invalidModelFields,
  ownModelFields,
  resetModelField,
  type ModelSettingsForm,
} from '~/utils/modelSettingsForm'

const props = withDefaults(defineProps<{
  open: boolean
  provider: Provider | null
  /** The edited model, or the source model when duplicating. */
  modelId: string | null
  mode?: 'edit' | 'duplicate'
}>(), {
  mode: 'edit',
})

const emit = defineEmits<{
  close: []
  saved: []
  duplicate: []
}>()

const { providers, error, updateProvider, updateProviderModel } = useProviders()
const { t } = useI18n()

const form = ref<ModelSettingsForm>(createModelSettingsForm(undefined, fallbackModelDefaults('')))
const newModelId = ref('')
const saving = ref(false)
const saveError = ref('')
const showImport = ref(false)
const importText = ref('')
const importError = ref('')

const isDuplicate = computed(() => props.mode === 'duplicate')
const entry = computed(() => props.provider?.models?.find(m => m.id === props.modelId))
const modelDefaults = computed(() =>
  props.provider?.modelDefaults?.[props.modelId ?? ''] ?? fallbackModelDefaults(props.modelId ?? ''),
)
/** Defaults the open form is compared with; nothing is known about a new id. */
const defaults = computed(() =>
  isDuplicate.value ? fallbackModelDefaults(newModelId.value.trim()) : modelDefaults.value,
)
const ownFields = computed(() => ownModelFields(form.value, defaults.value))

const enabledModels = computed(() =>
  providers.value.find(p => p.id === props.provider?.id)?.enabledModels ?? props.provider?.enabledModels ?? [],
)
const idExists = computed(() => enabledModels.value.includes(newModelId.value.trim()))

const canSave = computed(() =>
  Boolean(props.provider && props.modelId)
  && !showImport.value
  && invalidModelFields(form.value).size === 0
  && (!isDuplicate.value || (newModelId.value.trim() !== '' && !idExists.value)),
)

async function saveDuplicate(providerId: string, sourceId: string) {
  const id = newModelId.value.trim()
  // Settings first: a failed second step leaves no half-configured model enabled.
  if (!await updateProviderModel(providerId, id, buildDuplicateModelPatch(form.value))) return null
  const models = [...enabledModels.value]
  const sourceIndex = models.indexOf(sourceId)
  models.splice(sourceIndex === -1 ? models.length : sourceIndex + 1, 0, id)
  return updateProvider(providerId, { enabledModels: models })
}

async function handleSave() {
  if (!props.provider || !props.modelId) return
  saving.value = true
  saveError.value = ''
  try {
    const result = isDuplicate.value
      ? await saveDuplicate(props.provider.id, props.modelId)
      : await updateProviderModel(props.provider.id, props.modelId, buildModelPatch(form.value, entry.value, defaults.value))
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
  const id = newModelId.value.trim() || props.modelId
  if (!id) return
  const imported = parsePiModelSpec(importText.value, id)
  if (!imported) {
    importError.value = t('providers.editModelImportError', { id })
    return
  }
  applyImportedSpec(form.value, imported)
  importError.value = ''
  importText.value = ''
  showImport.value = false
}

watch(
  () => [props.open, props.provider?.id, props.modelId, props.mode] as const,
  ([isOpen], previous) => {
    if (!isOpen) return
    // Switching from edit to duplicate carries unsaved edits over to the copy.
    const source = previous?.[0] ? form.value : createModelSettingsForm(entry.value, modelDefaults.value)
    form.value = isDuplicate.value ? createDuplicateModelForm(source, modelDefaults.value) : source
    newModelId.value = ''
    saveError.value = ''
    showImport.value = false
    importText.value = ''
    importError.value = ''
  },
  { immediate: true },
)
</script>
