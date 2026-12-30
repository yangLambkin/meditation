const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '../miniprogram');
const sample = { id: 7, name: '诵读', mode: 'count', unit: '遍', archivedAt: null, recordCount: 1, activeDays: 1, totalValue: 5 };
const event = (dataset = {}, value) => ({ currentTarget: { dataset }, detail: { value } });
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function create(overrides = {}) {
  const state = { owner: { id: 1 }, pending: null, operations: [], routes: [], toasts: [], stopped: 0 };
  const storage = new Map([['userOpenId', 'account-a']]);
  const hidden = new Map();
  const api = {
    getOwner: () => state.owner, sameOwner: (a, b) => !!a && !!b && a.id === b.id,
    managementDefinition: require('../miniprogram/utils/customPracticeApi.js').managementDefinition,
    getCachedPractices: () => null, list: async () => [sample],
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
  const wx = {
    getStorageSync: key => structuredClone(storage.get(key)),
    setStorageSync: (key, value) => storage.set(key, structuredClone(value)),
    showToast: options => state.toasts.push(options.title),
    stopPullDownRefresh() { state.stopped++; },
    navigateTo: options => state.routes.push(options.url),
    switchTab: options => state.routes.push(options.url)
  };
  function load(file, dependencies = {}) {
    const filename = path.join(root, file);
    const module = { exports: {} };
    const run = vm.compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require', 'Page', 'wx'], { filename });
    run(module, name => {
      assert.ok(Object.hasOwn(dependencies, name), 'Unexpected dependency: ' + name);
      return dependencies[name];
    }, definition => { page = definition; }, wx);
    return module.exports;
  }
  const preferences = load('utils/practicePreferences.js');
  const custom = load('pages/practiceSettings/customPractices.js', { '../../utils/customPracticeApi.js': api });
  load('pages/practiceSettings/practiceSettings.js', {
    '../../utils/practicePreferences.js': preferences, './customPractices.js': custom,
    '../../utils/practiceConfig.js': { practicesEnabled: true, instantSceneEnabled: true }
  });
  page.data = structuredClone(page.data);
  page.setData = values => Object.assign(page.data, values);
  return { page, state, api, storage, preferences };
}

test('an unbound account can manage system practices before binding and retains its settings after unbinding', async () => {
  const { page, state, preferences } = create();
  state.owner = null;
  await page.onShow();
  assert.equal(page.data.bound, false);
  assert.equal(page.data.entries.length, preferences.PRACTICES.length);
  page.openEditor(event());
  assert.equal(page.data.editing, false);
  page.onEntryChange(event({ type: 'walking' }, false));
  page.onRecordVisibilityChange(event({}, false));
  page.goBind();
  assert.deepEqual(state.routes, ['/pages/me/me']);

  state.owner = { id: 1 };
  await page.onShow();
  assert.equal(page.data.bound, true);
  assert.equal(page.data.practices[0].id, 7);
  assert.equal(page.data.recordsVisible, false);
  assert.equal(page.data.entries.find(item => item.type === 'walking').visible, false);
  page.recordPractice(event({ id: 7 }));
  state.owner = null;
  page.currentOwner();
  assert.equal(page.data.bound, false);
  assert.deepEqual(page.data.practices, []);
  assert.equal(page.data.recordContext, null);
  assert.equal(page.data.recordsVisible, false);
  assert.deepEqual(preferences.getHiddenTypes(), ['walking']);
  assert.equal(page.data.hiddenCount, 1);
});

test('opening the list renders cached definitions before the network and keeps edits during refresh', async () => {
  const remote = deferred();
  const cached = { id: 7, name: '原名称', mode: 'count', unit: '遍', archivedAt: null, hasRecords: false };
  const { page } = create({
    getCachedPractices: () => [{ ...cached, id: 8, archivedAt: '2020-01-01' }, cached],
    list: () => remote.promise
  });
  const refresh = page.onShow();
  assert.equal(page.data.loading, true);
  assert.deepEqual(page.data.practices.map(item => item.id), [7, 8]);
  assert.equal(page.data.activeCount, 1);
  assert.equal(page.data.customVisibleCount, 1);
  page.onVisibilityChange(event({ id: 7 }, false));
  assert.equal(page.data.customVisibleCount, 0);
  page.openEditor(event({ id: 7 }));
  page.setName(event({}, '我的修改'));
  page.setUnit(event({}, '页'));
  remote.resolve([sample]);
  await refresh;
  assert.equal(page.data.customVisibleCount, 0);
  assert.deepEqual(page.data.practices, [{
    id: 7, name: '诵读', mode: 'count', unit: '遍', archivedAt: null, hasRecords: true, showInRecords: false
  }]);
  assert.equal(page.data.name, '我的修改');
  assert.equal(page.data.locked, true);
  assert.equal(page.data.unit, '遍');
});

test('a changed account immediately replaces a cached list and ignores the previous response', async () => {
  const first = deferred(), second = deferred();
  const { page, state, storage, preferences } = create({
    getCachedPractices: owner => owner.id === 1 ? [sample] : [],
    list: owner => (owner.id === 1 ? first : second).promise
  });
  const firstRead = page.onShow();
  page.onEntryChange(event({ type: 'walking' }, false));
  page.onVisibilityChange(event({ id: 7 }, false));
  page.openEditor(event({ id: 7 }));
  state.owner = { id: 2 };
  storage.set('userOpenId', 'account-b');
  const secondRead = page.onShow();
  assert.deepEqual(page.data.practices, []);
  assert.equal(page.data.listLoaded, true);
  assert.equal(page.data.editing, false);
  second.resolve([{ ...sample, name: '其他账号' }]);
  await secondRead;
  first.resolve([sample]);
  await firstRead;
  assert.deepEqual(page.data.practices.map(item => item.name), ['其他账号']);
  assert.equal(page.data.practices[0].showInRecords, true);
  assert.equal(page.data.hiddenCount, 0);
  assert.deepEqual(preferences.getHiddenTypes(), []);
});

test('a failed refresh keeps the warm list while binding rejection discards it through the next retry', async () => {
  const { page, api } = create({
    getCachedPractices: () => [sample],
    list: async () => { throw new Error('暂时无法读取'); }
  });
  await page.onShow();
  assert.equal(page.data.practices[0].id, 7);
  assert.equal(page.data.readError, '暂时无法读取');
  page.onEntryChange(event({ type: 'walking' }, false));
  page.onRecordVisibilityChange(event({}, false));
  page.openEditor(event({ id: 7 }));
  api.list = async () => { throw Object.assign(new Error('学号绑定已变化'), { code: 'BINDING_INVALID' }); };
  await page.reload();
  assert.deepEqual(page.data.practices, []);
  assert.equal(page.data.editing, false);
  assert.equal(page.data.bound, false);
  assert.equal(page.data.recordsVisible, false);
  assert.equal(page.data.entries.find(item => item.type === 'walking').visible, false);
  page.onEntryChange(event({ type: 'learning' }, false));
  assert.equal(page.data.hiddenCount, 2);
  const retry = deferred();
  api.list = () => retry.promise;
  page.onHide();
  const shown = page.onShow();
  assert.deepEqual(page.data.practices, []);
  assert.equal(page.data.bound, false);
  retry.resolve([]);
  await shown;
  assert.equal(page.data.bound, true);
  assert.equal(page.data.hiddenCount, 2);
  assert.equal(page.data.recordsVisible, false);
});

test('definitions preserve units on rename and support archiving', async () => {
  const { page, state } = create();
  await page.onShow();
  page.openEditor(event({ id: 7 }));
  page.setMode(event({ mode: 'journal' }));
  page.setUnit(event({}, '页'));
  assert.equal(page.data.mode, 'count');
  assert.equal(page.data.unit, '遍');
  page.setName(event({}, '诵读经典'));
  await page.saveDefinition();
  assert.deepEqual(state.operations[0], { action: 'updatePractice', practiceId: 7, payload: { name: '诵读经典' } });
  await page.toggleArchive(event({ id: 7 }));
  assert.deepEqual(state.operations[1].payload, { archived: true });
});

test('creating a journal refreshes My Practices without navigating or opening the record form', async () => {
  const saved = deferred();
  const definitions = [];
  const { page, state } = create({
    list: async () => definitions,
    async save(_, operation) {
      state.operations.push(operation);
      const item = await saved.promise;
      definitions.push(item);
      return item;
    }
  });
  await page.onShow();
  page.openEditor(event());
  page.setName(event({}, ' 睡前回顾 '));
  page.setMode(event({ mode: 'journal' }));
  const saving = page.saveDefinition();
  assert.equal(page.data.busy, true);
  page.saveDefinition();
  page.closeEditor();
  assert.equal(page.data.editing, true);
  const payload = { name: '睡前回顾', mode: 'journal', unit: null };
  assert.deepEqual(state.operations, [{ action: 'createPractice', payload }]);
  saved.resolve({ ...payload, id: 8, recordCount: 0 });
  await saving;
  assert.equal(page.data.editing, false);
  assert.equal(page.data.activeCount, 1);
  assert.equal(page.data.practices[0].name, '睡前回顾');
  assert.equal(page.data.practices[0].showInRecords, true);
  assert.equal(page.data.recordContext, null);
  assert.deepEqual(state.routes, []);
});

test('one list keeps source order within each status and archived definitions can be edited and restored without opening history', async () => {
  const archived = { ...sample, recordCount: 0, archivedAt: '2020-02-02' };
  const definitions = [archived, { ...sample, id: 5 }, { ...archived, id: 2 }, { ...sample, id: 3 }];
  const { page, state } = create({ list: async (_, status) => {
    assert.equal(status, 'all');
    return definitions;
  } });
  await page.onShow();
  assert.deepEqual(page.data.practices.map(item => item.id), [5, 3, 7, 2]);
  assert.equal(page.data.activeCount, 2);
  assert.equal(page.openPractice, undefined);
  assert.deepEqual(state.routes, []);
  page.openEditor(event({ id: 7 }));
  page.setUnit(event({}, '页'));
  await page.saveDefinition();
  assert.deepEqual(state.operations[0].payload, { name: '诵读', mode: 'count', unit: '页' });
  await page.toggleArchive(event({ id: 7 }));
  assert.deepEqual(state.operations[1].payload, { archived: false });
});

test('managing practices works with an all-archived list and resets for a new account', async () => {
  const { page, state, api } = create({ list: async () => [{ ...sample, archivedAt: '2020-02-02' }] });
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
  const { page, api } = create();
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
  assert.equal(page.data.customVisibleCount, 1);
});

test('the list records a hidden active practice in place and locks its unit after the first record', async () => {
  const archived = { ...sample, id: 8, archivedAt: '2020-03-01' };
  const { page, state, api } = create({ list: async () => [{ ...sample, recordCount: 0 }, archived] });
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
  const { page, state } = create();
  await page.onShow();
  page.recordPractice(event({ id: 7 }));
  state.owner = null;
  await page.onRecordSaved({ detail: { action: 'createEntry', practiceId: 7, payload: { amount: 2 } } });
  assert.equal(page.data.recordContext, null);
  assert.equal(page.data.bound, false);
  assert.deepEqual(page.data.practices, []);
  assert.deepEqual(state.routes, []);
  assert.deepEqual(state.toasts, []);
});

test('a rejected recording clears the custom form and keeps the system preferences', async () => {
  const { page } = create();
  await page.onShow();
  page.onEntryChange(event({ type: 'learning' }, false));
  page.recordPractice(event({ id: 7 }));
  page.onRecordInvalidBinding({ detail: { message: '学号已变化' } });
  assert.equal(page.data.bound, false);
  assert.equal(page.data.recordContext, null);
  assert.deepEqual(page.data.practices, []);
  assert.equal(page.data.readError, '学号已变化');
  assert.equal(page.data.entries.find(item => item.type === 'learning').visible, false);
});

test('uncertain saves block new writes and a confirmed retry stays on My Practices', async () => {
  const { page, state, api } = create({ list: async () => [] });
  api.save = async (_, operation) => { state.pending = operation; throw new Error('未收到确认'); };
  await page.onShow();
  page.openEditor(event());
  page.setName(event({}, sample.name));
  page.setUnit(event({}, sample.unit));
  await page.saveDefinition();
  assert.equal(page.data.pendingAction, '创建功课');
  assert.deepEqual(state.pending.payload, { name: sample.name, mode: sample.mode, unit: sample.unit });
  page.closeEditor();
  page.onHide();
  await page.onShow();
  page.openEditor(event());
  assert.equal(page.data.editing, false);
  api.retry = async () => {
    state.pending = null;
    api.list = async () => [sample];
    return sample;
  };
  await page.retryPending();
  assert.equal(page.data.pendingAction, '');
  assert.equal(page.data.busy, false);
  assert.equal(page.data.practices[0].id, 7);
  assert.equal(page.data.recordContext, null);
  assert.deepEqual(state.routes, []);
});

test('unreadable pending writes block custom changes until a refresh, without blocking system switches', async () => {
  const { page, state, api } = create({ pending() { throw new Error('暂时无法读取'); } });
  await page.onShow();
  assert.equal(page.data.pendingReadFailed, true);
  page.openEditor(event());
  page.recordPractice(event({ id: 7 }));
  await page.toggleArchive(event({ id: 7 }));
  assert.equal(page.data.editing, false);
  assert.equal(page.data.recordContext, null);
  assert.deepEqual(state.operations, []);
  page.onEntryChange(event({ type: 'walking' }, false));
  assert.equal(page.data.hiddenCount, 1);
  api.pending = () => null;
  await page.onPullDownRefresh();
  assert.equal(state.stopped, 1);
  assert.equal(page.data.pendingReadFailed, false);
  assert.equal(page.data.hiddenCount, 1);
  page.recordPractice(event({ id: 7 }));
  assert.equal(page.data.recordContext.practice.id, 7);
});
