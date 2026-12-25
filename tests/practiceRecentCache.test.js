const test = require('node:test');
const assert = require('node:assert/strict');
const { createPage, deferred, failure, plain } = require('./helpers/practicePage');

const definition = { id: 9, name: '读经', mode: 'count', unit: '遍', recordCount: 1 };
const feed = id => ({ records: [{ id, type: 'walking', durationMinutes: 10, occurredAt: '2026-10-31 09:00:00' }] });
const entries = id => ({ records: [{ id, practiceId: 9, amount: id, body: '读后有感', occurredAt: '2026-10-31 10:00:00' }],
  total: 1, pageSize: 100 });
const home = options => createPage({ screen: 'home', customList: () => [definition],
  feed: () => feed(1), customRequest: () => entries(1), ...options });
const settle = () => new Promise(resolve => setImmediate(resolve));
const offline = () => { throw failure('NETWORK_ERROR', '暂时离线'); };
const keys = page => plain(page.data.recentGroups.flatMap(group => group.records.map(row => row.key)));

async function confirmedStorage() {
  const h = home();
  await h.page.refresh();
  return h.storage;
}

test('the first nonempty recent list includes both sources when the system feed finishes first', async () => {
  const list = deferred(), rows = deferred();
  const { page } = home({ customList: () => list.promise, customRequest: () => rows.promise });
  let firstRows;
  const setData = page.setData;
  page.setData = function (patch) {
    setData.call(this, patch);
    if (!firstRows && this.data.recentGroups.some(group => group.records.length)) firstRows = keys(this);
  };
  const refreshing = page.refresh();
  await settle();
  assert.equal(firstRows, undefined);
  list.resolve([definition]);
  await settle();
  assert.equal(firstRows, undefined);
  rows.resolve(entries(1));
  await refreshing;
  assert.deepEqual(firstRows, ['custom-9:1', 'walking:1']);
  assert.deepEqual(keys(page), firstRows);
});

test('a failed first custom read still releases the available system records', async () => {
  const { page } = home({ customRequest: offline });
  await page.refresh();
  assert.ok(page.data.customError);
  assert.deepEqual(keys(page), ['walking:1']);
});

test('a slow system feed joins the first custom read without waiting for the summary', async () => {
  const system = deferred(), summary = deferred();
  const { page } = home({ feed: () => system.promise, summary: () => summary.promise });
  const refreshing = page.refresh();
  await settle();
  assert.deepEqual(keys(page), []);
  system.resolve(feed(1));
  await settle();
  assert.deepEqual(keys(page), ['custom-9:1', 'walking:1']);
  assert.equal(page.data.todayLoading, true);
  summary.resolve({});
  await refreshing;
});

test('a reopened tab shows confirmed custom records immediately and replaces them after revalidation', async () => {
  const list = deferred(), rows = deferred();
  const { page } = home({ initialStorage: await confirmedStorage(), feed: () => feed(2),
    customList: () => list.promise, customRequest: () => rows.promise });
  assert.ok(keys(page).includes('custom-9:1'));
  const refreshing = page.refresh();
  await settle();
  assert.ok(keys(page).includes('custom-9:1'), 'the system response keeps cached custom rows visible');
  list.resolve([definition]);
  await settle();
  assert.ok(keys(page).includes('custom-9:1'), 'a definition refresh does not erase custom rows');
  rows.resolve(entries(2));
  await refreshing;
  assert.deepEqual(keys(page), ['custom-9:2', 'walking:2']);
  assert.equal(page.data.recentRecords[0].quantity, 2);
  assert.equal(page.data.recentRecords[0].preview, '读后有感');
});

test('offline definition or entry reads keep the last confirmed custom rows across restarts', async () => {
  const initialStorage = await confirmedStorage();
  for (const options of [{ customList: offline }, { customRequest: offline }]) {
    const h = home({ initialStorage, ...options });
    await h.page.refresh();
    assert.ok(h.page.data.customError);
    assert.deepEqual(keys(h.page), ['custom-9:1', 'walking:1']);
    assert.ok(keys(home({ initialStorage: h.storage }).page).includes('custom-9:1'));
  }
});

test('restored custom rows respect the 02:00 cutoff, binding, visibility and current definition', async () => {
  const initialStorage = await confirmedStorage();
  const restored = options => home({ initialStorage, ...options });
  const hasRow = h => keys(h.page).includes('custom-9:1');
  const sameDay = restored({ now: '2026-11-01T01:59:59+08:00' });
  assert.ok(hasRow(sameDay));
  assert.equal(sameDay.page.data.homeCards.find(card => card.practiceId === 9).value, 1);
  const nextDay = restored({ now: '2026-11-01T02:00:00+08:00' });
  assert.ok(hasRow(nextDay), 'yesterday row remains visible across the 02:00 cutoff');
  assert.equal(nextDay.page.data.homeLoaded, false);
  assert.equal(nextDay.page.data.homeCards.find(card => card.practiceId === 9).loaded, false);
  assert.equal(nextDay.page.data.homeCards.find(card => card.practiceId === 9).valueLabel, '—');
  assert.ok(!hasRow(restored({ now: '2026-11-03T02:00:00+08:00' })), 'rows older than the 3-day window expire');

  const changed = restored({ customList: offline });
  changed.changeOwner({ ...changed.customApi.getOwner(), bindingVersion: 'v2' });
  const refreshing = changed.page.refresh();
  assert.ok(!hasRow(changed));
  await refreshing;
  assert.ok(!hasRow(changed));

  const hidden = restored();
  hidden.customApi.setPracticeVisible(hidden.customApi.getOwner(), 9, false);
  assert.ok(!hasRow(home({ initialStorage: hidden.storage })));
  for (const patch of [{ archivedAt: '2026-10-31' }, { unit: '页' }, { recordCount: 0 }]) {
    const h = restored({ customList: () => [{ ...definition, ...patch }], customRequest: offline });
    await h.page.refresh();
    assert.ok(!hasRow(h));
    assert.ok(!hasRow(home({ initialStorage: h.storage })));
  }
});

test('a confirmed deletion cannot reappear from storage before the next entries read', async () => {
  const h = home({ initialStorage: await confirmedStorage(), customRequest: () => true });
  assert.ok(keys(h.page).includes('custom-9:1'));
  await h.customApi.save(h.customApi.getOwner(), { action: 'deleteEntry', practiceId: 9, entryId: 1 });
  const reopened = home({ initialStorage: h.storage, customRequest: offline });
  assert.ok(!keys(reopened.page).includes('custom-9:1'));
  await reopened.page.refresh();
  assert.deepEqual(keys(reopened.page), ['walking:1']);
});

test('both sources are immediately available offline with corrected full text even when totals and previews match', async () => {
  const prefix = '读'.repeat(40);
  let text = prefix + '甲';
  const h = home({ customRequest: () => {
    const result = entries(1);
    result.records[0].body = text;
    return result;
  } });
  await h.page.refresh();
  text = prefix + '乙';
  await h.page.refresh();
  const { page } = home({ initialStorage: h.storage, feed: offline, customRequest: offline });
  assert.deepEqual(keys(page), ['custom-9:1', 'walking:1']);
  await page.refresh();
  assert.deepEqual(keys(page), ['custom-9:1', 'walking:1']);
  page.openDetail({ currentTarget: { dataset: { key: 'custom-9:1' } } });
  assert.equal(page.data.detail.reflection, text);
});

test('a confirmed create from another screen is cached once before any page refresh', async () => {
  const payload = { amount: 4, expectedUnit: '遍', body: '午课', occurredAt: '2026-10-31 12:30:00' };
  const h = home({ initialStorage: await confirmedStorage(), customRequest: () => ({ id: 2, practiceId: 9 }) });
  await h.customApi.save(h.customApi.getOwner(), { action: 'createEntry', practiceId: 9, payload });
  const { page } = home({ initialStorage: h.storage, customRequest: offline });
  assert.deepEqual(keys(page), ['custom-9:2', 'custom-9:1', 'walking:1']);
  assert.equal(page.data.homeCards.at(-1).value, 5);
  assert.equal(page.data.recentRecords[0].preview, '午课');
  await page.refresh();
  assert.deepEqual(keys(page), ['custom-9:2', 'custom-9:1', 'walking:1']);
  assert.equal(page.data.homeCards.at(-1).value, 5);
});

test('leaving during the first custom read cannot turn the next launch into a system-only first paint', async () => {
  const rows = deferred();
  const h = home({ customRequest: () => rows.promise });
  const first = h.page.refresh();
  await settle();
  h.page.onHide();
  rows.resolve(entries(1));
  await first;
  const retry = deferred();
  const { page } = home({ initialStorage: h.storage, customRequest: () => retry.promise });
  assert.deepEqual(keys(page), []);
  const refreshing = page.refresh();
  await settle();
  assert.deepEqual(keys(page), []);
  retry.resolve(entries(1));
  await refreshing;
  assert.deepEqual(keys(page), ['custom-9:1', 'walking:1']);
});

test('a rejected binding clears both sources even when a custom response arrives later', async () => {
  const rows = deferred(), system = deferred();
  const h = home({ initialStorage: await confirmedStorage(), feed: () => system.promise, customRequest: () => rows.promise });
  const refreshing = h.page.refresh();
  await settle();
  system.reject(failure('BINDING_INVALID', '请重新绑定'));
  await settle();
  rows.resolve(entries(2));
  await refreshing;
  assert.deepEqual(keys(h.page), []);
  assert.deepEqual(keys(home({ initialStorage: h.storage }).page), []);
});
