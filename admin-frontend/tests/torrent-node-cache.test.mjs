import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const libSource = read('../src/lib/torrentTuning.ts');
const lib = await import('data:text/javascript;base64,' + Buffer.from(
  ts.transpileModule(libSource, {compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022}}).outputText,
).toString('base64'));
const cache = read('../src/components/TorrentNodeCache.vue');
const guide = read('../src/components/TorrentVpsGuide.vue');
const services = read('../src/components/TorrentServices.vue');
const detail = read('../src/views/MediaNodeDetail.vue');

// Shape of the server contract (application/torrent_node_tuning.py presets/limits).
const preset = {cache_quota_gb: 16, ram_budget_mb: 1180, max_active: 4, connections_limit: 60, idle_keep_seconds: 300,
  warm_start_mb: 16, warm_tail_mb: 4, warm_next_episode: false, warm_next_mb: 0, warm_concurrency: 2};
const limits = {cache_quota_gb: {min: 0, max: 120, step: 0.5, unit: 'GiB'}, ram_budget_mb: {min: 256, max: 1673, step: 32, unit: 'MiB'},
  max_active: {min: 1, max: 12, step: 1, unit: ''}, connections_limit: {min: 20, max: 200, step: 10, unit: ''},
  idle_keep_seconds: {min: 30, max: 3600, step: 30, unit: 's'}, warm_start_mb: {min: 0, max: 256, step: 4, unit: 'MiB'},
  warm_tail_mb: {min: 0, max: 32, step: 1, unit: 'MiB'}, warm_next_mb: {min: 0, max: 256, step: 4, unit: 'MiB'},
  warm_concurrency: {min: 1, max: 4, step: 1, unit: ''}};

test('versions: 2.0.0+ (or a libtorrent heartbeat) is the built-in engine; 1.x keeps TorrServer', () => {
  assert.equal(lib.versionAtLeast('2.0.0', '2.0.0'), true);
  assert.equal(lib.versionAtLeast('2.1.3', '2.0.0'), true);
  assert.equal(lib.versionAtLeast('1.5.1', '2.0.0'), false);
  assert.equal(lib.versionAtLeast(null, '2.0.0'), false);
  assert.equal(lib.versionAtLeast('garbage', '2.0.0'), false);
  assert.equal(lib.isLibtorrentNode('1.5.1', {libtorrent: {status: 'healthy'}}), true);
  assert.equal(lib.isLibtorrentNode('2.0.0', {torrserver: {status: 'healthy'}}), false);
  assert.equal(lib.isLibtorrentNode('2.0.0', null), true);
  assert.equal(lib.isLibtorrentNode('1.5.1', null), false);
});

test('Min/Mid/Max cards show concrete numbers for this hardware', () => {
  const rows = Object.fromEntries(lib.presetRows(preset, 8).map(r => [r.key, r.value]));
  assert.equal(rows.cache_quota_gb, '16 ГиБ');
  assert.equal(rows.ram_budget_mb, '1.2 ГиБ');
  assert.equal(rows.max_active, '4');
  assert.equal(rows.connections_limit, '60');
  assert.equal(rows.warm_start_mb, '16 / 4 МиБ');
  assert.equal(rows.warm_next_mb, 'выкл.');
  assert.equal(rows.readahead_mb, '8 МиБ');
  const mid = Object.fromEntries(lib.presetRows({...preset, warm_next_episode: true, warm_next_mb: 32}).map(r => [r.key, r.value]));
  assert.equal(mid.warm_next_mb, '32 МиБ');
  assert.equal(lib.formatParam('cache_quota_gb', 0), 'без долгого кэша');
  assert.equal(lib.formatParam('idle_keep_seconds', 300), '5 мин');
});

test('Custom is pre-checked against the server limits, the server stays authoritative', () => {
  assert.deepEqual(lib.customErrors(preset, limits), {});
  const errors = lib.customErrors({...preset, ram_budget_mb: 4096, max_active: 2.5, warm_tail_mb: Number.NaN}, limits);
  assert.match(errors.ram_budget_mb, /256–1673 МиБ/);
  assert.equal(errors.max_active, 'Только целое число');
  assert.equal(errors.warm_tail_mb, 'Введите число');
  assert.deepEqual(lib.customErrors({...preset, cache_quota_gb: 12.5}, limits), {});
  const server = lib.serverErrors({code: 'invalid_profile', errors: [{field: 'ram_budget_mb', message: 'out of the safe range for this node', min: 256, max: 1673}]});
  assert.equal(server.ram_budget_mb, 'Вне безопасного диапазона (256–1673)');
});

test('every note code and apply state the server emits has a Russian explanation', () => {
  // Canonical-Backend application/torrent_node_tuning.py notes(hw)
  const notes = ['cache_dir_unavailable', 'disk_too_small_for_cache', 'hdd_low_iops', 'disk_kind_unknown',
    'ram_below_recommended', 'ceiling_below_host_ram_redeploy', 'ceiling_above_host_ram_redeploy'];
  for (const code of notes) {
    assert.ok(lib.NOTE_TEXT[code], `note ${code} explained`);
    assert.match(lib.NOTE_TEXT[code].text, /[а-я]/);
  }
  for (const state of ['applied', 'pending', 'partial', 'offline', 'unsupported', 'waiting_hardware', 'error']) {
    assert.ok(lib.STATE_TEXT[state], `state ${state}`);
  }
  assert.equal(lib.NOTE_TEXT.ceiling_below_host_ram_redeploy.redeploy, true);
});

test('Redeploy is suggested for 1.x nodes, grown RAM and restart-only params', () => {
  assert.equal(lib.redeployReasons({node_version: '2.0.0', notes: [], reported: null}, '2.0.0').length, 0);
  assert.match(lib.redeployReasons({node_version: '1.5.1', notes: []}, '1.5.1')[0], /2\.0\.0/);
  assert.match(lib.redeployReasons({node_version: '2.0.0', notes: ['ceiling_below_host_ram_redeploy']}, '2.0.0')[0], /Redeploy/);
  assert.match(lib.redeployReasons({node_version: '2.0.0', notes: [], reported: {restart_required: ['ram_budget_mb']}}, '2.0.0')[0], /RAM-бюджет/);
});

test('node page panel uses the tuning/purge contract and applies via heartbeat without SSH', () => {
  assert.match(cache, /\/torrent-tuning`/);
  assert.match(cache, /axios\.put\(`\$\{base\.value\}\/torrent-tuning`/);
  assert.match(cache, /axios\.post\(`\$\{base\.value\}\/torrent-cache\/purge`/);
  assert.match(cache, /purge_pending/);
  assert.match(cache, /data-test="purge-confirm"/);
  for (const field of ['cpu_cores', 'ram_total_mb', 'ram_available_mb', 'worker_limit_mb', 'os_reserve_mb', 'disk_total_gb', 'disk_free_gb', 'disk_kind', 'read_iops', 'hit_ratio', 'ttff_p50_ms', 'ttff_cache_p50_ms']) {
    assert.ok(cache.includes(field), field);
  }
  assert.match(cache, /v-for="mode in PRESET_MODES"/);
  assert.match(cache, /tnc-active': active === mode/);
  assert.match(cache, /:min="view\.limits\?\.\[key\]\?\.min"/);
  assert.match(cache, /≤ 15 с/);
  assert.match(cache, /без SSH/);
  assert.match(cache, /<TorrentVpsGuide :notes=/);
  assert.match(detail, /<TorrentNodeCache v-if="node\.profile==='torrent'" :node-id="node\.id"/);
});

test('VPS guide: libtorrent + NVMe, reserves, upgrade path, every note code; no MTProto/Telegram advice', () => {
  assert.match(guide, /NVMe/);
  assert.match(guide, /Redeploy/);
  assert.match(guide, /max\(1 ГиБ, 15 % RAM\)/);
  assert.match(guide, /v-for="code in codes"/);
  assert.doesNotMatch(guide, /MTProto выбрать|api_id|Telegram-аккаунт/);
});

test('TorrentServices: built-in libtorrent for 2.0.0+, no TorrServer updater; 1.x fallback kept', () => {
  assert.match(services, /services\?\.libtorrent/);
  assert.match(services, /\/api\/v1\/admin\/services\/versions/);
  assert.match(services, /engines/);
  assert.match(services, /Встроенный движок libtorrent/);
  const [ltPart, legacyPart] = services.split('<template v-else>');
  assert.doesNotMatch(ltPart.split('<template v-if="libtorrent">')[1], /<ServiceVersion/);
  assert.match(legacyPart, /<ServiceVersion v-if="nodeId" service="torrserver"/);
});
