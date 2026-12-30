const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createPage } = require('./helpers/practicePage');

const miniprogramPath = path.join(__dirname, '../miniprogram');
const plain = value => JSON.parse(JSON.stringify(value));
const SETTINGS_URL = '/pages/practiceSettings/practiceSettings';

function harness({ recordsVisible = true, custom } = {}) {
  const storage = new Map([['userOpenId', 'owner-a'], ['practice_records_visible_v1:account:owner-a', recordsVisible]]);
  const readFailures = new Map(), writeFailures = new Map();
  const calls = { toast: [], navigateTo: [], switchTab: [], writes: [], forms: [], sitting: 0 };
  const wx = {
    getStorageSync(key) {
      if (readFailures.has(key)) throw readFailures.get(key);
      return structuredClone(storage.get(key));
    },
    setStorageSync(key, value) {
      calls.writes.push({ key, value: structuredClone(value) });
      if (writeFailures.has(key)) throw writeFailures.get(key);
      storage.set(key, structuredClone(value));
    },
    removeStorageSync(key) { storage.delete(key); },
    showToast: value => calls.toast.push(value),
    navigateTo: value => calls.navigateTo.push(value),
    switchTab: value => calls.switchTab.push(value)
  };
  const modules = new Map();
  function loadModule(name) {
    const filename = path.basename(name);
    if (filename === 'practiceAuth.js') return { getOwner: custom ? custom.getOwner : () => null };
    if (filename === 'practiceApi.js') return { sameOwner: (a, b) => !!a && a === b,
      assertOwner: owner => assert.equal(owner, custom.getOwner()) };
    if (['practiceConfig.js', 'cloudApi.js'].includes(filename)) return {};
    if (modules.has(filename)) return modules.get(filename);
    assert.ok(['customPracticeApi.js', 'customPracticeHistory.js', 'practicePreferences.js', 'practiceEntry.js', 'practiceDay.js', 'dateUtil.js', 'instantSceneApi.js', 'instantSceneCatalog.js'].includes(filename), `Unexpected shared module: ${name}`);
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(miniprogramPath, 'utils', filename), 'utf8'), {
      module, exports: module.exports, require: loadModule, wx, console
    }, { filename });
    if (filename === 'customPracticeApi.js') Object.assign(module.exports, custom);
    modules.set(filename, module.exports);
    return module.exports;
  }
  const preferences = loadModule('practicePreferences.js'), entry = loadModule('practiceEntry.js');
  function loadPage(pageName) {
    let definition;
    const stubs = {
      'checkin.js': {}, 'contentSec.js': {}, 'homeCheckin.js': {}, 'dailyWisdom.js': { DEFAULT_QUOTE: '每日金句' },
      'dateUtil.js': {}, 'bijingRecordSync.js': {}, 'homeBackfill.js': { data: {}, methods: {} },
      'practiceDay.js': require('../miniprogram/utils/practiceDay.js'),
      'practiceSitting.js': {},
      'practiceApi.js': {}, 'practiceQueue.js': {}, 'practiceAuth.js': { getOwner: () => ({ openid: storage.get('userOpenId') }) },
      'practiceConfig.js': { practicesEnabled: true }
    };
    function pageRequire(name) {
      const base = path.basename(name);
      if (['practicePreferences.js', 'practiceEntry.js', 'customPracticeApi.js', 'customPracticeHistory.js', 'instantSceneApi.js', 'instantSceneCatalog.js'].includes(base)) return loadModule(base);
      if (base === 'practicePage.js') {
        const filename = path.join(miniprogramPath, 'pages/practices/practicePage.js');
        const module = { exports: {} };
        vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
          module, exports: module.exports, require: pageRequire, wx, console, Date
        }, { filename });
        return module.exports;
      }
      assert.ok(Object.hasOwn(stubs, base), `Unexpected page dependency: ${name}`);
      return stubs[base];
    }
    const filename = path.join(miniprogramPath, 'pages', pageName, `${pageName}.js`);
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
      require: pageRequire, Page(value) { definition = value; }, wx, console, Date
    }, { filename });
    return { ...definition, data: structuredClone(definition.data),
      setData(values) { Object.assign(this.data, values); },
      openCheckinModal() { calls.sitting++; },
      openSittingForm() { calls.sitting++; },
      openForm(type) { calls.forms.push(type); } };
  }
  return { storage, calls, preferences, entry, customApi: loadModule('customPracticeApi.js'), readFailures, writeFailures, loadPage,
    changeAccount(openid) { if (openid === undefined) storage.delete('userOpenId'); else storage.set('userOpenId', openid); } };
}

const select = (page, type) => page.selectPracticeEntry({ detail: { type } });
function open(h, pageName) {
  const page = h.loadPage(pageName);
  if (pageName === 'index') page.openPracticePicker();
  else page.choosePractice();
  return page;
}

test('the records page and both pickers have one shared My Practices entry, including the empty state', () => {
  const template = file => fs.readFileSync(path.join(miniprogramPath, file + '.wxml'), 'utf8');
  const home = template('pages/practices/practices');
  const picker = template('components/practice-picker/practice-picker');
  const entry = template('templates/practiceEntryPicker');
  const filters = template('pages/practices/practiceDialogs');
  const links = home.match(/<navigator\b[^>]*>\s*<text>我的功课<\/text>/g) || [];
  assert.equal(links.length, 1);
  assert.ok(links[0].includes(`url="${SETTINGS_URL}"`));
  assert.doesNotMatch(links[0], /wx:if|wx:elif/);
  assert.doesNotMatch(home, /bindtap="openPracticeSettings"|\/subpackages\/custom/);
  assert.equal((picker.match(/class="practice-picker-settings"/g) || []).length, 1);
  assert.match(picker, /bindtap="onSettings">\s*<text>我的功课<\/text>/);
  assert.match(entry, /bindsettings="openEntrySettings"/);
  assert.match(filters, /bindsettings="openPracticeSettings"/);
  assert.doesNotMatch(entry, /bindcustom=/);
});

for (const pageName of ['index', 'practices', 'practiceHistory']) {
  test(`${pageName}: every visible practice opens the corresponding form from the scrollable picker`, () => {
    const h = harness();
    for (const { type } of h.preferences.PRACTICES) {
      const page = open(h, pageName);
      assert.equal(page.data.showEntryPicker, true);
      assert.deepEqual(plain(page.data.entryOptions), plain(h.preferences.PRACTICES));
      select(page, type);
      assert.equal(page.data.showEntryPicker, false);
      if (type === 'sitting') assert.equal(h.calls.sitting, 1);
      else if (pageName === 'index') {
        assert.equal(h.storage.get('practiceRecordEntry'), type);
        assert.equal(h.calls.switchTab.at(-1).url, '/pages/practices/practices');
      } else assert.equal(h.calls.forms.at(-1), type);
    }
  });

  test(`${pageName}: My Practices remains reachable when all entries are hidden`, () => {
    const h = harness();
    h.preferences.saveHiddenTypes(h.preferences.PRACTICES.map(item => item.type));
    const settings = open(h, pageName);
    assert.deepEqual(plain(settings.data.entryOptions), []);
    settings.openEntrySettings();
    assert.deepEqual(plain(h.calls.navigateTo), [{ url: SETTINGS_URL }]);
    assert.equal(settings.data.showEntryPicker, false);
  });

  test(`${pageName}: stale selections and closed pickers cannot open a form or navigate`, () => {
    const h = harness();
    h.preferences.saveHiddenTypes(['sitting', 'walking', 'instant', 'learning']);
    const page = open(h, pageName);
    assert.deepEqual(plain(page.data.entryOptions.map(item => item.type)), ['kindness', 'clapping', 'observation']);
    h.preferences.saveHiddenTypes(['kindness']);
    select(page, 'kindness');
    select(page, 'clapping');
    let stale = open(h, pageName);
    h.changeAccount('owner-b');
    select(stale, 'observation');
    assert.match(h.calls.toast.at(-1).title, /账号已变化/);
    stale = open(h, pageName);
    h.changeAccount(undefined);
    stale.openEntrySettings();
    const closed = open(h, pageName);
    closed.closeEntryPicker();
    closed.openEntrySettings();
    assert.deepEqual(h.calls.forms, []);
    assert.equal(h.calls.sitting, 0);
    assert.deepEqual(h.calls.switchTab, []);
    assert.deepEqual(h.calls.navigateTo, []);
    assert.equal(h.storage.has('practiceRecordEntry'), false);
  });
}

test('unreadable account, failed home entry storage and failed navigation show a retry hint', () => {
  const h = harness();
  h.readFailures.set('userOpenId', new Error('账号存储不可用'));
  const page = open(h, 'practices');
  assert.equal(page.data.showEntryPicker, false);
  assert.match(h.calls.toast.at(-1).title, /重试/);
  h.readFailures.clear();
  h.writeFailures.set('practiceRecordEntry', new Error('存储已满'));
  select(open(h, 'index'), 'observation');
  assert.match(h.calls.toast.at(-1).title, /重试/);
  assert.deepEqual(h.calls.switchTab, []);
  h.writeFailures.clear();
  select(open(h, 'index'), 'walking');
  h.calls.switchTab.at(-1).fail();
  assert.equal(h.storage.has('practiceRecordEntry'), false);
  assert.match(h.calls.toast.at(-1).title, /重试/);
});

test('the home entry respects the current record visibility preference', () => {
  const h = harness();
  const page = open(h, 'index');
  assert.equal(page.data.showEntryPicker, true);
  page.closeEntryPicker();
  h.preferences.saveRecordsVisible(false);
  page.openPracticePicker();
  assert.equal(page.data.showEntryPicker, false);
});

test('home opens count and journal forms once on the records tab, even while it refreshes', async () => {
  const practices = [{ id: 7, name: '诵读', unit: '遍', mode: 'count' }, { id: 8, name: '日记', unit: null, mode: 'journal' }];
  const records = createPage({ screen: 'home', customList: () => practices });
  records.customApi.recentEntries = async () => [];
  const owner = records.customApi.getOwner();
  const h = harness({ custom: records.customApi });
  h.changeAccount(owner.openid);
  for (const practice of practices) {
    const index = open(h, 'index');
    await new Promise(resolve => setImmediate(resolve));
    select(index, 'custom-' + practice.id);
    assert.equal(index.data.showEntryPicker, false);
    assert.ok(!index.data.recordContext);
    assert.equal(h.calls.switchTab.at(-1).url, '/pages/practices/practices');
    records.storage.practiceRecordEntry = h.storage.get('practiceRecordEntry');
    records.page.onShow();
    assert.deepEqual(plain(records.page.data.recordContext), { owner, practice });
    assert.equal(records.page.data.showForm, false);
    assert.equal(records.storage.practiceRecordEntry, undefined);
    if (practice.mode === 'count') {
      records.customApi.recentEntries = async (_, id) => id === practice.id
        ? [{ id: 1, amount: 3, occurredAt: '2026-10-31 10:00:00', displayDate: records.page.data.displayToday }] : [];
      await records.page.onRecordSaved();
      assert.equal(records.page.data.homeCards.find(card => card.practiceId === practice.id).value, 3);
      assert.equal(records.page.data.recentRecords[0].practiceId, practice.id);
    } else records.page.closeRecordForm();
    assert.equal(records.page.data.recordContext, null);
    records.page.onHide();
    records.page.onShow();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(records.page.data.recordContext, null);
    records.page.onHide();
  }
  assert.equal(h.calls.switchTab.length, 2);
});

test('the records tab discards shortcuts for changed bindings or hidden practices and preserves an open draft', async () => {
  const { page, storage, calls, customApi } = createPage({ screen: 'home',
    customList: () => [{ id: 7, name: '诵读', unit: '遍', recordCount: 0 }] });
  const owner = customApi.getOwner();
  await customApi.list(owner, 'active');
  storage.practiceRecordEntry = { owner: { ...owner, bindingVersion: 'old' }, practiceId: 7 };
  page.onShow();
  assert.equal(page.data.recordContext, null);
  assert.match(calls.toast.at(-1).title, /绑定已变化/);
  page.onHide();
  storage.practiceRecordEntry = { owner, practiceId: 7 };
  customApi.setPracticeVisible(owner, 7, false);
  page.onShow();
  assert.equal(page.data.recordContext, null);
  assert.equal(storage.practiceRecordEntry, undefined);
  page.openForm('walking');
  page.onFormValue({ detail: { value: '15' } });
  page.onHide();
  customApi.setPracticeVisible(owner, 7, true);
  storage.practiceRecordEntry = { owner, practiceId: 7 };
  page.onShow();
  assert.equal(page.data.recordContext, null);
  assert.equal(page.data.showForm, true);
  assert.equal(page.data.formValue, '15');
  assert.equal(storage.practiceRecordEntry, undefined);
  page.onHide();
});

test('personal options open locally on records, and stale or closed pickers cannot open a form or navigate', async () => {
  let finish;
  let owner = { openid: 'owner-a', studentNumber: 'BJ1', bindingVersion: 'v1' };
  const h = harness({ custom: { getOwner: () => owner, sameOwner: (a, b) => a === b,
    list: (expected, status) => {
      assert.equal(expected, owner);
      assert.equal(status, 'active');
      return new Promise(resolve => { finish = resolve; });
    } } });
  const result = [{ id: 7, name: '诵读', unit: '遍' }, { id: 9, name: '旧功课', archivedAt: '2026-01-01' }];
  const page = open(h, 'practices');
  assert.equal(page.data.showEntryPicker, true);
  assert.equal(page.data.entryLoading, true);
  assert.deepEqual(plain(page.data.entryOptions), []);
  finish(result);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.data.entryLoading, false);
  assert.deepEqual(plain(page.data.entryOptions), [...plain(h.preferences.PRACTICES),
    { type: 'custom-7', name: '诵读', mode: 'count', unit: '遍', practiceId: 7 }]);
  select(page, 'custom-7');
  assert.equal(page.data.showEntryPicker, false);
  assert.deepEqual(plain(page.data.recordContext), { owner, practice: { id: 7, name: '诵读', mode: 'count', unit: '遍' } });
  assert.equal(h.calls.navigateTo.length, 0);
  page.closeRecordForm();
  assert.equal(page.data.recordContext, null);
  const changed = open(h, 'index');
  finish(result);
  await new Promise(resolve => setImmediate(resolve));
  h.customApi.setPracticeVisible(owner, 7, false);
  select(changed, 'custom-7');
  assert.ok(!changed.data.recordContext);
  const hidden = open(h, 'index');
  finish(result);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(plain(hidden.data.entryOptions), plain(h.preferences.PRACTICES));
  h.customApi.setPracticeVisible(owner, 7, true);
  const stale = open(h, 'index');
  finish(result);
  await new Promise(resolve => setImmediate(resolve));
  owner = { ...owner, bindingVersion: 'v2' };
  select(stale, 'custom-7');
  assert.ok(!stale.data.recordContext);
  assert.equal(h.calls.navigateTo.length, 0);
  assert.equal(h.calls.switchTab.length, 0);
  const closed = open(h, 'practices');
  closed.closeEntryPicker();
  finish(result);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(plain(closed.data.entryOptions), []);
});

test('a warm picker shows both lists immediately, filters current preferences and keeps cached options when offline', async () => {
  const owner = { openid: 'owner-a', studentNumber: 'BJ1', bindingVersion: 'v1' };
  let cached = [{ id: 7, name: '诵读', unit: '遍' }, { id: 8, name: '读书', unit: '页' }];
  let fail;
  const h = harness({ custom: { getOwner: () => owner, getCachedActivePractices: () => cached,
    list: () => new Promise((resolve, reject) => { fail = reject; }) } });
  h.preferences.saveHiddenTypes(['sitting']);
  h.customApi.setPracticeVisible(owner, 8, false);
  const system = plain(h.preferences.getVisiblePractices());
  const page = open(h, 'practices');
  const combined = [...system, { type: 'custom-7', name: '诵读', mode: 'count', unit: '遍', practiceId: 7 }];
  assert.deepEqual(plain(page.data.entryOptions), combined);
  assert.equal(page.data.entryLoading, false);
  fail(new Error('offline'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(plain(page.data.entryOptions), combined);
  assert.match(page.data.entryHint, /上次/);
  cached = [];
  const empty = open(h, 'index');
  assert.deepEqual(plain(empty.data.entryOptions), system);
  assert.equal(empty.data.entryLoading, false);
});

test('a failed cold read releases system options and a revoked binding removes previously displayed personal options', async () => {
  let owner = { openid: 'owner-a', studentNumber: 'BJ1', bindingVersion: 'v1' };
  let cached = null, fail;
  const h = harness({ custom: { getOwner: () => owner, getCachedActivePractices: () => cached,
    list: () => new Promise((resolve, reject) => { fail = reject; }) } });
  const cold = open(h, 'index');
  fail(new Error('offline'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cold.data.entryLoading, false);
  assert.deepEqual(plain(cold.data.entryOptions), plain(h.preferences.PRACTICES));
  assert.match(cold.data.entryHint, /重试/);
  cached = [{ id: 7, name: '诵读', unit: '遍' }];
  const revoked = open(h, 'practices');
  assert.equal(revoked.data.entryOptions.at(-1).practiceId, 7);
  cached = null;
  fail(Object.assign(new Error('绑定已失效'), { code: 'BINDING_INVALID' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(plain(revoked.data.entryOptions), plain(h.preferences.PRACTICES));
  const changed = open(h, 'practices');
  owner = { ...owner, bindingVersion: 'v2' };
  fail(new Error('绑定已变化'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(changed.data.showEntryPicker, false);
});

test('recording picker switches to four columns above six distinct practices and keeps its scroll height in sync', () => {
  const filename = path.join(miniprogramPath, 'components/practice-picker/practice-picker.js');
  let definition;
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { Component(value) { definition = value; } }, { filename });
  const picker = { data: {}, setData(patch) { Object.assign(this.data, patch); } };
  const setOptions = (options, entry) => definition.observers['options, entry'].call(picker, options, entry);
  const six = harness().preferences.PRACTICES.slice(0, 6);
  const custom = { type: 'custom-7', name: '诵读', practiceId: 7, unit: '遍' };
  setOptions([...six, six[0]], true);
  assert.equal(picker.data.fourColumns, false);
  assert.equal(picker.data.listHeight, 3 * 100 + 2 * 16);
  setOptions([...six, custom], true);
  assert.equal(picker.data.fourColumns, true);
  assert.equal(picker.data.listHeight, 2 * 100 + 16);
  assert.ok(picker.data.displayOptions.every(option => option.hint === ''));
  setOptions([{ type: 'all' }, ...six, custom], false);
  assert.equal(picker.data.fourColumns, false);
  assert.equal(picker.data.listHeight, 5 * 132 + 4 * 16);
});
