const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { plain, deferred, failure, createPage, persistedQueue } = require('./helpers/practicePage');

const createHome = options => createPage({ ...options, screen: 'home' });
const settle = () => new Promise(resolve => setImmediate(resolve));
const types = ['sitting', 'walking', 'instant', 'learning', 'kindness', 'clapping', 'observation'];
const personalRows = (amount, day = '2026-10-31') => amount ? [{
  id: 1, amount, occurredAt: day + ' 12:00:00', displayDate: day, body: ''
}] : [];
const record = (id, type = 'walking', recordDate = '2026-10-31') => ({
  id, type, recordDate, durationMinutes: 2, count: 1, content: '帮助他人',
  occurredAt: `${recordDate} 09:00:00`
});

test('home groups records from 02:00 through the next 02:00 without changing occurrence dates', async () => {
  const records = [
    { ...record(1, 'walking', '2026-11-01'), occurredAt: '2026-11-01 01:59:59' },
    { ...record(2), occurredAt: '2026-10-31 02:00:00' },
    { ...record(3), occurredAt: '2026-10-31 01:59:59' },
    record(4, 'walking', '2026-10-30'),
    { ...record(5, 'walking', '2026-10-29'), occurredAt: '2026-10-29 02:00:00' },
    { ...record(6, 'walking', '2026-10-29'), occurredAt: '2026-10-29 01:59:59' },
    { ...record(7, 'walking', '2026-11-01'), occurredAt: '2026-11-01 02:00:00' },
    { ...record(8), occurredAt: null }
  ];
  const original = plain(records);
  const h = createHome({ now: '2026-11-01T01:59:59+08:00', feed: () => ({ records }) });
  await h.page.refresh();
  assert.equal(h.page.data.today, '2026-11-01', 'form bounds keep the actual Beijing date');
  assert.equal(h.page.data.displayToday, '2026-10-31');
  assert.equal(h.page.data.todayLabel, '10月31日');
  assert.equal(h.page.data.recentStart, '2026-10-29');
  assert.deepEqual(plain(h.page.data.recentGroups.map(group => [group.date, group.records.map(item => item.id)])), [
    ['2026-10-31', [1, 2, 8]], ['2026-10-30', [3, 4]], ['2026-10-29', [5]]
  ]);
  const earlyRecord = h.page.data.recentRecords.find(item => item.id === 1);
  assert.equal(earlyRecord.displayDate, '2026-10-31');
  assert.equal(earlyRecord.recordDate, '2026-11-01');
  assert.equal(earlyRecord.occurredAt, '2026-11-01 01:59:59');
  assert.deepEqual(records, original, 'server records are not rewritten');
  assert.equal(h.calls.enqueue.length, 0);
});

test('midnight keeps the same practice-day cache while form dates advance to the actual date', async () => {
  const response = deferred();
  let reloading = false;
  const h = createHome({ now: '2026-10-31T23:59:59+08:00',
    feed: () => reloading ? response.promise : { records: [record(1)] },
    summary: () => reloading ? response.promise : { totals: [{ type: 'walking', totalValue: 20 }] }
  });
  await h.page.refresh();
  h.advance(2000);
  reloading = true;
  const refreshing = h.page.refresh();
  assert.equal(h.page.data.displayToday, '2026-10-31');
  assert.equal(h.page.data.homeLoaded, true);
  assert.equal(h.page.data.todayLoaded, true);
  assert.equal(h.page.data.homeCards.find(item => item.type === 'walking').value, 20);
  h.page.openForm('walking');
  assert.equal(h.page.data.today, '2026-11-01');
  assert.equal(h.page.data.formDate, '2026-11-01');
  assert.equal(h.page.data.formTime, '00:00');
  assert.equal(h.page.data.displayToday, '2026-10-31', 'opening a form cannot change the statistics day');
  response.resolve({ records: [record(1)], totals: [{ type: 'walking', totalValue: 20 }] });
  await refreshing;
  assert.equal(h.calls.feed.at(-1).endDate, '2026-10-31');
  assert.equal(h.calls.summary.at(-1).endDate, '2026-10-31');
});

test('visible home refreshes at 02:00 and cancels its day watcher when hidden', async () => {
  const h = createHome({ now: '2026-11-01T01:59:59+08:00' });
  h.page.onShow();
  await settle();
  assert.equal(h.page.data.displayToday, '2026-10-31');
  assert.equal(h.timerCount(), 1);
  h.advance(1000);
  h.runDueTimers();
  await settle();
  assert.equal(h.page.data.displayToday, '2026-11-01');
  assert.equal(h.page.data.todayLabel, '11月1日');
  assert.equal(h.calls.feed.length, 2);
  assert.equal(h.calls.summary.length, 2);
  assert.equal(h.calls.summary.at(-1).endDate, '2026-11-01');
  h.page.onHide();
  assert.equal(h.timerCount(), 0);
  h.advance(24 * 60 * 60 * 1000);
  h.runDueTimers();
  await settle();
  assert.equal(h.calls.summary.length, 2);
});

function observeData(page) {
  const snapshots = [];
  const setData = page.setData;
  page.setData = function (data) {
    setData.call(this, data);
    snapshots.push(plain(this.data));
  };
  return snapshots;
}

function assertRetainedHome(snapshots, values, recordIds, label) {
  assert.ok(snapshots.length, `${label}: observable updates`);
  for (const data of snapshots) {
    assert.equal(data.todayLoaded, true, `${label}: today's loaded state must remain available`);
    assert.equal(data.homeLoaded, true, `${label}: recent records must remain available`);
    assert.ok(values.includes(data.homeCards.find(item => item.type === 'walking')?.value), `${label}: no transient zero total`);
    assert.equal(data.recentRecords.length, 1, `${label}: no transient empty feed`);
    assert.ok(recordIds.includes(data.recentRecords[0].id), `${label}: only complete feed results`);
    assert.equal(data.recentGroups.flatMap(group => group.records).length, 1, `${label}: no transient empty groups`);
  }
}

test('first home reads distinguish pending totals and records from successful empty results', async () => {
  const feed = deferred(), summary = deferred();
  const h = createHome({ feed: () => feed.promise, summary: () => summary.promise });
  assert.equal(h.page.data.todayLoaded, false);
  assert.equal(h.page.data.homeLoaded, false);
  const refreshing = h.page.refresh();
  assert.equal(h.page.data.todayLoading, true);
  assert.equal(h.page.data.homeLoading, true);
  assert.equal(h.page.data.todayLoaded, false);
  assert.equal(h.page.data.homeLoaded, false);
  summary.resolve({ totals: [] });
  await settle();
  assert.equal(h.page.data.todayLoaded, true, 'all-zero totals are a successful result');
  assert.equal(h.page.data.homeLoaded, false, 'the recent feed is still pending');
  assert.ok(h.page.data.homeCards.every(card => card.value === 0));
  feed.resolve({ records: [] });
  await refreshing;
  assert.equal(h.page.data.homeLoaded, true, 'an empty recent feed is a successful result');
  assert.equal(h.page.data.todayLoading, false);
  assert.equal(h.page.data.homeLoading, false);
});

test('same-day refresh retains loaded totals and records while unchanged tab return reuses them without refetching', async () => {
  const feed = deferred(), summary = deferred();
  let reloading = false;
  const h = createHome({
    feed: () => reloading ? feed.promise : { records: [record(1)] },
    summary: () => reloading ? summary.promise : { totals: [{ type: 'walking', totalValue: 20 }] }
  });
  h.page.onShow();
  await settle();
  h.page.onHide();
  reloading = true;
  h.page.onShow();
  await settle();
  assert.equal(h.calls.feed.length, 1, 'unchanged onShow should not refetch feed');
  assert.equal(h.calls.summary.length, 1, 'unchanged onShow should not refetch summary');
  assert.equal(h.page.data.homeLoading, false);
  assert.equal(h.page.data.todayLoading, false);
  assert.equal(h.page.data.homeCards.find(item => item.type === 'walking').value, 20);
  assert.equal(h.page.data.recentRecords[0].id, 1);

  const snapshots = observeData(h.page);
  const refreshing = h.page.refresh();
  assert.equal(h.calls.feed.length, 2, 'explicit refresh still revalidates the recent feed');
  assert.equal(h.calls.summary.length, 2, 'explicit refresh still revalidates today’s totals');
  assert.equal(h.page.data.homeLoading, true);
  assert.equal(h.page.data.todayLoading, true);
  assertRetainedHome(snapshots, [20], [1], 'refresh: pending');
  summary.resolve({ totals: [{ type: 'walking', totalValue: 28 }] });
  await settle();
  assert.equal(h.page.data.homeCards.find(item => item.type === 'walking').value, 28);
  assert.equal(h.page.data.recentRecords[0].id, 1, 'the feed remains visible until its replacement completes');
  feed.resolve({ records: [record(2)] });
  await refreshing;
  await settle();
  assertRetainedHome(snapshots, [20, 28], [1, 2], 'refresh');
  assert.equal(h.page.data.recentRecords[0].id, 2);
  assert.equal(h.page.data.homeLoading, false);
  assert.equal(h.page.data.todayLoading, false);
  h.page.onHide();
});

test('a refresh retains the complete previous feed until every replacement page arrives', async () => {
  const secondPage = deferred();
  let reloading = false;
  const h = createHome({
    feed: params => !reloading ? { records: [record(1)] } : params.cursor ? secondPage.promise : {
      records: [record(2)], nextCursor: 'replacement-page-2'
    },
    summary: () => ({ totals: [{ type: 'walking', totalValue: 20 }] })
  });
  await h.page.refresh();
  reloading = true;
  const refreshing = h.page.refresh();
  await settle();
  assert.equal(h.page.data.homeLoaded, true);
  assert.equal(h.page.data.homeLoading, true);
  assert.deepEqual(plain(h.page.data.recentRecords.map(item => item.id)), [1]);
  secondPage.resolve({ records: [record(3)] });
  await refreshing;
  assert.deepEqual(plain(h.page.data.recentRecords.map(item => item.id)), [2, 3]);
  assert.equal(h.page.data.homeLoaded, true);
});

test('tab return immediately filters cached all-practice results using the latest visibility preferences without extra reads', async () => {
  const h = createHome({ hiddenTypes: ['walking'],
    feed: () => ({ records: [record(1), record(2, 'kindness')] }),
    summary: () => ({ totals: [
      { type: 'walking', totalValue: 20 }, { type: 'kindness', totalValue: 3 }
    ] })
  });
  h.page.onShow();
  await settle();
  assert.deepEqual(plain(h.page.data.recentRecords.map(item => item.type)), ['kindness']);
  h.page.onHide();
  h.preferences.saveHiddenTypes(['kindness']);
  h.page.onShow();
  await settle();
  assert.equal(h.page.data.homeCards.some(item => item.type === 'kindness'), false);
  assert.equal(h.page.data.homeCards.find(item => item.type === 'walking').value, 20, 'restored cards use previously loaded totals');
  assert.deepEqual(plain(h.page.data.recentRecords.map(item => item.id)), [1], 'restored practices use the complete cached feed');
  assert.equal(h.page.data.todayLoaded, true);
  assert.equal(h.page.data.homeLoaded, true);
  assert.equal(h.calls.feed.length, 1);
  assert.equal(h.calls.summary.length, 1);
  h.page.onHide();
});

test('failed background reads retain loaded data while first-load failures stay unloaded', async () => {
  const feed = deferred(), summary = deferred();
  let reloading = false;
  const h = createHome({
    feed: () => reloading ? feed.promise : { records: [record(1)] },
    summary: () => reloading ? summary.promise : { totals: [{ type: 'walking', totalValue: 20 }] }
  });
  await h.page.refresh();
  reloading = true;
  const snapshots = observeData(h.page);
  const refreshing = h.page.refresh();
  feed.reject(failure('NETWORK_ERROR', '最近记录暂时离线'));
  summary.reject(failure('REQUEST_TIMEOUT', '今日统计暂时离线'));
  await refreshing;
  assertRetainedHome(snapshots, [20], [1], 'failed revalidation');
  assert.equal(h.page.data.homeError, '最近记录暂时离线');
  assert.equal(h.page.data.todayError, '今日统计暂时离线');
  assert.equal(h.page.data.homeLoading, false);
  assert.equal(h.page.data.todayLoading, false);
  const first = createHome({
    feed: () => { throw failure('NETWORK_ERROR', '首次明细失败'); },
    summary: () => { throw failure('NETWORK_ERROR', '首次统计失败'); }
  });
  await first.page.refresh();
  assert.equal(first.page.data.homeLoaded, false);
  assert.equal(first.page.data.todayLoaded, false);
  assert.equal(first.page.data.homeError, '首次明细失败');
  assert.equal(first.page.data.todayError, '首次统计失败');
});

test('a new practice day, account or binding invalidates loaded home data before replacement reads finish', async () => {
  for (const change of ['day', 'account', 'binding']) {
    for (const action of ['refresh', 'onShow']) {
      const feed = deferred(), summary = deferred();
      let reloading = false;
      const h = createHome({ now: '2026-11-01T01:59:59+08:00',
        feed: () => reloading ? feed.promise : { records: [record(1)] },
        summary: () => reloading ? summary.promise : { totals: [{ type: 'walking', totalValue: 20 }] }
      });
      h.page.onShow();
      await settle();
      assert.equal(h.page.data.todayLoaded, true);
      assert.equal(h.page.data.homeLoaded, true);
      if (action === 'onShow') h.page.onHide();
      if (change === 'day') h.advance(2000);
      else h.changeOwner({ openid: change === 'account' ? 'oz-other' : 'oz-owner',
        studentNumber: change === 'account' ? '002' : '001', bindingVersion: 'v2' });
      reloading = true;
      const refreshing = h.page[action]();
      const label = `${change}: ${action}`;
      assert.equal(h.page.data.todayLoaded, false, label);
      assert.equal(h.page.data.homeLoaded, false, label);
      assert.ok(h.page.data.homeCards.every(card => card.value === 0), `${label}: old totals cannot be shown`);
      if (change === 'day') {
        assert.deepEqual(plain(h.page.data.recentRecords.map(item => item.id)), [1], `${label}: yesterday record stays visible while fetching today`);
        assert.deepEqual(plain(h.page.data.recentGroups.map(group => [group.date, group.records.map(item => item.id)])),
          [['2026-11-01', []], ['2026-10-31', [1]]], label);
      } else {
        assert.deepEqual(plain(h.page.data.recentRecords), [], `${label}: old records cannot be shown`);
        assert.equal(h.page.data.recentGroups.flatMap(group => group.records).length, 0, label);
      }
      assert.equal(h.page.data.todayLoading, true, label);
      assert.equal(h.page.data.homeLoading, true, label);
      feed.resolve({ records: [record(2, 'walking', h.page.data.displayToday)] });
      summary.resolve({ totals: [{ type: 'walking', totalValue: 4 }] });
      await refreshing;
      await settle();
      assert.equal(h.page.data.todayLoaded, true, label);
      assert.equal(h.page.data.homeLoaded, true, label);
      assert.equal(h.page.data.homeCards.find(item => item.type === 'walking').value, 4, label);
      assert.equal(h.page.data.recentRecords[0].id, 2, label);
      h.page.onHide();
    }
  }
});

test('a confirmed persisted queue upload revalidates the visible home without clearing existing values', async () => {
  const feed = deferred(), summary = deferred();
  let reloading = false;
  const h = createHome({
    feed: () => reloading ? feed.promise : { records: [record(1)] },
    summary: () => reloading ? summary.promise : { totals: [{ type: 'walking', totalValue: 20 }] },
    queueFactory: persistedQueue({ create: async () => ({ id: 2 }) })
  });
  h.page.onShow();
  await settle();
  reloading = true;
  const snapshots = observeData(h.page);
  h.queue.enqueuePractice({ type: 'walking', operation: 'create', payload: {}, requestId: 'home-background-create' });
  const result = await h.queue.flush();
  await settle();
  assert.equal(result.sent, 1);
  assert.equal(h.page.data.pendingCount, 0);
  assert.equal(h.calls.feed.length, 2);
  assert.equal(h.calls.summary.length, 2);
  assert.equal(h.page.data.todayLoading, true);
  assert.equal(h.page.data.homeLoading, true);
  assertRetainedHome(snapshots, [20], [1], 'confirmed background upload: pending');
  feed.resolve({ records: [record(2)] });
  summary.resolve({ totals: [{ type: 'walking', totalValue: 28 }] });
  await settle();
  assertRetainedHome(snapshots, [20, 28], [1, 2], 'confirmed background upload');
  assert.equal(h.page.data.homeCards.find(item => item.type === 'walking').value, 28);
  assert.equal(h.page.data.recentRecords[0].id, 2);
  h.page.onHide();
});

// Today's cards must come from complete server totals, even while the recent feed is paging.
test('home requests today totals independently of the latest three practice days and fills all seven cards', async () => {
  const secondPage = deferred();
  const h = createHome({
    feed: params => params.cursor ? secondPage.promise : {
      records: [record(1)], nextCursor: 'recent-page-2'
    },
    summary: () => ({ recordCount: 27, totals: [
      { type: 'walking', totalValue: 125, recordCount: 20 },
      { type: 'instant', totalValue: 7, recordCount: 3 },
      { type: 'kindness', totalValue: 4, recordCount: 4 }
    ] })
  });
  const refreshing = h.page.refresh();
  await settle();
  assert.deepEqual(h.calls.summary, [{ dayStartHour: 2, startDate: '2026-10-31', endDate: '2026-10-31', type: 'all' }]);
  assert.deepEqual(h.calls.feed, [
    { dayStartHour: 2, startDate: '2026-10-29', endDate: '2026-10-31', type: 'all', limit: 100 },
    { dayStartHour: 2, startDate: '2026-10-29', endDate: '2026-10-31', type: 'all', limit: 100, cursor: 'recent-page-2' }
  ]);
  assert.deepEqual(plain(h.page.data.homeCards.map(item => item.type)), types);
  assert.equal(h.page.data.homeCards.find(item => item.type === 'walking').value, 125);
  assert.equal(h.page.data.homeCards.find(item => item.type === 'walking').records, 20);
  assert.equal(h.page.data.homeCards.find(item => item.type === 'instant').value, 7);
  assert.equal(h.page.data.homeCards.find(item => item.type === 'kindness').value, 4);
  for (const type of ['sitting', 'learning', 'clapping']) {
    assert.equal(h.page.data.homeCards.find(item => item.type === type).value, 0, type);
  }
  assert.equal(h.page.data.todayLoading, false);
  assert.equal(h.page.data.homeLoading, true);
  secondPage.resolve({ records: [record(2, 'walking', '2026-10-30')], nextCursor: '' });
  await refreshing;
  assert.equal(h.page.data.recentRecords.length, 2);
  assert.equal(h.page.data.homeCards.find(item => item.type === 'walking').value, 125);
  assert.equal(h.page.data.homeLoading, false);
});

test('home filters cards and recent records without allowing hidden first-page entries to hide later visible records', async () => {
  const h = createHome({ hiddenTypes: ['walking', 'sitting', 'instant', 'learning'],
    feed: params => params.cursor ? {
      records: [record(3, 'kindness'), record(3, 'kindness'), record(4, 'clapping')]
    } : { records: [record(1), record(2, 'sitting')], nextCursor: 'visible-records-later' },
    summary: () => ({ totals: [{ type: 'walking', totalValue: 300 }, { type: 'kindness', totalValue: 5 }] })
  });
  await h.page.refresh();
  assert.deepEqual(plain(h.page.data.homeCards.map(item => [item.type, item.value])), [['kindness', 5], ['clapping', 0], ['observation', 0]]);
  assert.deepEqual(plain(h.page.data.recentRecords.map(item => item.key)), ['kindness:3', 'clapping:4']);
  assert.deepEqual(plain(h.page.data.records), plain(h.page.data.recentRecords));
  assert.deepEqual(plain(h.page.data.recentGroups.map(item => item.date)), ['2026-10-31']);
  assert.equal(h.page.data.recentGroups[0].records.length, 2);
  assert.equal(h.calls.feed.length, 2);
  assert.equal(h.calls.summary.length, 1);
});

test('a selected subset and all seven practices show the latest three days while excluding hidden or out-of-window records', async () => {
  const records = [record(1, 'kindness'), record(2, 'kindness', '2026-10-30'), record(3, 'kindness', '2026-10-29'),
    record(4, 'kindness', '2026-10-28'), record(5, 'kindness', '2026-11-01'), record(6, 'walking', '2026-10-30')];
  const subset = createHome({ hiddenTypes: ['walking'], feed: () => ({ records }) });
  await subset.page.refresh();
  assert.equal(subset.page.data.homeRecentDays, 3);
  assert.equal(subset.page.data.recentStart, '2026-10-29');
  assert.deepEqual(subset.calls.feed, [{ dayStartHour: 2, startDate: '2026-10-29', endDate: '2026-10-31', type: 'all', limit: 100 }]);
  assert.deepEqual(plain(subset.page.data.recentRecords.map(item => item.id)), [1, 2, 3]);
  assert.deepEqual(plain(subset.page.data.recentGroups.map(item => item.date)), ['2026-10-31', '2026-10-30', '2026-10-29']);
  const all = createHome({ feed: () => ({ records }) });
  await all.page.refresh();
  assert.equal(all.page.data.homeRecentDays, 3);
  assert.equal(all.page.data.recentStart, '2026-10-29');
  assert.deepEqual(plain(all.page.data.recentRecords.map(item => item.id)), [1, 2, 3, 6]);
  assert.deepEqual(plain(all.page.data.recentGroups.map(item => item.date)), ['2026-10-31', '2026-10-30', '2026-10-29']);
});

test('home rereads the latest visibility preferences on return without deleting hidden records or uploads', async () => {
  const h = createHome({ feed: () => ({ records: [record(1), record(2, 'kindness')] }),
    summary: () => ({ totals: [{ type: 'walking', totalValue: 20 }, { type: 'kindness', totalValue: 3 }] }) });
  h.tasks.push({ id: 'pending-walking', type: 'walking', operation: 'create', attempts: 0,
    owner: { studentNumber: '001' }, payload: { recordDate: '2026-10-31', durationMinutes: 5 } });
  h.page.onShow();
  await settle();
  assert.equal(h.page.data.homeCards.length, 7);
  h.page.onHide();
  h.preferences.saveHiddenTypes(types.filter(type => type !== 'kindness'));
  h.page.onShow();
  await settle();
  assert.deepEqual(plain(h.page.data.homeCards.map(item => item.type)), ['kindness']);
  assert.deepEqual(plain(h.page.data.recentRecords.map(item => item.type)), ['kindness']);
  assert.equal(h.page.data.pendingCount, 1);
  assert.equal(h.tasks[0].id, 'pending-walking');
  assert.equal(h.calls.enqueue.length, 0);
  assert.equal(h.calls.flush.length, 0);
  h.page.onHide();
  h.preferences.saveHiddenTypes([]);
  h.page.onShow();
  await settle();
  assert.equal(h.page.data.homeCards.find(item => item.type === 'walking').value, 20);
  assert.deepEqual(plain(h.page.data.recentRecords.map(item => item.type)), ['walking', 'kindness']);
  h.page.onHide();
});

test('all-hidden home stays empty while the separate history keeps the original complete records and totals', async () => {
  const options = { hiddenTypes: types, feed: () => ({ records: [record(1)] }),
    summary: () => ({ totals: [{ type: 'walking', totalValue: 75 }], allTime: { totals: [{ type: 'walking', totalValue: 750 }] } }) };
  const home = createHome(options), history = createPage(options);
  await Promise.all([home.page.refresh(), history.page.refresh()]);
  assert.deepEqual(plain(home.page.data.homeCards), []);
  assert.deepEqual(plain(home.page.data.recentRecords), []);
  assert.equal(history.page.data.records[0].id, 1);
  assert.equal(history.page.data.monthCards.find(item => item.type === 'walking').value, 75);
  assert.equal(history.page.data.allTimeCards.find(item => item.type === 'walking').value, 750);
});

test('a cold records tab presents system and personal cards together even when system totals arrive first', async () => {
  const list = deferred(), amount = deferred();
  const h = createHome({ customList: () => list.promise,
    summary: () => ({ totals: [{ type: 'walking', totalValue: 15 }] }) });
  h.customApi.recentEntries = () => amount.promise;
  const snapshots = observeData(h.page);
  assert.deepEqual(plain(h.page.data.homeCards), []);
  h.page.onShow();
  await settle();
  assert.equal(h.page.data.homeCardsReady, false);
  assert.ok(snapshots.every(data => !data.homeCards.length));

  list.resolve([{ id: 9, name: '读经', unit: '遍', recordCount: 2 }]);
  await settle();
  const expected = [...types, 'custom-9'];
  const rendered = snapshots.filter(data => data.homeCards.length);
  assert.ok(rendered.length, 'card names are available while the personal total is pending');
  for (const data of rendered) assert.deepEqual(data.homeCards.map(item => item.type), expected);
  assert.equal(h.page.data.homeCards.find(item => item.type === 'walking').value, 15);
  assert.equal(h.page.data.homeCards.at(-1).loaded, false);
  amount.resolve(personalRows(2));
  await settle();
  assert.equal(h.page.data.homeCards.at(-1).value, 2);
  h.page.onHide();
});

test('a warm records tab restores visible definitions on reopening and keeps them through a network failure', async () => {
  const previous = createHome({ customList: () => [
    { id: 3, name: '感恩', unit: '次', recordCount: 1 }, { id: 9, name: '读经', unit: '遍', recordCount: 1 }
  ] });
  previous.customApi.recentEntries = async () => personalRows(20);
  await previous.page.refresh();
  previous.preferences.saveHiddenTypes(['walking']);
  previous.customApi.setPracticeVisible(previous.customApi.getOwner(), 3, false);

  const list = deferred();
  const h = createHome({ initialStorage: previous.storage, now: '2026-11-01T03:00:00+08:00',
    customList: () => list.promise });
  const expected = [...types.filter(type => type !== 'walking'), 'custom-9'];
  const cards = () => plain(h.page.data.homeCards.map(card => card.type));
  const snapshots = observeData(h.page);
  h.page.onShow();
  assert.deepEqual(cards(), expected, 'use both visibility settings before the network responds');
  assert.equal(h.page.data.homeCards.at(-1).loaded, false, 'yesterday’s total is not a cached definition');
  list.reject(failure('NETWORK_ERROR', '暂时离线'));
  await settle();
  assert.deepEqual(cards(), expected);
  for (const data of snapshots.filter(item => item.homeCards.length)) {
    assert.deepEqual(data.homeCards.map(card => card.type), expected);
  }
  h.page.onHide();
});

test('a failed first list and a revoked binding both leave system practices available', async () => {
  let error = failure('NETWORK_ERROR', '暂时离线');
  const h = createHome({ customList: () => {
    if (error) throw error;
    return [{ id: 9, name: '读经', unit: '遍', recordCount: 0 }];
  } });
  const cards = () => plain(h.page.data.homeCards.map(card => card.type));
  await h.page.refresh();
  assert.deepEqual(cards(), types);
  assert.equal(h.page.data.homeCardsReady, true);
  assert.ok(h.page.data.customError);
  assert.equal(h.page.data.customBindingRequired, false);
  error = null;
  await h.page.refresh();
  assert.deepEqual(cards(), [...types, 'custom-9']);
  error = failure('BINDING_INVALID', '请确认账号绑定');
  await h.page.refresh();
  assert.deepEqual(cards(), types);
  assert.ok(h.page.data.customError);
  assert.equal(h.page.data.customBindingRequired, true);
});

test('personal cards restore confirmed daily values before refresh, including zero and offline totals', async () => {
  const definitions = [
    { id: 3, name: '读经', unit: '遍', recordCount: 1 },
    { id: 4, name: '日记', unit: null, recordCount: 0 }
  ];
  const today = '2026-10-31';
  const rows = amount => [{ id: 51, occurredAt: today + ' 08:00:00', displayDate: today, amount }];
  const original = createHome({ customList: () => definitions });
  original.customApi.recentEntries = async () => rows(7);
  await original.page.refresh();

  const list = deferred(), delayed = deferred();
  const h = createHome({ initialStorage: original.storage, customList: () => list.promise });
  const labels = () => plain(h.page.data.homeCards.filter(card => card.practiceId).map(card => card.valueLabel));
  h.customApi.recentEntries = () => delayed.promise;
  assert.deepEqual(labels(), ['7', '0'], 'first render uses confirmed amounts from this practice day');
  const stale = h.page.refresh();
  list.resolve(definitions);
  await settle();
  assert.deepEqual(labels(), ['7', '0'], 'retain cached amounts while reading entries');
  h.customApi.recentEntries = async () => rows(12);
  await h.page.refresh();
  delayed.resolve(rows(8));
  await stale;
  assert.deepEqual(labels(), ['12', '0']);
  h.customApi.recentEntries = async () => { throw new Error('网络断开'); };
  await h.page.refresh();
  assert.ok(h.page.data.customError);
  assert.deepEqual(labels(), ['12', '0']);
  const reopened = createHome({ initialStorage: h.storage });
  assert.equal(reopened.page.data.homeCards.find(card => card.practiceId === 3).valueLabel, '12');
});

test('confirmed save releases the cards while the replacement totals are still pending', async () => {
  const summary = deferred(), list = deferred();
  let refreshing = false;
  const h = createHome({
    summary: () => refreshing ? summary.promise : { totals: [{ type: 'walking', totalValue: 12 }] },
    customList: () => {
      if (!refreshing) throw failure('NETWORK_ERROR', '自定义列表暂不可用');
      return list.promise;
    }
  });
  await h.page.refresh();
  h.page.openForm('walking');
  h.page.onFormValue({ detail: { value: '3' } });
  refreshing = true;
  const saving = h.page.saveForm();
  await settle();
  assert.equal(h.page.data.showForm, false);
  assert.equal(h.page.data.formBusy, false);
  assert.deepEqual(plain(h.page.data.homeCards.map(card => card.type)), types);
  assert.equal(h.page.data.homeCards.find(card => card.type === 'walking').value, 12);
  h.page.openPracticeCard({ currentTarget: { dataset: { type: 'instant' } } });
  assert.equal(h.page.data.showForm, true);
  assert.equal(h.page.data.formType, 'instant');
  list.resolve([]);
  summary.resolve({ totals: [{ type: 'walking', totalValue: 15 }] });
  await saving;
  assert.equal(h.page.data.showForm, true);
  assert.equal(h.page.data.homeCards.find(card => card.type === 'walking').value, 15);
});

test('invalidating definitions hides stale personal cards while keeping same-account system cards visible', async () => {
  const replacement = deferred();
  const practice = { id: 11, name: '旧功课', unit: '遍', recordCount: 0 };
  let archived = false;
  const h = createHome({ customList: () => archived ? replacement.promise : [practice] });
  const cards = () => plain(h.page.data.homeCards.map(card => card.type));
  await h.page.refresh();
  assert.deepEqual(cards(), [...types, 'custom-11']);
  archived = true;
  h.customApi.getCachedActivePractices = () => null;
  const refreshing = h.page.refresh();
  assert.deepEqual(cards(), types);
  h.changeOwner({ openid: 'other', studentNumber: '002', bindingVersion: 'v2' });
  const switched = h.page.refresh();
  assert.deepEqual(cards(), [], 'a new account starts a fresh grid');
  replacement.resolve([]);
  await Promise.all([refreshing, switched]);
  assert.deepEqual(cards(), types);
});

test('returning from settings shows newly created custom cards even when every built-in practice is hidden', async () => {
  const definitions = [];
  const h = createHome({ hiddenTypes: types, customList: () => definitions,
    customRequest: ({ action, practiceId, payload }) => {
      if (action === 'createPractice') {
        const created = { id: payload.name === '读经' ? 11 : 12, ...payload };
        definitions.push(created);
        return created;
      }
      if (action === 'updatePractice') {
        const target = definitions.find(item => item.id === practiceId);
        if (payload.archived) target.archivedAt = '2026-10-31';
        return target;
      }
      return [];
    } });
  let todayValue = 0;
  h.customApi.recentEntries = async () => personalRows(todayValue);
  const cardIds = () => plain(h.page.data.homeCards.map(card => card.practiceId));
  const tap = id => h.page.openPracticeCard({ currentTarget: { dataset: { type: 'custom-' + id } } });
  const owner = h.customApi.getOwner();
  h.page.onShow();
  await settle();
  assert.deepEqual(cardIds(), []);
  h.page.onHide();
  await h.customApi.save(owner, { action: 'createPractice', payload: { name: '读经', unit: '遍' } });
  await h.customApi.save(owner, { action: 'createPractice', payload: { name: '晚课日记', unit: null } });
  h.customApi.setPracticeVisible(owner, 12, false);
  h.page.onShow();
  await settle();
  assert.deepEqual(cardIds(), [11]);
  assert.equal(h.page.data.homeCards[0].name, '读经');
  tap(11);
  assert.deepEqual(plain(h.page.data.recordContext), { owner, practice: { id: 11, name: '读经', mode: 'count', unit: '遍' } });
  h.page.closeRecordForm();

  h.page.onHide();
  await h.customApi.save(owner, { action: 'updatePractice', practiceId: 11, payload: { archived: true } });
  h.customApi.setPracticeVisible(owner, 12, true);
  h.page.onShow();
  await settle();
  assert.deepEqual(cardIds(), [12]);
  tap(11);
  assert.equal(h.page.data.recordContext, null);
  tap(12);
  assert.deepEqual(plain(h.page.data.recordContext), { owner, practice: { id: 12, name: '晚课日记', mode: 'journal', unit: null } });
  todayValue = 1;
  await h.page.onRecordSaved();
  assert.equal(h.page.data.recordContext, null);
  assert.equal(h.page.data.homeCards[0].value, 1);
  h.customApi.setPracticeVisible(owner, 12, false);
  tap(12);
  assert.equal(h.page.data.recordContext, null, 'a tap from an outdated visible card cannot open its form');
  assert.equal(h.calls.navigation.length, 0);
  assert.equal(h.calls.feed.length, 0);
  assert.equal(h.calls.summary.length, 0);
  assert.deepEqual(h.calls.customList.map(call => call.status), ['all', 'all', 'all', 'all']);
  assert.deepEqual(plain(h.customApi.getCachedPractices(owner).map(item => [item.id, item.archivedAt])),
    [[11, '2026-10-31'], [12, null]]);
  h.page.onHide();
});

test('custom home cards show amounts and units for the same 02:00 practice day as built-in cards', async () => {
  const definitions = [
    { id: 1, name: '感恩', mode: 'count', unit: '次' },
    { id: 2, name: '读书', mode: 'count', unit: '页' },
    { id: 3, name: '晨练', mode: 'count', unit: '分钟' },
    { id: 4, name: '日记', mode: 'journal', unit: null },
    { id: 5, name: '读经', mode: 'count', unit: '遍' }
  ].map(definition => ({ ...definition, archivedAt: null, recordCount: definition.mode === 'journal' ? 123 : 4, totalValue: 123 }));
  definitions.push({ id: 6, name: '新功课', mode: 'count', unit: '组', archivedAt: null, recordCount: 0, totalValue: 0 });
  const h = createHome({ now: '2026-11-01T00:30:00+08:00', hiddenTypes: types, customList: () => definitions });
  const values = new Map([[1, 5], [2, 28], [3, 45], [4, 2], [5, 0]]);
  h.customApi.recentEntries = async (owner, id, startDate, practiceDate, calendarDate) => {
    assert.deepEqual(plain(owner), plain(h.customApi.getOwner()));
    assert.equal(startDate, '2026-10-29');
    assert.equal(practiceDate, '2026-10-31');
    assert.equal(calendarDate, '2026-11-01');
    return id === 4 ? [{ ...personalRows(1)[0], amount: null }, { ...personalRows(1)[0], id: 2, amount: null }] :
      personalRows(values.get(id));
  };
  await h.page.refresh();
  assert.equal(h.page.data.displayToday, '2026-10-31');
  assert.deepEqual(plain(h.page.data.homeCards.map(card => [card.name, card.valueLabel, card.unit])), [
    ['感恩', '5', '次'], ['读书', '28', '页'], ['晨练', '45', '分钟'], ['日记', '2', '条'], ['读经', '0', '遍'], ['新功课', '0', '组']
  ]);
});

test('recent days interleave personal entries and system records and open the matching detail', async () => {
  const definitions = [{ id: 5, name: '读经', unit: '遍' }, { id: 6, name: '日记', unit: null }];
  const h = createHome({ customList: () => definitions, feed: () => ({ records: [record(1)] }) });
  h.customApi.recentEntries = async (_, id) => id === 5 ? [{
    ...personalRows(3)[0], body: '读后有感'
  }] : [{ id: 1, amount: null, occurredAt: '2026-10-31 01:30:00', displayDate: '2026-10-30', body: '日记正文' }];
  await h.page.refresh();
  assert.deepEqual(plain(h.page.data.recentGroups.map(group => group.records.map(row => row.key))), [
    ['custom-5:1', 'walking:1'], ['custom-6:1']
  ]);
  const open = key => h.page.openDetail({ currentTarget: { dataset: { key } } });
  open('custom-6:1');
  const journal = h.page.data.detail;
  assert.equal(journal.content, '日记正文');
  assert.equal(journal.timeLabel, '次日1:30');
  assert.equal(journal.typeName, '日记');
  assert.equal(journal.unit, '条');
  assert.equal(journal.quantity, 1);
  assert.equal(journal.showReflection, false);
  open('custom-5:1');
  const count = h.page.data.detail;
  assert.equal(count.reflection, '读后有感');
  assert.equal(count.showReflection, true);
  assert.equal(count.unit, '遍');
  assert.equal(count.quantity, 3);
  assert.ok(count.canEdit && count.canDelete);
  assert.ok(journal.canEdit && journal.canDelete);
  h.customApi.setPracticeVisible(h.customApi.getOwner(), 5, false);
  h.preferences.saveHiddenTypes(types);
  await h.page.refresh();
  assert.deepEqual(plain(h.page.data.recentRecords.map(row => row.key)), ['custom-6:1']);
  assert.equal(h.page.data.homeLoaded, true);
  assert.equal(h.page.data.homeCards[0].value, 0);
});

function requestCustomDelete(h, key) {
  h.page.showRecordActions({ type: 'longpress', currentTarget: { dataset: { key } } });
  assert.deepEqual(plain(h.calls.actionSheet.itemList), ['编辑功课', '删除记录']);
  h.calls.actionSheet.success({ tapIndex: 1 });
  return h.calls.modal.at(-1);
}

test('long press deletes only the confirmed custom entry and refreshes the list and total', async () => {
  let rows = [...personalRows(3), { ...personalRows(5)[0], id: 2 }];
  const writes = [], refresh = deferred();
  const h = createHome({ feed: () => ({ records: [record(1)] }),
    customList: () => [{ id: 5, name: '读经', unit: '遍' }, { id: 6, name: '日记', unit: null }],
    customRequest: ({ action, practiceId, entryId }) => {
      if (action === 'entries') {
        if (practiceId === 5 && writes.length) return refresh.promise;
        const records = practiceId === 5 ? rows : [{ ...personalRows(1)[0], amount: null, body: '日记正文' }];
        return { records, total: records.length, pageSize: 100 };
      }
      writes.push({ action, practiceId, entryId });
      rows = rows.filter(row => row.id !== entryId);
      return true;
    }
  });
  await h.page.refresh();
  const total = () => h.page.data.homeCards.find(card => card.practiceId === 5).value;
  assert.equal(total(), 8);
  const cancel = requestCustomDelete(h, 'custom-5:1');
  assert.equal(h.page.data.detail, null);
  assert.equal(cancel.title, '删除这条功课？');
  assert.equal(cancel.confirmText, '删除');
  cancel.success({ confirm: false });
  assert.deepEqual(writes, []);
  const modal = requestCustomDelete(h, 'custom-5:1');
  assert.deepEqual(writes, []);
  const deleting = modal.success({ confirm: true });
  await settle();
  assert.equal(total(), 5, 'keep the remaining count visible during refresh');
  assert.deepEqual(plain(h.page.data.recentRecords.map(row => row.key)), ['custom-5:2', 'custom-6:1', 'walking:1']);
  refresh.resolve({ records: rows, total: rows.length, pageSize: 100 });
  await deleting;
  assert.deepEqual(writes, [{ action: 'deleteEntry', practiceId: 5, entryId: 1 }]);
  assert.equal(h.calls.enqueue.length, 0);
  assert.equal(h.calls.toast.at(-1).title, '已删除');
  assert.equal(total(), 5);
  assert.deepEqual(plain(h.page.data.recentRecords.map(row => row.key)), ['custom-5:2', 'custom-6:1', 'walking:1']);
});

test('an uncertain custom deletion retries only the matching entry with the original request ID', async () => {
  const writes = [];
  const h = createHome({ customList: () => [{ id: 5, name: '日记', unit: null }],
    customRequest: request => {
      if (request.action === 'entries') {
        const records = (writes.length < 2 ? [1, 2] : [2]).map(id =>
          ({ id, amount: null, occurredAt: '2026-10-31 09:30:00', body: '日记' + id }));
        return { records, total: records.length, pageSize: 100 };
      }
      writes.push(plain(request));
      if (writes.length === 1) throw new Error('删除超时');
      return true;
    }
  });
  await h.page.refresh();
  const confirm = id => requestCustomDelete(h, 'custom-5:' + id).success({ confirm: true });
  await confirm(1);
  assert.equal(h.page.data.deleting, false);
  assert.equal(h.page.data.recentRecords.length, 2);
  assert.match(h.calls.toast.at(-1).title, /超时/);
  await confirm(2);
  assert.equal(writes.length, 1);
  assert.match(h.calls.toast.at(-1).title, /我的功课/);
  await confirm(1);
  assert.deepEqual(writes[1], writes[0]);
  assert.equal(h.customApi.pending(h.customApi.getOwner()), null);
  assert.deepEqual(plain(h.page.data.recentRecords.map(row => row.id)), [2]);
});

test('a custom delete confirmation expires when the binding changes or the entry leaves the list', async () => {
  for (const change of ['binding', 'removed']) {
    let rows = personalRows(3);
    const h = createHome({ customList: () => [{ id: 5, name: '读经', unit: '遍' }] });
    h.customApi.recentEntries = async () => rows;
    await h.page.refresh();
    const owner = h.customApi.getOwner();
    const modal = requestCustomDelete(h, 'custom-5:1');
    if (change === 'binding') h.changeOwner({ ...owner, bindingVersion: 'v2' });
    else {
      rows = [];
      await h.page.refresh();
    }
    await modal.success({ confirm: true });
    assert.equal(h.customApi.pending(h.customApi.getOwner()), null);
    assert.equal(h.calls.enqueue.length, 0);
  }
});

test('long journal and system texts stay out of home list updates and remain available in details and edits', async () => {
  const text = '觉'.repeat(4999);
  const h = createHome({ customList: () => [{ id: 5, name: '日记', mode: 'journal', unit: null }],
    feed: () => ({ records: [{ ...record(1, 'observation'), content: text + '乙' }] }) });
  h.customApi.recentEntries = async () => Array.from({ length: 24 }, (_, index) =>
    ({ ...personalRows(1)[0], id: index + 1, amount: null, body: text + '甲' }));
  const setData = h.page.setData;
  let largest = 0;
  h.page.setData = function (patch) {
    largest = Math.max(largest, Buffer.byteLength(JSON.stringify(patch)));
    setData.call(this, patch);
  };
  await h.page.refresh();
  assert.equal(h.page.data.recentRecords.length, 25);
  assert.ok(largest < 1024 * 1024, 'largest setData payload was ' + largest + ' bytes');
  assert.equal(h.page.data.recentGroups[0].records[0].preview, '觉'.repeat(30) + '…');
  const event = key => ({ type: 'longpress', currentTarget: { dataset: { key } } });
  h.page.openDetail(event('custom-5:1'));
  assert.equal(h.page.data.detail.content, text + '甲');
  h.page.closeDetail();
  h.page.showRecordActions(event('observation:1'));
  h.calls.actionSheet.success({ tapIndex: 0 });
  assert.equal(h.page.data.formContent, text + '乙');
});

test('confirmed deletion drops the affected practice from the offline feed and preserves unrelated totals', async () => {
  let deleted = false;
  const h = createHome({
    customList: () => [{ id: 3, name: '日记', unit: null, recordCount: deleted ? 1 : 2 },
      { id: 4, name: '读经', unit: '遍', recordCount: 1 }],
    customRequest: ({ action, practiceId }) => {
      if (action === 'deleteEntry') {
        deleted = true;
        return true;
      }
      if (deleted) throw failure('NETWORK_ERROR', '离线');
      const records = practiceId === 3 ? [1, 2].map(id => ({ id, body: '日记' + id, amount: null, occurredAt: '2026-10-31 10:00:00' }))
        : personalRows(7);
      return { records, total: records.length, pageSize: 100 };
    }
  });
  h.page.onShow();
  await settle();
  const values = () => plain(h.page.data.homeCards.filter(card => card.practiceId).map(card => card.value));
  assert.deepEqual(values(), [2, 7]);
  const deletedRecord = { currentTarget: { dataset: { key: 'custom-3:2' } } };
  h.page.openDetail(deletedRecord);
  assert.equal(h.page.data.detail.content, '日记2');
  h.page.onHide();
  await h.customApi.save(h.customApi.getOwner(), { action: 'deleteEntry', practiceId: 3, entryId: 2 });
  h.page.onShow();
  assert.deepEqual(values(), [null, 7]);
  assert.equal(h.page.data.detail, null);
  await settle();
  assert.ok(h.page.data.customError);
  assert.deepEqual(values(), [null, 7]);
  assert.deepEqual(plain(h.page.data.recentRecords.map(row => row.key)), ['custom-4:1']);
  h.page.openDetail(deletedRecord);
  assert.equal(h.page.data.detail, null);
  h.page.onHide();
});

test('a delayed read cannot repopulate the cache after an entry change', async () => {
  const before = deferred();
  let reads = 0;
  const h = createHome({ customList: () => [{ id: 3, name: '读经', unit: '遍', recordCount: 1 }],
    customRequest: () => ({ id: 1, practiceId: 3 }) });
  h.customApi.recentEntries = async () => ++reads === 1 ? before.promise : personalRows(9);
  const loading = h.page.refresh();
  await settle();
  const owner = h.customApi.getOwner();
  await h.customApi.save(owner, { action: 'updateEntry', practiceId: 3, entryId: 1, payload: { amount: 9 } });
  before.resolve(personalRows(1));
  await loading;
  assert.equal(h.page.data.homeCards.at(-1).value, 9);
  assert.equal(h.customApi.getCachedTodayValues(owner, h.page.data.displayToday)[3].value, 9);
  assert.equal(h.page.data.recentRecords[0].quantity, 9);
});

test('a delayed custom list from before settings changes cannot restore an obsolete card', async () => {
  const oldList = deferred();
  let calls = 0;
  const h = createHome({ customList: () => ++calls === 1 ? oldList.promise : [{ id: 41, name: '新功课', unit: '次' }] });
  h.customApi.recentEntries = async () => [];
  const previous = h.page.refresh();
  h.page.onHide();
  h.page.onShow();
  await settle();
  const visible = [...types, 'custom-41'];
  assert.deepEqual(plain(h.page.data.homeCards.map(card => card.type)), visible);
  oldList.resolve([{ id: 12, name: '旧功课', unit: '次' }]);
  await previous;
  assert.deepEqual(plain(h.page.data.homeCards.map(card => card.type)), visible);
  h.page.onHide();
});

test('home uses Beijing dates across month, year and leap-day boundaries', async () => {
  for (const [now, startDate, endDate, todayLabel] of [
    ['2026-10-31T18:00:00Z', '2026-10-30', '2026-11-01', '11月1日'],
    ['2026-12-31T18:00:00Z', '2026-12-30', '2027-01-01', '1月1日'],
    ['2028-02-29T18:00:00Z', '2028-02-28', '2028-03-01', '3月1日'],
    ['2027-02-28T15:59:59Z', '2027-02-26', '2027-02-28', '2月28日']
  ]) {
    const h = createHome({ now });
    assert.equal(h.page.data.todayLabel, todayLabel, `onLoad: ${now}`);
    await h.page.refresh();
    assert.equal(h.page.data.todayLabel, todayLabel, `refresh: ${now}`);
    assert.equal(h.page.data.displayToday, endDate, now);
    assert.equal(h.page.data.recentStart, startDate, now);
    assert.deepEqual(h.calls.feed, [{ dayStartHour: 2, startDate, endDate, type: 'all', limit: 100 }], now);
    assert.deepEqual(h.calls.summary, [{ dayStartHour: 2, startDate: endDate, endDate, type: 'all' }], now);
  }
});

test('refreshing or returning after 02:00 moves the home window to the new practice day', async () => {
  for (const action of ['refresh', 'onShow']) {
    const h = createHome({ now: '2027-01-01T01:59:59+08:00' });
    assert.equal(h.page.data.todayLabel, '12月31日', `onLoad: ${action}`);
    await h.page.refresh();
    assert.equal(h.page.data.todayLabel, '12月31日', `before 02:00: ${action}`);
    h.advance(2000);
    await h.page[action]();
    await settle();
    assert.equal(h.page.data.today, '2027-01-01', action);
    assert.equal(h.page.data.todayLabel, '1月1日', action);
    assert.equal(h.page.data.recentStart, '2026-12-30', action);
    assert.deepEqual(h.calls.feed.at(-1), { dayStartHour: 2, startDate: '2026-12-30', endDate: '2027-01-01', type: 'all', limit: 100 }, action);
    assert.deepEqual(h.calls.summary.at(-1), { dayStartHour: 2, startDate: '2027-01-01', endDate: '2027-01-01', type: 'all' }, action);
    h.page.onHide();
  }
});

test('late home success and failure cannot update a hidden page or a newer refresh or account', async () => {
  for (const invalidation of ['onHide', 'onUnload', 'refresh', 'owner']) {
    for (const lateFailure of [false, true]) {
      const feed = deferred(), summary = deferred();
      let feedCount = 0, summaryCount = 0;
      const h = createHome({
        feed: () => ++feedCount === 1 ? feed.promise : { records: [record(2, 'kindness')] },
        summary: () => ++summaryCount === 1 ? summary.promise : { totals: [{ type: 'kindness', totalValue: 2 }] }
      });
      const oldRefresh = h.page.refresh();
      if (invalidation === 'owner') h.changeOwner({ openid: 'oz-other', studentNumber: '002', bindingVersion: 'v2' });
      else await h.page[invalidation]();
      const current = plain(h.page.data);
      if (lateFailure) {
        feed.reject(failure('AUTH_REQUIRED', '旧账号的明细错误'));
        summary.reject(failure('NETWORK_ERROR', '旧账号的统计错误'));
      } else {
        feed.resolve({ records: [record(99)] });
        summary.resolve({ totals: [{ type: 'walking', totalValue: 999 }] });
      }
      await oldRefresh;
      assert.deepEqual(plain(h.page.data), current, `${invalidation}: ${lateFailure ? 'failure' : 'success'}`);
    }
  }
});

test('a home feed failure keeps successful daily totals and a daily summary failure keeps recent records', async () => {
  let feedFails = true, summaryFails = false;
  const h = createHome({
    feed: () => { if (feedFails) throw failure('NETWORK_ERROR', '最近记录读取失败'); return { records: [record(1)] }; },
    summary: () => { if (summaryFails) throw failure('REQUEST_TIMEOUT', '今日统计读取失败'); return { totals: [{ type: 'walking', totalValue: 50 }] }; }
  });
  await h.page.refresh();
  assert.equal(h.page.data.homeFailure.message, '最近记录读取失败');
  assert.equal(h.page.data.homeError, '最近记录读取失败');
  assert.equal(h.page.data.todayFailure, null);
  assert.equal(h.page.data.homeCards.find(item => item.type === 'walking').value, 50);
  feedFails = false;
  summaryFails = true;
  await h.page.refresh();
  assert.equal(h.page.data.homeFailure, null);
  assert.equal(h.page.data.homeError, '');
  assert.equal(h.page.data.recentRecords[0].id, 1);
  assert.equal(h.page.data.todayFailure.message, '今日统计读取失败');
  assert.equal(h.page.data.todayError, '今日统计读取失败');
  assert.equal(h.page.data.homeLoading, false);
  assert.equal(h.page.data.todayLoading, false);
});

test('a home refresh immediately clears old errors while replacement reads are pending', async () => {
  const feed = deferred(), summary = deferred();
  let retrying = false;
  const h = createHome({
    feed: () => { if (!retrying) throw failure('NETWORK_ERROR', '旧明细错误'); return feed.promise; },
    summary: () => { if (!retrying) throw failure('NETWORK_ERROR', '旧统计错误'); return summary.promise; }
  });
  await h.page.refresh();
  retrying = true;
  const refreshing = h.page.refresh();
  assert.equal(h.page.data.homeError, '');
  assert.equal(h.page.data.todayError, '');
  assert.equal(h.page.data.homeFailure, null);
  assert.equal(h.page.data.todayFailure, null);
  assert.equal(h.page.data.homeLoading, true);
  assert.equal(h.page.data.todayLoading, true);
  feed.resolve({ records: [] });
  summary.resolve({ totals: [] });
  await refreshing;
});

test('each visible home card directly opens its practice entry, including the existing sitting entry', async () => {
  for (const type of types) {
    const h = createHome();
    await h.page.refresh();
    h.page.openPracticeCard({ currentTarget: { dataset: { type } } });
    if (type === 'sitting') {
      assert.equal(h.storage.practiceSittingEntry, true);
      assert.deepEqual(plain(h.calls.switchTab), [{ url: '/pages/index/index' }]);
    } else {
      assert.equal(h.page.data.showForm, true, type);
      assert.equal(h.page.data.formType, type);
      assert.equal(h.page.data.formDate, '2026-10-31', type);
    }
    assert.equal(h.calls.feed.length, 1);
    assert.equal(h.calls.summary.length, 1);
  }
});

test('a hidden, stale or unknown home card cannot open a new entry', async () => {
  const h = createHome();
  await h.page.refresh();
  h.preferences.saveHiddenTypes(['walking', 'sitting']);
  for (const type of ['walking', 'sitting', 'all', 'invalid', undefined]) {
    h.page.openPracticeCard({ currentTarget: { dataset: { type } } });
    assert.equal(h.page.data.showForm, false, String(type));
  }
  assert.equal(h.calls.navigation.length, 0);
  assert.equal(h.storage.practiceSittingEntry, undefined);
});

test('history navigation supports detail and statistics views', () => {
  const h = createHome();
  for (const view of ['detail', 'stats']) h.page.openRecords({ currentTarget: { dataset: { view } } });
  assert.deepEqual(plain(h.calls.navigation), [
    { url: '/pages/practiceHistory/practiceHistory?view=detail' },
    { url: '/pages/practiceHistory/practiceHistory?view=stats' }
  ]);
  assert.equal(createPage({ loadOptions: { view: 'stats' } }).page.data.view, 'stats');
  assert.equal(createPage({ loadOptions: { view: 'detail' } }).page.data.view, 'detail');
  assert.equal(createPage({ loadOptions: { view: 'invalid' } }).page.data.view, 'detail');
});

test('home template shows interactive daily cards, a three-day records heading and a combined history link', () => {
  const home = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/practices/practices.wxml'), 'utf8');
  const app = JSON.parse(fs.readFileSync(path.join(__dirname, '../miniprogram/app.json'), 'utf8'));
  assert.ok(app.pages.includes('pages/practiceHistory/practiceHistory'));
  assert.match(home, /homeCards/);
  assert.match(home, /bindtap="openPracticeCard"/);
  assert.match(home, /class="home-practice-unit">{{item\.unit}}/);
  assert.doesNotMatch(home, /记一笔|{{todayLoaded \? item\.valueLabel : '—'}}/);
  assert.match(home, /recentGroups/);
  assert.match(home, /wx:elif="{{todayError && !todayFailure\.requiresBinding}}"[^\n]+data-scope="today"/);
  assert.match(home, /wx:if="{{customError && !customBindingRequired}}"[^\n]+bindtap="refresh"/);
  assert.match(home, /wx:if="{{homeError && \(homeFailure\.requiresBinding \|\| \(!homeLoaded && !recentRecords\.length\)\)}}" is="read-failure"[^\n]+scope: 'home'/);
  assert.match(home, /wx:if="{{homeError && !homeFailure\.requiresBinding}}" class="home-stats-error home-recent-error"[^\n]+data-scope="home"/);
  assert.match(home, /<text class="home-section-title">最近三天记录<\/text>/);
  assert.match(home, /点击记录查看详情，长按可编辑或删除/);
  assert.doesNotMatch(home, /今天的记录/);
  assert.match(home, /data-view="detail"[^>]*bindtap="openRecords"|bindtap="openRecords"[^>]*data-view="detail"/);
  assert.match(home, /明细与统计/);
  assert.match(home, /<include\s+src="[^"]*practiceDialogs\.wxml"\s*\/>/);
  assert.doesNotMatch(home, /bindchange="onMonthChange"|class="calendar|每日完成量趋势|已上传功课累计/);
});


test('actual home and history entry files register their intended screen with the shared controller', () => {
  for (const [relative, screen] of [
    ['practices/practices.js', 'home'], ['practiceHistory/practiceHistory.js', 'history']
  ]) {
    const filename = path.join(__dirname, '../miniprogram/pages', relative);
    const screens = [], registrations = [];
    const definition = { data: { screen } };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
      require: name => {
        assert.equal(path.resolve(path.dirname(filename), name),
          path.join(__dirname, '../miniprogram/pages/practices/practicePage.js'));
        return selected => { screens.push(selected); return definition; };
      },
      Page: value => registrations.push(value)
    }, { filename });
    assert.deepEqual(screens, [screen]);
    assert.deepEqual(registrations, [definition]);
  }
});

test('home applies visibility changes made while its feed and totals are in flight', async () => {
  for (const restored of [false, true]) {
    const feed = deferred(), summary = deferred();
    const h = createHome({ hiddenTypes: restored ? ['walking'] : [],
      feed: () => feed.promise, summary: () => summary.promise });
    const refreshing = h.page.refresh();
    h.preferences.saveHiddenTypes(restored ? [] : ['walking']);
    feed.resolve({ records: [record(1)] });
    summary.resolve({ totals: [{ type: 'walking', totalValue: 30 }] });
    await refreshing;
    await settle();
    assert.equal(h.page.data.homeCards.some(item => item.type === 'walking'), restored);
    assert.equal(h.page.data.recentRecords.some(item => item.type === 'walking'), restored);
    assert.equal(h.calls.feed.length, 2);
    assert.equal(h.calls.summary.length, 2);
    assert.equal(h.page.data.homeRecentDays, 3);
    assert.equal(h.calls.feed.at(-1).startDate, '2026-10-29');
  }
});

test('disabled home does not request data or open an entry and hidden built-in practices need no statistics reads', async () => {
  const disabled = createHome({ enabled: false });
  await disabled.page.refresh();
  for (const type of types) disabled.page.openPracticeCard({ currentTarget: { dataset: { type } } });
  assert.equal(disabled.calls.feed.length, 0);
  assert.equal(disabled.calls.summary.length, 0);
  assert.equal(disabled.calls.customList.length, 0);
  assert.equal(disabled.calls.navigation.length, 0);
  assert.equal(disabled.page.data.showForm, false);
  const hidden = createHome({ hiddenTypes: types });
  await hidden.page.refresh();
  assert.equal(hidden.calls.feed.length, 0);
  assert.equal(hidden.calls.summary.length, 0);
  assert.equal(hidden.page.data.homeLoading, false);
  assert.equal(hidden.page.data.todayLoading, false);
});

test('a draft cannot transfer to a different account or a replacement student binding', async () => {
  for (const changeAccount of [true, false]) {
    const h = createHome();
    if (changeAccount) {
      h.changeOwner(null);
      h.storage.userOpenId = 'oz-first';
    }
    h.storage.practiceRecordEntry = 'observation';
    h.page.onShow();
    h.page.onFormContent({ detail: { value: '仅限原账号的草稿' } });
    h.changeOwner({ openid: 'oz-owner', studentNumber: '002', bindingVersion: 'v2' });
    await h.page.onBindingChange({ detail: { retry: false } });
    assert.equal(h.page.data.showForm, false);
    await h.page.saveForm();
    assert.equal(h.calls.enqueue.length, 0);
    h.page.onHide();
  }
});

test('home cards rendered under a previous account or binding cannot open a new record', async () => {
  for (const owner of [
    { openid: 'oz-other', studentNumber: '002', bindingVersion: 'v2' },
    { openid: 'oz-owner', studentNumber: '001', bindingVersion: 'changed-binding' }
  ]) {
    const h = createHome();
    await h.page.refresh();
    h.changeOwner(owner);
    for (const type of ['walking', 'sitting']) h.page.openPracticeCard({ currentTarget: { dataset: { type } } });
    assert.equal(h.page.data.showForm, false);
    assert.equal(h.calls.navigation.length, 0);
    assert.equal(h.storage.practiceSittingEntry, undefined);
  }
});

test('home failure actions use their own read scope to open binding or reload current data', async () => {
  for (const scope of ['home', 'today']) {
    for (const requiresBinding of [true, false]) {
      const h = createHome();
      h.page.setData({
        homeFailure: { requiresBinding: scope === 'home' ? requiresBinding : !requiresBinding },
        todayFailure: { requiresBinding: scope === 'today' ? requiresBinding : !requiresBinding }
      });
      await h.page.handleReadFailure({ currentTarget: { dataset: { scope } } });
      if (requiresBinding) {
        assert.deepEqual(plain(h.calls.switchTab), [{ url: '/pages/me/me' }], scope);
        assert.equal(h.calls.feed.length, 0, scope);
        assert.equal(h.calls.summary.length, 0, scope);
      } else {
        assert.equal(h.calls.navigation.length, 0, scope);
        assert.equal(h.calls.feed.length, 1, scope);
        assert.equal(h.calls.summary.length, 1, scope);
      }
    }
  }
});

test('hiding a practice during a three-day read refreshes visible records without narrowing the date window', async () => {
  const feed = deferred();
  let requests = 0;
  const h = createHome({ feed: () => ++requests === 1 ? feed.promise : { records: [record(3, 'kindness'),
    record(4, 'kindness', '2026-10-30'), record(5, 'kindness', '2026-10-29'),
    record(6, 'walking', '2026-10-30'), record(7, 'kindness', '2026-10-28')] } });
  const refreshing = h.page.refresh();
  h.preferences.saveHiddenTypes(['walking']);
  feed.resolve({ records: [record(1, 'kindness'), record(2, 'kindness', '2026-10-30')] });
  await refreshing;
  await settle();
  assert.equal(h.page.data.homeRecentDays, 3);
  assert.equal(h.page.data.recentStart, '2026-10-29');
  assert.equal(h.calls.feed.length, 2);
  assert.equal(h.calls.feed.at(-1).startDate, '2026-10-29');
  assert.deepEqual(plain(h.page.data.recentRecords.map(item => item.id)), [3, 4, 5]);
  assert.deepEqual(plain(h.page.data.recentGroups.map(item => item.date)), ['2026-10-31', '2026-10-30', '2026-10-29']);
});

test('crossing 02:00 in a practice picker replaces in-flight reads and rejects the previous day results', async () => {
  for (const action of ['openTypePicker', 'onTypeChange']) {
    const oldFeed = deferred(), oldSummary = deferred(), newFeed = deferred(), newSummary = deferred();
    let reloading = false;
    const h = createHome({ now: '2026-11-01T01:59:59+08:00',
      feed: params => !reloading ? { records: [record(1)] }
        : params.endDate === '2026-10-31' ? oldFeed.promise : newFeed.promise,
      summary: params => !reloading ? { totals: [{ type: 'walking', totalValue: 20 }] }
        : params.endDate === '2026-10-31' ? oldSummary.promise : newSummary.promise
    });
    h.page.onShow();
    await settle();
    if (action === 'onTypeChange') h.page.openTypePicker();
    reloading = true;
    const oldRefreshing = h.page.refresh();
    h.advance(2000);
    const snapshots = observeData(h.page);
    h.page[action]({ detail: { type: 'all' } });
    const pending = plain(h.page.data);
    oldFeed.resolve({ records: [record(99)] });
    oldSummary.resolve({ totals: [{ type: 'walking', totalValue: 999 }] });
    await oldRefreshing;
    await settle();
    const afterOldResults = plain(h.page.data);
    newFeed.resolve({ records: [record(2, 'walking', '2026-11-01')] });
    newSummary.resolve({ totals: [{ type: 'walking', totalValue: 4 }] });
    await settle();
    assert.equal(pending.displayToday, '2026-11-01', action);
    assert.equal(pending.todayLoaded, false, action);
    assert.equal(pending.homeLoaded, false, action);
    assert.equal(h.calls.feed.filter(params => params.endDate === '2026-11-01').length, 1, `${action}: starts a new-day feed`);
    assert.equal(h.calls.summary.filter(params => params.endDate === '2026-11-01').length, 1, `${action}: starts new-day totals`);
    assert.equal(afterOldResults.todayLoaded, false, `${action}: old totals cannot mark today loaded`);
    assert.equal(afterOldResults.homeLoaded, false, `${action}: old feed cannot mark the new window loaded`);
    assert.ok(snapshots.every(data => !data.homeCards.some(card => card.value === 999)), `${action}: previous-day totals never render`);
    assert.ok(snapshots.every(data => !data.recentRecords.some(item => item.id === 99)), `${action}: stale records never render`);
    assert.equal(h.page.data.todayLoaded, true, action);
    assert.equal(h.page.data.homeLoaded, true, action);
    assert.equal(h.page.data.homeCards.find(item => item.type === 'walking').value, 4, action);
    assert.deepEqual(plain(h.page.data.recentRecords.map(item => item.id)), [2], action);
    h.page.onHide();
  }
});

test('a practice picker opened after 02:00 starts new-day reads even when no request is in flight', async () => {
  for (const action of ['openTypePicker', 'onTypeChange']) {
    const feed = deferred(), summary = deferred();
    let reloading = false;
    const h = createHome({ now: '2026-11-01T01:59:59+08:00',
      feed: () => reloading ? feed.promise : { records: [record(1)] },
      summary: () => reloading ? summary.promise : { totals: [{ type: 'walking', totalValue: 20 }] }
    });
    h.page.onShow();
    await settle();
    if (action === 'onTypeChange') h.page.openTypePicker();
    h.advance(2000);
    reloading = true;
    h.page[action]({ detail: { type: 'all' } });
    const pending = plain(h.page.data);
    feed.resolve({ records: [record(2, 'walking', '2026-11-01')] });
    summary.resolve({ totals: [{ type: 'walking', totalValue: 4 }] });
    await settle();
    assert.equal(pending.displayToday, '2026-11-01', action);
    assert.equal(pending.todayLoaded, false, action);
    assert.equal(pending.homeLoaded, false, action);
    assert.equal(pending.todayLoading, true, action);
    assert.equal(pending.homeLoading, true, action);
    assert.equal(h.calls.feed.length, 2, action);
    assert.equal(h.calls.feed.at(-1).endDate, '2026-11-01', action);
    assert.equal(h.calls.summary.length, 2, action);
    assert.equal(h.calls.summary.at(-1).endDate, '2026-11-01', action);
    assert.equal(h.page.data.todayLoaded, true, `${action}: new totals complete instead of staying unloaded`);
    assert.equal(h.page.data.homeLoaded, true, `${action}: new feed completes instead of staying unloaded`);
    assert.equal(h.page.data.homeCards.find(item => item.type === 'walking').value, 4, action);
    assert.deepEqual(plain(h.page.data.recentRecords.map(item => item.id)), [2], action);
    h.page.onHide();
  }
});

test('authorization failures invalidate previously loaded home data', async () => {
  for (const code of ['AUTH_REQUIRED', 'ACCOUNT_CHANGED', 'BINDING_INVALID', 'IDENTITY_MISMATCH']) {
    let denied = false;
    const h = createHome({
      feed: () => { if (denied) throw failure(code, '账号权限失效'); return { records: [record(1)] }; },
      summary: () => { if (denied) throw failure(code, '账号权限失效'); return { totals: [{ type: 'walking', totalValue: 20 }] }; }
    });
    await h.page.refresh();
    assert.equal(h.page.data.homeLoaded, true, code);
    assert.equal(h.page.data.todayLoaded, true, code);
    denied = true;
    await h.page.refresh();
    assert.equal(h.page.data.homeLoaded, false, code);
    assert.equal(h.page.data.todayLoaded, false, code);
    assert.deepEqual(plain(h.page.data.recentRecords), [], code);
    assert.equal(h.page.data.recentGroups.flatMap(group => group.records).length, 0, code);
    assert.ok(h.page.data.homeCards.every(card => card.value === 0), code);
    assert.equal(h.page.data.homeFailure.requiresBinding, true, code);
    assert.equal(h.page.data.todayFailure.requiresBinding, true, code);
    assert.equal(h.page.data.homeLoading, false, code);
    assert.equal(h.page.data.todayLoading, false, code);
  }
});

test('an unreadable current account cannot reuse confirmed home data or start unscoped reads', async () => {
  const h = createHome({
    feed: () => ({ records: [record(1)] }),
    summary: () => ({ totals: [{ type: 'walking', totalValue: 20 }] })
  });
  await h.page.refresh();
  assert.equal(h.page.data.homeLoaded, true);
  assert.equal(h.page.data.todayLoaded, true);
  h.storage.userOpenId = { invalid: 'account-storage-value' };
  await h.page.refresh();
  assert.equal(h.calls.feed.length, 1);
  assert.equal(h.calls.summary.length, 1);
  assert.equal(h.page.data.homeLoaded, false);
  assert.equal(h.page.data.todayLoaded, false);
  assert.deepEqual(plain(h.page.data.recentRecords), []);
  assert.ok(h.page.data.homeCards.every(card => card.value === 0));
  assert.match(h.page.data.homeError, /账号信息无法读取/);
  assert.match(h.page.data.todayError, /账号信息无法读取/);
  assert.equal(h.page.data.homeLoading, false);
  assert.equal(h.page.data.todayLoading, false);
});

test('strategy A: unchanged onShow performs zero network reads across system and custom practices while pull-to-refresh forces full sync', async () => {
  const entryCalls = [];
  const h = createHome({
    feed: () => ({ records: [record(1)] }),
    summary: () => ({ totals: [{ type: 'walking', totalValue: 20 }] }),
    customList: () => [
      { id: 3, name: '禅拍', unit: '分钟', recordCount: 1 },
      { id: 4, name: '供灯', unit: '盏', recordCount: 1 }
    ],
    customRequest: ({ action, practiceId }) => {
      assert.equal(action, 'entries');
      entryCalls.push(practiceId);
      return { records: personalRows(practiceId === 3 ? 41 : 42), total: 1, pageSize: 100 };
    }
  });
  h.page.onShow();
  await settle();
  assert.equal(h.calls.feed.length, 1);
  assert.equal(h.calls.summary.length, 1);
  assert.equal(h.calls.customList.length, 1);
  assert.deepEqual(entryCalls, [3, 4]);

  h.page.onHide();
  h.page.onShow();
  await settle();
  assert.equal(h.calls.feed.length, 1);
  assert.equal(h.calls.summary.length, 1);
  assert.equal(h.calls.customList.length, 1);
  assert.deepEqual(entryCalls, [3, 4]);

  await h.page.onPullDownRefresh();
  assert.equal(h.calls.feed.length, 2);
  assert.equal(h.calls.summary.length, 2);
  assert.equal(h.calls.customList.length, 2);
  assert.deepEqual(entryCalls, [3, 4, 3, 4]);
  h.page.onHide();
});

test('system changes while hidden refresh only system data and single custom entry changes refresh only that practice', async () => {
  const entryCalls = [];
  let custom3Value = 10;
  const h = createHome({
    feed: () => ({ records: [record(1)] }),
    summary: () => ({ totals: [{ type: 'walking', totalValue: 20 }] }),
    customList: () => [
      { id: 3, name: '禅拍', unit: '分钟', recordCount: 1 },
      { id: 4, name: '供灯', unit: '盏', recordCount: 1 }
    ],
    customRequest: ({ action, practiceId }) => {
      if (action === 'entries') {
        entryCalls.push(practiceId);
        return { records: personalRows(practiceId === 3 ? custom3Value : 42), total: 1, pageSize: 100 };
      }
      if (action === 'updateEntry') {
        custom3Value = 25;
        return { id: 1, practiceId: 3, amount: 25, body: '', occurredAt: '2026-10-31 10:00:00' };
      }
      return true;
    },
    queueFactory: persistedQueue({ create: async () => ({ id: 2 }) })
  });
  h.page.onShow();
  await settle();
  assert.equal(h.calls.feed.length, 1);
  assert.equal(h.calls.summary.length, 1);
  assert.equal(h.calls.customList.length, 1);
  assert.deepEqual(entryCalls, [3, 4]);

  // System write while hidden -> only system feed + summary refresh on return.
  h.page.onHide();
  h.queue.enqueuePractice({ type: 'walking', operation: 'create', payload: {}, requestId: 'hidden-sys-write' });
  await h.queue.flush();
  h.page.onShow();
  await settle();
  assert.equal(h.calls.feed.length, 2);
  assert.equal(h.calls.summary.length, 2);
  assert.equal(h.calls.customList.length, 1);
  assert.deepEqual(entryCalls, [3, 4]);

  // Custom entry write for practice 3 while hidden -> only practice 3 entries refresh on return.
  h.page.onHide();
  await h.customApi.save(h.customApi.getOwner(), {
    action: 'updateEntry', practiceId: 3, entryId: 1,
    payload: { amount: 25, expectedUnit: '分钟', body: '', occurredAt: '2026-10-31 10:00:00' }
  });
  h.page.onShow();
  await settle();
  assert.equal(h.calls.feed.length, 2);
  assert.equal(h.calls.summary.length, 2);
  assert.equal(h.calls.customList.length, 1);
  assert.deepEqual(entryCalls, [3, 4, 3]);
  assert.equal(h.page.data.homeCards.find(card => card.practiceId === 3).value, 25);
  h.page.onHide();
});

test('returning after a partial failure retries only the failed section and sanitizes raw Cronet network errors', async () => {
  let failSummary = true;
  const rawCronet = 'request:fail errcode:-21 cronet_error_code:-21 error_msg:net::ERR_NETWORK_CHANGED';
  const h = createHome({
    feed: () => ({ records: [record(1)] }),
    summary: () => {
      if (failSummary) throw failure('NETWORK_ERROR', rawCronet);
      return { totals: [{ type: 'walking', totalValue: 18 }] };
    },
    customList: () => [{ id: 3, name: '禅拍', unit: '分钟', recordCount: 1 }],
    customRequest: () => ({ records: personalRows(41), total: 1, pageSize: 100 })
  });
  h.page.onShow();
  await settle();
  assert.equal(h.calls.feed.length, 1);
  assert.equal(h.calls.summary.length, 1);
  assert.equal(h.calls.customList.length, 1);
  assert.equal(h.page.data.homeError, '');
  assert.equal(h.page.data.todayFailure.message, '网络发生切换，连接已中断，请重试');
  assert.doesNotMatch(h.page.data.todayError, /request:fail|cronet_error_code|ERR_NETWORK_CHANGED/);

  failSummary = false;
  h.page.onHide();
  h.page.onShow();
  await settle();
  assert.equal(h.calls.feed.length, 1, 'already-synced feed should not refetch');
  assert.equal(h.calls.summary.length, 2, 'failed summary should retry on next onShow');
  assert.equal(h.calls.customList.length, 1, 'already-synced custom practices should not refetch');
  assert.equal(h.page.data.todayError, '');
  assert.equal(h.page.data.homeCards.find(card => card.type === 'walking').value, 18);
  h.page.onHide();
});

test('reopening on a new practice day immediately shows cached yesterday and day-before records while fetching today', async () => {
  const customDefs = [{ id: 5, name: '读经', mode: 'count', unit: '遍', archivedAt: null, recordCount: 3 }];
  const day1 = createHome({
    now: '2026-10-31T21:00:00+08:00',
    feed: () => ({
      records: [
        record(1, 'walking', '2026-10-31'),
        record(2, 'walking', '2026-10-30'),
        record(3, 'walking', '2026-10-29')
      ]
    }),
    summary: () => ({ totals: [{ type: 'walking', totalValue: 30, recordCount: 1 }] }),
    customList: () => customDefs,
    customRequest: () => ({
      records: [
        { id: 11, amount: 7, occurredAt: '2026-10-31 18:00:00', body: '昨天读经' },
        { id: 12, amount: 4, occurredAt: '2026-10-30 18:00:00', body: '前天读经' },
        { id: 13, amount: 2, occurredAt: '2026-10-29 18:00:00', body: '大前天读经' }
      ],
      total: 3, pageSize: 100
    })
  });
  day1.page.onShow();
  await settle();
  day1.page.onHide();

  const nextFeed = deferred(), nextSummary = deferred(), nextCustomList = deferred(), nextCustomEntries = deferred();
  const day2 = createHome({
    now: '2026-11-01T07:30:00+08:00',
    initialStorage: day1.storage,
    feed: () => nextFeed.promise,
    summary: () => nextSummary.promise,
    customList: () => nextCustomList.promise,
    customRequest: () => nextCustomEntries.promise
  });
  day2.page.onShow();
  await settle();

  assert.equal(day2.page.data.displayToday, '2026-11-01');
  assert.equal(day2.page.data.homeLoaded, false, 'today feed is still loading');
  assert.equal(day2.page.data.todayLoaded, false, 'previous-day system totals must not display as today');
  assert.equal(day2.page.data.homeLoading, true);
  assert.equal(day2.page.data.todayLoading, true);
  assert.equal(day2.page.data.customRecentLoading, true);
  assert.ok(day2.page.data.homeCards.every(card => !card.loaded && card.valueLabel === '—'));
  assert.deepEqual(plain(day2.page.data.recentGroups.map(group => [group.label, group.date, group.records.map(r => r.key)])), [
    ['今天', '2026-11-01', []],
    ['昨天', '2026-10-31', ['custom-5:11', 'walking:1']],
    ['前天', '2026-10-30', ['custom-5:12', 'walking:2']]
  ]);

  nextFeed.resolve({ records: [record(4, 'walking', '2026-11-01'), record(1, 'walking', '2026-10-31'), record(2, 'walking', '2026-10-30')] });
  nextSummary.resolve({ totals: [{ type: 'walking', totalValue: 15, recordCount: 1 }] });
  nextCustomList.resolve(customDefs);
  nextCustomEntries.resolve({
    records: [
      { id: 14, amount: 3, occurredAt: '2026-11-01 07:00:00', body: '今早读经' },
      { id: 11, amount: 7, occurredAt: '2026-10-31 18:00:00', body: '昨天读经' }
    ],
    total: 2, pageSize: 100
  });
  await settle();

  assert.equal(day2.page.data.homeLoaded, true);
  assert.equal(day2.page.data.todayLoaded, true);
  assert.equal(day2.page.data.homeCards.find(card => card.type === 'walking').value, 15);
  assert.equal(day2.page.data.homeCards.find(card => card.practiceId === 5).value, 3);
  assert.deepEqual(plain(day2.page.data.recentGroups.map(group => [group.date, group.records.map(r => r.key)])), [
    ['2026-11-01', ['walking:4', 'custom-5:14']],
    ['2026-10-31', ['custom-5:11', 'walking:1']],
    ['2026-10-30', ['walking:2']]
  ]);
  day2.page.onHide();
});

test('cross-day cached records stay visible on offline failure and do not cache stale records as today', async () => {
  const day1 = createHome({
    now: '2026-10-31T21:00:00+08:00',
    feed: () => ({ records: [record(1, 'walking', '2026-10-31')] }),
    summary: () => ({ totals: [{ type: 'walking', totalValue: 20, recordCount: 1 }] })
  });
  day1.page.onShow();
  await settle();
  day1.page.onHide();

  const day2 = createHome({
    now: '2026-11-01T07:30:00+08:00',
    initialStorage: day1.storage,
    feed: () => { throw failure('NETWORK_ERROR', '当前无网络连接，请检查网络后重试'); },
    summary: () => ({ totals: [{ type: 'walking', totalValue: 0, recordCount: 0 }] })
  });
  day2.page.onShow();
  await settle();

  assert.equal(day2.page.data.homeLoaded, false);
  assert.equal(day2.page.data.todayLoaded, true);
  assert.match(day2.page.data.homeError, /无网络连接/);
  assert.deepEqual(plain(day2.page.data.recentGroups.map(group => [group.date, group.records.map(r => r.key)])), [
    ['2026-11-01', []],
    ['2026-10-31', ['walking:1']]
  ]);
  // Even though summary succeeded, failed feed must not overwrite cache with today's date.
  const storedFeedKey = Object.keys(day2.storage).find(key => key.startsWith('practice_home_feed_v1:'));
  assert.equal(day2.storage[storedFeedKey].date, '2026-10-31');
  day2.page.onHide();
});
