const test = require('node:test');
const assert = require('node:assert/strict');
const { createPage, deferred, failure, persistedQueue, plain } = require('./helpers/practicePage');

const settle = () => new Promise(resolve => setImmediate(resolve));
const previous = { id: 1, type: 'walking', recordDate: '2026-10-31', occurredAt: '2026-10-31 09:00:00', durationMinutes: 12 };
const totals = totalValue => ({ totals: [{ type: 'walking', totalValue }] });

function snapshot(page) {
  const { homeCards, recentRecords, recentGroups } = page.data;
  const card = homeCards.find(item => item.type === 'walking');
  return plain({
    value: card.value, label: card.valueLabel,
    rows: recentRecords.map(item => item.quantity),
    grouped: recentGroups.flatMap(group => group.records.map(item => item.quantity))
  });
}

function expected(value, rows) {
  return { value, label: String(value), rows, grouped: [...rows] };
}

async function startSave(t, yesterday = false) {
  const write = deferred();
  const reads = { feed: { records: [previous] }, summary: totals(12) };
  const { page, queue, storage } = createPage({
    screen: 'home', now: '2026-10-31T12:30:37+08:00',
    feed: () => reads.feed, summary: () => reads.summary,
    queueFactory: persistedQueue({ create: () => write.promise })
  });
  page.onShow();
  t.after(() => page.onHide());
  await settle();
  const before = expected(12, [12]);
  assert.deepEqual(snapshot(page), before);
  page.openPracticeCard({ currentTarget: { dataset: { type: 'walking' } } });
  page.onFormValue({ detail: { value: '5' } });
  if (yesterday) page.onFormDate({ detail: { value: '2026-10-30' } });

  // Inspect each rendered state, including the queue subscription's updates.
  const frames = [];
  const setData = page.setData;
  page.setData = function (patch) {
    setData.call(this, patch);
    frames.push(snapshot(this));
  };
  const saving = page.saveForm();
  await settle();
  const [task] = queue.getPending();
  assert.equal(task.attempts, 1);
  const during = yesterday ? expected(12, [12, 5]) : expected(17, [5, 12]);
  assert.deepEqual(snapshot(page), during);
  assert.equal(page.data.showForm, false);
  assert.equal(page.data.recentRecords.find(row => row.quantity === 5).saving, true);
  for (const frame of frames) assert.deepEqual(frame, frame.rows.length === 1 ? before : during);
  frames.length = 0;
  const saved = { id: 2, type: task.type, ...task.payload };
  return { page, queue, storage, write, reads, frames, before, during, saving, saved };
}

for (const first of ['summary', 'feed']) {
  test(`a queued system record and today's card update together and stay counted once when ${first} returns first`, async t => {
    const { page, queue, storage, write, reads, frames, during, saving, saved } = await startSave(t);
    const feed = deferred(), summary = deferred();
    reads.feed = feed.promise;
    reads.summary = summary.promise;
    write.resolve({ id: saved.id });
    await settle();
    assert.equal(queue.getPending().length, 0);
    assert.equal(page.data.recentRecords[0].key, 'walking:2');
    assert.ok(!page.data.recentRecords[0].saving);
    const reopened = createPage({ screen: 'home', initialStorage: storage });
    assert.deepEqual(snapshot(reopened.page), during);

    const refreshing = page.refresh();
    const respond = {
      feed: () => feed.resolve({ records: [saved, previous] }),
      summary: () => summary.resolve(totals(17))
    };
    respond[first]();
    await settle();
    respond[first === 'feed' ? 'summary' : 'feed']();
    await Promise.all([saving, refreshing]);
    await settle();
    for (const frame of frames) assert.deepEqual(frame, during);
    assert.deepEqual(plain(page.data.recentRecords.map(row => row.key)), ['walking:2', 'walking:1']);
  });
}

for (const timedOut of [false, true]) {
  test(`the system card and row roll back together after ${timedOut ? 'a timeout' : 'a validation rejection'}`, async t => {
    const { page, queue, write, frames, before, during, saving } = await startSave(t);
    const error = timedOut
      ? Object.assign(failure('REQUEST_TIMEOUT', '请求超时'), { retryable: true, retryAfterMs: 60000 })
      : Object.assign(failure('INVALID_INPUT', '记录无效'), { status: 400 });
    write.reject(error);
    await saving;
    await settle();
    for (const frame of frames) assert.deepEqual(frame, frame.rows.length === 1 ? before : during);
    assert.deepEqual(snapshot(page), before);
    assert.equal(page.data.showForm, true);
    assert.equal(page.data.formValue, '5');
    assert.equal(page.data.formPending, timedOut);
    assert.equal(queue.getPending().length, timedOut ? 1 : 0);
  });
}

test('a system backfill appears under yesterday without increasing today’s card', async t => {
  const { page, write, reads, frames, during, saving, saved } = await startSave(t, true);
  const yesterday = () => page.data.recentGroups.find(group => group.date === '2026-10-30');
  assert.equal(yesterday().records[0].quantity, 5);
  reads.feed = { records: [previous, saved] };
  write.resolve({ id: saved.id });
  await saving;
  await settle();
  for (const frame of frames) assert.deepEqual(frame, during);
  assert.equal(yesterday().records[0].key, 'walking:2');
});

for (const hidden of [false, true]) {
  test(`sitting confirmations while the tab is ${hidden ? 'hidden' : 'visible'} publish feed and totals together`, async t => {
    const feed = deferred(), summary = deferred();
    let refreshed = false;
    const { page, queue } = createPage({
      screen: 'home',
      feed: () => refreshed ? feed.promise : { records: [] },
      summary: () => refreshed ? summary.promise : { totals: [] },
      queueFactory: persistedQueue({ mirror: async () => ({ id: 'mirrored' }) })
    });
    page.onShow();
    t.after(() => page.onHide());
    await settle();
    if (hidden) page.onHide();
    const frames = [];
    const setData = page.setData;
    page.setData = function (patch) {
      setData.call(this, patch);
      frames.push([this.data.homeCards.find(item => item.type === 'sitting').value, this.data.recentRecords.length]);
    };
    refreshed = true;
    const task = queue.enqueueSourceIntent({ operation: 'upsert', identity: { recordId: 'source-1' } });
    queue.confirmSource(task.id, 'source-1', { sourceVersion: 1 });
    await queue.flush();
    if (hidden) page.onShow();
    const records = [{ ...previous, type: 'sitting', sourceRecordId: 'source-1' }];
    const resolveFeed = () => feed.resolve({ records });
    const resolveSummary = () => summary.resolve({ totals: [{ type: 'sitting', totalValue: 12 }] });
    (hidden ? resolveFeed : resolveSummary)();
    await settle();
    assert.deepEqual(frames.at(-1), [0, 0]);
    (hidden ? resolveSummary : resolveFeed)();
    await settle();
    assert.deepEqual(frames.at(-1), [12, 1]);
    for (const frame of frames) assert.deepEqual(frame, frame[1] ? [12, 1] : [0, 0]);
  });
}

test('a reopened tab restores the confirmed summary alongside the feed before any request', async () => {
  const h = createPage({ screen: 'home', feed: () => ({ records: [previous] }), summary: () => totals(12) });
  await h.page.refresh();
  const { page } = createPage({ screen: 'home', initialStorage: h.storage });
  assert.deepEqual(snapshot(page), expected(12, [12]));
});

test('saving a system count before the first summary shows its increment until the full total arrives', async () => {
  const write = deferred(), summary = deferred();
  let records = [];
  const { page, queue } = createPage({ screen: 'home',
    summary: () => summary.promise, feed: () => ({ records }),
    queueFactory: persistedQueue({ create: () => write.promise })
  });
  const first = page.refresh();
  await settle();
  page.openPracticeCard({ currentTarget: { dataset: { type: 'instant' } } });
  page.onFormValue({ detail: { value: '8' } });
  const card = () => page.data.homeCards.find(item => item.type === 'instant');
  const saving = page.saveForm();
  await settle();
  assert.equal(card().valueLabel, '+8');
  records = [{ id: 9, type: 'instant', ...queue.getPending()[0].payload }];
  write.resolve({ id: 9 });
  await settle();
  assert.equal(card().valueLabel, '+8');
  assert.equal(page.data.recentRecords[0].key, 'instant:9');
  summary.resolve({ totals: [{ type: 'instant', totalValue: 32 }] });
  await Promise.all([first, saving]);
  assert.equal(card().valueLabel, '32');
  assert.equal(page.data.recentRecords.length, 1);
});
