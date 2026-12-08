const test = require('node:test');
const assert = require('node:assert/strict');
const { customPractices } = require('../cloudfunctions/bijingSync/customPractices');
const apiPath = require.resolve('../miniprogram/utils/customPracticeApi');

const owner = { openid: 'alice', studentNumber: 'BJ123', bindingVersion: 'first' };

function cloud(serve, resolveStudent = async (openid, student, version) =>
  openid === owner.openid && student === owner.studentNumber && version === owner.bindingVersion ? student : null) {
  const calls = [];
  return { calls, run: event => customPractices(event, {
    openid: owner.openid, bindings: { resolveBoundStudent: resolveStudent },
    axios: { request: request => { calls.push(request); return serve(request); } },
    getApiBase: () => 'https://data.test/', getAccessToken: () => 'existing-openapi-test-token'
  }) };
}

function client(backend) {
  const storage = new Map([['userOpenId', owner.openid], ['userInfo', { bijingBound: true,
    bijingStudentNumber: owner.studentNumber, bijingBindingVersion: owner.bindingVersion }]]);
  global.wx = { getStorageSync: key => structuredClone(storage.get(key)),
    setStorageSync: (key, value) => storage.set(key, structuredClone(value)), removeStorageSync: key => storage.delete(key),
    cloud: { callFunction({ name, data, success, fail }) {
      assert.equal(name, 'bijingSync');
      backend.run(data).then(result => success({ result }), fail);
    } } };
  const reopen = () => { delete require.cache[apiPath]; return require(apiPath); };
  return { api: reopen(), reopen, storage };
}

const ok = data => ({ status: 200, data: { success: true, data } });
const base = { expectedOpenid: 'alice', expectedStudentNumber: 'BJ123', expectedBindingVersion: 'first' };

test('cloud forwards fixed custom endpoints with the existing OpenAPI token and verified student', async () => {
  const server = cloud(() => ok([]));
  const { api } = client(server);
  assert.deepEqual(await api.list(owner, 'active'), []);
  assert.equal(server.calls[0].url, 'https://data.test/api/openapi/practices/custom');
  assert.deepEqual(server.calls[0].params, { status: 'all' });
  await api.entries(owner, 3, { month: '2026-12', page: 2, date: '2026-12-01', studentNumber: 'other' });
  assert.deepEqual(server.calls[1].params, { month: '2026-12', page: 2, date: '2026-12-01' });
  assert.deepEqual(server.calls[1].headers, { 'X-Access-Token': 'existing-openapi-test-token',
    'X-Expected-Student-Number': 'BJ123' });
  for (const override of [{ expectedOpenid: 'bob' }, { expectedStudentNumber: 'BJ999' },
    { expectedBindingVersion: '' }, { practiceId: '../summary' }, { action: 'admin' }]) {
    assert.equal((await server.run({ ...base, action: 'entries', practiceId: 1, ...override })).success, false);
  }
  assert.equal(server.calls.length, 2);
});

test('a binding change during the upstream read suppresses private results', async () => {
  let n = 0;
  const server = cloud(() => ok([{ name: '私人日记' }]), async () => ++n === 1 ? 'BJ123' : null);
  const result = await server.run({ ...base, action: 'list' });
  assert.equal(result.code, 'BINDING_INVALID');
  assert.equal(result.data, undefined);
});

test('custom card totals page through the 02:00 practice day across a month boundary', async () => {
  const practiceDate = '2026-10-31', calendarDate = '2026-11-01';
  const rows = (time, amount, count = 1) => Array.from({ length: count }, () => ({ occurredAt: time, amount }));
  const counting = [
    ...rows('2026-11-01 02:00:00', 99),
    ...rows('2026-11-01 01:59:59', 3),
    ...rows('2026-10-31 17:00:00', 2, 100),
    ...rows('2026-10-31 02:00:00', 7),
    ...rows('2026-10-31 01:59:59', 80, 100)
  ];
  const journals = [...rows('2026-11-01 00:00:00', null), ...rows('2026-10-31 02:00:00', null)];
  const server = cloud(({ url, params: { month, date, page, pageSize } }) => {
    assert.equal(month, date.slice(0, 7));
    const source = url.endsWith('/1/entries') ? counting : journals;
    const records = source.map((row, id) => ({ ...row, id: id + 1 })).filter(row => row.occurredAt.startsWith(date));
    return ok({ records: records.slice((page - 1) * pageSize, page * pageSize), total: records.length, page, pageSize });
  });
  const { api } = client(server);
  assert.equal(await api.todayValue(owner, 1, practiceDate, calendarDate), 210);
  assert.deepEqual(server.calls.map(call => [call.params.date, call.params.page]), [
    [calendarDate, 1], [practiceDate, 1], [practiceDate, 2]
  ]);
  assert.equal(await api.todayValue(owner, 2, practiceDate, calendarDate), 2);
  assert.equal(await api.todayValue(owner, 1, calendarDate, calendarDate), 99);
});

test('a disabled member is reported as a binding failure', async () => {
  const server = cloud(() => ({ status: 403, data: { success: false, message: '学号已停用' } }));
  assert.equal((await server.run({ ...base, action: 'list' })).code, 'BINDING_INVALID');
});

test('an ambiguous create persists its exact operation and owner until a confirmed retry after restart', async () => {
  const server = cloud(request => {
    if (server.calls.length === 1) throw new Error('response lost');
    return ok({ id: 42, practiceId: 3, ...request.data });
  });
  const { api, storage, reopen } = client(server);
  const payload = { occurredAt: '2026-12-01 00:30:07', amount: 8, expectedUnit: '遍', body: '' };
  await assert.rejects(api.save(owner, { action: 'createEntry', practiceId: 3, payload }), /重试/);
  const pending = api.pending(owner);
  assert.equal(pending.payload.clientEntryId, pending.requestId);
  assert.match(pending.requestId, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  await assert.rejects(api.save(owner, { action: 'createPractice', payload: { name: '日记', mode: 'journal' } }), /待确认/);
  const next = reopen();
  storage.get('userInfo').bijingBindingVersion = 'second';
  assert.equal(next.pending(next.getOwner()), null);
  await assert.rejects(next.retry(owner), /账号或绑定/);
  storage.get('userInfo').bijingBindingVersion = 'first';
  const [a, b] = await Promise.all([next.retry(owner), next.retry(owner)]);
  assert.equal(a.id, 42);
  assert.deepEqual(a, b);
  assert.equal(next.pending(owner), null);
  assert.equal(server.calls.length, 2);
  assert.deepEqual(server.calls[0].data, server.calls[1].data);
  assert.equal(server.calls[0].headers['Idempotency-Key'], server.calls[1].headers['Idempotency-Key']);
});

test('definite rejection releases the form, mismatched success retains the request', async () => {
  const server = cloud(() => server.calls.length === 1
    ? { status: 409, data: { success: false, message: '该功课已归档' } } : ok({ id: 99 }));
  const { api } = client(server);
  const operation = { action: 'updatePractice', practiceId: 17, payload: { archived: true } };
  await assert.rejects(api.save(owner, operation), /已归档/);
  assert.equal(api.pending(owner), null);
  await assert.rejects(api.save(owner, operation), /尚未确认/);
  assert.equal(api.pending(owner).practiceId, 17);
  assert.equal(server.calls[0].method, 'PUT');
  assert.notEqual(server.calls[0].headers['Idempotency-Key'], server.calls[1].headers['Idempotency-Key']);
});

test('a failed local pending write prevents the network mutation', async () => {
  const server = cloud(() => ok(true));
  const { api } = client(server);
  wx.setStorageSync = () => { throw new Error('storage full'); };
  await assert.rejects(api.save(owner, { action: 'deleteEntry', practiceId: 3, entryId: 4 }), /storage full/);
  assert.equal(server.calls.length, 0);
});

test('entry visibility persists per binding and combines with the current archive state', () => {
  const server = cloud(() => ok([]));
  const { api, storage, reopen } = client(server);
  const practices = [{ id: 2, name: '随记', unit: null }, { id: 9, name: '诵读', unit: '遍' }];
  const options = (clientApi, account) => clientApi.getVisibleEntries(account, practices);
  assert.deepEqual(options(api, owner), [
    { type: 'custom-2', practiceId: 2, name: '随记', unit: '条', mode: 'journal' },
    { type: 'custom-9', practiceId: 9, name: '诵读', unit: '遍', mode: 'count' }
  ]);
  assert.equal(api.setPracticeVisible(owner, 9, false), false);
  const next = reopen();
  assert.deepEqual(options(next, owner).map(item => item.practiceId), [2]);
  practices[0].archivedAt = '2026-12-01';
  assert.deepEqual(options(next, owner), []);
  practices[0].archivedAt = null;
  assert.deepEqual(options(next, owner).map(item => item.practiceId), [2]);

  storage.get('userInfo').bijingBindingVersion = 'second';
  assert.deepEqual(next.getHiddenIds(next.getOwner()), []);
  assert.throws(() => next.setPracticeVisible(owner, 9, true), /绑定/);
  storage.get('userInfo').bijingBindingVersion = 'first';
  assert.deepEqual(next.getHiddenIds(owner), [9]);
  assert.equal(next.setPracticeVisible(owner, 9, true), true);
  assert.deepEqual(options(next, owner).map(item => item.practiceId), [2, 9]);
  assert.equal(server.calls.length, 0);
});

test('a failed visibility change keeps the previous selection', () => {
  const { api } = client(cloud(() => ok([])));
  api.setPracticeVisible(owner, 2, false);
  wx.setStorageSync = () => { throw new Error('存储已满'); };
  assert.throws(() => api.setPracticeVisible(owner, 2, true), /存储已满/);
  assert.deepEqual(api.getHiddenIds(owner), [2]);
});

test('one response supplies both the active picker and the complete compact management cache by binding', async () => {
  const rows = [{ id: 1, name: '读书', mode: 'count', unit: '页', archivedAt: null, recordCount: 3, activeDays: 2, totalValue: 8 },
    { id: 2, name: '日记', mode: 'journal', unit: null, archivedAt: '2026-12-01', recordCount: 0, activeDays: 0, totalValue: 0 }];
  const server = cloud(() => ok(rows));
  const { api, storage, reopen } = client(server);
  assert.equal(api.getCachedActivePractices(owner), null);
  assert.equal(api.getCachedPractices(owner), null);
  const [active, all] = await Promise.all([api.list(owner, 'active'), api.list(owner, 'all')]);
  assert.deepEqual(active, [rows[0]]);
  assert.deepEqual(all, rows);
  assert.deepEqual(server.calls.map(call => call.params), [{ status: 'all' }]);
  const management = [
    { id: 1, name: '读书', mode: 'count', unit: '页', archivedAt: null, hasRecords: true },
    { id: 2, name: '日记', mode: 'journal', unit: null, archivedAt: '2026-12-01', hasRecords: false }
  ];
  assert.deepEqual(api.getCachedPractices(owner), management);
  const expected = [{ id: 1, name: '读书', mode: 'count', unit: '页' }];
  const next = reopen();
  assert.deepEqual(next.getCachedPractices(owner), management);
  assert.deepEqual(next.getCachedActivePractices(owner), expected);
  next.setPracticeVisible(owner, 1, false);
  assert.deepEqual(next.getVisibleEntries(owner, next.getCachedActivePractices(owner)), []);
  assert.deepEqual(next.getCachedActivePractices(owner), expected);
  storage.get('userInfo').bijingBindingVersion = 'second';
  assert.equal(next.getCachedActivePractices(next.getOwner()), null);
  assert.equal(next.getCachedPractices(next.getOwner()), null);
  assert.throws(() => next.getCachedPractices(owner), /绑定/);
  assert.throws(() => next.getCachedActivePractices(owner), /绑定/);
  storage.get('userInfo').bijingBindingVersion = 'first';
  rows.splice(0);
  await next.list(owner, 'active');
  const empty = reopen();
  assert.deepEqual(empty.getCachedActivePractices(owner), []);
  assert.deepEqual(empty.getCachedPractices(owner), []);
});

test('legacy active-only storage still serves the picker and cannot masquerade as a complete list', () => {
  const { api, storage } = client(cloud(() => ok([])));
  const legacy = [{ id: 1, name: '读书', unit: '页' }];
  storage.set('custom_practice_active_v1:alice:BJ123:first', legacy);
  assert.deepEqual(api.getCachedActivePractices(owner), legacy);
  assert.equal(api.getCachedPractices(owner), null);
});

test('transient failures preserve cached definitions and explicit binding rejection clears them', async () => {
  const definition = { id: 3, name: '诵读', mode: 'count', unit: '遍' };
  let response = ok([{ ...definition, archivedAt: null, recordCount: 1 }]);
  const { api, reopen } = client(cloud(() => response));
  await api.list(owner, 'active');
  const management = [{ ...definition, archivedAt: null, hasRecords: true }];
  response = { status: 502 };
  await assert.rejects(api.list(owner, 'active'), { code: 'API_UNAVAILABLE' });
  assert.deepEqual(api.getCachedActivePractices(owner), [definition]);
  assert.deepEqual(api.getCachedPractices(owner), management);
  response = ok({});
  await assert.rejects(api.list(owner, 'active'), /完整/);
  assert.deepEqual(api.getCachedActivePractices(owner), [definition]);
  assert.deepEqual(api.getCachedPractices(owner), management);
  response = { status: 403, data: { success: false } };
  await assert.rejects(api.entries(owner, 3, {}), { code: 'BINDING_INVALID' });
  assert.equal(api.getCachedActivePractices(owner), null);
  assert.equal(api.getCachedPractices(owner), null);
  const next = reopen();
  assert.equal(next.getCachedActivePractices(owner), null);
  assert.equal(next.getCachedPractices(owner), null);
});

test('confirmed definition retry invalidates the cache and an older list cannot restore an archived item', async () => {
  const definition = { id: 3, name: '诵读', unit: '遍' };
  let current = [definition], release, failWrite = true;
  const server = cloud(async ({ method }) => {
    if (method === 'GET') return ok(await current);
    if (failWrite) throw new Error('response lost');
    current = [];
    return ok({ ...definition, archivedAt: '2026-12-01' });
  });
  const { api, reopen } = client(server);
  await api.list(owner, 'active');
  await assert.rejects(api.save(owner, { action: 'updatePractice', practiceId: 3, payload: { archived: true } }));
  assert.deepEqual(api.getCachedActivePractices(owner), [definition]);
  const next = reopen();
  current = new Promise(resolve => { release = resolve; });
  const earlierRead = next.list(owner, 'active');
  const overlappingRead = next.list(owner, 'active');
  failWrite = false;
  await next.retry(owner);
  release([definition]);
  assert.equal(next.getCachedActivePractices(owner), null);
  assert.equal(next.getCachedPractices(owner), null);
  assert.deepEqual(await Promise.all([earlierRead, overlappingRead]), [[], []]);
  assert.deepEqual(reopen().getCachedActivePractices(owner), []);
  assert.equal(server.calls.filter(call => call.method === 'GET').length, 3);
});

test('a confirmed first entry invalidates the persisted edit lock', async () => {
  const definition = { id: 4, name: '诵读', mode: 'count', unit: '遍', archivedAt: null, recordCount: 0 };
  const server = cloud(({ method }) => {
    if (method === 'GET') return ok([{ ...definition }]);
    definition.recordCount = 1;
    return ok({ id: 9, practiceId: definition.id });
  });
  const { api, reopen } = client(server);
  await api.list(owner, 'all');
  assert.equal(api.getCachedPractices(owner)[0].hasRecords, false);
  await api.save(owner, { action: 'createEntry', practiceId: definition.id, payload: { amount: 1, expectedUnit: '遍' } });
  assert.equal(api.getCachedPractices(owner), null);
  const next = reopen();
  assert.equal(next.getCachedPractices(owner), null);
  await next.list(owner, 'active');
  assert.equal(next.getCachedPractices(owner)[0].hasRecords, true);
});

test('explicit refresh replaces a pending list and subsequent readers share the new request', async () => {
  let finishOld, finishNew;
  const old = new Promise(resolve => { finishOld = resolve; });
  const fresh = new Promise(resolve => { finishNew = resolve; });
  const server = cloud(async () => ok(await (server.calls.length === 1 ? old : fresh)));
  const { api } = client(server);
  const first = api.list(owner, 'active');
  const second = api.list(owner, 'all', { refresh: true });
  finishOld([{ id: 12, name: '旧功课', unit: '次' }]);
  await new Promise(resolve => setImmediate(resolve));
  const third = api.list(owner, 'active');
  const expected = [{ id: 41, name: '新功课', unit: '次' }];
  finishNew(expected);
  assert.equal(api.getCachedActivePractices(owner), null);
  assert.equal(api.getCachedPractices(owner), null);
  for (const rows of await Promise.all([first, second, third])) assert.deepEqual(rows, expected);
  assert.deepEqual(api.getCachedActivePractices(owner), expected);
  assert.equal(server.calls.length, 2);
});

test('a late active read adopts an already completed management refresh without refetching', async () => {
  let release;
  const previous = new Promise(resolve => { release = resolve; });
  const archived = { id: 13, name: '诵读', mode: 'count', unit: '遍', archivedAt: '2026-12-02', recordCount: 2 };
  const server = cloud(async () => ok(server.calls.length === 1 ? await previous : [archived]));
  const { api } = client(server);
  const earlier = api.list(owner, 'active');
  const fresh = await api.list(owner, 'all', { refresh: true });
  release([{ ...archived, archivedAt: null }]);
  assert.deepEqual(fresh, [archived]);
  assert.deepEqual(await earlier, []);
  assert.equal(api.getCachedPractices(owner)[0].archivedAt, archived.archivedAt);
  assert.equal(server.calls.length, 2);
});

test('a storage quota failure keeps a successful list usable in this session', async () => {
  const definition = { id: 3, name: '诵读', unit: '遍' };
  const { api } = client(cloud(() => ok([definition])));
  wx.setStorageSync = () => { throw new Error('storage full'); };
  assert.deepEqual(await api.list(owner, 'active'), [definition]);
  assert.deepEqual(api.getCachedActivePractices(owner), [definition]);
  assert.equal(api.getCachedPractices(owner)[0].hasRecords, true);
});
