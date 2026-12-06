<template>
  <div v-if="!isAdmin" class="flex h-full flex-col items-center justify-center gap-3 p-10 text-center text-muted-foreground">
    <AppIcon name="lock" size="xl" class="h-10 w-10" />
    <h1 class="text-xl font-semibold text-foreground">{{ $t('admin.title') }}</h1>
    <p class="text-sm">{{ $t('admin.description') }}</p>
  </div>

  <div v-else class="flex h-full flex-col overflow-hidden">
    <PageHeader :title="$t('mcp.title')" :subtitle="$t('mcp.subtitle')">
      <template #actions>
        <Button variant="outline" class="h-8 px-3 text-xs md:h-10 md:px-4 md:py-2 md:text-sm" @click="workspace?.openImport()">
          <AppIcon name="upload" class="mr-1 h-4 w-4" />
          {{ $t('mcp.import.action') }}
        </Button>
        <Button class="h-8 px-3 text-xs md:h-10 md:px-4 md:py-2 md:text-sm" @click="workspace?.openCreate()">
          <AppIcon name="add" class="mr-1 h-4 w-4" />
          {{ $t('mcp.addServer') }}
        </Button>
      </template>
    </PageHeader>

    <div class="mx-auto flex w-full max-w-5xl flex-1 flex-col overflow-hidden p-6">
      <McpServersWorkspace ref="workspace" />
    </div>
  </div>
</template>

<script setup lang="ts">
import McpServersWorkspace from '~/features/mcp/components/McpServersWorkspace.vue'

const { user } = useAuth()
const isAdmin = computed(() => user.value?.role === 'admin')
const workspace = ref<InstanceType<typeof McpServersWorkspace> | null>(null)
</script>
