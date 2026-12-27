// Color is never the only signal (issue #65): a failed call says so, chart
// parts carry a number, an image that could not be attached shows why, and the
// parts of a control that say its state reach WCAG's 3:1 (SC 1.4.11).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { createSSRApp } from 'vue';
import { createPinia } from 'pinia';
import { renderToString } from 'vue/server-renderer';

// ---------- the real components, rendered to HTML ----------

let vite;
before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL('../web', import.meta.url)), configFile: false, plugins: [vue()], appType: 'custom', logLevel: 'error',
    server: { middlewareMode: true, ws: false, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true }
  });
});
after(() => vite?.close());
const load = (path) => vite.ssrLoadModule(`/src/${path}`);
async function render(path, props, setup) {
  const pinia = createPinia();
  await setup?.(pinia);
  return renderToString(createSSRApp((await load(path)).default, props).use(pinia));
}
/** What a reader sees: no tags, so no title, class or aria-label either. */
const text = (html) => html.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

const step = (over) => ({ name: 'web__search', arg: '', args: '{}', result: 'Error: no', state: 'done', error: false, compacted: false, startedAt: 1000, endedAt: 2200, ...over });

test('a failed tool call says "failed" beside its duration, unopened', async () => {
  assert.match(text(await render('chat/transcript/ToolStep.vue', { step: step({ error: true }) })), /failed · 1\.2s/);
});

test('a failed call with no timing (replayed) still says "failed"; a good one never does', async () => {
  assert.match(text(await render('chat/transcript/ToolStep.vue', { step: step({ error: true, startedAt: null, endedAt: null }) })), /failed$/);
  const good = text(await render('chat/transcript/ToolStep.vue', { step: step() }));
  assert.match(good, /1\.2s/);
  assert.doesNotMatch(good, /failed/);
});

for (const [when, normalized] of [['the browser could not open', null], ['the server refused', { mime: 'image/png', data: 'AAAA' }]]) {
  test(`an image ${when} shows its name and error as text`, async () => {
    const html = await render('chat/composer/AttachmentTray.vue', {}, async (pinia) => {
      (await load('stores/attachments.ts')).useAttachments(pinia).pending = [{ key: 'a', file: { name: 'cat.png', size: 5 }, isImage: true, normalized, error: 'could not read that image' }];
    });
    assert.match(text(html), /cat\.png.*could not read that image/);
  });
}

test('a usage bar and its legend carry the same number for a model, also past the eighth', async () => {
  const { createSeries } = await load('panels/statistics/series.ts');
  const models = Array.from({ length: 9 }, (_, i) => `model-${'abcdefghi'[i]}`);
  const series = createSeries();
  for (const m of models) series.number(m);
  // The bar has its own order (largest first), so position cannot stand in for the number.
  const parts = [...models].reverse().map((model) => ({ model, in: 10, out: 1 }));
  const html = await render('panels/statistics/UsageBars.vue', {
    buckets: [{ key: '2026', name: '2026', label: '2026', total: 99, title: '', models: parts }], models, series, max: 99, canDrill: true
  });
  const [bars, legend] = html.split('class="legend"');
  assert.deepEqual([...bars.matchAll(/class="usage-bar-key"[^>]*>(\d+)</g)].map((m) => m[1]), ['9', '8', '7', '6', '5', '4', '3', '2', '1']);
  models.forEach((m, i) => assert.ok(text(`<i class="legend"${legend}`).includes(`${i + 1} ${m}`), `the legend numbers ${m}`));
});

// ---------- contrast, computed from the stylesheet ----------

const css = readFileSync(new URL('../web/src/styles/base.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const declarations = (body) => Object.fromEntries([...body.matchAll(/([\w-]+)\s*:\s*([^;]+);?/g)].map((m) => [m[1], m[2].trim()]));
const roots = (re) => Object.assign({}, ...[...css.matchAll(re)].map((m) => declarations(m[1])));
const light = roots(/^:root \{([^}]*)\}/gm);
const THEMES = { light, dark: { ...light, ...roots(/:root:not\(\[data-theme="light"\]\) \{([^}]*)\}/g) } };

/** A property as the last rule naming exactly this selector sets it. */
function declared(selector, prop) {
  let value;
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (selectors.split(',').some((s) => s.trim() === selector)) value = declarations(body)[prop] ?? value;
  }
  // A state rule that does not set it leaves the plain control's.
  const plain = selector.replace(/ input:checked \+|\[aria-checked="true"\]/, '');
  if (!value && plain !== selector) return declared(plain, prop);
  assert.ok(value, `${selector} sets ${prop}`);
  return value;
}
/** The first color in a CSS value, as [r, g, b, alpha]. */
function color(value, vars) {
  const mix = value.match(/color-mix\(in srgb, (.+?) (\d+)%, (.+)\)/);
  if (mix) {
    const a = color(mix[1], vars), b = color(mix[3], vars), w = mix[2] / 100;
    const alpha = a[3] * w + b[3] * (1 - w);
    return [0, 1, 2].map((i) => (a[i] * a[3] * w + b[i] * b[3] * (1 - w)) / alpha).concat(alpha);
  }
  const name = value.match(/var\((--[\w-]+)/);
  if (name) return color(vars[name[1]], vars);
  if (/transparent/.test(value)) return [0, 0, 0, 0];
  const hex = value.match(/#([\da-f]{6}|[\da-f]{3})\b/i)?.[1];
  assert.ok(hex, `a color this test can read: ${value}`);
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)).concat(1);
}
const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
const luminance = (c) => c.slice(0, 3).map((v) => v / 255).map((v) => (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4))
  .reduce((n, v, i) => n + v * [.2126, .7152, .0722][i], 0);
function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + .05) / (lo + .05);
}
function reaches3(a, b, what) {
  const r = ratio(a, b);
  assert.ok(r >= 3, `${what}: ${r.toFixed(2)}:1, needs 3:1`);
}

const SWITCHES = [
  { track: '.switch', thumb: '.switch::after', on: '.switch[aria-checked="true"]', thumbOn: '.switch[aria-checked="true"]::after' },
  ...['.set-switch', '.automation-switch'].map((s) => ({
    track: `${s} .switch-track`, thumb: `${s} .switch-track::after`,
    on: `${s} input:checked + .switch-track`, thumbOn: `${s} input:checked + .switch-track::after`
  }))
];
for (const [mode, vars] of Object.entries(THEMES)) {
  for (const s of SWITCHES) for (const [state, track, thumb] of [['off', s.track, s.thumb], ['on', s.on, s.thumbOn]]) {
    test(`${s.track}, ${state}, ${mode}: the track stands out from every surface and the thumb from the track`, () => {
      const t = color(declared(track, 'background'), vars);
      for (const surface of ['--raise', '--bg', '--panel']) reaches3(t, color(`var(${surface})`, vars), `track on ${surface}`);
      reaches3(color(declared(thumb, 'background'), vars), t, 'thumb on track');
    });
  }
  for (const tabs of ['.adm-tabs', '.int-tabs']) {
    test(`${tabs}, ${mode}: the selected tab is underlined at 3:1`, () => {
      const line = color(declared(`${tabs} button.active::after`, 'border-bottom'), vars);
      for (const surface of ['--raise', '--bg']) {
        const page = color(`var(${surface})`, vars);
        reaches3(line, over(color(declared(`${tabs} button.active`, 'background'), vars), page), `underline on the tab, on ${surface}`);
        reaches3(line, page, `underline on ${surface}`);
      }
    });
  }
}

// A theme sets its own palette, so a fixed white thumb can vanish on its grey.
const themeFile = (id) => readFileSync(new URL(`../web/public/themes/${id}/${id}.css`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const palettes = (id) => [...themeFile(id).matchAll(/:root\[data-theme="[\w-]+"\]\s*\{([^}]*)\}/g)].map((m) => declarations(m[1])).filter((d) => d['--bg']);
const PALETTES = {
  'a dark theme with a pale grey': { ...THEMES.dark, '--bg': '#121212', '--faint': '#a8a8a8' },
  ...Object.fromEntries(['fall-fairy', 'cyber-grid'].flatMap((id) => palettes(id).map((p, i) => [`${id}${i ? ', dark' : ''}`, { ...light, ...p }])))
};
for (const [name, vars] of Object.entries(PALETTES)) {
  test(`${name}: a switch's thumb stands out from its track, off and on`, () => {
    for (const s of SWITCHES) {
      reaches3(color(declared(s.thumb, 'background'), vars), color(declared(s.track, 'background'), vars), `${s.track}, off`);
      reaches3(color(declared(s.thumbOn, 'background'), vars), color(declared(s.on, 'background'), vars), `${s.track}, on`);
    }
  });
}
