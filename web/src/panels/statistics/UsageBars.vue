<script setup lang="ts">
/**
 * One bar per period, split by model, and the legend that names the parts. With
 * more than one model each part wide enough for it carries its legend number,
 * so the two match without telling the colours apart.
 */
import type { Series } from './series.ts';

export type Bucket = { key: string, name: string, label: string, total: number, title: string, models: { model: string, in: number, out: number }[] };

defineProps<{ buckets: Bucket[], models: string[], series: Series, max: number, canDrill: boolean }>();
defineEmits<{ drill: [key: string] }>();
const fmt = (n: number) => Math.round(n).toLocaleString();
</script>

<template>
  <div class="usage-bars">
    <component :is="canDrill ? 'button' : 'div'" v-for="b in buckets" :key="b.key" class="usage-bar-row"
               :class="{ clickable: canDrill }" :type="canDrill ? 'button' : undefined" :title="b.title"
               :aria-label="canDrill ? `Show ${b.name}` : undefined" @click="canDrill && $emit('drill', b.key)">
      <span class="usage-bar-label">{{ b.label }}</span>
      <span class="usage-bar-track"><span class="usage-bar-fill" :style="{ width: `${Math.max((b.total / max) * 100, 1)}%` }">
        <span v-for="m in b.models.filter((x) => x.in || x.out)" :key="m.model" class="usage-bar-seg"
              :style="{ flexGrow: m.in + m.out, background: series.color(m.model) }">
          <span v-if="models.length > 1" class="usage-bar-key" aria-hidden="true">{{ series.number(m.model) }}</span>
        </span>
      </span></span>
      <span class="usage-bar-count">{{ fmt(b.total) }}</span>
    </component>
  </div>
  <div v-if="models.length > 1" class="legend">
    <span v-for="m in models" :key="m" class="legend-item"><span class="legend-swatch" :style="{ background: series.color(m) }" /><b class="legend-key">{{ series.number(m) }}</b> {{ m }}</span>
  </div>
</template>
