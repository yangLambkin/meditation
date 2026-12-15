const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const dateUtil = require('../miniprogram/utils/dateUtil.js');
const { createPage, deferred, plain } = require('./helpers/practicePage');

const filename = path.join(__dirname, '../miniprogram/components/custom-record-form/custom-record-form.js');
const now = '2026-10-31T12:30:37+08:00';
const input = value => ({ detail: { value } });
const settle = () => new Promise(resolve => setImmediate(resolve));
const entries = records => ({ records, total: records.length, pageSize: 100 });
const longPress = key => ({ type: 'longpress', currentTarget: { dataset: { key } } });

function openForm(h) {
  h.page.openPracticeCard({ currentTarget: { dataset: { type: 'custom-7' } } });
  return mountForm(h);
}

function mountForm({ page, customApi }) {
  let definition;
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Component: value => { definition = value; },
    Date: class extends Date { static now() { return Date.parse(now); } },
    require: name => name.endsWith('dateUtil.js') ? dateUtil : customApi
  }, { filename });
  const handlers = { saving: 'onRecordSaving', saved: 'onRecordSaved', savefailed: 'onRecordSaveFailed',
    close: 'closeRecordForm', invalidbinding: 'onRecordInvalidBinding' };
  const component = {
    ...definition.methods,
    properties: { context: page.data.recordContext, optimistic: true },
    data: structuredClone(definition.data),
    setData(change) { Object.assign(this.data, change); },
    triggerEvent(type, detail) { page[handlers[type]]({ detail }); }
  };
  definition.lifetimes.attached.call(component);
  return component;
}

for (const mode of ['count', 'journal']) {
  test(`long pressing a recent ${mode} edits the original entry and refreshes the practice day`, async () => {
    const count = mode === 'count';
    const unit = count ? '遍' : null;
    const body = '原文'.repeat(30);
    const writes = [], refresh = deferred();
    let entry = { id: 9, practiceId: 7, amount: count ? 3 : null, body, occurredAt: '2026-10-31 09:15:47' };
    const h = createPage({ screen: 'home', now,
      customList: () => [{ id: 7, name: '晨课', mode, unit }],
      customRequest: ({ action, practiceId, entryId, payload }) => {
        if (action === 'entries') return writes.length ? refresh.promise : entries([entry]);
        writes.push(plain({ action, practiceId, entryId, payload }));
        entry = { ...entry, ...payload };
        return entry;
      }
    });
    const { page, calls } = h;
    await page.refresh();
    page.showRecordActions(longPress('custom-7:9'));
    assert.deepEqual(plain(calls.actionSheet.itemList), ['编辑功课', '删除记录']);
    calls.actionSheet.success({ tapIndex: 0 });
    assert.equal(page.data.detail, null);
    const form = mountForm(h);
    assert.equal(form.data.formEditing, true);
    assert.equal(form.data.formDate, '2026-10-31');
    assert.equal(form.data.formTime, '09:15');
    assert.equal(form.data.formUnit, unit);
    assert.equal(form.data.formValue, count ? '3' : '');
    assert.equal(count ? form.data.formReflection : form.data.formContent, body);
    if (count) {
      form.onFormValue(input('8'));
      form.onFormReflection(input('更新感悟'));
    } else {
      form.onFormTime(input('01:59'));
      form.onFormContent(input('更新正文'));
    }
    await form.saveForm();
    await settle();
    const payload = count ? { occurredAt: '2026-10-31 09:15:47', expectedUnit: unit, body: '更新感悟', amount: 8 }
      : { occurredAt: '2026-10-31 01:59:00', expectedUnit: null, body: '更新正文' };
    assert.deepEqual(writes, [{ action: 'updateEntry', practiceId: 7, entryId: 9, payload }]);
    assert.equal(calls.enqueue.length, 0);
    assert.equal(calls.toast.at(-1).title, '已更新');
    assert.equal(page.data.recordContext, null);
    assert.equal(page.data.recentRecords[0].preview, payload.body, 'show the confirmed edit during refresh');
    assert.equal(page.data.homeCards.find(card => card.practiceId === 7).value, count ? 8 : 0);
    refresh.resolve(entries([entry]));
    await settle();
    assert.deepEqual(plain(page.data.recentRecords.map(row => [row.key, row.preview, row.displayDate, row.quantity])),
      [['custom-7:9', payload.body, count ? '2026-10-31' : '2026-10-30', count ? 8 : 1]]);
    assert.equal(page.data.homeCards.find(card => card.practiceId === 7).value, count ? 8 : 0);
  });
}

test('a new count stays visible through confirmation and delayed reads without losing earlier records', async () => {
  const previous = { id: 1, practiceId: 7, amount: 3, body: '', occurredAt: '2026-10-31 09:00:00' };
  const saved = { id: 2, practiceId: 7, amount: 5, body: '晨读', occurredAt: '2026-10-31 12:30:37' };
  const write = deferred(), refresh = deferred();
  let reading = entries([previous]);
  const h = createPage({ screen: 'home', now,
    customList: () => [{ id: 7, name: '读经', mode: 'count', unit: '遍' }],
    customRequest: ({ action }) => action === 'entries' ? reading : write.promise
  });
  const { page } = h;
  const total = () => page.data.homeCards.find(item => item.practiceId === 7).value;
  await page.refresh();
  const form = openForm(h);
  form.onFormValue(input('5'));
  form.onFormReflection(input('晨读'));
  reading = refresh.promise;
  const saving = form.saveForm();
  await settle();
  assert.equal(form.data.showForm, false);
  assert.ok(page.data.recordContext, 'keep the component mounted for confirmation');
  const pending = page.data.recentRecords[0];
  assert.equal(pending.saving, true);
  assert.equal(pending.quantity, 5);
  assert.equal(pending.preview, '晨读');
  assert.equal(total(), 8);
  assert.equal(page.data.homeCards.find(item => item.practiceId === 7).valueLabel, '8');
  const context = page.data.recordContext;
  page.showRecordActions(longPress(pending.key));
  assert.equal(h.calls.actionSheet, undefined);
  assert.equal(page.data.recordContext, context);

  const snapshots = [];
  const setData = page.setData;
  page.setData = function (patch) {
    setData.call(this, patch);
    snapshots.push(plain(this.data.recentRecords.map(row => row.quantity)));
  };
  write.resolve(saved);
  await saving;
  await settle();
  assert.equal(page.data.recordContext, null);
  assert.equal(page.data.recentRecords[0].key, 'custom-7:2');
  assert.ok(!page.data.recentRecords[0].saving);
  assert.equal(total(), 8);
  refresh.resolve(entries([saved, previous]));
  await page.refresh();
  for (const quantities of snapshots) assert.deepEqual(quantities, [5, 3]);
  assert.equal(total(), 8);
});

test('a timed-out journal restores the draft and retries the same request even if the record already appeared', async () => {
  const write = deferred(), requests = [];
  const saved = { id: 9, practiceId: 7, amount: null, body: '所思所感', occurredAt: '2026-10-31 01:30:00' };
  const h = createPage({ screen: 'home', now,
    customList: () => [{ id: 7, name: '日记', mode: 'journal', unit: null, recordCount: requests.length ? 1 : 0 }],
    customRequest: request => {
      if (request.action === 'entries') return entries([saved]);
      requests.push(plain(request));
      return requests.length === 1 ? write.promise : saved;
    }
  });
  const { page, customApi } = h;
  await page.refresh();
  const form = openForm(h);
  form.onFormTime(input('01:30'));
  form.onFormContent(input(saved.body));
  const saving = form.saveForm();
  await settle();
  const pending = page.data.recentRecords[0];
  assert.equal(pending.saving, true);
  assert.equal(pending.displayDate, '2026-10-30');
  assert.equal(pending.quantity, 1);
  assert.equal(pending.preview, saved.body);
  write.reject(new Error('请求超时'));
  await saving;
  assert.equal(page.data.recentRecords.length, 0);
  assert.equal(form.data.showForm, true);
  assert.equal(form.data.formContent, saved.body);
  assert.equal(form.data.formPending, true);
  assert.match(form.data.formError, /超时/);
  assert.equal(customApi.pending(customApi.getOwner()).requestId, requests[0].requestId);

  await page.refresh();
  assert.equal(page.data.recentRecords[0].key, 'custom-7:9');
  await form.saveForm();
  await settle();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], requests[0]);
  assert.equal(customApi.pending(customApi.getOwner()), null);
  assert.deepEqual(plain(page.data.recentRecords.map(row => row.key)), ['custom-7:9']);
  assert.equal(page.data.homeCards.find(item => item.practiceId === 7).value, 0);
});

function countPage() {
  const write = deferred();
  const records = [{ id: 1, practiceId: 7, amount: 3, body: '早课', occurredAt: '2026-10-31 09:00:00' }];
  const h = createPage({ screen: 'home', now,
    customList: () => [{ id: 7, name: '读经', mode: 'count', unit: '遍' }],
    customRequest: ({ action, expectedBindingVersion }) => action === 'entries'
      ? entries(expectedBindingVersion === 'v1' ? records : []) : write.promise
  });
  const quantities = () => plain(h.page.data.recentRecords.map(row => row.quantity));
  const total = () => h.page.data.homeCards.find(item => item.practiceId === 7).value;
  return { ...h, write, records, quantities, total };
}

test('a rejected count removes only the temporary row and restores an editable draft', async () => {
  const h = countPage();
  await h.page.refresh();
  const form = openForm(h);
  form.onFormValue(input('5'));
  form.onFormReflection(input('午课'));
  const frames = [];
  const setData = h.page.setData;
  h.page.setData = function (patch) {
    setData.call(this, patch);
    frames.push([h.total(), h.quantities()]);
  };
  const saving = form.saveForm();
  await settle();
  assert.deepEqual(h.quantities(), [5, 3]);
  assert.equal(h.total(), 8);
  h.write.reject(Object.assign(new Error('功课设置已变更'), { status: 409 }));
  await saving;
  for (const frame of frames) assert.deepEqual(frame, frame[1].length === 2 ? [8, [5, 3]] : [3, [3]]);
  assert.deepEqual(h.quantities(), [3]);
  assert.equal(h.total(), 3);
  assert.equal(h.customApi.pending(h.customApi.getOwner()), null);
  assert.equal(form.data.showForm, true);
  assert.match(form.data.formError, /功课设置已变更/);
  assert.equal(form.data.formValue, '5');
  assert.equal(form.data.formReflection, '午课');
  form.onFormValue(input('4'));
  assert.equal(form.data.formValue, '4');
});

test('backfilling outside the three practice days never changes recent rows or today’s total', async () => {
  const h = countPage();
  await h.page.refresh();
  const form = openForm(h);
  form.onFormDate(input('2026-10-28'));
  form.onFormValue(input('6'));
  const saving = form.saveForm();
  await settle();
  const { payload } = h.customApi.pending(h.customApi.getOwner());
  assert.equal(payload.occurredAt.slice(0, 10), '2026-10-28');
  assert.deepEqual(h.quantities(), [3]);
  assert.equal(h.total(), 3);
  const saved = { id: 2, practiceId: 7, ...payload };
  h.records.push(saved);
  h.write.resolve(saved);
  await saving;
  await settle();
  assert.equal(h.page.data.recordContext, null);
  assert.deepEqual(h.quantities(), [3]);
  assert.equal(h.total(), 3);
});

test('a refresh keeps one saving row and a new binding sees neither it nor its late confirmation', async () => {
  const h = countPage();
  h.page.onShow();
  await settle();
  const form = openForm(h);
  form.onFormValue(input('5'));
  const saving = form.saveForm();
  await settle();
  await h.page.refresh();
  assert.deepEqual(h.quantities(), [5, 3]);
  assert.equal(h.page.data.recentRecords[0].saving, true);
  assert.equal(h.total(), 8);
  h.page.onHide();
  h.changeOwner({ ...h.customApi.getOwner(), bindingVersion: 'v2' });
  h.page.onShow();
  assert.deepEqual(h.quantities(), []);
  await settle();
  assert.deepEqual(h.quantities(), []);
  h.write.resolve({ id: 2, practiceId: 7, amount: 5, body: '', occurredAt: '2026-10-31 12:30:37' });
  await saving;
  await settle();
  assert.deepEqual(h.quantities(), []);
  assert.equal(h.total(), 0);
  assert.equal(h.customApi.pending(h.customApi.getOwner()), null);
  h.page.onHide();
});

test('a new journal keeps its increment until the first confirmed daily total arrives', async () => {
  const write = deferred(), read = deferred();
  const saved = { id: 2, practiceId: 7, body: '午课', amount: null, occurredAt: '2026-10-31 12:30:37' };
  const h = createPage({ screen: 'home', now,
    customList: () => [{ id: 7, name: '日记', mode: 'journal', unit: null }],
    customRequest: ({ action }) => action === 'entries' ? read.promise : write.promise
  });
  const first = h.page.refresh();
  await settle();
  const form = openForm(h);
  const card = () => h.page.data.homeCards.find(item => item.practiceId === 7);
  form.onFormContent(input(saved.body));
  const saving = form.saveForm();
  await settle();
  assert.equal(card().valueLabel, '+1');
  assert.equal(h.page.data.recentRecords[0].saving, true);
  write.resolve(saved);
  await saving;
  await settle();
  assert.equal(card().valueLabel, '+1');
  assert.equal(h.page.data.recentRecords[0].key, 'custom-7:2');
  read.resolve(entries([saved, { ...saved, id: 1, occurredAt: '2026-10-31 08:00:00' }]));
  await first;
  await settle();
  assert.equal(card().valueLabel, '2');
  assert.equal(h.page.data.recentRecords.length, 2);
});
