const test = require('node:test');
const assert = require('node:assert/strict');
const { createPage, deferred, plain } = require('./helpers/practicePage');

const event = dataset => ({ currentTarget: { dataset } });
const settle = () => new Promise(resolve => setImmediate(resolve));
const lastDay = '2026-12-31';
const keys = page => plain(page.data.groups.flatMap(group => group.records.map(row => row.key)));
const metric = (page, type) => page.data.periodCards.find(card => card.type === type);

function history({ archiveJournal = false } = {}) {
  const rows = [
    { id: 1, practiceId: 5, occurredAt: '2027-01-01 01:59:59', amount: 2, body: '跨年' },
    { id: 1, practiceId: 6, occurredAt: '2026-12-31 10:00:00', amount: null, body: '年末回顾' },
    { id: 2, practiceId: 5, occurredAt: '2026-12-01 02:00:00', amount: 5, body: '' },
    { id: 3, practiceId: 5, occurredAt: '2026-12-01 01:59:59', amount: 9, body: '' },
    { id: 4, practiceId: 5, occurredAt: '2026-11-13 13:00:00', amount: 7, body: '' },
    { id: 5, practiceId: 5, occurredAt: '2025-10-20 13:00:00', amount: 31, body: '' }
  ];
  const practices = [
    { id: 5, name: '读经', mode: 'count', unit: '遍', recordCount: 5, totalValue: 54, activeDays: 4 },
    { id: 6, name: '日记', mode: 'journal', unit: null, recordCount: 1, totalValue: 1, activeDays: 1,
      archivedAt: archiveJournal ? '2026-12-31 18:00:00' : null }
  ];
  const totals = [{ type: 'walking', recordCount: 1, totalValue: 12 }];
  return createPage({
    now: '2027-01-01T01:59:59+08:00',
    feed: () => ({ records: [{ id: 1, type: 'walking', occurredAt: lastDay + ' 12:30:00', durationMinutes: 12 }] }),
    summary: () => ({ totals, recordCount: 1, practiceDays: 1, daily: [{ date: lastDay, recordCount: 1, totals }],
      allTime: { totals, recordCount: 1, practiceDays: 1 } }),
    customList: () => practices,
    customRequest({ action, practiceId, query: { month, date, page = 1, pageSize = 20 } }) {
      assert.equal(action, 'entries');
      const monthly = rows.filter(row => row.practiceId === practiceId && row.occurredAt.startsWith(month));
      const byDay = new Map();
      for (const row of monthly) {
        const key = row.occurredAt.slice(0, 10);
        const day = byDay.get(key) || { date: key, recordCount: 0, value: 0 };
        day.recordCount++;
        day.value += row.amount ?? 1;
        byDay.set(key, day);
      }
      const daily = [...byDay.values()].reverse();
      const matches = date ? monthly.filter(row => row.occurredAt.startsWith(date)) : monthly;
      const size = Math.min(1, pageSize); // Force a page boundary between the 02:00 and 01:59 December entries.
      return { practice: practices.find(item => item.id === practiceId), daily,
        monthSummary: { activeDays: daily.length, recordCount: monthly.length, totalValue: daily.reduce((n, d) => n + d.value, 0) },
        records: matches.slice((page - 1) * size, page * size), page, pageSize: size, total: matches.length };
    }
  });
}

test('history mixes custom and system records and counts each 02:00 practice day once across the year boundary', async () => {
  const { page } = history();
  await page.refresh();
  assert.deepEqual(keys(page), ['custom-5:1', 'walking:1', 'custom-6:1', 'custom-5:2']);
  assert.deepEqual(plain(page.data.groups.map(group => group.date)), [lastDay, '2026-12-01']);
  const latest = page.data.records[0];
  assert.deepEqual([latest.typeName, latest.quantity, latest.unit, latest.timeLabel], ['读经', 2, '遍', '次日1:59']);
  page.openDetail(event({ key: 'custom-6:1' }));
  assert.equal(page.data.detail.content, '年末回顾');
  assert.equal(page.data.detail.showReflection, false);
  page.closeDetail();
  assert.equal(page.data.periodRecordCount, 4);
  assert.equal(page.data.periodPracticeDays, 2);
  assert.equal(page.data.calendar.flat().find(day => day.date === lastDay).value, 3);
  for (const [type, value, unit] of [['walking', 12, '分钟'], ['custom-5', 7, '遍'], ['custom-6', 1, '条']]) {
    const card = metric(page, type);
    assert.deepEqual([card.value, card.unit], [value, unit]);
  }
  await page.openDayStats(event({ date: lastDay }));
  assert.equal(page.data.dayStatsRecordCount, 3);
  assert.equal(page.data.dayStatsPracticeCount, 3);
  assert.equal(page.data.dayStatsCards.find(card => card.type === 'custom-5').value, 2);
  page.closeDayStats();
  await page.changeStatsPeriod(event({ period: 'allTime' }));
  assert.equal(page.data.periodRecordCount, 7);
  assert.equal(page.data.cumulativePracticeCount, 3);
  assert.equal(page.data.allTimePracticeDays, 1);
  assert.equal(metric(page, 'custom-5').value, 54);
});

test('hidden and archived custom history stays in all records but leaves the filter choices and day statistics', async () => {
  const { page, customApi } = history({ archiveJournal: true });
  customApi.setPracticeVisible(customApi.getOwner(), 5, false);
  await page.refresh();
  assert.deepEqual(keys(page), ['custom-5:1', 'walking:1', 'custom-6:1', 'custom-5:2']);
  assert.equal(page.data.periodRecordCount, 4);
  assert.equal(page.data.typeOptions.some(item => item.practiceId), false);
  await page.openDayStats(event({ date: lastDay }));
  assert.equal(page.data.dayStatsRecordCount, 1);
  assert.equal(page.data.dayStatsCards.some(item => item.type.startsWith('custom-')), false);
});

test('custom filters use the selected unit for trends, calendar drilldown, yearly bars and cumulative totals', async () => {
  const { page, calls } = history();
  await page.refresh();
  page.openTypePicker();
  page.onTypeChange({ detail: { type: 'custom-5' } });
  await settle();
  assert.equal(page.data.type, 'custom-5');
  assert.deepEqual(keys(page), ['custom-5:1', 'custom-5:2']);
  assert.equal(page.data.periodRecordCount, 2);
  assert.equal(page.data.selectedMonthUnit, '遍');
  assert.equal(page.data.trendMax, 5);
  assert.equal(page.data.calendar.flat().find(day => day.date === lastDay).value, 2);
  page.changeView(event({ view: 'stats' }));
  page.selectCalendarDay(event({ date: lastDay }));
  await settle();
  assert.equal(page.data.view, 'detail');
  assert.deepEqual(keys(page), ['custom-5:1']);
  page.changeView(event({ view: 'stats' }));
  await page.changeStatsPeriod(event({ period: 'year' }));
  assert.equal(page.data.periodRecordCount, 4);
  assert.equal(page.data.periodPracticeDays, 4);
  assert.equal(metric(page, 'custom-5').value, 23);
  assert.deepEqual(plain(page.data.yearMonths.slice(-2).map(item => item.value)), [16, 7]);
  await page.changeStatsPeriod(event({ period: 'allTime' }));
  assert.equal(page.data.periodRecordCount, 5);
  assert.equal(page.data.calendarDayCount, true);
  assert.equal(page.data.periodPracticeDays, 4);
  assert.equal(metric(page, 'custom-5').value, 54);
  assert.ok([...calls.feed, ...calls.summary].every(call => call.type === 'all'));
});

const journal = { id: 8, name: '静心日记', mode: 'journal', unit: null, recordCount: 1, activeDays: 1 };
const entry = { id: 7, practiceId: 8, occurredAt: '2026-10-30 14:12:34', body: '全文'.repeat(2500), amount: null };
const result = records => ({ records, pageSize: 100, total: records.length });

test('cumulative statistics use the custom list totals and defer the month read until detail opens', async () => {
  let reads = 0;
  const { page } = createPage({ loadOptions: { view: 'stats' },
    customList: () => [{ ...journal, recordCount: 75, activeDays: 52 }],
    customRequest: () => { reads++; return result([entry]); }
  });
  await page.changeStatsPeriod(event({ period: 'allTime' }));
  assert.equal(page.data.periodRecordCount, 75);
  assert.equal(metric(page, 'custom-8').value, 75);
  assert.equal(reads, 0);
  await page.changeView(event({ view: 'detail' }));
  assert.deepEqual(keys(page), ['custom-8:7']);
  assert.equal(reads, 1);
});

test('history shares one complete month read, keeps full journals off the list and respects both pagination boundaries', async () => {
  const rows = Array.from({ length: 45 }, (_, i) => ({ ...entry, id: 100 - i }));
  rows.push({ ...entry, occurredAt: '2026-10-29 17:00:00' });
  let reads = 0;
  const walking = (id, date) => ({ id, type: 'walking', occurredAt: date + ' 12:30:00', durationMinutes: 8 });
  const { page, calls } = createPage({
    feed: ({ cursor }) => cursor ? { records: [walking(1, '2026-10-30'), walking(2, '2026-10-29')] }
      : { records: [walking(1, '2026-10-30')], nextCursor: 'server-2' },
    customList: () => [{ ...journal, recordCount: rows.length }],
    customRequest: () => { reads++; return result(rows); }
  });
  await page.refresh();
  assert.equal(metric(page, 'custom-8').value, rows.length);
  assert.ok(keys(page).length < rows.length);
  assert.ok(!JSON.stringify(page.data).includes(entry.body));
  await page.loadMore();
  assert.equal(calls.feed.length, 1);
  assert.equal(keys(page).at(-1), 'walking:1');
  await page.loadMore();
  assert.deepEqual(calls.feed.map(call => call.cursor), [undefined, 'server-2']);
  assert.deepEqual(keys(page).slice(-3), ['walking:1', 'custom-8:7', 'walking:2']);
  assert.equal(keys(page).length, rows.length + 2);
  assert.equal(reads, 1);
  assert.equal(page.data.nextCursor, '');
  page.openDetail(event({ key: 'custom-8:7' }));
  assert.equal(page.data.detail.content, entry.body);
});

test('long pressing a hidden journal in all history edits the original text and deletes only the confirmed entry', async () => {
  let saved = entry;
  const { page, customApi, calls } = createPage({
    customList: () => [{ ...journal, recordCount: saved ? 1 : 0 }],
    customRequest: ({ action, practiceId, entryId, payload }) => {
      if (action === 'entries') return result(saved ? [saved] : []);
      assert.deepEqual([practiceId, entryId], [8, 7]);
      if (action === 'updateEntry') return (saved = { ...saved, ...payload });
      assert.equal(action, 'deleteEntry');
      saved = null;
      return true;
    }
  });
  const owner = customApi.getOwner();
  customApi.setPracticeVisible(owner, 8, false);
  await page.refresh();
  const press = () => page.showRecordActions({ ...event({ key: 'custom-8:7' }), type: 'longpress' });
  press();
  calls.actionSheet.success({ tapIndex: 0 });
  assert.equal(page.data.recordContext.entry.body, entry.body);
  assert.equal(page.data.recordContext.entry.occurredAt, entry.occurredAt);
  const update = { action: 'updateEntry', practiceId: 8, entryId: 7, payload: { body: '已修改' } };
  await customApi.save(owner, update);
  await page.onRecordSaved({ detail: update });
  assert.equal(page.data.recordContext, null);
  assert.equal(page.data.records[0].preview, '已修改');
  press();
  calls.actionSheet.success({ tapIndex: 1 });
  assert.equal(saved.body, '已修改');
  await calls.modal[0].success({ confirm: true });
  assert.equal(saved, null);
  assert.equal(keys(page).length, 0);
  assert.equal(page.data.periodRecordCount, 0);
  assert.equal(calls.enqueue.length, 0);
});

test('a failed custom request keeps successful system data with a warning and supports retry', async () => {
  let offline = true;
  const { page } = createPage({
    customList: () => [journal],
    customRequest: () => {
      if (offline) throw new Error('网络断开');
      return result([entry]);
    },
    feed: () => ({ records: [{ type: 'walking', id: 7, occurredAt: '2026-10-30 14:30:00', durationMinutes: 10 }] }),
    summary: () => ({ recordCount: 1, totals: [{ type: 'walking', recordCount: 1, totalValue: 10 }] })
  });
  await page.refresh();
  assert.deepEqual(keys(page), ['walking:7']);
  assert.ok(page.data.customFeedError && page.data.customSummaryError);
  assert.equal(page.data.periodRecordCount, 1);
  await page.openDayStats(event({ date: '2026-10-30' }));
  assert.ok(page.data.dayCustomError);
  assert.equal(page.data.dayStatsRecordCount, 1);
  offline = false;
  await page.retryDayStats();
  assert.equal(page.data.dayCustomError, '');
  assert.equal(page.data.dayStatsRecordCount, 2);
  await page.refresh();
  assert.equal(page.data.customFeedError, '');
  assert.equal(page.data.customSummaryError, '');
  assert.deepEqual(keys(page), ['walking:7', 'custom-8:7']);
});

test('changing the student binding clears private options, selection and late journals', async () => {
  const pending = deferred();
  let slow = false;
  const { page, changeOwner, customApi } = createPage({
    customList: owner => owner.bindingVersion === 'v1' ? [journal] : [],
    customRequest: () => slow ? pending.promise : result([entry])
  });
  page.onShow();
  await settle();
  page.openTypePicker();
  page.onTypeChange({ detail: { type: 'custom-8' } });
  await settle();
  assert.equal(page.data.type, 'custom-8');
  slow = true;
  const oldRead = page.refresh();
  await settle();
  page.openTypePicker();
  changeOwner({ ...customApi.getOwner(), bindingVersion: 'v2' });
  await page.onBindingChange({ detail: { retry: false } });
  pending.resolve(result([entry]));
  await oldRead;
  assert.equal(page.data.showTypePicker, false);
  assert.equal(page.data.type, 'all');
  assert.equal(page.data.typeOptions.some(item => item.practiceId), false);
  assert.deepEqual(keys(page), []);
  assert.equal(metric(page, 'custom-8'), undefined);
  page.onHide();
});

test('the records tab supplies only complete calendar months and never just a three-day preview', async () => {
  const rows = [entry, { ...entry, id: 6, body: '月初', occurredAt: '2026-10-01 02:00:00' }];
  for (const partial of [false, true]) {
    let reads = 0;
    const { customApi, page, calls, storage } = createPage({
      customList: () => [{ ...journal, recordCount: 2 }],
      customRequest: ({ query }) => {
        reads++;
        if (query.pageSize === 100 && partial) return { records: [rows[query.page - 1]], pageSize: 1, total: 2 };
        return result(rows);
      }
    });
    const owner = customApi.getOwner();
    await customApi.list(owner, 'active');
    const recent = await customApi.recentEntries(owner, 8, '2026-10-29', '2026-10-31', '2026-10-31');
    assert.equal(recent.length, 1);
    const before = reads;
    await page.refresh();
    assert.deepEqual(keys(page), ['custom-8:7', 'custom-8:6']);
    assert.equal(reads - before, partial ? 1 : 0);
    assert.equal(calls.customList.length, 1);
    assert.ok(!JSON.stringify(storage).includes('月初'));
    await page.selectDay('2026-10-01');
    assert.deepEqual(keys(page), ['custom-8:6']);
    await page.clearDate();
    await page.openDayStats(event({ date: '2026-10-01' }));
    assert.equal(page.data.dayStatsRecordCount, 1);
    assert.equal(reads - before, partial ? 1 : 0);
    assert.equal(calls.customList.length, 1);
  }
});

test('explicit refresh, expiration and confirmed writes invalidate same-count history text', async () => {
  let body = '初稿';
  const { page, advance, calls, customApi } = createPage({
    customList: () => [journal],
    customRequest: ({ action }) => action === 'entries' ? result([{ ...entry, body }]) : { ...entry, body }
  });
  await page.refresh();
  body = '网页编辑';
  await page.onPullDownRefresh();
  assert.equal(page.data.records[0].preview, body);
  body = '另一设备编辑';
  advance(31000);
  await page.selectDay('2026-10-30');
  assert.equal(page.data.records[0].preview, body);
  body = '本机更正';
  await customApi.save(customApi.getOwner(), { action: 'updateEntry', practiceId: 8, entryId: entry.id, payload: { body } });
  await page.clearDate();
  assert.equal(page.data.records[0].preview, body);
  assert.equal(calls.customList.length, 4);
});

test('long journals render the first page while later records and the complete calendar are still loading', async () => {
  const last = deferred();
  const rows = Array.from({ length: 40 }, (_, index) => ({ ...entry, id: index + 10 }));
  const { page } = createPage({
    customList: () => [{ ...journal, recordCount: 41 }],
    customRequest: ({ query }) => query.page === 1 ? { records: rows, total: 41, pageSize: 40 } : last.promise
  });
  const read = page.refresh();
  await settle();
  assert.equal(page.data.loading, false);
  assert.equal(page.data.records.length, 40);
  assert.equal(page.data.summaryLoading, true);
  assert.equal(page.data.loadingMore, true);
  assert.ok(!JSON.stringify(page.data).includes(entry.body));
  page.openDetail(event({ key: 'custom-8:10' }));
  assert.equal(page.data.detail.content, entry.body);
  page.closeDetail();
  last.resolve({ records: [{ ...entry, occurredAt: '2026-10-01 12:00:00' }], total: 41, pageSize: 40 });
  await read;
  assert.equal(page.data.periodRecordCount, 41);
  assert.equal(page.data.periodPracticeDays, 2);
  assert.equal(page.data.loadingMore, false);
  await page.loadMore();
  assert.equal(keys(page).at(-1), 'custom-8:7');
});

test('a failed later page cannot become a cached complete month', async () => {
  const last = deferred();
  let complete = false;
  const { page } = createPage({
    customList: () => [{ ...journal, recordCount: 2 }],
    customRequest: ({ query }) => {
      if (complete) return result([entry, { ...entry, id: 1 }]);
      return query.page === 1 ? { records: [entry], total: 2, pageSize: 1 } : last.promise;
    }
  });
  const read = page.refresh();
  await settle();
  assert.ok(page.data.loadingMore);
  last.reject(new Error('断线'));
  await read;
  assert.deepEqual(keys(page), []);
  assert.ok(page.data.customSummaryError);
  assert.ok(page.data.customFeedError);
  complete = true;
  await page.selectDay('2026-10-30');
  assert.deepEqual(keys(page), ['custom-8:7', 'custom-8:1']);
  assert.equal(page.data.periodRecordCount, 2);
});

test('a delayed second page does not replace a newer filter or fill its cache with incomplete results', async () => {
  const last = deferred();
  const rows = [entry, { ...entry, id: 2, occurredAt: '2026-10-01 10:00:00' }];
  const { page } = createPage({
    customList: () => [{ ...journal, recordCount: 2 }],
    feed: () => ({ records: [{ id: 3, type: 'walking', occurredAt: '2026-10-02 10:00:00', durationMinutes: 30 }] }),
    customRequest: ({ query }) => query.page === 1 ? { records: [entry], total: 2, pageSize: 1 } : last.promise
  });
  const old = page.refresh();
  await settle();
  assert.deepEqual(keys(page), ['custom-8:7'], 'older system rows wait for the custom cursor');
  page.openTypePicker();
  await page.onTypeChange({ detail: { type: 'walking' } });
  last.resolve({ records: rows.slice(1), total: 2, pageSize: 1 });
  await old;
  assert.deepEqual(keys(page), ['walking:3']);
  page.openTypePicker();
  await page.onTypeChange({ detail: { type: 'all' } });
  assert.deepEqual(keys(page), ['custom-8:7', 'walking:3', 'custom-8:2']);
});

test('a fully covered current year skips every older month when using the original monthly API', async () => {
  let reads = 0;
  const { page, calls } = createPage({
    customList: () => [journal],
    customRequest: () => { reads++; return result([entry]); }
  });
  await page.refresh();
  await page.changeStatsPeriod(event({ period: 'year' }));
  assert.equal(page.data.periodRecordCount, 1);
  assert.equal(reads, 1);
  assert.equal(calls.customList.length, 1);
});

test('leaving a slow annual report keeps delayed results out of the new detail view', async () => {
  const delayed = deferred();
  const { page } = createPage({
    now: '2026-12-15T12:00:00+08:00',
    customList: (_, status) => {
      if (status === 'all') return [{ ...journal, historyVersion: 1 }];
      if (status === 'history:2026') return delayed.promise;
      return { records: [], nextPage: null, daily: [] };
    }
  });
  const year = page.changeStatsPeriod(event({ period: 'year' }));
  await settle();
  await page.changeView(event({ view: 'detail' }));
  assert.equal(page.data.loaded, true);
  assert.equal(page.data.summaryLoading, false);
  delayed.resolve({ daily: [{ practiceId: 8, date: '2026-10-31', recordCount: 1, value: 1 }] });
  await year;
  assert.equal(page.data.summary, null);
  await page.changeView(event({ view: 'stats' }));
  assert.equal(page.data.periodLabel, '2026年');
  assert.equal(page.data.periodRecordCount, 1);
  assert.equal(page.data.customSummaryError, '');
});
