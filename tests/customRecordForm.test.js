const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const dateUtil = require('../miniprogram/utils/dateUtil.js');

const filename = path.join(__dirname, '../miniprogram/components/custom-record-form/custom-record-form.js');
const owner = { openid: 'a', studentNumber: '1', bindingVersion: 'v1' };
const practice = { id: 7, name: '诵读', mode: 'count', unit: '遍' };
const entry = { id: 9, amount: 3, body: '清净', occurredAt: '2020-02-03 23:12:37' };
const pending = { action: 'updateEntry', practiceId: 7, entryId: 9, requestId: 'original',
  payload: { amount: 8, occurredAt: '2020-02-01 12:10:20', expectedUnit: '遍', body: '原文' } };
const input = value => ({ detail: { value } });

function form(context = { owner, practice }, queued = null) {
  const state = { owner, queued, events: [], writes: [] };
  const api = {
    getOwner: () => state.owner,
    sameOwner: (left, right) => left && right && left.openid === right.openid && left.bindingVersion === right.bindingVersion,
    pending: () => state.queued,
    save: async (_, operation) => { state.writes.push(operation); },
    retry: async () => { state.writes.push(state.queued); state.queued = null; }
  };
  let definition;
  const load = vm.runInThisContext('(function (Component, require) {' + fs.readFileSync(filename, 'utf8') + '\n})', { filename });
  load(value => { definition = value; }, file => file.endsWith('dateUtil.js') ? dateUtil : api);
  const component = {
    ...definition.methods,
    properties: { context }, data: structuredClone(definition.data),
    setData(change) { Object.assign(this.data, change); },
    triggerEvent(type, detail) { state.events.push({ type, detail }); }
  };
  definition.lifetimes.attached.call(component);
  return { component, state, api, detach: () => definition.lifetimes.detached.call(component) };
}

test('count corrections retain Beijing seconds, validate whole numbers and report the saved operation', async () => {
  const { component, state } = form({ owner, practice, entry });
  assert.equal(component.data.formType, 'custom-count');
  assert.equal(component.data.formTypeName, practice.name);
  assert.equal(component.data.formUnit, practice.unit);
  assert.equal(component.data.formReflection, entry.body);
  for (const value of ['0', '2.8', '1000001']) {
    component.onFormValue(input(value));
    await component.saveForm();
    assert.match(component.data.formError, /整数/);
  }
  assert.equal(state.writes.length, 0);
  component.onFormValue(input('1000000'));
  await component.saveForm();
  const operation = { action: 'updateEntry', practiceId: 7, entryId: 9,
    payload: { occurredAt: entry.occurredAt, expectedUnit: '遍', body: '清净', amount: 1000000 } };
  assert.deepEqual(state.events, [{ type: 'saved', detail: operation }]);
  assert.deepEqual(state.writes, [operation]);
});

test('journals use the selected day, require text, and allow backfilling older dates', async () => {
  const journal = { ...practice, mode: 'journal', unit: null };
  const { component, state } = form({ owner, practice: journal, date: '2001-01-01' });
  assert.equal(component.data.formType, 'custom-journal');
  assert.equal(component.data.formDate, '2001-01-01');
  await component.saveForm();
  assert.equal(component.data.formError, '请填写正文');
  component.onFormContent(input('字'.repeat(5001)));
  await component.saveForm();
  assert.match(component.data.formError, /5000/);
  component.onFormContent(input(' 所思所感 '));
  component.onFormDate(input('9999-12-31'));
  await component.saveForm();
  assert.match(component.data.formError, /北京时间/);
  component.onFormDate(input('2000-02-29'));
  component.onFormTime(input('03:59'));
  await component.saveForm();
  assert.deepEqual(state.writes, [{ action: 'createEntry', practiceId: 7,
    payload: { occurredAt: '2000-02-29 03:59:00', expectedUnit: null, body: '所思所感' } }]);
});

test('a reopened editor shows its pending payload and retries the original request', async () => {
  const { component, state } = form({ owner, practice, entry }, pending);
  assert.equal(component.data.formPending, true);
  assert.equal(component.data.formValue, '8');
  assert.equal(component.data.formDate, '2020-02-01');
  component.onFormReflection(input('新输入'));
  assert.equal(component.data.formReflection, pending.payload.body);
  await component.saveForm();
  assert.deepEqual(state.writes, [pending]);
  assert.deepEqual(state.events, [{ type: 'saved', detail: pending }]);
});

test('a rejected retry with an outdated unit or mode requires reopening before a new submission', async () => {
  for (const current of [{ ...practice, unit: '页' }, { ...practice, mode: 'journal', unit: null }]) {
    const { component, state, api } = form({ owner, practice: current, entry }, pending);
    api.retry = async () => {
      state.queued = null;
      throw Object.assign(new Error('功课设置已变更'), { status: 409 });
    };
    assert.equal(component.data.formUnit, '遍');
    assert.equal(component.data.formType, 'custom-count');
    await component.saveForm();
    assert.equal(component.data.formPending, false);
    assert.equal(component.data.formBlocked, true);
    assert.match(component.data.formError, /关闭弹窗后重新填写/);
    await component.saveForm();
    assert.deepEqual(state.writes, []);
    component.closeForm();
    assert.equal(state.events[0].type, 'close');
  }
});

test('a timeout locks the submitted draft and a double tap cannot duplicate the record', async () => {
  const { component, state, api } = form();
  let reject;
  api.save = (_, operation) => {
    state.queued = { ...operation, requestId: 'a' };
    return new Promise((_, fail) => { reject = fail; });
  };
  component.onFormValue(input('1'));
  const saving = component.saveForm();
  assert.equal(component.data.formBusy, true);
  component.closeForm();
  await component.saveForm();
  assert.deepEqual(state.events, []);
  assert.deepEqual(state.writes, []);
  reject(new Error('请求超时'));
  await saving;
  assert.equal(component.data.formBusy, false);
  assert.equal(component.data.formPending, true);
  assert.equal(component.data.formError, '请求超时');
  await component.saveForm();
  assert.equal(state.writes.length, 1);
  assert.equal(state.events[0].detail.requestId, 'a');
});

test('a different pending operation or a replaced request cannot be sent from this editor', async () => {
  const other = form({ owner, practice }, pending);
  assert.equal(other.component.data.formBlocked, true);
  assert.match(other.component.data.formError, /我的自定义功课/);
  await other.component.saveForm();
  assert.deepEqual(other.state.writes, []);
  other.component.closeForm();
  assert.equal(other.state.events[0].type, 'close');
  for (const queued of [null, { ...pending, requestId: 'replacement' }]) {
    const reopened = form({ owner, practice, entry }, pending);
    reopened.state.queued = queued;
    await reopened.component.saveForm();
    assert.equal(reopened.component.data.formBlocked, true);
    assert.deepEqual(reopened.state.writes, []);
  }
});

test('account changes invalidate the editor and late results from a detached editor are ignored', async () => {
  const switched = form();
  switched.state.owner = { ...owner, bindingVersion: 'v2' };
  await switched.component.saveForm();
  assert.equal(switched.state.events[0].type, 'invalidbinding');
  assert.deepEqual(switched.state.writes, []);
  const denied = form();
  denied.api.save = async () => { throw Object.assign(new Error('请重新绑定学号'), { code: 'BINDING_INVALID' }); };
  denied.component.onFormValue(input('1'));
  await denied.component.saveForm();
  assert.deepEqual(denied.state.events, [{ type: 'invalidbinding', detail: { message: '请重新绑定学号' } }]);
  const late = form();
  let resolve;
  late.api.save = () => new Promise(done => { resolve = done; });
  late.component.onFormValue(input('1'));
  const saving = late.component.saveForm();
  late.detach();
  resolve();
  await saving;
  assert.deepEqual(late.state.events, []);
});
