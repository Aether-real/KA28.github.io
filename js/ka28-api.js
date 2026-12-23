/* KA28 老版本兼容 API 适配层
 * 多源并发测速、手动优先、故障自动切换；无第三方运行时依赖。
 * 接口字段统一后仍向旧 app.js 提供 {ok,data:{draw,items,countdown}} 结构。
 */
(function () {
  'use strict';

  // 仅启用有公开接口说明且允许浏览器跨域读取的来源。
  // PC28.WORLD 免费额度仅覆盖最新开奖；历史请求自动转到 HEL​​P / FA。
  const SOURCES = [
    { name: 'PC28.HELP', base: 'https://pc28.help', latest: '/api/kj.json?nbr=1', history: '/api/kj.json?nbr=100', keno: '/api/keno.json?nbr=1' },
    { name: 'PC28FA', base: 'https://pc28fa.cc', latest: '/api/kj.json?nbr=1', history: '/api/kj.json?nbr=100', keno: '/api/keno.json?nbr=1' },
    { name: 'PC28.WORLD', base: 'https://pc28.world/api/v1', latest: '/draws/latest?format=json', history: null, minIntervalMs: 7500 }
  ];
  const PREF_KEY = 'ka28.api.preference';
  const HEALTH_KEY = 'ka28.api.health.v1';
  const REQUEST_TS_PREFIX = 'ka28.api.lastRequest.v1.';
  const COOLDOWN_MS = 60000;
  const MAX_INLINE_WAIT_MS = 1800; // 超过此等待就跳过该源，立即故障转移，避免拖慢 3 秒轮询
  const HEALTH_MAX_AGE = 30 * 60 * 1000;

  function read(key, fallback) {
    try { const value = localStorage.getItem(key); return value == null ? fallback : value; }
    catch (_) { return fallback; }
  }
  function write(key, value) { try { localStorage.setItem(key, value); } catch (_) {} }
  function readJSON(key, fallback) {
    try { const value = JSON.parse(read(key, '')); return value && typeof value === 'object' ? value : fallback; }
    catch (_) { return fallback; }
  }
  function firstValid(...values) {
    for (let value of values) {
      if (value && typeof value === 'object') value = value.datetime ?? value.dateTime ?? value.time ?? value.opentime ?? value.open_time ?? value.openTime ?? value.timestamp ?? value.ts ?? value.value ?? '';
      if (value === undefined || value === null) continue;
      const text = String(value).trim();
      if (text && !/^(?:—|-|null|undefined|0)$/i.test(text)) return value;
    }
    return '';
  }
  function parseTime(value) {
    value = firstValid(value);
    if (!value) return NaN;
    const raw = String(value).trim();
    if (/^\d{9,13}(?:\.\d+)?$/.test(raw)) {
      let n = Number(raw); if (n < 1e12) n *= 1000;
      return Number.isFinite(n) ? n : NaN;
    }
    const plain = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (plain) return Date.parse(`${plain[1]}-${String(plain[2]).padStart(2, '0')}-${String(plain[3]).padStart(2, '0')}T${String(plain[4]).padStart(2, '0')}:${plain[5]}:${plain[6] || '00'}+08:00`);
    const timestamp = Date.parse(raw);
    return Number.isFinite(timestamp) ? timestamp : NaN;
  }
  function formatTime(value) {
    const timestamp = parseTime(value);
    if (!Number.isFinite(timestamp)) return String(value || '—').replace('T', ' ').replace(/([+-]\d\d:\d\d|Z)$/, '').slice(0, 19);
    const d = new Date(timestamp);
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).format(d).replace(/\//g, '-');
  }
  function shapeOf(nums) {
    const unique = new Set(nums).size;
    if (unique === 1) return '豹子';
    if (unique === 2) return '对子';
    const a = nums.slice().sort((x, y) => x - y);
    return a[1] === a[0] + 1 && a[2] === a[1] + 1 ? '顺子' : '杂六';
  }
  function comboOf(sum) { return (sum <= 13 ? '小' : '大') + (sum % 2 ? '单' : '双'); }
  function edgeOf(sum) { return sum <= 7 ? '小边' : sum <= 17 ? '中边' : '大边'; }
  function dragonOf(nums) { return nums[0] > nums[2] ? '龙' : nums[0] < nums[2] ? '虎' : '和'; }
  function kenoDigits(keno) {
    if (!Array.isArray(keno) || keno.length !== 20) return null;
    const balls = keno.map(Number);
    if (!balls.every(n => Number.isInteger(n) && n >= 1 && n <= 80)) return null;
    const groups = [[1, 4, 7, 10, 13, 16], [2, 5, 8, 11, 14, 17], [3, 6, 9, 12, 15, 18]];
    return groups.map(indices => indices.reduce((sum, idx) => sum + balls[idx], 0) % 10);
  }
  function normalizeKeno(raw) {
    let value = raw?.keno ?? raw?.keno20 ?? raw?.keno_numbers ?? raw?.kenoNumbers ?? raw?.nbrs ?? raw?.draw_nbrs ?? raw?.original_keno ?? raw?.originalKeno ?? raw?.numbers20;
    if (!value && Array.isArray(raw?.numbers) && raw.numbers.length === 20) value = raw.numbers;
    if (typeof value === 'string') value = value.split(/[\s,，;；|]+/).filter(Boolean);
    if (value && !Array.isArray(value) && typeof value === 'object') value = value.numbers ?? value.items ?? value.balls ?? value.data;
    if (!Array.isArray(value) || value.length !== 20) return null;
    const numbers = value.map(x => Number(typeof x === 'object' && x !== null ? (x.number ?? x.n ?? x.value ?? x.ball) : x));
    return numbers.every(n => Number.isInteger(n) && n >= 1 && n <= 80) && new Set(numbers).size === 20 ? numbers : null;
  }
  function recordFrom(raw, fallbackSource) {
    if (!raw || typeof raw !== 'object') return null;
    const id = String(firstValid(raw.nbr, raw.drawNbr, raw.draw_nbr, raw.issue, raw.expect, raw.period, raw.id, raw.draw_id) || '').trim();
    if (!id) return null;
    const keno = normalizeKeno(raw);
    let nums = [raw.n1, raw.n2, raw.n3].map(Number);
    if (!nums.every(n => Number.isInteger(n) && n >= 0 && n <= 9)) {
      const numberText = String(raw.draw_number ?? raw.open_number ?? raw.result ?? raw.numbers_text ?? raw.number ?? raw.num ?? '');
      const match = numberText.match(/(?:^|=)\s*(\d)\s*[+,，\s]\s*(\d)\s*[+,，\s]\s*(\d)(?=\s*(?:=|$))/);
      if (match) nums = match.slice(1, 4).map(Number);
      else if (Array.isArray(raw.nums) && raw.nums.length === 3) nums = raw.nums.map(Number);
      else if (Array.isArray(raw.numbers) && raw.numbers.length === 3) nums = raw.numbers.map(Number);
      else if (Array.isArray(raw.digits) && raw.digits.length === 3) nums = raw.digits.map(Number);
      else nums = kenoDigits(keno) || nums;
    }
    if (!nums.every(n => Number.isInteger(n) && n >= 0 && n <= 9)) return null;
    const sum = nums.reduce((a, b) => a + b, 0);
    const date = firstValid(raw.date, raw.draw_date, raw.open_date, raw.drawDate);
    const clock = firstValid(raw.time, raw.draw_time, raw.opentime, raw.open_time);
    const time = firstValid(raw.datetime, raw.date_time, raw.dateTime,
      (date && clock && !/^\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]/.test(String(clock))) ? `${date} ${clock}` : '',
      clock, raw.timestamp, raw.ts, raw.created_at, date);
    return {
      id, nbr: id, time: formatTime(time), timestamp: parseTime(time), nums,
      n1: nums[0], n2: nums[1], n3: nums[2], sum,
      combo: comboOf(sum), type: comboOf(sum), shape: shapeOf(nums),
      edge: edgeOf(sum), dragon: dragonOf(nums), keno: keno || [],
      source: fallbackSource || 'API'
    };
  }
  function extractKenoItems(payload) {
    const output = [], seen = new Set(), visited = new WeakSet();
    const collectionKeys = ['data', 'items', 'list', 'rows', 'records', 'draws', 'history', 'result', 'latest', 'draw', 'item'];
    const visit = (node, depth) => {
      if (node == null || depth > 8) return;
      if (Array.isArray(node)) { node.forEach(value => visit(value, depth + 1)); return; }
      if (typeof node !== 'object' || visited.has(node)) return;
      visited.add(node);
      const id = String(firstValid(node.nbr, node.drawNbr, node.draw_nbr, node.issue, node.expect, node.period, node.id, node.draw_id) || '').trim();
      const keno = normalizeKeno(node);
      if (id && keno && !seen.has(id)) { seen.add(id); output.push({ id, nbr: id, keno }); }
      collectionKeys.forEach(key => { if (node[key] !== undefined) visit(node[key], depth + 1); });
    };
    visit(payload, 0);
    output.sort((a, b) => /^\d+$/.test(a.id) && /^\d+$/.test(b.id) ? Number(a.id) - Number(b.id) : a.id.localeCompare(b.id, 'zh-CN', { numeric: true }));
    return output;
  }
  function extractItems(payload) {
    const output = [], seen = new Set(), visited = new WeakSet();
    const collectionKeys = ['data', 'items', 'list', 'rows', 'records', 'draws', 'history', 'result', 'latest', 'draw', 'item'];
    const visit = (node, depth) => {
      if (node == null || depth > 8) return;
      if (Array.isArray(node)) {
        const tuple = node.length >= 5 && !node.some(v => v && typeof v === 'object')
          && /^\d{5,}$/.test(String(node[0] ?? '').trim())
          && Number.isFinite(parseTime(node[1]))
          && node.slice(2, 5).every(v => /^\d$/.test(String(v).trim()));
        if (tuple) {
          const rec = recordFrom({ id: node[0], time: node[1], nums: node.slice(2, 5) }, 'API');
          if (rec && !seen.has(rec.id)) { seen.add(rec.id); output.push(rec); }
          return;
        }
        node.forEach(value => visit(value, depth + 1));
        return;
      }
      if (typeof node !== 'object' || visited.has(node)) return;
      visited.add(node);
      if (firstValid(node.nbr, node.drawNbr, node.draw_nbr, node.issue, node.expect, node.id, node.period, node.draw_id)) {
        const rec = recordFrom(node, 'API');
        if (rec && !seen.has(rec.id)) { seen.add(rec.id); output.push(rec); }
      }
      collectionKeys.forEach(key => { if (node[key] !== undefined) visit(node[key], depth + 1); });
    };
    visit(payload, 0);
    output.sort((a, b) => {
      const an = /^\d+$/.test(a.id) ? Number(a.id) : NaN;
      const bn = /^\d+$/.test(b.id) ? Number(b.id) : NaN;
      return Number.isFinite(an) && Number.isFinite(bn) ? an - bn : a.id.localeCompare(b.id, 'zh-CN', { numeric: true });
    });
    return output;
  }

  const savedPreference = read(PREF_KEY, 'auto');
  const state = {
    preference: SOURCES.some(s => s.name === savedPreference) ? savedPreference : 'auto',
    health: readJSON(HEALTH_KEY, {}), lastSource: '', lastError: '', initialProbeDone: false, lastRequestAt: {},
    latest: null, lastSync: 0, lastProbe: [], lastHistorySource: '', lastSingleSource: ''
  };
  Object.keys(state.health).forEach(name => {
    const health = state.health[name];
    if (!health || Date.now() - Number(health.lastSuccess || 0) > HEALTH_MAX_AGE) {
      state.health[name] = { ...(health || {}), latency: null, failedUntil: 0 };
    }
  });
  function healthOf(name) { return state.health[name] || {}; }
  function measuredLatency(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  function persistHealth() { write(HEALTH_KEY, JSON.stringify(state.health)); }
  function availableSources(mode) {
    const compatible = SOURCES.filter(source => mode === 'history' ? !!source.history : mode === 'keno' ? !!source.keno : !!source.latest);
    return compatible.length ? compatible : SOURCES.filter(source => !!source.latest);
  }
  function orderedSources(mode) {
    const sources = availableSources(mode);
    if (state.preference !== 'auto') {
      // 仅当手动选择的来源支持当前请求时才置顶；例如 WORLD 只支持最新，
      // 历史/Keno 请求改在兼容源中按已测速度选择，不固定落到数组第一项。
      const preferred = sources.find(source => source.name === state.preference);
      const remainder = sources.filter(source => source !== preferred);
      const healthyRemainder = remainder.filter(source => (healthOf(source.name).failedUntil || 0) <= Date.now());
      const pool = healthyRemainder.length ? healthyRemainder : remainder;
      pool.sort((a, b) => {
        const ah = healthOf(a.name), bh = healthOf(b.name);
        const av = measuredLatency(ah.latency) ?? (12000 + SOURCES.indexOf(a) * 700);
        const bv = measuredLatency(bh.latency) ?? (12000 + SOURCES.indexOf(b) * 700);
        return av - bv;
      });
      return preferred ? [preferred, ...pool] : pool;
    }
    const healthy = sources.filter(source => (healthOf(source.name).failedUntil || 0) <= Date.now());
    const base = healthy.length ? healthy : sources;
    return base.slice().sort((a, b) => {
      const ah = healthOf(a.name), bh = healthOf(b.name);
      const av = measuredLatency(ah.latency) ?? (12000 + SOURCES.indexOf(a) * 700);
      const bv = measuredLatency(bh.latency) ?? (12000 + SOURCES.indexOf(b) * 700);
      return av - bv;
    });
  }
  async function request(source, mode, timeoutMs, issueId) {
    const path = mode === 'history' ? source.history : mode === 'keno' ? source.keno : source.latest;
    if (!path) throw new Error(`${source.name} 不支持此查询`);
    const started = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
    const storedAt = Number(read(REQUEST_TS_PREFIX + source.name, 0)) || 0;
    const lastAt = Math.max(state.lastRequestAt[source.name] || 0, storedAt);
    const waitMs = Math.max(0, (source.minIntervalMs || 0) - (Date.now() - lastAt));
    if (waitMs > MAX_INLINE_WAIT_MS) {
      const limited = new Error(`${source.name} 限频中，还需等待约 ${Math.ceil(waitMs / 1000)} 秒；本次跳过并切换兼容线路`);
      limited.name = 'RateLimitError';
      limited.rateLimited = true;
      limited.waitMs = waitMs;
      const previous = healthOf(source.name);
      state.health[source.name] = { ...previous, latency: Math.max(Number(previous.latency) || 0, waitMs), failedUntil: 0, error: limited.message };
      persistHealth();
      throw limited;
    }
    if (waitMs) await new Promise(resolve => setTimeout(resolve, waitMs));
    state.lastRequestAt[source.name] = Date.now();
    if (source.minIntervalMs) write(REQUEST_TS_PREFIX + source.name, String(state.lastRequestAt[source.name]));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs || 8500);
    try {
      const response = await fetch(source.base + path, {
        method: 'GET', signal: controller.signal, cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      if (payload?.ok === false || payload?.success === false || payload?.status === 'error' || payload?.message === 'error') {
        throw new Error(payload?.message || payload?.error?.message || '接口返回错误');
      }
      const items = mode === 'keno' ? extractKenoItems(payload).filter(item => !issueId || String(item.id) === String(issueId)) : extractItems(payload);
      if (!items.length) throw new Error(mode === 'keno' ? '接口响应中没有匹配期号的 20 球 Keno 数据' : '接口响应中没有有效的三球开奖记录');
      const ended = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      const latency = Math.max(1, Math.round(ended - started));
      state.health[source.name] = { latency, lastSuccess: Date.now(), failedUntil: 0, error: '' };
      persistHealth();
      items.forEach(item => { item.source = source.name; });
      return { items, source: source.name, latency, payload };
    } catch (error) {
      const reason = error?.name === 'AbortError' ? '请求超时' : (error?.message || '请求失败');
      if (error?.rateLimited) {
        const previous = healthOf(source.name);
        state.health[source.name] = { ...previous, latency: Math.max(Number(previous.latency) || 0, Number(error.waitMs) || 0), failedUntil: 0, error: reason };
      } else {
        state.health[source.name] = { ...healthOf(source.name), failedUntil: Date.now() + COOLDOWN_MS, error: reason };
      }
      persistHealth();
      const wrapped = new Error(`${source.name}：${reason}`);
      if (error?.rateLimited) { wrapped.name = 'RateLimitError'; wrapped.rateLimited = true; wrapped.waitMs = error.waitMs; }
      throw wrapped;
    } finally { clearTimeout(timer); }
  }
  async function probeAll() {
    const tested = await Promise.all(SOURCES.map(async source => {
      try {
        const result = await request(source, 'latest', 6500);
        return { name: source.name, ok: true, latency: result.latency };
      } catch (error) { return { name: source.name, ok: false, skipped: !!error.rateLimited, error: error.message }; }
    }));
    tested.sort((a, b) => a.ok === b.ok ? (a.latency || 999999) - (b.latency || 999999) : a.ok ? -1 : 1);
    state.lastProbe = tested;
    return tested;
  }
  async function requestWithFallback(mode, timeoutMs, issueId) {
    // 首次打开：自动模式对所有可用源并发测速，按真实成功延迟选最快者。
    if (mode === 'latest' && state.preference === 'auto' && !state.initialProbeDone) {
      state.initialProbeDone = true;
      // 同时探测所有来源，但首个有效响应立即返回，避免被被节流的慢线路拖住首屏。
      // 其余请求继续写入各自的测速/健康状态，后续请求据此排序。
      const errors = [];
      const result = await new Promise((resolve, reject) => {
        let remaining = SOURCES.length;
        let settled = false;
        SOURCES.forEach(source => {
          request(source, 'latest', Math.min(timeoutMs || 8500, 6500)).then(value => {
            if (!settled) {
              settled = true;
              state.lastSource = value.source;
              state.lastError = '';
              resolve(value);
            }
          }, error => {
            errors.push(error);
            remaining--;
            if (!settled && remaining === 0) {
              state.lastError = errors.map(item => item.message).join('；');
              reject(new Error(state.lastError || '暂无可用开奖数据源'));
            }
          });
        });
      });
      return result;
    }
    const errors = [];
    for (const source of orderedSources(mode)) {
      if ((healthOf(source.name).failedUntil || 0) > Date.now() && availableSources(mode).some(s => (healthOf(s.name).failedUntil || 0) <= Date.now())) continue;
      try {
        const result = await request(source, mode, timeoutMs, issueId);
        if (mode === 'latest') state.lastSource = result.source;
        else if (mode === 'history') state.lastHistorySource = result.source;
        else state.lastSingleSource = result.source;
        state.lastError = '';
        return result;
      } catch (error) { errors.push(error.message); }
    }
    state.lastError = errors.join('；');
    throw new Error(state.lastError || '暂无可用开奖数据源');
  }
  function legacyItem(item) {
    return {
      ...item, id: item.id, nbr: item.id, n1: item.nums[0], n2: item.nums[1], n3: item.nums[2],
      number: item.nums.join('+'), time: item.time, keno: item.keno || []
    };
  }
  function countdownValue(value, root, payload) {
    const candidate = value ?? root?.seconds ?? payload?.seconds;
    if (candidate && typeof candidate === 'object') {
      const seconds = Number(candidate.seconds ?? candidate.remaining_seconds ?? candidate.remainingSeconds);
      return Number.isFinite(seconds) && seconds >= 0 ? { seconds } : null;
    }
    if (candidate == null || candidate === '') return null;
    const raw = String(candidate).trim();
    if (/^\d+(?:\.\d+)?$/.test(raw)) return { seconds: Math.max(0, Number(raw)) };
    const parts = raw.split(':').map(Number);
    if (parts.length >= 2 && parts.length <= 3 && parts.every(Number.isFinite) && parts.every(n => n >= 0 && n < 60)) {
      const seconds = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
      return { seconds };
    }
    return null;
  }
  function legacyResponse(result) {
    const items = result.items.map(legacyItem);
    const payload = result.payload || {};
    const draw = items[items.length - 1];
    const root = payload?.data && !Array.isArray(payload.data) ? payload.data : payload;
    const countdown = countdownValue(root?.countdown ?? payload?.countdown, root, payload);
    return {
      ok: true, _source: result.source,
      data: {
        draw, item: draw, items,
        countdown,
        next_draw_at: root?.next_draw_at ?? root?.nextDrawAt ?? payload?.next_draw_at ?? payload?.nextDrawAt,
        seconds: countdown?.seconds ?? root?.seconds ?? payload?.seconds
      }
    };
  }
  async function get(path, timeoutMs) {
    const normalizedPath = String(path || '');
    const isHistory = normalizedPath.startsWith('/draws?');
    const isSingle = /^\/draws\/[^/]+$/.test(normalizedPath) && !normalizedPath.startsWith('/draws/latest');
    const mode = isHistory ? 'history' : isSingle ? 'keno' : 'latest';
    const issueId = isSingle ? decodeURIComponent(normalizedPath.split('/').pop()) : '';
    const result = await requestWithFallback(mode, timeoutMs || 9000, issueId);
    if (isSingle) {
      const match = result.items.find(item => String(item.id) === issueId);
      if (!match) throw new Error('该 API 未返回指定期号的 Keno 号码');
      const draw = { id: match.id, nbr: match.id, keno: match.keno };
      return { ok: true, _source: result.source, data: { draw, item: draw, items: [draw] } };
    }
    return legacyResponse(result);
  }
  async function getHistory() { return get('/draws?limit=200'); }
  async function syncLatest() { const result = await requestWithFallback('latest', 9000); state.latest = result.items[result.items.length - 1]; state.lastSync = Date.now(); return legacyResponse(result); }
  function setPreference(value) {
    state.preference = SOURCES.some(source => source.name === value) ? value : 'auto';
    state.initialProbeDone = state.preference !== 'auto';
    write(PREF_KEY, state.preference);
    return state.preference;
  }
  function sourceList() { return SOURCES.map(source => ({ name: source.name, history: !!source.history, ...healthOf(source.name) })); }

  window.KA28API = {
    SOURCES, state, get, getHistory, syncLatest, setPreference, probeAll, sourceList,
    normalize: recordFrom, extractItems, extractKenoItems, formatTime, parseTime
  };
})();
