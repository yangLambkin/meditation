const test = require('node:test');
const assert = require('node:assert/strict');
const { createPage, persistedQueue } = require('./helpers/practicePage');

const input = (page, value) => page.onFormValue({ detail: { value } });

test('kindness defaults to one and saves the actual number of deeds', async () => {
  const h = createPage();
  h.page.openForm('kindness');
  assert.equal(h.page.data.formValue, '1');
  input(h.page, '12');
  h.page.onFormContent({ detail: { value: '帮助邻里，整理公共空间' } });
  await h.page.saveForm();
  assert.equal(h.calls.enqueue[0].payload.quantity, 12);
  assert.equal(h.calls.enqueue[0].payload.content, '帮助邻里，整理公共空间');
});

test('all quantity limits show an immediate, precise failure and retain editable drafts', async () => {
  for (const [type, maximum, unit] of [['walking', 1440, '分钟'], ['learning', 1440, '分钟'], ['clapping', 1440, '分钟'], ['instant', 1000000, '次'], ['kindness', 100000, '件']]) {
    const h = createPage();
    h.page.openForm(type);
    h.page.onFormContent({ detail: { value: '帮助他人' } });
    h.page.onFormReflection({ detail: { value: '保留感悟' } });
    for (const value of ['0', '-1', '1.5', String(maximum + 1)]) {
      input(h.page, value);
      await h.page.saveForm();
      assert.match(h.page.data.formError, new RegExp(`1 至 ${maximum} ${unit}.*最多 ${maximum}`));
      assert.equal(h.page.data.showForm, true);
      assert.equal(h.page.data.formPending, false);
      assert.equal(h.page.data.formBusy, false);
      assert.equal(h.page.data.formValue, value);
      assert.equal(h.page.data.formReflection, '保留感悟');
      assert.equal(h.calls.toast.at(-1).icon, 'none');
    }
    assert.equal(h.calls.enqueue.length, 0);
    input(h.page, String(maximum));
    await h.page.saveForm();
    assert.equal(h.calls.enqueue.length, 1);
    assert.equal(h.page.data.showForm, false);
  }
});

test('a first definite server validation rejection returns the draft for correction and uses a fresh request', async () => {
  const sent = [];
  const h = createPage({ queueFactory: persistedQueue({
    create: async (type, payload, requestId) => {
      sent.push({ type, payload, requestId });
      if (sent.length === 1) throw Object.assign(new Error('善事件数须为 1 至 100000 的整数'), { code: 'HTTP_400', status: 400 });
      return { id: 'deed-1' };
    }
  }) });
  h.page.openForm('kindness');
  h.page.onFormContent({ detail: { value: '帮助邻里' } });
  input(h.page, '8');
  await h.page.saveForm();
  assert.equal(h.queue.getPending().length, 0);
  assert.equal(h.page.data.showForm, true);
  assert.equal(h.page.data.formPending, false);
  assert.equal(h.page.data.formBusy, false);
  assert.equal(h.page.data.formValue, '8');
  assert.match(h.page.data.formError, /善事件数/);
  input(h.page, '3');
  await h.page.saveForm();
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].requestId, sent[1].requestId);
  assert.equal(sent[1].payload.quantity, 3);
  assert.equal(h.page.data.showForm, false);
});

test('a validation response after an unknown outcome retains the frozen request', async () => {
  const sent = [];
  const h = createPage({ queueFactory: persistedQueue({
    create: async (type, payload, requestId) => {
      sent.push({ payload, requestId });
      if (sent.length === 1) throw Object.assign(new Error('连接中断，结果未知'), { code: 'NETWORK_ERROR', retryable: true });
      throw Object.assign(new Error('请核对数量'), { code: 'HTTP_400', status: 400 });
    }
  }) });
  h.page.openForm('kindness');
  h.page.onFormContent({ detail: { value: '帮助邻里' } });
  input(h.page, '8');
  await h.page.saveForm();
  assert.equal(h.queue.getPending().length, 1);
  assert.equal(h.page.data.formPending, true);
  assert.equal(h.page.data.formBusy, false);
  assert.equal(h.queue.releaseRejected(h.queue.getPending()[0].id), false);
  input(h.page, '3');
  assert.equal(h.page.data.formValue, '8');
  assert.equal(sent[0].requestId, sent[1].requestId);
});

test('observation validates the text, saves a content-only snapshot and edits the original record', async () => {
  const writes = [];
  const record = { type: 'observation', id: 19, recordDate: '2026-10-01', occurredAt: '2026-10-01 09:20:41', content: '看到原来的自己' };
  const capture = method => async (...args) => { writes.push({ method, args: JSON.parse(JSON.stringify(args)) }); return { id: 19, deleted: method === 'delete' }; };
  const h = createPage({
    feed: () => ({ records: [record] }),
    queueFactory: persistedQueue({ create: capture('create'), update: capture('update'), remove: capture('delete') })
  });
  h.page.openForm('observation');
  for (const content of ['  ', '字'.repeat(5001)]) {
    h.page.onFormContent({ detail: { value: content } });
    await h.page.saveForm();
    assert.match(h.page.data.formError, /5000/);
    assert.equal(h.page.data.formContent, content);
    assert.equal(writes.length, 0);
  }
  const content = '见'.repeat(5000);
  h.page.onFormContent({ detail: { value: content } });
  await h.page.saveForm();
  assert.deepEqual(writes[0].args.slice(0, 2), ['observation', { recordDate: '2026-10-31', occurredAt: '2026-10-31 12:30:37', content }]);
  const result = h.page.data.records[0];
  assert.deepEqual([result.typeName, result.quantity, result.unit, result.preview], ['我看见', 1, '条', record.content]);

  h.page.openDetail({ currentTarget: { dataset: { key: result.key } } });
  h.page.editDetail();
  assert.equal(h.page.data.formContent, record.content);
  h.page.onFormContent({ detail: { value: '  看到此刻的变化  ' } });
  await h.page.saveForm();
  assert.deepEqual(writes[1].args.slice(0, 3), ['observation', 19, {
    recordDate: record.recordDate, occurredAt: record.occurredAt, content: '看到此刻的变化'
  }]);
  h.page.openDetail({ currentTarget: { dataset: { key: result.key } } });
  h.page.deleteDetail();
  await h.calls.modal.at(-1).success({ confirm: true });
  assert.deepEqual(writes[2].args.slice(0, 2), ['observation', 19]);
  assert.deepEqual(writes.map(write => write.method), ['create', 'update', 'delete']);
  assert.equal(h.queue.getPending().length, 0);
});

test('observation totals, calendar and trend count each observation as one entry', async () => {
  const totals = [{ type: 'observation', totalValue: 3, recordCount: 3, unit: '条' }];
  const h = createPage({ summary: () => ({ totals, recordCount: 3, practiceDays: 1,
    daily: [{ date: '2026-10-30', totals, recordCount: 3 }], allTime: { totals, recordCount: 3, practiceDays: 1 } }) });
  h.page.setData({ type: 'observation' });
  await h.page.refresh();
  assert.equal(h.page.data.overviewLabel, '累计条数');
  assert.equal(h.page.data.overviewUnit, '条');
  assert.equal(h.page.data.overviewTotal, 3);
  assert.equal(h.page.data.calendar.flat().find(day => day.date === '2026-10-30').value, 3);
  assert.equal(h.page.data.trend.find(day => day.date === '2026-10-30').value, 3);
  assert.equal(h.page.data.allTimeCards.find(card => card.type === 'observation').value, 3);
});
