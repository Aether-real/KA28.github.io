/* KA28 老版本回归测试：node tests/regression.test.cjs */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = path.resolve(__dirname, '..');

function loadScript(context, relative) {
  const source = fs.readFileSync(path.join(root, relative), 'utf8');
  vm.runInContext(source, context, { filename: relative, timeout: 5000 });
}
function makeContext(extra = {}) {
  const storage = new Map();
  const context = vm.createContext({
    console,
    localStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, String(value))
    },
    window: {},
    setTimeout,
    clearTimeout,
    AbortController,
    fetch: async () => { throw new Error('test fetch not configured'); },
    performance,
    ...extra
  });
  return { context, storage };
}

async function testApiAdapter() {
  const { context, storage } = makeContext();
  const calls = [];
  let failFa = false, worldDelay = 450;
  const payloads = {
    help: {
      countdown: '02:30',
      data: [{ nbr: '3521566', date: '2026-12-22', time: '10:04:30', number: '2+5+0=7' }],
      message: 'success'
    },
    fa: {
      countdown: '00:42',
      data: [{ issue: '3521567', time: '2026-12-23 12:00:00', number: '8+2+0' }]
    },
    faKeno: { data: [{ issue: '3521567', nbrs: '1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20' }] },
    world: {
      ok: true,
      data: {
        draw: { nbr: 3521568, time: '2026-12-23 12:01:00', n1: 1, n2: 1, n3: 1 },
        next_nbr: 3521569,
        countdown: { seconds: 91 }
      }
    }
  };
  context.fetch = async url => {
    calls.push(url);
    let payload, delay;
    if (url.includes('pc28.help')) { payload = url.includes('/api/keno.json') ? { data: [{ nbr: '3521566', nbrs: '1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20' }] } : payloads.help; delay = 32; }
    else if (url.includes('pc28fa.cc')) {
      if (failFa) return { ok: false, status: 503, json: async () => ({}) };
      payload = url.includes('/api/keno.json') ? payloads.faKeno : payloads.fa; delay = 8;
    } else { payload = payloads.world; delay = worldDelay; }
    await new Promise(resolve => setTimeout(resolve, delay));
    return { ok: true, status: 200, json: async () => payload };
  };
  loadScript(context, 'js/ka28-api.js');
  const api = context.window.KA28API;
  assert.ok(api, 'API adapter should publish window.KA28API');

  const autoStart = Date.now();
  const latest = await api.get('/draws/latest?format=json');
  assert.ok(Date.now() - autoStart < 250, 'first valid response should return without waiting for a slower throttled source');
  assert.equal(api.state.lastSource, 'PC28FA', 'auto mode should select the fastest successful source');
  assert.equal(latest.data.draw.id, '3521567');
  assert.equal(latest.data.draw.number, '8+2+0');
  assert.equal(latest.data.draw.sum, 10);
  assert.equal(latest.data.countdown.seconds, 42, 'MM:SS countdown should be normalized');
  const kenoDraw = await api.get('/draws/3521567');
  assert.equal(kenoDraw.data.draw.keno.length, 20, 'existing Keno module should receive the matching 20-ball source');

  const historical = await api.get('/draws?limit=200');
  assert.equal(historical.data.items.length, 1, 'history should use the fastest compatible source and retain the legacy list contract');
  assert.deepEqual(Array.from(historical.data.items, r => r.id), ['3521567']);
  assert.equal(api.state.lastSource, 'PC28FA', 'a concurrent history request must not overwrite the active latest route');
  assert.equal(api.state.lastHistorySource, 'PC28FA');
  assert.ok(!calls.some(url => url.includes('pc28.world') && url.includes('draws?')),
    'PC28.WORLD latest-only source must not be used for history');

  api.setPreference('PC28.HELP');
  const manual = await api.get('/draws/latest?format=json');
  assert.equal(api.state.lastSource, 'PC28.HELP', 'manual preference should be honored');
  assert.equal(manual.data.draw.id, '3521566');
  assert.equal(manual.data.countdown.seconds, 150);

  api.setPreference('PC28FA');
  failFa = true;
  const fallback = await api.get('/draws/latest?format=json');
  assert.equal(api.state.lastSource, 'PC28.HELP', 'a failed manually preferred source should fail over to the fastest verified healthy source');
  assert.equal(fallback.data.draw.id, '3521566');
  const historyFallback = await api.get('/draws?limit=200');
  assert.equal(historyFallback.data.items[0].id, '3521566', 'history should fail over to the remaining history-capable source');

  // 手动选择仅最新源时，历史/Keno 必须改用支持该能力的最快线路。
  failFa = false;
  api.state.health['PC28.HELP'] = { latency: 55, lastSuccess: Date.now(), failedUntil: 0 };
  api.state.health.PC28FA = { latency: 6, lastSuccess: Date.now(), failedUntil: 0 };
  api.setPreference('PC28.WORLD');
  const worldManualHistory = await api.get('/draws?limit=200');
  assert.equal(worldManualHistory._source, 'PC28FA', 'a latest-only manual source should route history to the fastest compatible provider');

  const prefSaved = storage.get('ka28.api.preference');
  assert.equal(prefSaved, 'PC28.WORLD', 'manual source preference should persist');
  // 模拟 latest-only 源的限频等待：测速必须统计排队时间 + 网络响应时间。
  await new Promise(resolve => setTimeout(resolve, 470)); // 等待自动并发探测全部结束，避免旧探测覆盖健康值
  worldDelay = 8;
  api.SOURCES.find(source => source.name === 'PC28.WORLD').minIntervalMs = 35;
  storage.set('ka28.api.lastRequest.v1.PC28.WORLD', String(Date.now()));
  api.setPreference('PC28.WORLD');
  await api.get('/draws/latest?format=json');
  assert.ok(api.state.health['PC28.WORLD'].latency >= 40, 'route latency must include provider throttle wait, not only fetch duration');
  // 等待时间超过可接受门槛时应立即跳过该线路，不阻塞轮询，并回退至可用源。
  api.SOURCES.find(source => source.name === 'PC28.WORLD').minIntervalMs = 2500;
  storage.set('ka28.api.lastRequest.v1.PC28.WORLD', String(Date.now()));
  api.setPreference('PC28.WORLD');
  const skipStart = Date.now();
  const rateFallback = await api.get('/draws/latest?format=json');
  assert.ok(Date.now() - skipStart < 180, 'rate-limited source must not hold the latest-draw polling loop');
  assert.equal(rateFallback._source, 'PC28FA', 'manual source should fail over immediately when the provider is rate-limited');
  assert.equal(api.state.health['PC28.WORLD'].failedUntil, 0, 'a rate-limit skip must not be counted as a provider outage');
  assert.ok(api.state.health['PC28.WORLD'].latency >= 2500, 'rate-limit wait estimate must lower that source priority');
  // 过期测速被置为 null 后不能因 Number(null) === 0 而被误判为最快线路。
  api.state.health['PC28.HELP'] = { latency: null, failedUntil: 0 };
  api.state.health.PC28FA = { latency: 30, failedUntil: 0, lastSuccess: Date.now() };
  api.state.health['PC28.WORLD'] = { latency: 2500, failedUntil: 0 };
  api.setPreference('auto');
  api.state.initialProbeDone = true;
  const staleHealthChoice = await api.get('/draws/latest?format=json');
  assert.equal(staleHealthChoice._source, 'PC28FA', 'null/expired latency must use the unmeasured fallback rank, not zero milliseconds');
  const normalizedWorld = api.normalize(payloads.world.data.draw, 'PC28.WORLD');
  assert.equal(normalizedWorld.shape, '豹子');
  assert.equal(normalizedWorld.sum, 3);
  assert.equal(normalizedWorld.source, 'PC28.WORLD');
  console.log('✓ API adapter: source normalization, fastest route, manual choice, failover, history compatibility, countdown');
}

function testBacktestAndOmission() {
  const { context } = makeContext();
  loadScript(context, 'js/ka28-data.js');
  loadScript(context, 'js/ka28-algos.js');
  loadScript(context, 'js/ka28-backtest.js');
  const backtest = context.window.KA28_BACKTEST;

  // 对原版离线快照进行全量重算，确认源文件中的旧标签不会污染走势分类。
  const offline = context.window.KA28_HISTORY;
  assert.ok(Array.isArray(offline) && offline.length >= 500, 'legacy offline snapshot should remain available');
  const offlineRows = backtest.normalize(offline);
  assert.equal(offlineRows.length, offline.length, 'all offline records should normalize successfully');
  for (const row of offlineRows) {
    assert.equal(row.sum, row.nums.reduce((a, b) => a + b, 0));
    assert.equal(row.edge, row.sum <= 7 ? '小边' : row.sum <= 17 ? '中边' : '大边');
    const unique = new Set(row.nums).size;
    assert.equal(row.shape, unique === 1 ? '豹子' : unique === 2 ? '对子' : (() => { const a = row.nums.slice().sort((x,y)=>x-y); return a[1] === a[0] + 1 && a[2] === a[1] + 1 ? '顺子' : '杂六'; })());
  }
  const samples = [
    { id: '3521501', time: '2026-12-20 10:00:00', nums: [1, 1, 1], sum: 999, type: '错误', shape: '错误', edge: '错误' },
    { id: '3521502', time: '2026-12-20 10:03:30', n1: 2, n2: 2, n3: 7, combination: '错误', shape: '杂六' },
    { id: '3521503', time: '2026-12-20 10:07:00', digits: [1, 2, 3], shape: '豹子' },
    ['3521504', '2026-12-20 10:10:30', 1, 3, 5],
    { id: '3521505', time: '2026-12-20 10:14:00', nums: [9, 9, 0] },
    { id: '3521506', time: '2026-12-20 10:17:30', nums: [9, 9, 9] }
  ];
  const rows = backtest.normalize(samples);
  assert.equal(rows.length, 6);
  assert.equal(rows[0].sum, 3);
  assert.equal(rows[0].shape, '豹子');
  assert.equal(rows[1].shape, '对子');
  assert.equal(rows[2].shape, '顺子');
  assert.equal(rows[3].shape, '杂六');
  assert.equal(rows[4].edge, '大边');
  assert.equal(rows[5].type, '大单');
  assert.equal(rows[5].extreme, '极大');
  assert.deepEqual(Array.from(backtest.OMIT_DIMS, d => d.key), ['sum', 'combo', 'size', 'edge', 'extreme', 'shape', 'dragon']);
  const omissions = backtest.omissionQuery(rows, { limit: 100 });
  assert.ok(omissions.some(r => r.dim === 'shape' && r.key === '豹子'));
  assert.ok(omissions.some(r => r.dim === 'extreme' && r.key.startsWith('极大')));
  assert.ok(omissions.some(r => r.dim === 'edge' && r.key.startsWith('中边')));
  const trend = backtest.trendRows(rows, 6);
  assert.equal(trend.rows[0].id, '3521506', 'trend rows should be newest first');
  assert.ok(trend.cols.some(c => c.key === 'edge' && c.val(rows.at(-1)) === '大边'));
  console.log(`✓ history normalization: ${offlineRows.length} offline records + fixtures; sum/type/shape/edge/extreme recomputed; 7 omission dimensions and trend ordering`);
}

function testMarkupAndColorContract() {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const apiAt = html.indexOf('js/ka28-api.js');
  const loaderAt = html.indexOf('js/loader.js');
  const backtestAt = html.indexOf('js/ka28-backtest.js');
  const appAt = html.indexOf('js/ka28-app.js');
  assert.ok(apiAt >= 0 && apiAt < loaderAt && loaderAt < backtestAt && backtestAt < appAt,
    'API adapter must be executed before loader starts the legacy application');
  assert.match(html, /value="auto">自动识别最快路线/);
  assert.match(html, /value="PC28\.HELP"/);
  assert.match(html, /value="PC28FA"/);
  assert.match(html, /value="PC28\.WORLD"/);
  assert.match(html, /ka28-system\.css\?v=20261223-repair3/);
  const topTools = html.match(/<div class="top-tools"[\s\S]*?<\/div>\s*<\/div>\s*<\/header>/)?.[0] || '';
  assert.ok(!topTools.includes('api-route-control'), 'API source selector and probe button must no longer consume top-bar space');
  assert.match(html, /id="api-controls-staging" hidden/);

  const ids = [...html.matchAll(/\bid=["']([^"']+)["']/g)].map(m => m[1]);
  const duplicates = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert.deepEqual(duplicates, [], 'HTML must not introduce duplicate IDs');

  const appUi = fs.readFileSync(path.join(root, 'js/ka28-app.js'), 'utf8');
  const statsMoveAt = appUi.indexOf('pages.omission.appendChild(omissionStats)');
  const queryMoveAt = appUi.indexOf('pages.omission.appendChild(omit)');
  assert.ok(statsMoveAt >= 0 && queryMoveAt > statsMoveAt,
    'the legacy omission statistics panel must be placed above the omission query panel');
  const settingsBundle = fs.readFileSync(path.join(root, 'assets/settings.js'), 'utf8');
  assert.match(settingsBundle, /id:"apiRouteControlHost"/,
    'appearance settings must include a stable API control mount point');
  const legacyApp = fs.readFileSync(path.join(root, 'js/app.js'), 'utf8');
  assert.match(legacyApp, /routeControl\.parentElement===host\)return false/,
    'API mounting must stop immediately when the control is already in the settings host');
  assert.match(legacyApp, /settingsObserver\.observe\(settingsRoot,\{childList:true,subtree:true\}\)/,
    'the mount observer must be scoped to the settings root, not the full document body');
  assert.doesNotMatch(legacyApp, /settingsObserver\.observe\(document\.body/,
    'observing the whole body can retrigger on frequent draw updates');
  assert.match(legacyApp, /option\.textContent!==autoLabel\)option\.textContent=autoLabel/,
    'auto route option text must only be written when it actually changes');
  assert.match(legacyApp, /select\.options\[0\]\.textContent!==autoLabel/,
    'the current route label must use idempotent text updates too');
  const overviewAt = appUi.indexOf('class="k28-omit-overview"');
  const gridAt = appUi.indexOf('class="k28-omit-grid"', overviewAt);
  const toolbarAt = appUi.indexOf('class="k28-omit-toolbar"', gridAt);
  assert.ok(overviewAt >= 0 && overviewAt < gridAt && gridAt < toolbarAt,
    'omission overview and all stats must precede search/sort controls');
  assert.match(appUi, /v === '豹子' \? 'leopard' : v === '对子' \? 'pair' : v === '顺子' \? 'straight'/);
  assert.match(appUi, /k28-special-sum/);
  const systemCss = fs.readFileSync(path.join(root, 'css/ka28-system.css'), 'utf8');
  assert.match(systemCss, /k28-trend td\.k28-c-pair/);
  assert.match(systemCss, /k28-trend td\.k28-c-leopard/);
  assert.match(systemCss, /k28-trend td\.k28-c-straight/);
  assert.match(appUi, /getComputedStyle\(c\)\.color/,
    'PNG export must read computed cell colors from the rendered trend table');

  // Model the old failure: observer callback appends the control, a title write causes another
  // childList callback. The callback must no-op once the node is already mounted.
  let parent = 'staging', observerCalls = 0, textWrites = 0;
  const host = 'settings-host';
  const mount = () => {
    observerCalls++;
    if (parent === host) return false;
    parent = host;
    if (textWrites === 0) textWrites++;
    return true;
  };
  assert.equal(mount(), true, 'first observer callback should move the API control');
  assert.equal(mount(), false, 'the follow-up childList callback should not move or rewrite it again');
  assert.equal(observerCalls, 2, 'observer callback must settle after the single mount');
  console.log('✓ markup/style contract: script order, unique IDs, API settings mount, observer loop guard, omission order, trend/export colors');
}

(async () => {
  await testApiAdapter();
  testBacktestAndOmission();
  testMarkupAndColorContract();
  console.log('\nAll KA28 regression tests passed.');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
