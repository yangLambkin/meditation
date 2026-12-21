const test = require('node:test');
const assert = require('node:assert/strict');
const { createPage, failure, plain } = require('./helpers/practicePage');

const event = dataset => ({ currentTarget: { dataset } });
const practiceDate = row => new Date(Date.parse(row.occurredAt.replace(' ', 'T') + 'Z') - 2 * 3600000).toISOString().slice(0, 10);
const byTime = (a, b) => b.occurredAt.localeCompare(a.occurredAt) || b.id - a.id;
const statuses = calls => calls.customList.map(call => call.status);

// Simulate the data service's business-day aggregates independently of the
// mini-program. Only a detail page contains text, even for very long journals.
function history(practices, rows, options = {}) {
  const definitions = practices.map(item => {
    const entries = rows.filter(row => row.practiceId === item.id);
    return { ...item, historyVersion: 1, recordCount: entries.length,
      totalValue: entries.reduce((sum, row) => sum + (row.amount ?? 1), 0),
      activeDays: new Set(entries.map(row => row.occurredAt.slice(0, 10))).size };
  });
  return createPage({
    now: '2026-12-15T12:00:00+08:00', ...options,
    customList(owner, status) {
      if (status === 'all') return definitions;
      assert.match(status, /^history:\d{4}(?:-\d{2}-\d{2}|-\d{2}(?:-\d{2})?:(?:all|\d+):[1-9]\d*)?$/);
      const [, range, filter, pageText] = status.split(':');
      const month = range.slice(0, 7);
      const monthly = rows.filter(row => (!filter || filter === 'all' || row.practiceId === Number(filter)) &&
        practiceDate(row).startsWith(month));
      const groups = new Map();
      for (const row of monthly) {
        const date = practiceDate(row);
        const key = row.practiceId + ':' + date;
        const day = groups.get(key) || { practiceId: row.practiceId, date, recordCount: 0, value: 0 };
        day.recordCount++;
        day.value += row.amount ?? 1;
        groups.set(key, day);
      }
      const daily = [...groups.values()];
      if (range.length === 4) return { daily };
      if (!filter) return { daily: daily.filter(day => day.date === range) };
      const matches = monthly.filter(row => practiceDate(row).startsWith(range)).sort(byTime);
      const page = Number(pageText);
      return { records: matches.slice((page - 1) * 40, page * 40), nextPage: page * 40 < matches.length ? page + 1 : null,
        ...(page === 1 ? { daily } : {}) };
    }
  });
}

test('one annual summary covers six practices, deduplicates system days and supports custom filters', async () => {
  const practices = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, name: '读经' + (i + 1), mode: 'count', unit: '遍' }));
  const rows = practices.map(({ id }) => ({ id, practiceId: id, occurredAt: '2026-12-31 09:00:00', amount: id, body: '' }));
  rows.push(
    { id: 7, practiceId: 5, occurredAt: '2027-01-01 01:59:59', amount: 4, body: '仍属去年' },
    { id: 8, practiceId: 5, occurredAt: '2026-01-01 02:00:00', amount: 3, body: '' },
    { id: 9, practiceId: 5, occurredAt: '2026-01-01 01:59:59', amount: 999, body: '不计入本年' }
  );
  const { page, calls } = history(practices, rows, {
    now: '2027-01-01T01:59:59+08:00',
    summary: () => ({ totals: [{ type: 'walking', recordCount: 2, totalValue: 30 }], recordCount: 2, practiceDays: 2,
      daily: [{ date: '2026-12-31', recordCount: 1 }, { date: '2026-03-01', recordCount: 1 }] })
  });
  await page.changeStatsPeriod(event({ period: 'year' }));
  assert.equal(page.data.periodLabel, '2026年');
  assert.equal(page.data.customSummaryError, '');
  assert.deepEqual(statuses(calls), ['all', 'history:2026']);
  assert.equal(page.data.periodRecordCount, 10);
  assert.equal(page.data.periodPracticeDays, 3);
  assert.equal(page.data.yearMonths[11].value, 8);
  page.openTypePicker();
  await page.onTypeChange({ detail: { type: 'custom-5' } });
  assert.equal(page.data.periodRecordCount, 3);
  assert.equal(page.data.periodPracticeDays, 2);
  assert.equal(page.data.periodCards[0].value, 12);
  assert.equal(page.data.yearMonths[0].value, 3);
  assert.equal(page.data.yearMonths[11].value, 9);
  assert.deepEqual(statuses(calls), ['all', 'history:2026']);
  await page.changeView(event({ view: 'detail' }));
  assert.equal(page.data.records[0].displayDate, '2026-12-31');
  assert.equal(page.data.records[0].timeLabel, '次日1:59');
  assert.equal(statuses(calls).at(-1), 'history:2026-12:5:1');
  const count = calls.summary.length;
  await page.onMonthChange({ detail: { value: '2025-12' } });
  assert.equal(calls.summary.length, count);
  assert.equal(statuses(calls).includes('history:2025'), false);
});

const journal = { id: 8, name: '日记', mode: 'journal', unit: null };
const journalRows = Array.from({ length: 85 }, (_, i) => ({
  id: i + 1, practiceId: 8, amount: null, body: '日记正文'.repeat(30) + i,
  occurredAt: i === 0 ? '2026-12-13 06:00:00' :
    '2026-12-14 ' + (12 + Math.floor(i / 60)) + ':' + String(i % 60).padStart(2, '0') + ':15'
}));

test('the first custom page has the full month summary and subsequent pages merge with the system cursor in order', async () => {
  const system = ['13:20:30', '13:10:30', '12:10:30', '12:01:30'].map((time, i) =>
    ({ id: i + 1, type: 'walking', occurredAt: '2026-12-14 ' + time, durationMinutes: 8 }));
  const { page, calls } = history([journal], journalRows, {
    summary: () => ({ totals: [{ type: 'walking', recordCount: 4, totalValue: 32 }], recordCount: 4, practiceDays: 1,
      daily: [{ date: '2026-12-14', recordCount: 4 }] }),
    feed: ({ cursor }) => cursor ? { records: system.slice(2) } : { records: system.slice(0, 2), nextCursor: 'system-page-2' }
  });
  const expected = [...system, ...journalRows].sort(byTime).map(row => (row.type || 'custom-8') + ':' + row.id);
  await page.refresh();
  assert.equal(page.data.customFeedError, '');
  assert.deepEqual(statuses(calls), ['all', 'history:2026-12:all:1']);
  assert.equal(page.data.periodCards.find(card => card.type === 'custom-8').value, 85);
  assert.equal(page.data.calendar.flat().find(day => day.date === '2026-12-14').value, 88);
  assert.ok(page.data.records.length > 0 && page.data.records.length <= 40);
  for (let i = 0; page.data.nextCursor && i < 8; i++) {
    const keys = plain(page.data.records.map(row => row.key));
    assert.deepEqual(keys, expected.slice(0, keys.length));
    await page.loadMore();
  }
  assert.deepEqual(plain(page.data.records.map(row => row.key)), expected);
  assert.equal(page.data.nextCursor, '');
  assert.deepEqual(statuses(calls), ['all', 'history:2026-12:all:1', 'history:2026-12:all:2', 'history:2026-12:all:3']);
  assert.deepEqual(calls.feed.map(call => call.cursor), [undefined, 'system-page-2']);
  assert.ok(!JSON.stringify(page.data).includes(journalRows[0].body));
  page.openDetail(event({ key: 'custom-8:1' }));
  assert.equal(page.data.detail.content, journalRows[0].body);
});

test('filtering by day retrieves older entries without draining unrelated pages and keeps month totals', async () => {
  const { page, calls } = history([journal], journalRows);
  await page.refresh();
  await page.selectDay('2026-12-13');
  assert.deepEqual(statuses(calls), ['all', 'history:2026-12:all:1', 'history:2026-12-13:all:1']);
  assert.deepEqual(plain(page.data.records.map(row => row.key)), ['custom-8:1']);
  assert.equal(page.data.periodRecordCount, 85);
  assert.equal(page.data.periodPracticeDays, 2);
});

test('equal timestamps preserve server order across practices, pages and system entries', async () => {
  const occurredAt = '2026-12-14 12:00:00';
  const rows = Array.from({ length: 48 }, (_, index) => ({
    id: 48 - index, practiceId: index % 2 ? 8 : 9, amount: null, body: '随记', occurredAt
  }));
  const { page } = history([journal, { ...journal, id: 9, name: '随记' }], rows, {
    feed: () => ({ records: [{ id: 1, type: 'walking', occurredAt, durationMinutes: 30 }] })
  });
  await page.refresh();
  const expected = rows.map(row => 'custom-' + row.practiceId + ':' + row.id);
  assert.deepEqual(plain(page.data.records.map(row => row.key)), expected.slice(0, 40));
  await page.loadMore();
  assert.deepEqual(plain(page.data.records.map(row => row.key)), [...expected, 'walking:1']);
  assert.equal(page.data.nextCursor, '');
});

test('revoked access during pagination clears the earlier page and its private detail', async () => {
  const { page, customApi } = createPage({
    now: '2026-12-15T12:00:00+08:00',
    customList(_, status) {
      if (status === 'all') return [{ ...journal, historyVersion: 1, recordCount: 85 }];
      if (status.endsWith(':2')) throw failure('BINDING_INVALID', '学号绑定已变化');
      return { records: journalRows.slice(-40).reverse(), nextPage: 2,
        daily: [{ practiceId: 8, date: '2026-12-14', recordCount: 84, value: 84 }] };
    }
  });
  await page.refresh();
  const first = event({ key: 'custom-8:85' });
  page.openDetail(first);
  assert.ok(page.data.detail.content);
  await page.loadMore();
  assert.ok(page.data.feedFailure.requiresBinding);
  assert.equal(page.data.records.length, 0);
  assert.equal(page.data.groups.length, 0);
  assert.equal(page.data.nextCursor, '');
  assert.equal(page.data.summary, null);
  assert.equal(page.data.typeOptions.some(option => option.practiceId), false);
  assert.equal(customApi.getHistorySnapshot(customApi.getOwner()), null);
  page.openDetail(first);
  assert.equal(page.data.detail, null);
});

test('day statistics reuse the calendar or request one aggregate including other visible practices', async () => {
  const practices = [journal, { ...journal, id: 9, name: '随记' }, { ...journal, id: 10, archivedAt: '2026-12-14 19:00:00' }];
  const rows = [...journalRows, ...[9, 10].map(practiceId => ({ ...journalRows.at(-1), id: 100 + practiceId, practiceId }))];
  const { page, calls } = history(practices, rows);
  const day = event({ date: '2026-12-14' });
  await page.refresh();
  await page.openDayStats(day);
  assert.equal(page.data.dayStatsRecordCount, 85);
  assert.deepEqual(statuses(calls), ['all', 'history:2026-12:all:1']);
  page.closeDayStats();
  page.openTypePicker();
  await page.onTypeChange({ detail: { type: 'custom-8' } });
  await page.openDayStats(day);
  assert.equal(page.data.dayStatsRecordCount, 85);
  assert.equal(page.data.dayStatsPracticeCount, 2);
  assert.deepEqual(statuses(calls).slice(2), ['history:2026-12:8:1', 'history:2026-12-14']);
});
