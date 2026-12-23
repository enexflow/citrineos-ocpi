<!--
SPDX-FileCopyrightText: 2026 Contributors to the CitrineOS Project

SPDX-License-Identifier: Apache-2.0
-->

<template>
  <div>
    <div class="mb-3 d-flex flex-wrap align-center justify-space-between ga-3">
      <v-btn-toggle
        v-model="view"
        color="#3687c9"
        density="compact"
        mandatory
        variant="outlined"
      >
        <v-btn value="network">By network</v-btn>
        <v-btn value="operation">By operation</v-btn>
      </v-btn-toggle>

      <v-btn
        v-if="view === 'network' && networkKeys.length > 0"
        color="#3687c9"
        size="small"
        variant="text"
        @click="toggleAll"
      >
        {{ allExpanded ? 'Collapse all' : 'Expand all' }}
      </v-btn>
    </div>

    <v-data-table
      v-model:sort-by="sortBy"
      class="partners-table partners-table--clickable rounded-lg"
      :custom-key-sort="keepOrder"
      :headers="headers"
      hover
      item-value="key"
      :items="rows"
      :items-per-page="view === 'network' ? -1 : 10"
      :loading="loading"
      :row-props="rowProps"
      @click:row="onRowClick"
    >
      <template #item.identity="{ item }">
        <div
          v-if="item.kind === 'network'"
          class="py-2 d-flex align-center ga-3"
        >
          <v-icon
            color="#153651"
            :icon="expanded.has(item.key) ? 'mdi-chevron-down' : 'mdi-chevron-right'"
          />
          <div>
            <div class="d-flex align-center flex-wrap ga-2">
              <span class="font-weight-bold" style="color: #153651">
                {{ item.label }}
              </span>
              <v-chip color="#3687c9" size="x-small" variant="tonal">
                {{ item.memberCount }} operations
              </v-chip>
            </div>
            <div class="text-body-small" style="color: #587474">
              {{ item.sub }}
            </div>
          </div>
        </div>

        <div
          v-else
          class="py-2"
          :class="item.depth === 1 ? 'operation-child' : 'operation-alone'"
        >
          <div class="d-flex align-center flex-wrap ga-2">
            <span class="font-weight-medium" style="color: #153651">
              {{ item.label }}
            </span>
            <v-chip
              v-if="item.unnamed"
              color="warning"
              size="x-small"
              variant="tonal"
            >
              No name
            </v-chip>
          </div>
          <div class="text-body-small" style="color: #587474">
            {{ item.sub }}
          </div>
        </div>
      </template>

      <template #item.totalEnergyKwh="{ item }">
        {{ formatNumber(item.totalEnergyKwh) }}
      </template>

      <template #item.costLabel="{ item }">
        {{ costLabel(item.totalCost) }}
      </template>

      <template #item.actions="{ item }">
        <v-btn
          v-if="item.roamingPartnerId != null"
          color="#3687c9"
          size="small"
          variant="text"
          @click.stop="emit('open', item.roamingPartnerId)"
        >
          {{ actionLabel }}
        </v-btn>
      </template>

      <template #no-data>
        <div class="py-8 text-center text-medium-emphasis">
          {{ emptyText }}
        </div>
      </template>
    </v-data-table>
  </div>
</template>

<script
  lang="ts"
  setup
  generic="K extends string, T extends HubPartnerSummary & Record<K, number>"
>
  import type { CurrencyAmount } from '@/types/partner'
  import type {
    HubPartnerSummary,
    NetworkTableRow,
    NetworkTableSort,
    NetworkView,
  } from '@/utils/network'
  import { computed, ref, watch } from 'vue'
  import { buildNetworkTableRows, groupByNetwork, networkRowKey } from '@/utils/network'

  /**
   * Hub partners table, grouped by network (operations registered under the
   * same RoamingPartners.name) with an operation-by-operation view. Shared by
   * the CPO and eMSP Hub pages, which only differ by their count columns.
   */
  const props = defineProps<{
    items: T[]
    /** The page's own count columns, summed on network rows */
    countColumns: ReadonlyArray<{ title: string, key: K }>
    loading: boolean
    actionLabel: string
    emptyText: string
  }>()

  const emit = defineEmits<{ open: [roamingPartnerId: number] }>()

  const view = ref<NetworkView>('network')
  const expanded = ref<Set<string>>(new Set())

  // Another hub, another set of networks
  watch(() => props.items, () => {
    expanded.value = new Set()
  })

  const headers = computed(() => [
    { title: 'Roaming partner', key: 'identity', sortable: false },
    ...props.countColumns.map(c => ({ title: c.title, key: c.key })),
    { title: 'Energy (kWh)', key: 'totalEnergyKwh' },
    { title: 'Total cost', key: 'costLabel', sortable: false },
    { title: '', key: 'actions', sortable: false },
  ])

  // The table only records which column was clicked: rows come out of
  // buildNetworkTableRows already sorted, with operations kept under their
  // network, and a comparator that always ties tells the table to keep that
  // order instead of sorting the flat list itself.
  const sortBy = ref<NetworkTableSort[]>([])
  const keepOrder = computed(() =>
    Object.fromEntries(
      [...props.countColumns.map(c => c.key), 'totalEnergyKwh'].map(key => [key, () => 0]),
    ),
  )

  const rows = computed(() =>
    buildNetworkTableRows(
      props.items,
      props.countColumns.map(c => c.key),
      view.value,
      expanded.value,
      sortBy.value[0],
    ),
  )

  const networkKeys = computed(() =>
    groupByNetwork(props.items)
      .filter(g => g.members.length > 1)
      .map(g => networkRowKey(g)),
  )

  const allExpanded = computed(() =>
    networkKeys.value.every(key => expanded.value.has(key)),
  )

  function toggleNetwork (key: string) {
    const next = new Set(expanded.value)
    if (next.has(key)) {
      next.delete(key)
    } else {
      next.add(key)
    }
    expanded.value = next
  }

  function toggleAll () {
    expanded.value = allExpanded.value ? new Set() : new Set(networkKeys.value)
  }

  function rowProps ({ item }: { item: NetworkTableRow<K> }) {
    return { class: item.kind === 'network' ? 'network-row' : undefined }
  }

  function onRowClick (_event: unknown, row: { item: NetworkTableRow<K> }) {
    if (row.item.kind === 'network') {
      toggleNetwork(row.item.key)
    } else if (row.item.roamingPartnerId != null) {
      emit('open', row.item.roamingPartnerId)
    }
  }

  // Display at most 4 decimals
  function formatNumber (value: number) {
    return value.toLocaleString(undefined, { maximumFractionDigits: 4 })
  }

  function costLabel (totalCost: CurrencyAmount[]) {
    return totalCost.map(c => `${c.amount.toFixed(2)} ${c.currency}`).join(', ') || '—'
  }
</script>

<style scoped>
.partners-table {
  background: #ffffff !important;
  border: 1px solid #c5d3d3;
  overflow: hidden;
}

:deep(.partners-table--clickable .v-data-table__tr) {
  cursor: pointer;
}

:deep(.network-row) {
  background: #f6f9f9;
}

:deep(.network-row td) {
  font-weight: 600;
}

.operation-alone {
  padding-left: 36px;
}

.operation-child {
  margin-left: 11px;
  padding-left: 25px;
  border-left: 2px solid #c5d3d3;
}
</style>
