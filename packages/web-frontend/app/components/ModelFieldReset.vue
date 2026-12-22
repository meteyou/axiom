<template>
  <button
    type="button"
    class="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    :title="$t('providers.editModelResetField', { field })"
    :aria-label="$t('providers.editModelResetField', { field })"
    @click="emit('reset')"
  >
    <AppIcon name="reset" size="sm" />
  </button>
</template>

<script setup lang="ts">
defineProps<{
  field: string
}>()

const emit = defineEmits<{
  reset: []
}>()
</script>
