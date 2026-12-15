const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '../miniprogram/subpackages/custom');
const sample = { id: 7, name: '诵读', mode: 'count', unit: '遍', archivedAt: null, recordCount: 1, activeDays: 1, totalValue: 5 };
const entry = { id: 9, practiceId: 7, amount: 5, body: '感悟', occurredAt: '2020-02-06 01:30:47' };
const event = (dataset = {}, value) => ({ currentTarget: { dataset }, detail: { value } });
function month(practice, params, records = [entry], total = records.length) {
  return { practice, records, total, page: params.page, pageSize: params.pageSize,
    daily: [{ date: params.month + '-06', value: 5, recordCount: 1 }],
    monthSummary: { recordCount: total, activeDays: 1, totalValue: 5 } };
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function create(name, overrides = {}, options = { id: '7' }) {
  const state = { owner: { id: 1 }, pending: null, operations: [], modal: null, routes: [], previousPage: null, backDelta: 0 };
  const hidden = new Map();
  const api = {
    getOwner: () => state.owner, sameOwner: (a, b) => !!a && !!b && a.id === b.id,
    managementDefinition: require('../miniprogram/utils/customPracticeApi.js').managementDefinition,
    getCachedPractices: () => null, list: async () => [sample], entries: async (_, id, params) => month(sample, params),
    getHiddenIds: owner => hidden.get(owner.id) || [],
    setPracticeVisible(owner, id, visible) {
      const ids = new Set(this.getHiddenIds(owner));
      if (visible) ids.delete(id);
      else ids.add(id);
      hidden.set(owner.id, [...ids]);
    },
    pending: () => state.pending, retry: async () => { state.pending = null; },
    save: async (_, operation) => { state.operations.push(structuredClone(operation)); },
    ...overrides
  };
  let page;
  const wx = { showToast() {}, showModal(options) { state.modal = options; }, stopPullDownRefresh() {},
    navigateTo(options) { state.routes.push(options.url); },
    navigateBack(options) { state.backDelta = options.delta; } };
  function load(file, require) {
    const module = { exports: {} };
    const wrap = vm.runInThisContext('(function (module, require, Page, wx, getCurrentPages) {' + fs.readFileSync(path.join(root, file)) + '\n})');
    wrap(module, require, definition => { page = definition; }, wx, () => [state.previousPage, page].filter(Boolean));
    return module.exports;
  }
  const shared = load('page.js', () => api);
  load('pages/' + name + '/' + name + '.js', file => file.endsWith('customPracticeApi.js') ? api :
    file.endsWith('dateUtil.js') ? require('../miniprogram/utils/dateUtil.js') : shared);
  page.data = structuredClone(page.data);
  page.setData = values => Object.assign(page.data, values);
  if (page.onLoad) page.onLoad(options);
  return { page, state, api };
}

test('the custom list opens system practice settings or returns to the existing settings page', async () => {
  const { page, state } = create('practices', { list: async () => [] });
  await page.onShow();
  state.previousPage = { route: 'pages/practices/practices' };
  page.openPracticeSettings();
  assert.deepEqual(state.routes, ['/pages/practiceSettings/practiceSettings']);
  assert.equal(state.backDelta, 0);

  state.previousPage = { route: 'pages/practiceSettings/practiceSettings' };
  page.openPracticeSettings();
  assert.equal(state.backDelta, 1);
  assert.equal(state.routes.length, 1);
});

test('opening the list renders cached definitions before the network and keeps edits during refresh', async () => {
  const remote = deferred();
  const cached = { id: 7, name: '原名称', mode: 'count', unit: '遍', archivedAt: null, hasRecords: false };
  const { page } = create('practices', {
    getCachedPractices: () => [{ ...cached, id: 8, archivedAt: '2020-01-01' }, cached],
    list: () => remote.promise
  });
  const refresh = page.onShow();
  assert.equal(page.data.loading, true);
  assert.deepEqual(page.data.practices.map(item => item.id), [7, 8]);
  assert.equal(page.data.activeCount, 1);
  page.onVisibilityChange(event({ id: 7 }, false));
  page.openEditor(event({ id: 7 }));
  page.setName(event({}, '我的修改'));
  page.setUnit(event({}, '页'));
  remote.resolve([sample]);
  await refresh;
  assert.deepEqual(page.data.practices, [{
    id: 7, name: '诵读', mode: 'count', unit: '遍', archivedAt: null, hasRecords: true, showInRecords: false
  }]);
  assert.equal(page.data.name, '我的修改');
  assert.equal(page.data.locked, true);
  assert.equal(page.data.unit, '遍');
});

test('a changed account immediately replaces a cached list and ignores the previous response', async () => {
  const first = deferred(), second = deferred();
  const { page, state } = create('practices', {
    getCachedPractices: owner => owner.id === 1 ? [sample] : [],
    list: owner => (owner.id === 1 ? first : second).promise
  });
  const firstRead = page.onShow();
  page.openEditor(event({ id: 7 }));
  state.owner = { id: 2 };
  const secondRead = page.onShow();
  assert.deepEqual(page.data.practices, []);
  assert.equal(page.data.listLoaded, true);
  assert.equal(page.data.editing, false);
  second.resolve([{ ...sample, id: 11 }]);
  await secondRead;
  first.resolve([sample]);
  await firstRead;
  assert.deepEqual(page.data.practices.map(item => item.id), [11]);
});

test('a failed refresh keeps the warm list while binding rejection discards it through the next retry', async () => {
  const { page, api } = create('practices', {
    getCachedPractices: () => [sample],
    list: async () => { throw new Error('暂时无法读取'); }
  });
  await page.onShow();
  assert.equal(page.data.practices[0].id, 7);
  assert.equal(page.data.readError, '暂时无法读取');
  page.openEditor(event({ id: 7 }));
  api.list = async () => { throw Object.assign(new Error('学号绑定已变化'), { code: 'BINDING_INVALID' }); };
  await page.reload();
  assert.deepEqual(page.data.practices, []);
  assert.equal(page.data.editing, false);
  assert.equal(page.data.bound, false);
  const retry = deferred();
  api.list = () => retry.promise;
  page.onHide();
  const shown = page.onShow();
  assert.deepEqual(page.data.practices, []);
  assert.equal(page.data.bound, false);
  retry.resolve([]);
  await shown;
  assert.equal(page.data.bound, true);
});

test('definitions preserve units on rename and support creating journals and archiving', async () => {
  const { page, state } = create('practices');
  await page.onShow();
  page.openEditor(event({ id: 7 }));
  page.setMode(event({ mode: 'journal' }));
  page.setUnit(event({}, '页'));
  assert.equal(page.data.mode, 'count');
  assert.equal(page.data.unit, '遍');
  page.setName(event({}, '诵读经典'));
  await page.saveDefinition();
  assert.deepEqual(state.operations[0], { action: 'updatePractice', practiceId: 7, payload: { name: '诵读经典' } });
  page.openEditor(event());
  page.setName(event({}, '睡前回顾'));
  page.setMode(event({ mode: 'journal' }));
  await page.saveDefinition();
  assert.deepEqual(state.operations[1], { action: 'createPractice', payload: { name: '睡前回顾', mode: 'journal', unit: null } });
  await page.toggleArchive(event({ id: 7 }));
  assert.deepEqual(state.operations[2].payload, { archived: true });
});

test('one list keeps source order within each status and archived definitions can be opened, edited and restored', async () => {
  const archived = { ...sample, recordCount: 0, archivedAt: '2020-02-02' };
  const definitions = [archived, { ...sample, id: 5 }, { ...archived, id: 2 }, { ...sample, id: 3 }];
  const { page, state } = create('practices', { list: async (_, status) => {
    assert.equal(status, 'all');
    return definitions;
  } });
  await page.onShow();
  assert.deepEqual(page.data.practices.map(item => item.id), [5, 3, 7, 2]);
  assert.equal(page.data.activeCount, 2);
  page.openPractice(event({ id: 7 }));
  assert.deepEqual(state.routes, ['/subpackages/custom/pages/entries/entries?id=7']);
  page.openEditor(event({ id: 7 }));
  page.setUnit(event({}, '页'));
  await page.saveDefinition();
  assert.deepEqual(state.operations[0].payload, { name: '诵读', mode: 'count', unit: '页' });
  await page.toggleArchive(event({ id: 7 }));
  assert.deepEqual(state.operations[1].payload, { archived: false });
});

test('managing practices works with an all-archived list and resets for a new account', async () => {
  const { page, state, api } = create('practices', { list: async () => [{ ...sample, archivedAt: '2020-02-02' }] });
  await page.onShow();
  assert.equal(page.data.activeCount, 0);
  assert.equal(page.data.managing, false);
  page.toggleManagement();
  assert.equal(page.data.managing, true);
  page.openEditor(event({ id: 7 }));
  page.closeEditor();
  assert.equal(page.data.managing, true);
  api.list = async () => [sample];
  state.owner = { id: 2 };
  await page.onShow();
  assert.equal(page.data.activeCount, 1);
  assert.equal(page.data.managing, false);
  assert.deepEqual(state.operations, []);
});

test('record visibility persists independently of archive state and rolls back failed changes', async () => {
  const { page, api } = create('practices');
  await page.onShow();
  assert.equal(page.data.practices[0].showInRecords, true);
  page.onVisibilityChange(event({ id: 7 }, false));
  await page.onShow();
  assert.equal(page.data.practices[0].showInRecords, false);
  api.list = async () => [{ ...sample, archivedAt: '2020-03-01' }];
  await page.reload();
  page.onVisibilityChange(event({ id: 7 }, true));
  assert.deepEqual(api.getHiddenIds({ id: 1 }), [7]);
  api.list = async () => [sample];
  await page.reload();
  assert.equal(page.data.practices[0].showInRecords, false);
  page.onVisibilityChange(event({ id: 7 }, true));
  assert.deepEqual(api.getHiddenIds({ id: 1 }), []);
  assert.equal(page.data.practices[0].showInRecords, true);
  api.setPracticeVisible = () => { throw new Error('设备存储不可用'); };
  page.onVisibilityChange(event({ id: 7 }, false));
  assert.equal(page.data.practices[0].showInRecords, true);
  assert.match(page.data.writeError, /未能保存/);
});

test('the list records a hidden active practice in place and locks its unit after the first record', async () => {
  const archived = { ...sample, id: 8, archivedAt: '2020-03-01' };
  const { page, state, api } = create('practices', { list: async () => [{ ...sample, recordCount: 0 }, archived] });
  await page.onShow();
  page.onVisibilityChange(event({ id: 7 }, false));
  page.recordPractice(event({ id: 8 }));
  assert.equal(page.data.recordContext, null);
  page.recordPractice(event({ id: 7 }));
  assert.deepEqual(page.data.recordContext, { owner: state.owner, practice: { id: 7, name: '诵读', mode: 'count', unit: '遍' },
    entry: null, date: '' });
  page.closeRecordForm();
  assert.equal(page.data.recordContext, null);
  page.recordPractice(event({ id: 7 }));
  api.list = async () => [sample, archived];
  await page.onRecordSaved({ detail: { action: 'createEntry', practiceId: 7, payload: { amount: 2 } } });
  assert.equal(page.data.recordContext, null);
  assert.equal(page.data.practices[0].hasRecords, true);
  assert.equal(page.data.practices[0].showInRecords, false);
  assert.deepEqual(api.getHiddenIds(state.owner), [7]);
  assert.deepEqual(state.routes, []);
});

test('signing out during a list recording discards the form and ignores its late save', async () => {
  const { page, state } = create('practices');
  await page.onShow();
  page.recordPractice(event({ id: 7 }));
  state.owner = null;
  await page.onRecordSaved({ detail: { action: 'createEntry', practiceId: 7, payload: { amount: 2 } } });
  assert.equal(page.data.recordContext, null);
  assert.equal(page.data.bound, false);
  assert.deepEqual(page.data.practices, []);
  assert.deepEqual(state.routes, []);
});

test('entry dialogs receive the original record or selected date and refresh the saved month', async () => {
  const { page, state, api } = create('entries');
  await page.onShow();
  page.openEditor(event({ id: 9 }));
  assert.deepEqual(page.data.recordContext, { owner: state.owner, practice: { id: 7, name: '诵读', mode: 'count', unit: '遍' },
    entry, date: '' });
  assert.deepEqual(page.data.records, [entry]);
  await page.onRecordSaved({ detail: { action: 'updateEntry', practiceId: 7, entryId: 9,
    payload: { occurredAt: entry.occurredAt, amount: 2, expectedUnit: '遍', body: '感悟' } } });
  assert.equal(page.data.recordContext, null);
  assert.equal(page.data.month, '2020-02');
  api.entries = async (_, id, params) => month({ ...sample, mode: 'journal', unit: null }, params);
  await page.selectDay(event({ date: '2020-02-03' }));
  page.openEditor(event());
  assert.deepEqual(page.data.recordContext, { owner: state.owner, practice: { id: 7, name: '诵读', mode: 'journal', unit: null },
    entry: null, date: '2020-02-03' });
  await page.onRecordSaved({ detail: { action: 'createEntry', practiceId: 7, payload: { occurredAt: '2020-01-31 23:30:00' } } });
  assert.equal(page.data.date, '2020-01-31');
  assert.equal(page.data.month, '2020-01');
});

test('tapping a saved entry opens read-only details and retains the calendar selection on close', async () => {
  const { page, api, state } = create('entries');
  await page.onShow();
  await page.changeMonth(event({}, '2020-02'));
  await page.selectDay(event({ date: '2020-02-06' }));
  page.openDetail(event({ id: 9 }));
  assert.deepEqual(page.data.detail, { typeName: '诵读', quantity: 5, unit: '遍', recordDate: '2020-02-06',
    clockTimeLabel: '01:30', contentLabel: '正文', content: '', showReflection: true, reflection: '感悟' });
  assert.equal(page.data.recordContext, null);
  page.closeDetail();
  assert.equal(page.data.date, '2020-02-06');
  assert.equal(page.data.detail, null);
  api.entries = async (_, id, params) => month({ ...sample, mode: 'journal', unit: null }, params,
    [{ ...entry, amount: null, body: '文字记录' }]);
  await page.reload();
  page.openDetail(event({ id: 9 }));
  assert.deepEqual([page.data.detail.quantity, page.data.detail.unit, page.data.detail.contentLabel, page.data.detail.content,
    page.data.detail.showReflection], [1, '条', '正文', '文字记录', false]);
  api.entries = async (_, id, params) => month(sample, params, []);
  await page.reload();
  page.openDetail(event({ id: 9 }));
  assert.equal(page.data.detail, null);
  assert.deepEqual(state.operations, []);
});

test('custom entry cards open shared details while edit and delete taps stay on their own controls', () => {
  const markup = fs.readFileSync(path.join(root, 'pages/entries/entries.wxml'), 'utf8');
  assert.match(markup, /class="panel record-panel"[^>]*bindtap="openDetail"/);
  assert.match(markup, /<button[^>]*catchtap="openEditor"[^>]*>更正/);
  assert.match(markup, /<button[^>]*catchtap="deleteEntry"[^>]*>删除/);
  assert.match(markup, /<include src="[^"]+\/practiceDetail\.wxml"/);
  const system = fs.readFileSync(path.resolve(root, '../../pages/practices/practiceDialogs.wxml'), 'utf8');
  assert.match(system, /<include src="[^"]+\/practiceDetail\.wxml"/);
});

test('record management closes when changing dates or removing the last record', async () => {
  const { page, api } = create('entries');
  await page.onShow();
  assert.equal(page.data.managing, false);
  page.toggleManagement();
  assert.equal(page.data.managing, true);
  await page.changeMonth(event({}, '2020-02-01'));
  assert.equal(page.data.month, '2020-02');
  assert.equal(page.data.managing, false);
  page.toggleManagement();
  await page.selectDay(event({ date: '2020-02-06' }));
  assert.equal(page.data.managing, false);
  page.toggleManagement();
  assert.equal(page.data.date, '2020-02-06');
  assert.equal(page.data.managing, true);
  api.entries = async (_, id, params) => month(sample, params, []);
  await page.reload();
  assert.equal(page.data.managing, false);
  assert.equal(page.data.date, '2020-02-06');
});

test('month, day and page selects cannot apply stale results from prior queries', async () => {
  const late = deferred(), calls = [];
  let holdDay = true;
  const { page } = create('entries', { entries: async (_, id, params) => {
    calls.push(params);
    if (params.date && holdDay) return late.promise;
    return month(sample, params, [entry], 14);
  } });
  await page.onShow();
  await page.changeMonth(event({}, '2020-02'));
  assert.equal(page.data.days.filter(cell => cell.date).length, 29);
  const previous = page.selectDay(event({ date: '2020-02-06' }));
  await page.changeMonth(event({}, '2020-03'));
  late.resolve(month(sample, calls[2], [], 0));
  await previous;
  assert.equal(page.data.total, 14);
  assert.equal(page.data.date, '');
  holdDay = false;
  await page.selectDay(event({ date: '2020-03-06' }));
  await page.changePage(event({ delta: 1 }));
  assert.deepEqual(calls.at(-1), { month: '2020-03', date: '2020-03-06', page: 2, pageSize: 10 });
});

test('custom statistics use full month summaries, add months for a year and show the lifetime totals', async () => {
  const practice = { ...sample, totalValue: 294, activeDays: 27, recordCount: 44 };
  const queries = [];
  const { page } = create('statistics', { entries: async (_, id, query) => {
    assert.equal(id, 7);
    assert.equal(query.pageSize, 1);
    queries.push(query.month);
    const n = Number(query.month.slice(5));
    return { practice, records: [entry], daily: [{ date: query.month + '-01', value: n * 2 }],
      monthSummary: { totalValue: n * 2, activeDays: 1, recordCount: n } };
  } }, { id: '7', date: '2020-09-01' });
  await page.onShow();
  assert.equal(page.data.month, '2020-09');
  assert.deepEqual(page.data.summary, { totalValue: 18, activeDays: 1, recordCount: 9 });
  assert.deepEqual(page.data.rows, [{ label: '2020-09-01', value: 18 }]);
  queries.length = 0;
  await page.changePeriod(event({ period: 'year' }));
  assert.deepEqual(queries, Array.from({ length: 12 }, (_, i) => '2020-' + String(i + 1).padStart(2, '0')));
  assert.deepEqual(page.data.summary, { totalValue: 156, activeDays: 12, recordCount: 78 });
  assert.equal(page.data.rows[11].value, 24);
  await page.changeDate(event({}, '2019'));
  assert.equal(page.data.year, '2019');
  assert.ok(queries.slice(12).every(month => month.startsWith('2019-')));
  await page.changePeriod(event({ period: 'all' }));
  assert.equal(page.data.summary.totalValue, 294);
  assert.equal(page.data.summary.activeDays, 27);
  assert.equal(page.data.summary.recordCount, 44);
  assert.deepEqual(page.data.rows, []);
});

test('switching periods stops obsolete yearly reads and incomplete years can be retried', async () => {
  const late = deferred(), queries = [];
  let offline = true;
  const journal = { ...sample, mode: 'journal', unit: null, recordCount: 8, totalValue: 8 };
  const { page } = create('statistics', { entries: async (_, id, params) => {
    queries.push(params.month);
    if (params.month.endsWith('-02')) await late.promise;
    if (offline && params.month.endsWith('-08')) throw new Error('读取八月统计失败');
    return month(journal, params);
  } }, { id: '7', month: '2020-01' });
  await page.onShow();
  const year = page.changePeriod(event({ period: 'year' }));
  await page.changePeriod(event({ period: 'all' }));
  late.resolve();
  await year;
  assert.equal(page.data.summary.totalValue, 8);
  assert.equal(queries.includes('2020-04'), false);
  await page.changePeriod(event({ period: 'year' }));
  assert.equal(page.data.summary, null);
  assert.equal(page.data.readError, '读取八月统计失败');
  offline = false;
  await page.reload();
  assert.equal(page.data.readError, '');
  assert.equal(page.data.summary.recordCount, 12);
});

test('archived practices allow historical correction or deletion while disallowing new entries', async () => {
  const { page, state } = create('entries', { entries: async (_, id, params) => month({ ...sample, archivedAt: '2020-03-01' }, params) });
  await page.onShow();
  page.openEditor(event());
  assert.equal(page.data.recordContext, null);
  page.openEditor(event({ id: 9 }));
  assert.deepEqual(page.data.recordContext.entry, entry);
  page.closeRecordForm();
  page.deleteEntry(event({ id: 9 }));
  state.modal.success({ confirm: false });
  assert.equal(state.operations.length, 0);
  page.deleteEntry(event({ id: 9 }));
  state.modal.success({ confirm: true });
  assert.deepEqual(state.operations[0], { action: 'deleteEntry', practiceId: 7, entryId: 9 });
});

test('account changes clear drafts, reject late reads and invalidate deletion confirmation', async () => {
  const { page, state, api } = create('entries');
  await page.onShow();
  page.deleteEntry(event({ id: 9 }));
  page.openEditor(event({ id: 9 }));
  const late = deferred();
  api.entries = () => late.promise;
  const oldRead = page.reload();
  state.owner = { id: 2 };
  api.entries = async () => { throw new Error('未找到功课'); };
  await page.onShow();
  late.resolve(month(sample, { page: 1, pageSize: 10 }));
  await oldRead;
  state.modal.success({ confirm: true });
  assert.equal(state.operations.length, 0);
  assert.equal(page.data.practice, null);
  assert.equal(page.data.recordContext, null);
});

test('uncertain saves block new writes and can retry from a reopened list', async () => {
  const { page, state, api } = create('practices');
  api.save = async (_, operation) => { state.pending = operation; throw new Error('未收到确认'); };
  await page.onShow();
  page.openEditor(event());
  page.setName(event({}, '自定义'));
  await page.saveDefinition();
  assert.equal(page.data.pendingAction, '创建功课');
  page.closeEditor();
  page.onHide();
  await page.onShow();
  page.openEditor(event());
  assert.equal(page.data.editing, false);
  await page.retryPending();
  assert.equal(page.data.pendingAction, '');
  assert.equal(page.data.busy, false);
});

test('direct recording opens a dialog once for the same owner’s active practice', async () => {
  const options = { id: '7', record: '1' };
  const { page, state } = create('entries', {}, options);
  await page.onShow();
  assert.deepEqual(page.data.recordContext.owner, state.owner);
  assert.equal(page.data.recordContext.practice.id, 7);
  assert.equal(page.data.recordContext.entry, null);
  page.closeRecordForm();
  await page.reload();
  assert.equal(page.data.recordContext, null);
  const switched = create('entries', {}, options);
  switched.state.owner = { id: 2 };
  await switched.page.onShow();
  assert.equal(switched.page.data.recordContext, null);
  const archived = create('entries', { entries: async (_, id, params) => month({ ...sample, archivedAt: '2020-01-01' }, params) }, options);
  await archived.page.onShow();
  assert.equal(archived.page.data.recordContext, null);
});

test('a server-rejected binding clears the details and editor while transient failures retain them', async () => {
  const { page, api } = create('entries');
  await page.onShow();
  page.openEditor(event({ id: 9 }));
  api.entries = async () => { throw new Error('服务暂时不可用'); };
  await page.reload();
  assert.deepEqual(page.data.recordContext.entry, entry);
  assert.equal(page.data.practice.id, 7);
  page.onRecordInvalidBinding({ detail: { message: '绑定已变化' } });
  assert.equal(page.data.bound, false);
  assert.equal(page.data.recordContext, null);
  assert.equal(page.data.practice, null);
  assert.equal(page.data.readError, '绑定已变化');
});

test('a confirmed create retry opens the saved definition, and entry retries select the saved month', async () => {
  const list = create('practices', { retry: async () => { list.state.pending = null; return sample; } });
  list.state.pending = { action: 'createPractice' };
  await list.page.onShow();
  await list.page.retryPending();
  assert.deepEqual(list.state.routes, ['/subpackages/custom/pages/entries/entries?id=7&record=1']);
  const detail = create('entries');
  await detail.page.onShow();
  detail.page.openEditor(event());
  detail.state.pending = { action: 'createEntry', practiceId: 7, payload: { occurredAt: '2019-05-21 19:25:36' } };
  detail.page.closeRecordForm();
  assert.equal(detail.page.data.pendingAction, '新增记录');
  await detail.page.retryPending();
  assert.equal(detail.page.data.month, '2019-05');
});
