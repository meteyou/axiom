<template>
  <Tabs v-model="activeTab">
    <TabsList class="w-full">
      <TabsTrigger v-for="tab in tabs" :key="tab.value" :value="tab.value" class="min-w-0 flex-1 gap-1.5 px-1 text-xs sm:px-3 sm:text-sm">
        {{ tab.label }}
        <span
          v-if="tab.invalid || tab.own"
          role="img"
          :class="['h-1.5 w-1.5 rounded-full', tab.invalid ? 'bg-destructive' : 'bg-primary']"
          :title="tab.invalid ? $t('providers.editModelTabInvalid') : $t('providers.editModelTabOwnValues')"
          :aria-label="tab.invalid ? $t('providers.editModelTabInvalid') : $t('providers.editModelTabOwnValues')"
        />
      </TabsTrigger>
    </TabsList>

    <!-- Fixed height so switching tabs does not resize the dialog; the padding keeps focus rings unclipped. -->
    <div class="-mx-1 mt-3 h-80 max-h-[50vh] overflow-y-auto p-1">
      <TabsContent value="general" class="mt-0 flex flex-col gap-4">
        <div class="flex flex-col gap-1.5">
          <div class="flex h-5 items-center justify-between">
            <Label for="model-name">{{ $t('providers.editModelNameLabel') }}</Label>
            <ModelFieldReset v-if="own.has('name')" :field="$t('providers.editModelNameLabel')" @reset="reset('name')" />
          </div>
          <Input id="model-name" v-model="form.name" type="text" :placeholder="defaults.name" />
        </div>
        <div class="flex flex-col gap-1.5">
          <Label for="model-description">{{ $t('providers.editModelDescriptionLabel') }}</Label>
          <textarea
            id="model-description"
            v-model="form.description"
            rows="5"
            class="flex w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            :placeholder="$t('providers.editModelDescriptionPlaceholder')"
          />
          <p class="text-xs text-muted-foreground">{{ $t('providers.editModelDescriptionHint') }}</p>
        </div>
      </TabsContent>

      <TabsContent value="limits" class="mt-0 flex flex-col gap-6">
        <div class="grid grid-cols-2 gap-3">
          <ModelNumberField
            v-for="field in LIMIT_FIELDS"
            :id="`model-${field}`"
            :key="field"
            v-model="form.numbers[field]"
            :label="numberLabels[field]"
            :default-value="defaults[field]"
            :invalid="invalid.has(field)"
            integer
          />
        </div>
        <div class="flex flex-col gap-2">
          <span class="text-sm font-medium">{{ $t('providers.editModelCostSection') }}</span>
          <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <ModelNumberField
              v-for="field in COST_FIELDS"
              :id="`model-cost-${field}`"
              :key="field"
              v-model="form.numbers[field]"
              :label="numberLabels[field]"
              :default-value="defaults.cost[field]"
              :invalid="invalid.has(field)"
            />
          </div>
          <p class="text-xs text-muted-foreground">{{ $t('providers.editModelCostHint') }}</p>
        </div>
      </TabsContent>

      <TabsContent value="capabilities" class="mt-0 flex flex-col gap-4">
        <div v-for="item in switches" :key="item.field" class="flex items-center gap-3">
          <label :for="`model-${item.field}`" class="flex flex-1 cursor-pointer flex-col text-sm">
            {{ item.label }}
            <span class="text-xs text-muted-foreground">{{ item.hint }}</span>
          </label>
          <ModelFieldReset v-if="own.has(item.field)" :field="item.label" @reset="reset(item.field)" />
          <Switch :id="`model-${item.field}`" v-model:checked="form[item.field]" />
        </div>

        <div v-if="form.reasoning" class="flex flex-col gap-2">
          <div class="flex h-5 items-center justify-between">
            <span class="text-sm font-medium">{{ $t('providers.editModelThinkingSection') }}</span>
            <ModelFieldReset
              v-if="own.has('thinking')"
              :field="$t('providers.editModelThinkingSection')"
              @reset="reset('thinking')"
            />
          </div>
          <div class="grid gap-x-4 gap-y-2 sm:grid-flow-col sm:grid-cols-2 sm:grid-rows-3">
            <div v-for="row in form.thinkingRows" :key="row.level" class="flex items-center gap-2">
              <input
                :id="`thinking-${row.level}`"
                v-model="row.supported"
                type="checkbox"
                class="h-4 w-4 shrink-0 rounded border-border accent-primary"
              >
              <label :for="`thinking-${row.level}`" class="w-14 shrink-0 font-mono text-xs">{{ row.level }}</label>
              <Input
                v-model="row.value"
                type="text"
                :disabled="!row.supported"
                :placeholder="row.level"
                :aria-label="$t('providers.editModelThinkingValue', { level: row.level })"
                class="h-8 text-xs"
              />
            </div>
          </div>
          <p class="text-xs text-muted-foreground">{{ $t('providers.editModelThinkingHint') }}</p>
        </div>
      </TabsContent>
    </div>
  </Tabs>
</template>

<script setup lang="ts">
import type { ProviderModelDefaultsContract } from '@axiom/core/contracts'
import {
  COST_FIELDS,
  invalidModelFields,
  LIMIT_FIELDS,
  ownModelFields,
  resetModelField,
  type ModelNumberField,
  type ModelSettingsField,
  type ModelSettingsForm,
} from '~/utils/modelSettingsForm'

const props = defineProps<{
  defaults: ProviderModelDefaultsContract
}>()

const form = defineModel<ModelSettingsForm>('form', { required: true })

const { t } = useI18n()

const activeTab = ref('general')

const own = computed(() => ownModelFields(form.value, props.defaults))
const invalid = computed(() => invalidModelFields(form.value))

const numberLabels = computed<Record<ModelNumberField, string>>(() => ({
  contextWindow: t('providers.editModelContextWindow'),
  maxTokens: t('providers.editModelMaxTokens'),
  input: t('providers.editModelCostInput'),
  output: t('providers.editModelCostOutput'),
  cacheRead: t('providers.editModelCostCacheRead'),
  cacheWrite: t('providers.editModelCostCacheWrite'),
}))

const switches = computed(() => [
  { field: 'imageInput' as const, label: t('providers.editModelImageInput'), hint: t('providers.editModelImageInputHint') },
  { field: 'reasoning' as const, label: t('providers.editModelReasoning'), hint: t('providers.editModelReasoningHint') },
])

const tabs = computed(() => {
  const hasOwn = (...fields: ModelSettingsField[]) => fields.some(field => own.value.has(field))
  return [
    { value: 'general', label: t('providers.editModelTabGeneral'), own: hasOwn('name'), invalid: false },
    {
      value: 'limits',
      label: t('providers.editModelTabLimits'),
      own: hasOwn(...LIMIT_FIELDS, ...COST_FIELDS),
      invalid: invalid.value.size > 0,
    },
    {
      value: 'capabilities',
      label: t('providers.editModelCapabilitiesSection'),
      own: hasOwn('imageInput', 'reasoning') || (form.value.reasoning && hasOwn('thinking')),
      invalid: false,
    },
  ]
})

function reset(field: ModelSettingsField) {
  resetModelField(form.value, field, props.defaults)
}
</script>
