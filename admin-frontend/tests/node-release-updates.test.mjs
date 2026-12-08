import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';

// 0.5.0: Admin card of verified kinomap-node / libtorrent releases
// (Canonical-Backend application/node_release_updates.py state()).
const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const lib = await import('data:text/javascript;base64,' + Buffer.from(
  ts.transpileModule(read('../src/lib/nodeReleases.ts'), {compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022}}).outputText,
).toString('base64'));
const card = read('../src/components/NodeReleaseUpdates.vue');
const services = read('../src/components/TorrentServices.vue');
const infra = read('../src/views/MediaInfrastructure.vue');
const detail = read('../src/views/MediaNodeDetail.vue');

const RUN = 'https://github.com/kinomap/node/actions/runs/123456';
const rel = (version, libtorrent, extra = {}) => ({version, commit: 'a'.repeat(40), tree: 'b'.repeat(40), libtorrent,
  created_at: '2026-12-09T03:40:00Z', node_contract: 2, tests: {unit: 'passed', integrity: 'passed', run_url: RUN},
  installed: false, newer: true, compatible: true, reason: null, ...extra});
const base = (extra = {}) => ({installed: ['2.0.0', '2.1.0'], current: '2.1.0', current_commit: 'c'.repeat(40),
  current_libtorrent: '2.0.11', current_libtorrent_source: 'heartbeat', upstream_libtorrent: '2.0.11',
  checked_at: '2026-12-08T09:00:00Z', check_ok: true, check_error: null, verified_at: '2026-12-08T09:00:00Z',
  releases: [], failed: [], check_pending: false, install_pending: null, install_result: null,
  nodes: [{node_id: 'torrent-node-1', profile: 'torrent', version: '2.1.0', commit: 'c'.repeat(40), libtorrent: '2.0.11'},
          {node_id: 'tg-node-1', profile: 'telegram', version: '2.1.0', commit: 'c'.repeat(40), libtorrent: null}],
  redeploy_pending: [], ...extra});

test('versions compare numerically (2.0.11 < 2.1.3 < 2.10.0)', () => {
  assert.equal(lib.compareVersions('2.0.11', '2.1.3'), -1);
  assert.equal(lib.compareVersions('2.10.0', '2.9.9'), 1);
  assert.equal(lib.compareVersions('2.1.3', '2.1.3'), 0);
  assert.equal(lib.compareVersions('2.0.11.1', '2.0.11'), 1);
  assert.equal(lib.compareVersions(null, '2.0.0'), -1);
  assert.equal(lib.compareVersions('garbage', null), 0);
});

test('status: up to date / ready verified release / Redeploy pending', () => {
  assert.deepEqual([lib.summary(base()).tone, lib.summary(base()).title], ['ok', 'Актуально']);
  const ready = base({upstream_libtorrent: '2.1.3', releases: [rel('2.1.1', '2.1.3'), rel('2.0.0', '2.0.11', {installed: true, newer: false})]});
  const s = lib.summary(ready);
  assert.equal(s.tone, 'warn');
  assert.equal(s.title, 'Готов проверенный релиз 2.1.1');
  assert.match(s.text, /libtorrent 2\.1\.3/);
  assert.equal(s.release.version, '2.1.1');
  assert.deepEqual(lib.readyReleases(ready).map(r => r.version), ['2.1.1']);
  const behind = lib.summary(base({redeploy_pending: ['tg-node-1']}));
  assert.equal(behind.title, 'Релиз 2.1.0 на VPS 1, нужен Redeploy');
  assert.match(behind.text, /tg-node-1/);
  assert.match(behind.text, /SC-015/);
  assert.match(lib.summary(base({install_pending: '2.1.1'})).title, /Скачивание 2\.1\.1 на VPS 1/);
  assert.equal(lib.summary(null).title, 'Нет данных');
  assert.equal(lib.summary(base({checked_at: null})).title, 'Ещё не проверялось');
});

test('status: failed CI for upstream libtorrent and incompatible releases need manual review', () => {
  const failed = base({upstream_libtorrent: '2.1.3', failed: [{libtorrent: '2.1.3', step: 'engine_integrity', at: '2026-12-09T03:30:00Z', run_url: RUN}]});
  const s = lib.summary(failed);
  assert.equal(s.tone, 'crit');
  assert.equal(s.title, 'libtorrent 2.1.3 несовместим, нужен ручной разбор');
  assert.match(s.text, /тест целостности движка/);
  assert.equal(lib.upstreamFailure(failed).step, 'engine_integrity');
  // A failure for an older libtorrent than the one running is history, not an alarm.
  assert.equal(lib.summary(base({upstream_libtorrent: '2.0.11', failed: [{libtorrent: '2.0.11', step: 'unit'}]})).tone, 'ok');
  const bad = base({releases: [rel('3.0.0', '2.2.0', {node_contract: 3, compatible: false, reason: 'node_contract'})]});
  assert.equal(lib.summary(bad).title, 'Релиз 3.0.0 несовместим, нужен ручной разбор');
  assert.deepEqual(lib.readyReleases(bad), []);
  assert.equal(lib.summary(base({upstream_libtorrent: '2.1.3'})).title, 'Вышел libtorrent 2.1.3');
  assert.equal(lib.stepText('wheels'), 'нет подходящих wheel-файлов на PyPI');
  assert.equal(lib.stepText('weird_step'), 'weird_step');
});

test('a failed check keeps the last verified data and explains the error code', () => {
  assert.equal(lib.summary(base({check_ok: false, check_error: 'github_unreachable'})).tone, 'ok');
  const none = lib.summary(base({check_ok: false, check_error: 'signature_invalid', verified_at: null}));
  assert.equal(none.title, 'Проверка не удалась');
  assert.match(none.text, /Подпись тега не прошла проверку/);
  assert.equal(lib.errorText('pypi_unreachable'), 'VPS 1 не достучался до PyPI.');
  assert.equal(lib.errorText('something_new'), 'Ошибка: something_new');
  assert.equal(lib.errorText(null), 'Неизвестная ошибка');
  for (const code of ['install_in_progress', 'release_unknown', 'release_incompatible', 'already_installed',
    'node_source_diverged', 'manifest_mismatch', 'not_on_main', 'archive_invalid', 'deploy_key_missing']) {
    assert.ok(lib.ERROR_TEXT[code], code);
  }
  assert.match(card, /v-if="staleCheck"/);
  assert.match(card, /Показаны данные проверки от/);
});

test('install result, libtorrent source and safe CI links', () => {
  assert.deepEqual(lib.installResultText({version: '2.1.1', outcome: 'installed', commit: 'd'.repeat(40)}),
    {tone: 'ok', text: `Релиз 2.1.1 скачан на VPS 1 (${'d'.repeat(12)}). Теперь Redeploy нод.`});
  assert.match(lib.installResultText({version: '2.1.1', outcome: 'failed', error: 'node_source_dirty'}).text, /локальные изменения/);
  assert.equal(lib.installResultText(null), null);
  assert.equal(lib.libtorrentSourceText('release'), 'из подписанного манифеста');
  assert.equal(lib.libtorrentSourceText('heartbeat'), 'по heartbeat нод');
  assert.equal(lib.libtorrentSourceText(null), 'неизвестно');
  assert.equal(lib.safeRunUrl(RUN), RUN);
  for (const url of ['https://github.com/evil/node/actions/runs/1', 'javascript:alert(1)', 'https://github.com/kinomap/node/actions/runs/1?x=<', null]) {
    assert.equal(lib.safeRunUrl(url), null, String(url));
  }
});

test('card: endpoints, buttons, confirmation, polling and no unsafe rendering', () => {
  assert.match(card, /'\/api\/v1\/admin\/media\/node-updates'/);
  assert.match(card, /axios\.post\(`\$\{BASE\}\/check`, \{\}, auth\(\)\)/);
  assert.match(card, /axios\.post\(`\$\{BASE\}\/install`, \{ version \}, auth\(\)\)/);
  for (const text of ['Проверить обновления', 'Скачать на VPS 1', 'Да, скачать', 'Проверенные релизы', 'Не прошли проверку CI', 'нужен Redeploy', 'Redeploy ноды', 'SC-015']) {
    assert.ok(card.includes(text), text);
  }
  // Install only for verified, compatible, newer releases, and only after a confirmation.
  assert.match(card, /<template v-if="ready\.includes\(rel\)">/);
  assert.match(card, /@click="confirmVersion = rel\.version"/);
  assert.match(card, /@click="install\(rel\.version\)"/);
  assert.match(card, /:disabled="checking \|\| !!view\?\.check_pending"/);
  assert.match(card, /:disabled="!!view\.install_pending \|\| !!installing"/);
  assert.match(card, /busy\.value \? 5000 : 30000/);
  assert.match(card, /onUnmounted\(\(\) => \{ disposed = true/);
  assert.match(card, /:href="safeRunUrl\(/);
  assert.match(card, /rel="noopener noreferrer"/);
  assert.doesNotMatch(card, /v-html|console\.(log|error)|localStorage\.setItem|innerHTML/);
  // Admin cookie session marker instead of 'Bearer null' (same as the other admin cards).
  assert.match(card, /localStorage\.getItem\('admin_token'\) \|\| 'cookie-session'/);
});

test('views: fleet card on Media Infrastructure, per-node card with Redeploy on the node page', () => {
  assert.match(infra, /import NodeReleaseUpdates from '\.\.\/components\/NodeReleaseUpdates\.vue'/);
  assert.match(infra, /<NodeReleaseUpdates \/>/);
  assert.match(detail, /import NodeReleaseUpdates from '\.\.\/components\/NodeReleaseUpdates\.vue'/);
  assert.match(detail, /<NodeReleaseUpdates :node-id="node\.node_id" :redeployable="!!node\.provisioned" @redeploy="showRedeployModal = true" \/>/);
  // The torrent engine card points to the release card; Redeploy is still the only way onto a node.
  const ltPart = services.split('<template v-else>')[0];
  assert.match(ltPart, /Обновления kinomap-node и libtorrent/);
  assert.match(ltPart, /<strong>Redeploy<\/strong>/);
  assert.doesNotMatch(ltPart.split('<template v-if="libtorrent">')[1], /<ServiceVersion/);
});
