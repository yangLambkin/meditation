const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../miniprogram');

function setupWx({ owner = { openid: 'wx_u1', studentNumber: 'BJ001', bindingVersion: '1' }, failStorage = false, requests } = {}) {
  const storage = new Map();
  if (owner) {
    storage.set('userOpenId', owner.openid);
    storage.set('userInfo', {
      _openid: owner.openid,
      bijingBound: true,
      bijingStudentNumber: owner.studentNumber,
      bijingBindingVersion: owner.bindingVersion
    });
    storage.set(`bijingStatus_${owner.openid}`, {
      account: owner.openid,
      binding: {
        bijingBound: true,
        bijingStudentNumber: owner.studentNumber,
        bijingBindingVersion: owner.bindingVersion
      }
    });
  }
  const toasts = [];
  const navigations = [];
  const modals = [];
  let vibrateCount = 0;

  global.wx = {
    getStorageSync: (k) => storage.has(k) ? storage.get(k) : '',
    setStorageSync: (k, v) => {
      if (failStorage) throw new Error('storage full');
      storage.set(k, v);
    },
    removeStorageSync: (k) => storage.delete(k),
    showToast: (opt) => toasts.push(opt),
    showModal: (opt) => {
      modals.push(opt);
      if (opt.success) opt.success({ confirm: true });
    },
    showActionSheet: (opt) => {
      if (opt.success) opt.success({ tapIndex: 0 });
    },
    showShareMenu: () => {},
    stopPullDownRefresh: () => {},
    navigateTo: (opt) => navigations.push(opt.url),
    switchTab: (opt) => navigations.push(`tab:${opt.url}`),
    vibrateShort: () => { vibrateCount += 1; },
    request: (opt) => {
      if (requests) return requests(opt);
      opt.success({ statusCode: 200, data: { success: true, data: {} }, header: {} });
    }
  };
  global.getApp = () => null;
  global.getCurrentPages = () => [];

  const clearModules = () => {
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(ROOT)) delete require.cache[key];
    }
  };
  clearModules();

  let pageConfig = null;
  global.Page = (cfg) => { pageConfig = cfg; };

  return {
    storage,
    toasts,
    navigations,
    modals,
    vibrateCount: () => vibrateCount,
    clearModules,
    loadPage: (rel) => {
      pageConfig = null;
      require(path.join(ROOT, rel));
      const inst = {
        ...pageConfig,
        data: JSON.parse(JSON.stringify(pageConfig.data)),
        setData(patch) { Object.assign(this.data, patch); }
      };
      return inst;
    },
    switchOwner(next) {
      storage.set('userOpenId', next.openid);
      storage.set('userInfo', {
        _openid: next.openid,
        bijingBound: true,
        bijingStudentNumber: next.studentNumber,
        bijingBindingVersion: next.bindingVersion
      });
      storage.set(`bijingStatus_${next.openid}`, {
        account: next.openid,
        binding: {
          bijingBound: true,
          bijingStudentNumber: next.studentNumber,
          bijingBindingVersion: next.bindingVersion
        }
      });
    }
  };
}

function makeDay(date = '2026-12-30', overrides = {}) {
  return {
    date,
    version: 1,
    totalLitCells: 2,
    visibleCapacity: 20,
    activeSceneCount: 1,
    hiddenRecordedCount: 0,
    hasCustomOrder: false,
    reflection: '',
    scenes: [
      { sceneKey: 'washing', name: '刷牙洗漱', iconKey: 'washing', category: 'high', isCustom: false, isHidden: false, isDeleted: false, sortOrder: 0, maxCells: 3, effectiveMaxCells: 3, litCells: 2 },
      { sceneKey: 'eating', name: '吃饭', iconKey: 'eating', category: 'high', isCustom: false, isHidden: false, isDeleted: false, sortOrder: 1, maxCells: 10, effectiveMaxCells: 10, litCells: 0 }
    ],
    hiddenRecordedItems: [],
    legacySummary: { recordCount: 0, totalCount: 0 },
    ...overrides
  };
}

test('instantSceneApi persists locally before upload, coalesces rapid edits, and guards stale responses', async () => {
  const sent = [];
  let releaseFirst;
  const firstCall = new Promise((r) => { releaseFirst = r; });

  const env = setupWx({
    requests: (opt) => {
      sent.push({ url: opt.url, method: opt.method, payload: opt.data, key: opt.header['Idempotency-Key'] });
      if (sent.length === 1) {
        firstCall.then(() => opt.success({ statusCode: 200, header: {}, data: { success: true, data: makeDay('2026-12-30', { version: 2, totalLitCells: 3 }) } }));
        return;
      }
      opt.success({ statusCode: 200, header: {}, data: { success: true, data: makeDay('2026-12-30', { version: 3, totalLitCells: 4 }) } });
    }
  });

  const api = require(path.join(ROOT, 'utils/instantSceneApi.js'));
  const auth = require(path.join(ROOT, 'utils/practiceAuth.js'));
  const owner = auth.getOwner();

  const d1 = makeDay('2026-12-30');
  api.stageDayChange(owner, '2026-12-30', d1, { updatesByKey: { washing: 3 } });
  const pending1 = api.getPendingDay(owner, '2026-12-30');
  assert.equal(pending1.updatesByKey.washing, 3);

  const flushing = api.flushDate(owner, '2026-12-30');
  // User taps again while first upload is still in flight
  api.stageDayChange(owner, '2026-12-30', makeDay('2026-12-30'), { updatesByKey: { eating: 1 } });
  releaseFirst();
  const r1 = await flushing;
  assert.equal(r1.synced, false);
  assert.equal(r1.stale, true);

  // Outbox keeps newer change with bumped expectedVersion=2 and new requestId
  const pending2 = api.getPendingDay(owner, '2026-12-30');
  assert.equal(pending2.expectedVersion, 2);
  assert.equal(pending2.updatesByKey.eating, 1);
  assert.notEqual(pending2.requestId, pending1.requestId);

  const r2 = await api.flushDate(owner, '2026-12-30');
  assert.equal(r2.synced, true);
  assert.equal(api.getPendingDay(owner, '2026-12-30'), null);
  assert.equal(sent.length, 2);
});

test('instantSceneApi isolates pending outbox by account and rejects failed local persistence', () => {
  const env = setupWx({ failStorage: true });
  const api = require(path.join(ROOT, 'utils/instantSceneApi.js'));
  const auth = require(path.join(ROOT, 'utils/practiceAuth.js'));
  const owner = auth.getOwner();
  assert.throws(() => api.stageDayChange(owner, '2026-12-30', makeDay(), { updatesByKey: { washing: 3 } }), /未能保存到本机/);

  const env2 = setupWx();
  const api2 = require(path.join(ROOT, 'utils/instantSceneApi.js'));
  const auth2 = require(path.join(ROOT, 'utils/practiceAuth.js'));
  const ownerA = auth2.getOwner();
  api2.stageDayChange(ownerA, '2026-12-30', makeDay(), { updatesByKey: { washing: 3 } });
  assert.deepEqual(api2.getPendingDates(ownerA), ['2026-12-30']);

  env2.switchOwner({ openid: 'wx_u2', studentNumber: 'BJ002', bindingVersion: '1' });
  const ownerB = auth2.getOwner();
  assert.deepEqual(api2.getPendingDates(ownerB), []);
});

test('instantAwareness increments by 1, caps without resetting, supports minus/edit/clear', () => {
  const env = setupWx();
  const page = env.loadPage('subpackages/instant/pages/instantAwareness/instantAwareness.js');
  page._visible = true;
  page._owner = require(path.join(ROOT, 'utils/practiceAuth.js')).getOwner();
  page.data.bound = true;
  page.data.date = '2026-12-30';
  page.data.dateLabel = '12月30日';
  page.applyDaySnapshot(makeDay('2026-12-30'));
  page.scheduleFlush = () => {};

  // washing starts at 2/3 -> tap +1 -> 3/3
  page.incrementScene({ currentTarget: { dataset: { key: 'washing' } } });
  assert.equal(page.data.scenes[0].litCells, 3);
  assert.equal(page.data.totalLitCells, 3);
  assert.equal(env.vibrateCount(), 1);

  // tapping again at cap 3/3 does NOT wrap to 0
  page.incrementScene({ currentTarget: { dataset: { key: 'washing' } } });
  assert.equal(page.data.scenes[0].litCells, 3);
  assert.match(env.toasts.at(-1).title, /已达上限 3 次/);

  // quick -1 reduces back to 2
  page.decrementScene({ currentTarget: { dataset: { key: 'washing' } } });
  assert.equal(page.data.scenes[0].litCells, 2);

  // clear single scene via long-press editor resets only that scene
  page.openSceneEditor({ currentTarget: { dataset: { key: 'washing' } } });
  page.clearSingleScene();
  assert.equal(page.data.scenes[0].litCells, 0);
  assert.equal(page.data.totalLitCells, 0);
  assert.equal(page.data.activeSceneCount, 0);
  assert.equal(page.confirmClearDay, undefined);
});

test('instantAwareness omits clear button, saved label, and Beijing time tip (moved to settings)', async () => {
  const awWxml = fs.readFileSync(path.join(ROOT, 'subpackages/instant/pages/instantAwareness/instantAwareness.wxml'), 'utf8');
  const awJs = fs.readFileSync(path.join(ROOT, 'subpackages/instant/pages/instantAwareness/instantAwareness.js'), 'utf8');
  const stWxml = fs.readFileSync(path.join(ROOT, 'subpackages/instant/pages/instantSceneSettings/instantSceneSettings.wxml'), 'utf8');

  assert.doesNotMatch(awWxml, /confirmClearDay|pill-clear|>清空</);
  assert.doesNotMatch(awWxml, /北京时间|点击卡片 \+1 次|boundary-tip/);
  assert.doesNotMatch(awWxml, /class="date-bar"|date-picker|prevDay|nextDay|onPickDate|editing-date-bar/);
  assert.match(awWxml, /summary-date-text/);
  assert.match(awWxml, /wx:if="\{\{isPastDate\}\}" class="summary-date-tag"/);
  assert.match(awWxml, /class="scene-name-row"/);
  assert.doesNotMatch(awWxml, /class="scene-right"/);
  assert.doesNotMatch(awWxml, /[⌃⌄]/);
  assert.match(awWxml, /reflection-chevron/);
  assert.match(awWxml, /bindtap="saveReflection"/);
  assert.doesNotMatch(awJs, /syncText:\s*'已保存'/);
  assert.match(stWxml, /北京时间 02:00 切换新的一天/);

  const env = setupWx({
    requests: (opt) => {
      if (opt.url.includes('/instant/scenes/days/')) {
        opt.success({ statusCode: 200, header: {}, data: { success: true, data: makeDay('2026-12-30') } });
        return;
      }
      opt.success({ statusCode: 200, header: {}, data: { success: true, data: makeDay('2026-12-30', { version: 2, totalLitCells: 3 }) } });
    }
  });
  const page = env.loadPage('subpackages/instant/pages/instantAwareness/instantAwareness.js');
  page._visible = true;
  const today = require(path.join(ROOT, 'utils/practiceDay.js')).getPracticeDate();
  const yesterday = require(path.join(ROOT, 'utils/dateUtil.js')).addBusinessDays(today, -1);
  page.onLoad({ date: today });
  assert.equal(page.data.isPastDate, false);
  page.onLoad({ date: yesterday });
  assert.equal(page.data.isPastDate, true);
  page.onLoad({ date: today });
  assert.equal(page.data.isPastDate, false);
  page.data.date = '2026-12-30';
  await page.loadDay('2026-12-30', { force: true });
  assert.equal(page.data.syncStatus, 'idle');
  assert.equal(page.data.syncText, '');

  page.scheduleFlush = () => {};
  page.incrementScene({ currentTarget: { dataset: { key: 'washing' } } });
  await page.flushNow();
  assert.equal(page.data.syncStatus, 'idle');
  assert.equal(page.data.syncText, '');
});

test('instantAwareness saveReflection persists locally before upload and handles failure/clean state', async () => {
  let requestsSent = 0;
  let shouldFailRequest = false;
  const env = setupWx({
    requests: (opt) => {
      requestsSent += 1;
      if (shouldFailRequest) {
        opt.fail({ errMsg: 'network error' });
        return;
      }
      opt.success({
        statusCode: 200,
        header: {},
        data: { success: true, data: makeDay('2026-12-30', { version: 2, reflection: opt.data.reflection }) }
      });
    }
  });
  const page = env.loadPage('subpackages/instant/pages/instantAwareness/instantAwareness.js');
  page._visible = true;
  page._owner = require(path.join(ROOT, 'utils/practiceAuth.js')).getOwner();
  page.data.bound = true;
  page.data.date = '2026-12-30';
  page.applyDaySnapshot(makeDay('2026-12-30'));
  page.scheduleFlush = () => {};

  // Clean click skips network call and confirms saved
  await page.saveReflection();
  assert.equal(requestsSent, 0);
  assert.equal(env.toasts.at(-1).title, '已保存');

  // Typing sets dirty, saveReflection commits and uploads immediately
  page.onReflectionInput({ detail: { value: '今天刷牙时醒来了' } });
  assert.equal(page.data.reflectionDirty, true);
  // Active draft is not clobbered by background snapshot update
  page.applyDaySnapshot(makeDay('2026-12-30', { reflection: '旧内容' }));
  assert.equal(page.data.reflection, '今天刷牙时醒来了');

  await page.saveReflection();
  if (page._reflectionTimer) clearTimeout(page._reflectionTimer);
  assert.equal(requestsSent, 1);
  assert.equal(page.data.reflectionDirty, false);
  assert.equal(page.data.reflectionSaving, false);
  assert.equal(page.data.syncStatus, 'idle');
  assert.equal(env.toasts.at(-1).title, '已保存');

  // Upload failure reports local persistence honestly without claiming synced
  shouldFailRequest = true;
  page.onReflectionInput({ detail: { value: '离线感悟' } });
  await page.saveReflection();
  assert.equal(page.data.reflectionDirty, true);
  assert.equal(page.data.syncStatus, 'error');
  assert.equal(env.toasts.at(-1).title, '已存本机，稍后重试同步');

  // Local persistence failure refuses to report success or trigger upload
  let failUploads = 0;
  const failEnv = setupWx({
    failStorage: true,
    requests: () => { failUploads += 1; }
  });
  const failPage = failEnv.loadPage('subpackages/instant/pages/instantAwareness/instantAwareness.js');
  failPage._visible = true;
  failPage._owner = require(path.join(ROOT, 'utils/practiceAuth.js')).getOwner();
  failPage.data.bound = true;
  failPage.data.date = '2026-12-30';
  failPage.applyDaySnapshot(makeDay('2026-12-30'));
  failPage.onReflectionInput({ detail: { value: '保存失败内容' } });
  await failPage.saveReflection();
  assert.equal(failUploads, 0);
  assert.equal(failPage.data.reflectionDirty, true);
  assert.match(failEnv.toasts.at(-1).title, /未能保存到本机|感悟保存失败/);
});

test('all instant scene SVG icons exist with explicit theme stroke and no currentColor', () => {
  setupWx();
  const cat = require(path.join(ROOT, 'utils/instantSceneCatalog.js'));
  assert.equal(cat.ICON_OPTIONS.length, 24);
  for (const item of cat.ICON_OPTIONS) {
    const filePath = path.join(ROOT, cat.iconPath(item.key).replace(/^\//, ''));
    const svg = fs.readFileSync(filePath, 'utf8');
    assert.match(svg, /width="24" height="24" viewBox="0 0 24 24"/, item.key);
    assert.doesNotMatch(svg, /currentColor/, item.key);
    assert.match(svg, /#8b7142/, item.key);
  }
});

test('instantSceneCatalog defaults match differentiated capacities totaling 91', () => {
  setupWx();
  const cat = require(path.join(ROOT, 'utils/instantSceneCatalog.js'));
  assert.equal(cat.PRESET_SCENES.length, 16);
  assert.equal(cat.PRESET_SCENES.reduce((sum, s) => sum + s.maxCells, 0), 91);
  const defaultScene = cat.PRESET_SCENES.find(s => s.sceneKey === 'streak_24h');
  assert.equal(defaultScene.name, '默认');
  assert.equal(defaultScene.maxCells, 10);
  for (const key of ['work', 'walking', 'parenting', 'focus', 'talk']) {
    assert.equal(cat.PRESET_SCENES.find(s => s.sceneKey === key).maxCells, 10, key);
  }
});

test('instantSceneSettings supports sorting actions and resetting default order', async () => {
  let lastOrderPayload = null;
  const baseScenes = [
    { sceneKey: 'washing', name: '刷牙洗漱', iconKey: 'washing', category: 'high', isCustom: false, isHidden: false, isDeleted: false, maxCells: 10, sortOrder: 0, defaultOrder: 0 },
    { sceneKey: 'eating', name: '吃饭', iconKey: 'eating', category: 'high', isCustom: false, isHidden: true, isDeleted: false, maxCells: 10, sortOrder: 1, defaultOrder: 1 },
    { sceneKey: 'walking', name: '走路', iconKey: 'walking', category: 'high', isCustom: false, isHidden: false, isDeleted: false, maxCells: 10, sortOrder: 2, defaultOrder: 2 }
  ];
  const env = setupWx({
    requests: (opt) => {
      if (opt.url.includes('/order')) {
        lastOrderPayload = opt.data;
        opt.success({ statusCode: 200, header: {}, data: { success: true, data: { scenes: baseScenes, hasCustomOrder: !opt.data.reset } } });
        return;
      }
      opt.success({ statusCode: 200, header: {}, data: { success: true, data: { scenes: baseScenes, hasCustomOrder: false } } });
    }
  });
  const page = env.loadPage('subpackages/instant/pages/instantSceneSettings/instantSceneSettings.js');
  page._owner = require(path.join(ROOT, 'utils/practiceAuth.js')).getOwner();
  page.applySceneList({ scenes: baseScenes, hasCustomOrder: false });

  page.startSorting();
  page.moveSortItem({ currentTarget: { dataset: { index: 2, dir: 'top' } } });
  assert.deepEqual(page.data.sortDraft.map(s => s.sceneKey), ['walking', 'washing', 'eating']);

  await page.saveSorting();
  assert.deepEqual(lastOrderPayload, { sceneKeys: ['walking', 'washing', 'eating'] });

  page.startSorting();
  page.previewResetOrder();
  await page.saveSorting();
  assert.deepEqual(lastOrderPayload, { reset: true });
});

test('practicePage routes instant to instantAwareness and loads new stats paradigm', async () => {
  const env = setupWx({
    requests: (opt) => {
      if (opt.url.includes('/instant/scenes/stats')) {
        opt.success({
          statusCode: 200, header: {},
          data: {
            success: true,
            data: {
              period: 'month', month: '2026-12', year: '2026', sceneKey: null,
              totalCount: 15, sceneTotalCount: 11, legacyTotalCount: 4,
              practiceDays: 3, activeSceneCount: 2,
              byScene: [
                { sceneKey: 'washing', name: '刷牙洗漱', iconKey: 'washing', category: 'high', isCustom: false, isHidden: false, isDeleted: false, totalCount: 8, activeDays: 3 },
                { sceneKey: 'eating', name: '吃饭', iconKey: 'eating', category: 'high', isCustom: false, isHidden: true, isDeleted: false, totalCount: 3, activeDays: 1 },
                { sceneKey: 'walking', name: '走路', iconKey: 'walking', category: 'high', isCustom: false, isHidden: false, isDeleted: false, totalCount: 0, activeDays: 0 }
              ],
              daily: [{ date: '2026-12-30', value: 15, recordCount: 2, activeSceneCount: 2 }],
              months: []
            }
          }
        });
        return;
      }
      if (opt.url.includes('/instant/scenes/days')) {
        opt.success({
          statusCode: 200, header: {},
          data: {
            success: true,
            data: {
              month: '2026-12', date: null, sceneKey: null, page: 1, pageSize: 40, total: 1,
              days: [{ date: '2026-12-30', totalLitCells: 11, activeSceneCount: 2, reflection: '', items: [{ sceneKey: 'washing', name: '刷牙洗漱', iconKey: 'washing', litCells: 8, maxCells: 10, isCustom: false, isHidden: false, isDeleted: false }], legacySummary: { recordCount: 1, totalCount: 4 } }],
              legacyRecords: [{ id: 9, recordDate: '2026-12-30', displayDate: '2026-12-30', occurredAt: '2026-12-30 07:00:00', count: 4, reflection: '旧' }]
            }
          }
        });
        return;
      }
      opt.success({ statusCode: 200, header: {}, data: { success: true, data: { scenes: [], hasCustomOrder: false } } });
    }
  });

  const createPracticePage = require(path.join(ROOT, 'pages/practices/practicePage.js'));
  const home = createPracticePage('home');
  home.data = JSON.parse(JSON.stringify(home.data));
  home.setData = (p) => Object.assign(home.data, p);
  home.data.displayToday = '2026-12-30';
  home.data.homeCards = [{ type: 'instant', name: '即刻觉察', unit: '次', value: 0 }];
  home._customEntries = [];
  home._homeCardAccount = require(path.join(ROOT, 'utils/practicePreferences.js')).currentAccountKey();
  home._homeCardOwner = JSON.stringify(require(path.join(ROOT, 'utils/practiceAuth.js')).getOwner());
  home.openPracticeCard({ currentTarget: { dataset: { type: 'instant' } } });
  assert.match(env.navigations.at(-1), /\/subpackages\/instant\/pages\/instantAwareness\/instantAwareness\?date=2026-12-30/);

  const hist = createPracticePage('history');
  hist.data = JSON.parse(JSON.stringify(hist.data));
  hist.setData = (p) => Object.assign(hist.data, p);
  hist.data.type = 'instant';
  hist.data.month = '2026-12';
  hist.data.year = '2026';
  hist.data.view = 'stats';
  hist.data.statsPeriod = 'month';
  hist._visible = true;
  hist._generation = 1;
  hist._history = { owner: require(path.join(ROOT, 'utils/practiceAuth.js')).getOwner(), current: () => true };

  await hist.loadInstantStats(1);
  assert.equal(hist.data.instantStats.totalCount, 15);
  assert.equal(hist.data.instantStats.activeSceneCount, 2);
  assert.equal(hist.data.instantRanking.length, 2);
  assert.equal(hist.data.instantZeroScenes.length, 1);
  assert.equal(hist.data.instantZeroScenes[0].sceneKey, 'walking');
  // Toggle ranking sort to 'days'
  hist.changeInstantRankSort({ currentTarget: { dataset: { sort: 'days' } } });
  assert.equal(hist.data.instantRanking[0].sceneKey, 'washing');

  // Detail view loads scene capsules + legacy record lookup
  await hist.loadInstantDays(1, 1);
  hist.data.instantMode = true;
  assert.equal(hist.data.instantDayCards.length, 1);
  assert.equal(hist.findRecord('instant:9').quantity, 4);
});

test('instantAwareness summary date picker switches dates, persists past mode on return, and returns to today', async () => {
  const awWxml = fs.readFileSync(path.join(ROOT, 'subpackages/instant/pages/instantAwareness/instantAwareness.wxml'), 'utf8');
  assert.match(awWxml, /class="summary-picker"/);
  assert.match(awWxml, /class="summary-date-caret"/);
  assert.match(awWxml, /class="summary-today-btn"/);
  assert.match(awWxml, /回今天/);
  assert.match(awWxml, /bindchange="onPickBackfillDate"/);
  assert.match(awWxml, /bindtap="returnToToday"/);
  assert.doesNotMatch(awWxml, /class="backfill-footer"/);

  const requestedDates = [];
  const env = setupWx({
    requests: (opt) => {
      const m = opt.url.match(/\/instant\/scenes\/days\/([^?]+)/);
      const date = m ? decodeURIComponent(m[1]) : '2026-12-30';
      requestedDates.push(date);
      opt.success({ statusCode: 200, header: {}, data: { success: true, data: makeDay(date, { totalLitCells: date.endsWith('29') ? 1 : 2 }) } });
    }
  });

  const page = env.loadPage('subpackages/instant/pages/instantAwareness/instantAwareness.js');
  page._visible = true;
  const practiceDay = require(path.join(ROOT, 'utils/practiceDay.js'));
  const dateUtil = require(path.join(ROOT, 'utils/dateUtil.js'));
  const today = practiceDay.getPracticeDate();
  const yesterday = dateUtil.addBusinessDays(today, -1);
  const tomorrow = dateUtil.addBusinessDays(today, 1);

  page.onLoad({});
  assert.equal(page.data.date, today);
  assert.equal(page.data.isPastDate, false);

  // Rejects future date and invalid input
  await page.onPickBackfillDate({ detail: { value: tomorrow } });
  await page.onPickBackfillDate({ detail: { value: 'invalid' } });
  assert.equal(page.data.date, today);
  assert.equal(requestedDates.length, 0);

  // Clears stale sync status from previous date when switching to backfill date
  page.setData({ syncStatus: 'error', syncText: '待同步 · 重试' });
  await page.onPickBackfillDate({ detail: { value: yesterday } });
  assert.equal(page.data.date, yesterday);
  assert.equal(page.data.isPastDate, true);
  assert.equal(page._isHistoryEdit, true);
  assert.equal(page.data.syncStatus, 'idle');
  assert.equal(page.data.syncText, '');
  assert.equal(requestedDates.at(-1), yesterday);

  // Simulates returning from scene settings: stays on the selected past date
  page.onShow();
  assert.equal(page.data.date, yesterday);
  assert.equal(page.data.isPastDate, true);

  // Returns cleanly to today and clears history edit flag
  await page.returnToToday();
  assert.equal(page.data.date, today);
  assert.equal(page.data.isPastDate, false);
  assert.equal(page._isHistoryEdit, false);
  page.onHide();
});

test('instantAwareness switches card cells immediately when maxCells drops below stale effectiveMaxCells and keeps overflow lit', () => {
  const env = setupWx();
  const page = env.loadPage('subpackages/instant/pages/instantAwareness/instantAwareness.js');
  page._visible = true;
  page.data.bound = true;
  page.data.date = '2026-12-30';

  page.applyDaySnapshot(makeDay('2026-12-30', {
    scenes: [
      { sceneKey: 'work', name: '工作', iconKey: 'work', category: 'high', isCustom: false, isHidden: false, isDeleted: false, sortOrder: 0, maxCells: 10, effectiveMaxCells: 20, litCells: 6 },
      { sceneKey: 'walking', name: '走路', iconKey: 'walking', category: 'high', isCustom: false, isHidden: false, isDeleted: false, sortOrder: 1, maxCells: 10, effectiveMaxCells: 20, litCells: 12 },
      { sceneKey: 'eating', name: '吃饭', iconKey: 'eating', category: 'high', isCustom: false, isHidden: false, isDeleted: false, sortOrder: 2, maxCells: 10, effectiveMaxCells: 20, litCells: 0 }
    ]
  }));

  const [work, walking, eating] = page.data.scenes;
  // Stale snapshot 20 is ignored when current litCells <= new maxCells (10)
  assert.equal(work.effectiveMaxCells, 10);
  assert.equal(work.cells.length, 10);
  assert.equal(work.cells.filter(Boolean).length, 6);
  assert.equal(work.cellCols, 10);
  assert.equal(work.isFull, false);

  // Overflowing litCells (12 > 10) stay visible without truncation
  assert.equal(walking.effectiveMaxCells, 12);
  assert.equal(walking.cells.length, 12);
  assert.equal(walking.cells.filter(Boolean).length, 12);
  assert.equal(walking.cellCols, 10);
  assert.equal(walking.isFull, true);

  assert.equal(eating.effectiveMaxCells, 10);
  assert.equal(eating.cells.length, 10);
  assert.equal(eating.cells.filter(Boolean).length, 0);
  assert.equal(page.data.visibleCapacity, 30);

  const awWxml = fs.readFileSync(path.join(ROOT, 'subpackages/instant/pages/instantAwareness/instantAwareness.wxml'), 'utf8');
  assert.match(awWxml, /\{\{item\.litCells\}\}\/\{\{item\.maxCells\}\}/);
  assert.doesNotMatch(awWxml, /\{\{item\.litCells\}\}\/\{\{item\.effectiveMaxCells\}\}/);
});
