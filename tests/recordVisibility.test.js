const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const miniprogram = path.join(__dirname, '../miniprogram');
const keyFor = openid => openid === undefined || openid === null || openid === ''
  ? 'practice_records_visible_v1:guest'
  : `practice_records_visible_v1:account:${encodeURIComponent(openid)}`;
const changeEvent = value => ({ detail: { value } });
const selectTab = tab => ({ currentTarget: { dataset: { tab } } });
const cueEvent = (stage, value) => ({ currentTarget: { dataset: { stage } }, detail: { value } });

function harness() {
  const storage = new Map([['userOpenId', 'oz-owner']]);
  const readFailures = new Map(), writeFailures = new Map();
  const calls = { writes: [], updates: [], toast: [], navigateTo: [], tabs: [], modals: [], refreshTabBars: 0 };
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
    switchTab(options) { calls.tabs.push(options); },
    showModal(options) { calls.modals.push(options); },
    showToast(value) { calls.toast.push({ ...value }); },
    navigateTo(value) { calls.navigateTo.push({ ...value }); }
  };
  let app = { refreshTabBars() { calls.refreshTabBars++; } };
  const quietConsole = { log() {}, warn() {}, error() {} };
  const modules = new Map();
  function shared(name) {
    const file = path.basename(name);
    if (modules.has(file)) return modules.get(file);
    const module = { exports: {} };
    const filename = path.join(miniprogram, 'utils', file);
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
      module, exports: module.exports, require: shared, wx, console: quietConsole, setTimeout, clearTimeout
    }, { filename });
    modules.set(file, module.exports);
    return module.exports;
  }
  const preferences = shared('practicePreferences.js');
  function launch(options = { path: 'pages/index/index', scene: 1001, query: {} }) {
    const filename = path.join(miniprogram, 'app.js');
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
      App(value) { app = value; }, wx, console: quietConsole,
      require(name) { return name === './utils/practicePreferences.js' ? preferences : {}; }
    }, { filename });
    app.onLaunch(options);
    app.onShow(options);
    return app;
  }
  function openPage(name) {
    let definition;
    const filename = path.join(miniprogram, 'pages', name, `${name}.js`);
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
      require(request) {
        const file = path.basename(request);
        if (['practicePreferences.js', 'practiceEntry.js', 'timerCues.js'].includes(file)) return shared(file);
        if (file === 'customPractices.js') return { data: {}, showCustomPractices() {} };
        if (file === 'homeBackfill.js') return { data: {}, methods: {} };
        if (file === 'checkin.js') return { subscribeSyncState: () => () => {} };
        if (file === 'homeCheckin.js') return { getCheckinDay: () => '2026-12-15' };
        if (file === 'dailyWisdom.js') return { DEFAULT_QUOTE: '静心', watchDailyWisdom: () => () => {} };
        if (file === 'dateUtil.js') return { watchBusinessDate: () => () => {} };
        return {};
      },
      Page(value) { definition = value; }, getApp: () => app, wx, console: quietConsole,
      setInterval: () => 1, clearInterval() {}
    }, { filename });
    const page = { ...definition, data: structuredClone(definition.data),
      setData(value) { calls.updates.push(structuredClone(value)); Object.assign(this.data, value); } };
    for (const method of ['getUserData', 'initHomeBackfill', 'stopHomeBackfill', 'refreshBackfillSelection', 'watchBijingRecordSync',
      'refreshCheckinDefaults', 'refreshCheckinRecords', 'generateCalendar', 'refreshCheckinsFromCloud', 'syncUserCheckinData']) {
      page[method] = () => {};
    }
    if (name === 'index') page.getUserOpenId = () => new Promise(() => {});
    return page;
  }
  function enterSitting() {
    const page = openPage('index');
    page.onLoad({});
    page.onShow();
    return page;
  }
  return { page: openPage('practiceSettings'), openPage, launch, enterSitting, preferences, storage, readFailures, writeFailures, calls, wx,
    changeAccount(value) {
      if (value === undefined) storage.delete('userOpenId');
      else storage.set('userOpenId', value);
    } };
}

test('record settings show record visibility on by default and do not save just by opening', () => {
  const h = harness();
  assert.equal(h.page.data.recordsVisible, true);
  h.page.onShow();
  assert.equal(h.page.data.recordsVisible, true);
  assert.deepEqual(h.calls.writes, []);
  assert.equal(h.calls.refreshTabBars, 0);
});

test('record settings switch immediately saves each direction, refreshes navigation and survives reopening', () => {
  const h = harness();
  h.page.onShow();
  h.page.onRecordVisibilityChange(changeEvent(false));
  assert.equal(h.page.data.recordsVisible, false);
  assert.equal(h.storage.get(keyFor('oz-owner')), false);
  assert.equal(h.calls.refreshTabBars, 1);
  const reopened = h.openPage('practiceSettings');
  reopened.onShow();
  assert.equal(reopened.data.recordsVisible, false);
  reopened.onRecordVisibilityChange(changeEvent(true));
  assert.equal(reopened.data.recordsVisible, true);
  assert.equal(h.storage.get(keyFor('oz-owner')), true);
  assert.equal(h.calls.refreshTabBars, 2);
  const openedAgain = h.openPage('practiceSettings');
  openedAgain.onShow();
  assert.equal(openedAgain.data.recordsVisible, true);
  assert.deepEqual(h.calls.writes, [
    { key: keyFor('oz-owner'), value: false }, { key: keyFor('oz-owner'), value: true }
  ]);
  assert.deepEqual(h.calls.toast, []);
});

test('record settings reload the current account on showing and keep logout preferences separate', () => {
  const h = harness();
  h.page.onShow();
  h.page.onRecordVisibilityChange(changeEvent(false));
  h.changeAccount('oz-other');
  h.page.onShow();
  assert.equal(h.page.data.recordsVisible, true);
  h.changeAccount(undefined);
  h.page.onShow();
  assert.equal(h.page.data.recordsVisible, true);
  h.page.onRecordVisibilityChange(changeEvent(false));
  assert.equal(h.storage.get(keyFor(undefined)), false);
  h.changeAccount('oz-other');
  h.page.onShow();
  assert.equal(h.page.data.recordsVisible, true);
  h.changeAccount('oz-owner');
  h.page.onShow();
  assert.equal(h.page.data.recordsVisible, false);
  assert.equal(h.storage.has(keyFor('oz-other')), false);
});

test('a stale record settings gesture cannot write into a new account or logged out identity', () => {
  for (const nextAccount of ['oz-other', undefined]) {
    const h = harness();
    h.storage.set(keyFor('oz-owner'), false);
    h.page.onShow();
    h.changeAccount(nextAccount);
    h.page.onRecordVisibilityChange(changeEvent(false));
    assert.equal(h.page.data.recordsVisible, true);
    assert.equal(h.calls.writes.length, 0);
    assert.equal(h.storage.get(keyFor('oz-owner')), false);
    assert.equal(h.storage.has(keyFor(nextAccount)), false);
    assert.equal(h.calls.refreshTabBars, 0);
    assert.match(h.calls.toast.at(-1).title, /账号已变化/);
    h.page.onRecordVisibilityChange(changeEvent(false));
    assert.equal(h.storage.get(keyFor(nextAccount)), false);
    assert.equal(h.calls.refreshTabBars, 1);
  }
});

test('a failed record settings save restores the previous visible state and leaves navigation unchanged', () => {
  for (const previous of [false, true]) {
    const h = harness();
    h.storage.set(keyFor('oz-owner'), previous);
    h.page.onShow();
    h.writeFailures.set(keyFor('oz-owner'), new Error('本机存储已满'));
    const updatesBefore = h.calls.updates.length;
    h.page.onRecordVisibilityChange(changeEvent(!previous));
    assert.deepEqual(h.calls.updates.slice(updatesBefore).map(update => update.recordsVisible), [!previous, previous]);
    assert.equal(h.page.data.recordsVisible, previous);
    assert.equal(h.storage.get(keyFor('oz-owner')), previous);
    assert.equal(h.calls.refreshTabBars, 0);
    assert.match(h.calls.toast.at(-1).title, /未能保存/);
    assert.equal(h.calls.toast.at(-1).icon, 'none');
  }
});

test('record settings account read failures keep the switch off and cannot write guest preferences', () => {
  const h = harness();
  h.storage.set(keyFor(undefined), true);
  h.readFailures.set('userOpenId', new Error('账号缓存不可用'));
  h.page.onShow();
  assert.equal(h.page.data.recordsVisible, false);
  h.page.onRecordVisibilityChange(changeEvent(true));
  assert.equal(h.page.data.recordsVisible, false);
  assert.equal(h.calls.writes.length, 0);
  assert.equal(h.storage.get(keyFor(undefined)), true);
  assert.equal(h.calls.refreshTabBars, 0);
  assert.ok(h.calls.toast.length);
});

test('Me has one unified settings entry that keeps all preferences accessible when records are hidden', () => {
  const template = fs.readFileSync(path.join(miniprogram, 'pages/me/me.wxml'), 'utf8');
  const entries = template.match(/<view\b[^>]*bindtap="goToSettings"[^>]*>/g) || [];
  assert.equal(entries.length, 1);
  assert.doesNotMatch(entries[0], /wx:if|wx:elif/);
  assert.match(template, /<text[^>]*>设置<\/text>/);
  assert.doesNotMatch(template, /goToPracticeSettings|goToTimerSettings/);
  assert.doesNotMatch(template, /recordsVisible|onRecordVisibilityChange|显示记录|功课入口设置/);
  const h = harness();
  const me = h.openPage('me');
  assert.equal(me.onRecordVisibilityChange, undefined);
  for (const visible of [false, true]) {
    h.storage.set(keyFor('oz-owner'), visible);
    me.goToSettings();
  }
  const settings = h.openPage('settings');
  const settingsTemplate = fs.readFileSync(path.join(miniprogram, 'pages/settings/settings.wxml'), 'utf8');
  assert.equal((settingsTemplate.match(/bindtap="goToPracticeSettings"/g) || []).length, 1);
  assert.match(settingsTemplate, /<text class="settings-label">我的功课<\/text>/);
  assert.doesNotMatch(settingsTemplate, /goToTimerSettings|\/subpackages\/custom|onRecordVisibilityChange/);
  assert.match(settingsTemplate, /默认打开页面/);
  assert.match(settingsTemplate, /静坐觉察/);
  assert.match(settingsTemplate, /bindchange="selectCue"/);
  assert.match(settingsTemplate, /bindtap="previewCue"/);
  assert.match(settingsTemplate, /data-tab="sitting"[^>]*bindtap="selectLaunchTab"/);
  assert.match(settingsTemplate, /data-tab="records"[^>]*bindtap="selectLaunchTab"[^>]*disabled="\{\{!recordsVisible\}\}"/);
  settings.goToPracticeSettings();
  assert.deepEqual(h.calls.navigateTo, [
    { url: '/pages/settings/settings' },
    { url: '/pages/settings/settings' },
    { url: '/pages/practiceSettings/practiceSettings' }
  ]);
});

test('settings offer both original bells, chime and vibration independently for each stage', () => {
  const h = harness();
  const settings = h.openPage('settings');
  settings.onShow();
  const [start, end] = settings.data.cueRows;
  assert.equal(start.label, '起坐铃声');
  assert.equal(end.label, '下坐铃声');
  assert.deepEqual(Array.from(start.options), ['起坐原声（默认）', '下坐原声', '引磬声', '仅震动（3次）']);
  assert.deepEqual(Array.from(end.options), ['起坐原声', '下坐原声（默认）', '引磬声', '仅震动（3次）']);
  assert.equal(start.index, 0);
  assert.equal(end.index, 1);
  assert.deepEqual(h.calls.writes, []);
  settings.selectCue(cueEvent('start', '2'));
  settings.selectCue(cueEvent('end', 3));
  assert.deepEqual(h.storage.get('timer_cues_v1:account:oz-owner'), { start: 'chime', end: 'vibrate' });
  const reopened = h.openPage('settings');
  reopened.onShow();
  assert.deepEqual(Array.from(reopened.data.cueRows, row => row.index), [2, 3]);
  assert.equal(reopened.data.cueRows[1].previewLabel, '试震');
  h.changeAccount(undefined);
  reopened.selectCue(cueEvent('start', 1));
  assert.match(h.calls.toast.at(-1).title, /账号已变化/);
  assert.equal(h.storage.has('timer_cues_v1:guest'), false);
  assert.deepEqual(Array.from(reopened.data.cueRows, row => row.index), [0, 1]);
  reopened.selectCue(cueEvent('start', 1));
  assert.deepEqual(h.storage.get('timer_cues_v1:guest'), { start: 'end', end: 'end' });
});

test('failed cue writes keep the saved selection and cue read errors leave launch settings usable', () => {
  const h = harness();
  const settings = h.openPage('settings');
  const key = 'timer_cues_v1:account:oz-owner';
  h.storage.set(key, { start: 'chime', end: 'end' });
  settings.onShow();
  h.writeFailures.set(key, new Error('no space'));
  settings.selectCue(cueEvent('start', 3));
  assert.match(h.calls.toast.at(-1).title, /未能保存/);
  assert.equal(settings.data.cueRows[0].index, 2);
  h.readFailures.set(key, new Error('storage unavailable'));
  settings.onShow();
  assert.equal(settings.data.cueReadError, true);
  assert.equal(settings.data.cueRows.length, 0);
  settings.selectLaunchTab(selectTab('records'));
  assert.equal(settings.data.launchTab, 'records');
});

test('preview plays on request, stops when switching or leaving and ignores stale callbacks', () => {
  const h = harness();
  const settings = h.openPage('settings');
  const plays = [];
  let vibrations = 0;
  h.wx.vibrateLong = () => { vibrations++; };
  h.wx.createInnerAudioContext = () => ({
    onError(callback) { this.error = callback; },
    onEnded(callback) { this.ended = callback; },
    play() { plays.push(this); },
    destroy() { this.destroyed = true; }
  });
  settings.onShow();
  settings.selectCue(cueEvent('start', 2));
  assert.equal(plays.length, 0);
  settings.previewCue(cueEvent('start'));
  assert.equal(plays[0].src, '/modules/timer/audio/引磬声.mp3');
  settings.previewCue(cueEvent('end'));
  assert.equal(plays[0].destroyed, true);
  plays[0].error();
  assert.deepEqual(h.calls.toast, []);
  assert.equal(settings.data.previewStage, 'end');
  settings.previewCue(cueEvent('end'));
  assert.equal(plays[1].destroyed, true);
  assert.equal(settings.data.previewStage, '');
  settings.previewCue(cueEvent('start'));
  plays[2].ended();
  assert.equal(plays[2].destroyed, true);
  settings.previewCue(cueEvent('end'));
  settings.selectCue(cueEvent('end', 3));
  assert.equal(plays[3].destroyed, true);
  assert.equal(vibrations, 0);
  settings.previewCue(cueEvent('end'));
  assert.equal(vibrations, 1);
  assert.equal(plays.length, 4);
  settings.previewCue(cueEvent('start'));
  settings.onHide();
  settings.onUnload();
  assert.equal(plays[4].destroyed, true);
  assert.equal(settings.data.previewStage, '');
  assert.equal(h.calls.writes.length, 2);
});

test('preview plays three extended vibrations and can be stopped without a late fallback', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness();
  const settings = h.openPage('settings');
  const pulses = [];
  h.wx.vibrateLong = options => pulses.push(options);
  h.wx.vibrateShort = () => pulses.push('short');
  settings.onShow();
  settings.selectCue(cueEvent('start', 3));
  const preview = () => settings.previewCue(cueEvent('start'));
  preview();
  assert.equal(settings.data.previewStage, 'start');
  assert.equal(pulses.length, 1);
  for (const delay of [400, 1000, 400, 1000, 400]) t.mock.timers.tick(delay);
  assert.equal(pulses.length, 6);
  assert.equal(settings.data.previewStage, 'start');
  t.mock.timers.tick(400);
  assert.equal(settings.data.previewStage, '');

  for (const stop of [preview, () => settings.onHide(), () => settings.selectCue(cueEvent('start', 0))]) {
    preview();
    const count = pulses.length;
    stop();
    pulses.at(-1).fail();
    t.mock.timers.tick(4000);
    assert.equal(pulses.length, count);
    assert.equal(settings.data.previewStage, '');
  }
  assert.deepEqual(h.calls.toast, []);
});

test('launch preference defaults to sitting and saves both choices locally by account', () => {
  const h = harness();
  const settings = h.openPage('settings');
  settings.onShow();
  assert.equal(settings.data.launchTab, 'sitting');
  assert.deepEqual(h.calls.writes, []);
  h.launch();
  h.enterSitting();
  assert.equal(h.calls.tabs.length, 0);
  settings.selectLaunchTab(selectTab('records'));
  assert.equal(settings.data.launchTab, 'records');
  assert.equal(h.calls.tabs.length, 0, 'selection does not dismiss settings');
  const reopened = h.openPage('settings');
  reopened.onShow();
  assert.equal(reopened.data.launchTab, 'records');
  for (const account of ['oz-other', undefined]) {
    h.changeAccount(account);
    reopened.onShow();
    assert.equal(reopened.data.launchTab, 'sitting');
  }
  h.changeAccount('oz-owner');
  reopened.onShow();
  assert.equal(reopened.data.launchTab, 'records');
  reopened.selectLaunchTab(selectTab('sitting'));
  h.launch();
  h.enterSitting();
  assert.equal(h.calls.tabs.length, 0);
  assert.equal(h.preferences.getLaunchSettings().launchTab, 'sitting');
});

test('records opens once per plain cold launch even while identity and cloud refresh are pending', () => {
  const h = harness();
  h.preferences.saveLaunchTab('records');
  const app = h.launch();
  const home = h.enterSitting();
  assert.equal(home.data.openingRecords, true);
  assert.deepEqual(h.calls.tabs.map(item => item.url), ['/pages/practices/practices']);
  home.onHide();
  home.onShow();
  assert.equal(home.data.openingRecords, false, 'a manual tab switch can show sitting');
  app.onHide();
  app.onShow();
  home.onShow();
  h.enterSitting();
  assert.equal(h.calls.tabs.length, 1, 'neither foregrounding nor page recreation redirects');
  h.launch();
  h.enterSitting();
  assert.equal(h.calls.tabs.length, 2);
});

test('hiding the records tab temporarily falls back to sitting without losing the preference', () => {
  const h = harness();
  h.preferences.saveLaunchTab('records');
  h.page.onShow();
  h.page.onRecordVisibilityChange(changeEvent(false));
  const settings = h.openPage('settings');
  settings.onShow();
  assert.equal(settings.data.recordsVisible, false);
  assert.equal(settings.data.launchTab, 'sitting');
  h.launch();
  assert.equal(h.enterSitting().data.openingRecords, false);
  assert.equal(h.calls.tabs.length, 0);
  h.page.onRecordVisibilityChange(changeEvent(true));
  settings.onShow();
  assert.equal(settings.data.launchTab, 'records');
  h.launch();
  h.enterSitting();
  assert.equal(h.calls.tabs.length, 1);
});

test('links and shared pages never redirect a later visit to the sitting tab', () => {
  for (const options of [
    { path: 'pages/daily/daily1', scene: 1007 }, { path: 'pages/practices/practices' },
    { path: 'pages/timer/timer' }, { path: 'pages/index/index', query: { from: 'share' } },
    { path: 'pages/index/index', scene: 1008 }
  ]) {
    const h = harness();
    h.preferences.saveLaunchTab('records');
    h.launch(options);
    assert.equal(h.enterSitting().data.openingRecords, false);
    assert.equal(h.calls.tabs.length, 0, JSON.stringify(options));
  }
});

test('pending timer results and explicit sitting actions take priority over the records preference', () => {
  for (const [key, value] of [
    ['timerCompletionNotice', '倒计时已结束，2分钟已存本机'],
    ['homeBackfillIntent', { account: 'oz-owner' }],
    ['practiceSittingEntry', true]
  ]) {
    const h = harness();
    h.preferences.saveLaunchTab('records');
    h.storage.set(key, value);
    h.launch();
    const home = h.enterSitting();
    assert.equal(home.data.openingRecords, false);
    assert.equal(h.calls.tabs.length, 0, key);
    if (key === 'timerCompletionNotice') assert.equal(h.calls.modals[0].content, value);
    if (key === 'practiceSittingEntry') assert.equal(home.data.showCheckinModal, true);
  }
});

test('a failed launch switch reveals sitting and never retries on manual navigation', () => {
  const h = harness();
  h.preferences.saveLaunchTab('records');
  h.launch();
  const home = h.enterSitting();
  h.calls.tabs[0].fail();
  assert.equal(home.data.openingRecords, false);
  assert.match(h.calls.toast.at(-1).title, /记录页打开失败/);
  home.onShow();
  assert.equal(h.calls.tabs.length, 1);
});

test('launch falls back safely on unreadable entry state, and ignores another account’s backfill', () => {
  for (const key of [keyFor('oz-owner'), 'homeBackfillIntent', 'practiceSittingEntry']) {
    const h = harness();
    h.preferences.saveLaunchTab('records');
    h.readFailures.set(key, new Error('storage unavailable'));
    h.launch();
    assert.equal(h.enterSitting().data.openingRecords, false);
    assert.equal(h.calls.tabs.length, 0, key);
  }
  const h = harness();
  h.preferences.saveLaunchTab('records');
  h.storage.set('homeBackfillIntent', { account: 'oz-other' });
  h.launch();
  h.enterSitting();
  assert.equal(h.calls.tabs[0].url, '/pages/practices/practices');
});

test('launch settings reject stale gestures and recover from failed writes and unreadable storage', () => {
  const h = harness();
  const settings = h.openPage('settings');
  settings.onShow();
  h.changeAccount('oz-other');
  settings.selectLaunchTab(selectTab('records'));
  assert.equal(h.calls.writes.length, 0);
  assert.match(h.calls.toast.at(-1).title, /账号已变化/);
  settings.selectLaunchTab(selectTab('records'));
  const key = h.calls.writes[0].key;
  h.writeFailures.set(key, new Error('no space'));
  settings.selectLaunchTab(selectTab('sitting'));
  assert.match(h.calls.toast.at(-1).title, /未能保存/);
  assert.equal(settings.data.launchTab, 'records');
  h.readFailures.set(key, new Error('storage unavailable'));
  settings.onShow();
  assert.equal(settings.data.readError, true);
  h.launch();
  assert.equal(h.enterSitting().data.openingRecords, false);
  assert.equal(h.calls.tabs.length, 0);
});

test('home refreshes record visibility when it returns and when the current login changes', () => {
  const h = harness();
  const home = h.openPage('index');
  home.onShow();
  assert.equal(home.data.recordsVisible, true);
  h.storage.set(keyFor('oz-owner'), false);
  home.onShow();
  assert.equal(home.data.recordsVisible, false);
  h.changeAccount('oz-other');
  home.checkUserInfoStatus(false);
  assert.equal(home.data.recordsVisible, true);
  h.changeAccount('oz-owner');
  home.checkUserInfoStatus(false);
  assert.equal(home.data.recordsVisible, false);
  h.preferences.saveRecordsVisible(true);
  home.onShow();
  assert.equal(home.data.recordsVisible, true);
  assert.ok(h.calls.refreshTabBars >= 5);
});
