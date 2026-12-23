<!--
SPDX-FileCopyrightText: 2026 Contributors to the CitrineOS Project

SPDX-License-Identifier: Apache-2.0
-->

<template>
  <div>
    <div class="mb-8 d-flex flex-wrap align-center justify-space-between ga-4">
      <div>
        <h1 class="text-headline-medium font-weight-bold mb-1" style="color: #153651">
          Hub
        </h1>
        <p class="text-body-medium mb-0" style="color: #587474">
          Roaming partners relayed through a hub, filtered to those that have
          pushed at least one location or tariff, and grouped by network:
          operations registered under the same name roll up into one row.
          Open one to see its own locations, tariffs, sessions and CDRs.
        </p>
      </div>

      <v-select
        v-model="selectedHubId"
        density="comfortable"
        hide-details
        item-title="name"
        item-value="id"
        :items="hubs"
        label="Hub"
        style="min-width: 260px"
        variant="outlined"
      />
    </div>

    <v-card class="export-card mb-8">
      <v-card-title style="color: #153651">Export CDRs</v-card-title>
      <v-card-subtitle class="text-wrap" style="color: #587474">
        Every CDR received through this hub, across all roaming partners,
        whose session overlaps the selected period — a CDR starting before or
        ending after the range is still included as long as it crosses into
        it, and both boundary days are covered in full.
      </v-card-subtitle>
      <v-card-text
        style="display: flex; flex-wrap: wrap; align-items: flex-end; gap: 24px"
      >
        <v-menu
          v-model="dateMenuOpen"
          :close-on-content-click="false"
          location="bottom start"
        >
          <template #activator="{ props: menuProps }">
            <v-text-field
              v-bind="menuProps"
              density="compact"
              hide-details
              label="Date range"
              :model-value="dateRangeLabel"
              prepend-inner-icon="mdi-calendar-range"
              readonly
              style="max-width: 260px"
              variant="outlined"
            />
          </template>

          <v-card rounded="lg">
            <v-date-picker
              v-model="dateRangeModel"
              multiple="range"
              rounded="lg"
              show-adjacent-months
              @update:model-value="onDateRangeSelected"
            />
          </v-card>
        </v-menu>

        <div>
          <div class="text-body-small mb-1" style="color: #587474">
            One detail sheet per
          </div>
          <v-btn-toggle
            v-model="sheetsBy"
            color="#3687c9"
            density="compact"
            mandatory
            variant="outlined"
          >
            <v-btn value="network">Network</v-btn>
            <v-btn value="operation">Operation (CC/PID)</v-btn>
          </v-btn-toggle>
        </div>

        <v-btn
          color="#3687c9"
          :disabled="!selectedHubId || !fromDate || !toDate"
          :loading="exporting"
          prepend-icon="mdi-file-excel-outline"
          variant="flat"
          @click="exportExcel"
        >
          Download Excel
        </v-btn>
      </v-card-text>

      <v-alert
        v-if="exportError"
        class="mx-4 mb-4"
        density="comfortable"
        type="error"
        variant="tonal"
      >
        {{ exportError }}
      </v-alert>
    </v-card>

    <v-alert
      v-if="error"
      class="mb-4"
      density="comfortable"
      type="error"
      variant="tonal"
    >
      {{ error }}
    </v-alert>

    <v-alert
      v-else-if="!loadingHubs && hubs.length === 0"
      class="mb-4"
      density="comfortable"
      type="info"
      variant="tonal"
    >
      No HUB-role partners found.
    </v-alert>

    <HubNetworkTable
      v-if="detail"
      action-label="Received data"
      :count-columns="countColumns"
      empty-text="No roaming partners with locations or tariffs for this hub yet."
      :items="detail.roamingCpos"
      :loading="loadingDetail"
      @open="openRoamingPartner"
    />
  </div>
</template>

<script lang="ts" setup>
  import type { HubEmspView, HubOverview } from '@/types/partner'
  import type { CdrSheetsBy } from '@/utils/hubCdrExport'
  import { computed, onMounted, ref, watch } from 'vue'
  import { useRouter } from 'vue-router'
  import { fetchHubEmspCdrExport, fetchHubEmspView, fetchHubs } from '@/api/hub'
  import HubNetworkTable from '@/components/HubNetworkTable.vue'
  import { downloadExcelWorkbook } from '@/utils/excel'
  import { buildHubCdrExportSheets } from '@/utils/hubCdrExport'

  const router = useRouter()
  const hubs = ref<HubOverview[]>([])
  const selectedHubId = ref<number | null>(null)
  const detail = ref<HubEmspView | null>(null)
  const loadingHubs = ref(false)
  const loadingDetail = ref(false)
  const error = ref<string | null>(null)

  const countColumns = [
    { title: 'Locations', key: 'locationCount' },
    { title: 'Tariffs', key: 'tariffCount' },
    { title: 'CDRs received', key: 'cdrCount' },
  ] as const

  function openRoamingPartner (roamingPartnerId: number) {
    router.push({
      name: 'emsp-roaming-detail',
      params: { id: String(roamingPartnerId) },
    })
  }

  function toDateInput (date: Date): string {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  }

  const now = new Date()
  const firstOfMonth = new Date(now.getFullYear(), now.getMonth(), 1)
  const lastOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0)

  const fromDate = ref(toDateInput(firstOfMonth))
  const toDate = ref(toDateInput(lastOfMonth))
  const dateMenuOpen = ref(false)
  const dateRangeModel = ref<Date[]>([firstOfMonth, lastOfMonth])
  const sheetsBy = ref<CdrSheetsBy>('network')
  const exporting = ref(false)
  const exportError = ref<string | null>(null)

  const dateRangeLabel = computed(() =>
    fromDate.value && toDate.value ? `${fromDate.value} → ${toDate.value}` : '',
  )

  function onDateRangeSelected (value: Date[]) {
    if (value.length < 2) {
      return
    }
    // eslint-disable-next-line unicorn/no-array-sort -- toSorted needs ES2023 lib, not configured here
    const sorted = value.slice().sort((a, b) => a.getTime() - b.getTime())
    fromDate.value = toDateInput(sorted[0])
    toDate.value = toDateInput(sorted.at(-1)!)
    dateMenuOpen.value = false
  }

  async function exportExcel () {
    if (!selectedHubId.value || !fromDate.value || !toDate.value) {
      return
    }
    exporting.value = true
    exportError.value = null
    try {
      const groups = await fetchHubEmspCdrExport(
        selectedHubId.value,
        `${fromDate.value}T00:00:00.000Z`,
        `${toDate.value}T23:59:59.999Z`,
      )

      if (groups.length === 0) {
        exportError.value = 'No CDRs attributed to a roaming partner in this period.'
        return
      }

      const hubPartyId = hubs.value.find(h => h.id === selectedHubId.value)?.partyId ?? selectedHubId.value
      downloadExcelWorkbook(
        `hub-${hubPartyId}-cdrs-${fromDate.value}-to-${toDate.value}.xlsx`,
        buildHubCdrExportSheets(groups, sheetsBy.value),
      )
    } catch (error_) {
      exportError.value = error_ instanceof Error ? error_.message : String(error_)
    } finally {
      exporting.value = false
    }
  }

  async function loadHubs () {
    loadingHubs.value = true
    error.value = null
    try {
      hubs.value = await fetchHubs()
      if (hubs.value.length > 0) {
        selectedHubId.value = hubs.value[0].id
      }
    } catch (error_) {
      hubs.value = []
      error.value = error_ instanceof Error ? error_.message : String(error_)
    } finally {
      loadingHubs.value = false
    }
  }

  async function loadDetail (hubId: number) {
    loadingDetail.value = true
    error.value = null
    try {
      detail.value = await fetchHubEmspView(hubId)
    } catch (error_) {
      detail.value = null
      error.value = error_ instanceof Error ? error_.message : String(error_)
    } finally {
      loadingDetail.value = false
    }
  }

  onMounted(loadHubs)
  watch(selectedHubId, hubId => {
    if (hubId != null) {
      loadDetail(hubId)
    }
  })
</script>

<style scoped>
.export-card {
  background: #ffffff !important;
  border: 1px solid #c5d3d3;
}
</style>
