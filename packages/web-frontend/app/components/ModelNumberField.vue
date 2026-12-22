<template>
  <div class="flex min-w-0 flex-col gap-1">
    <div class="flex h-5 items-center justify-between gap-1">
      <Label :for="id" class="truncate text-xs text-muted-foreground">{{ label }}</Label>
      <ModelFieldReset v-if="value" :field="label" @reset="value = ''" />
    </div>
    <Input
      :id="id"
      v-model="value"
      type="number"
      :min="integer ? 1 : 0"
      :step="integer ? 1 : 'any'"
      :inputmode="integer ? 'numeric' : 'decimal'"
      :placeholder="String(defaultValue)"
      :aria-invalid="invalid"
      :class="invalid ? 'border-destructive focus-visible:ring-destructive' : ''"
    />
  </div>
</template>

<script setup lang="ts">
defineProps<{
  id: string
  label: string
  defaultValue: number
  integer?: boolean
  invalid?: boolean
}>()

const value = defineModel<string>({ required: true })
</script>
