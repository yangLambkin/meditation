const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../miniprogram');

function makeCanvasStub() {
  const ops = [];
  const ctx = {
    font: '16px sans-serif',
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    textAlign: 'left',
    textBaseline: 'top',
    save: () => ops.push(['save']),
    restore: () => ops.push(['restore']),
    scale: (x, y) => ops.push(['scale', x, y]),
    beginPath: () => ops.push(['beginPath']),
    closePath: () => ops.push(['closePath']),
    moveTo: () => {},
    lineTo: () => {},
    quadraticCurveTo: () => {},
    clip: () => {},
    fill: () => ops.push(['fill', ctx.fillStyle]),
    stroke: () => ops.push(['stroke', ctx.strokeStyle]),
    fillRect: (...args) => ops.push(['fillRect', ...args]),
    clearRect: (...args) => ops.push(['clearRect', ...args]),
    fillText: (text, x, y) => ops.push(['fillText', text, x, y]),
    measureText: (text) => ({ width: Array.from(String(text || '')).reduce((sum, ch) => sum + (ch.charCodeAt(0) > 127 ? 18 : 10), 0) }),
    createLinearGradient: () => ({ addColorStop: () => {} })
  };
  const canvas = {
    width: 500,
    height: 400,
    getContext: (type) => (type === '2d' ? ctx : null)
  };
  return { canvas, ctx, ops };
}

function setupWx({
  owner = { openid: 'wx_u1', studentNumber: 'BJ001', bindingVersion: '1' },
  userInfo = {},
  userNickname = '晨光',
  unlockedBadges = [],
  requests,
  canvasEnabled = true,
  wisdomContent = '行住坐卧，皆是道场。'
} = {}) {
  const storage = new Map();
  if (owner) {
    storage.set('userOpenId', owner.openid);
    storage.set('userInfo', {
      _openid: owner.openid,
      nickName: userNickname,
      bijingBound: true,
      bijingStudentNumber: owner.studentNumber,
      bijingBindingVersion: owner.bindingVersion,
      ...userInfo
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
  if (userNickname) storage.set('userNickname', userNickname);
  if (unlockedBadges.length) {
    const key = owner ? `userBadges_${owner.openid}` : 'userBadges_guest';
    storage.set(key, unlockedBadges.reduce((acc, item) => {
      acc[item.id] = { isUnlocked: true, unlockTime: Date.now() };
      return acc;
    }, {}));
  }

  const navigations = [];
  let shareMenuArgs = null;
  let wisdomCalls = 0;
  const canvases = {
    '#instantShareCoverCanvas': makeCanvasStub()
  };

  global.wx = {
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ''),
    setStorageSync: (k, v) => storage.set(k, v),
    removeStorageSync: (k) => storage.delete(k),
    showToast: () => {},
    showModal: () => {},
    showShareMenu: (opt) => { shareMenuArgs = opt; },
    stopPullDownRefresh: () => {},
    redirectTo: (opt) => navigations.push(`redirect:${opt.url}`),
    navigateTo: (opt) => navigations.push(opt.url),
    switchTab: (opt) => navigations.push(`tab:${opt.url}`),
    nextTick: (fn) => setImmediate(fn),
    cloud: {
      callFunction: ({ name }) => {
        if (name === 'getRandomWisdom') {
          wisdomCalls += 1;
          return Promise.resolve({ result: { success: true, data: { _id: 'w1', content: wisdomContent } } });
        }
        return Promise.resolve({ result: { success: false } });
      }
    },
    request: (opt) => {
      if (requests) return requests(opt);
      opt.success({ statusCode: 200, header: {}, data: { success: true, data: {} } });
    },
    ...(canvasEnabled ? {
      createSelectorQuery: () => {
        let sel = '';
        const query = {
          in: () => query,
          select: (s) => { sel = s; return query; },
          fields: () => query,
          exec: (cb) => {
            const stub = canvases[sel];
            cb(stub ? [{ node: stub.canvas, width: stub.canvas.width, height: stub.canvas.height }] : [null]);
          }
        };
        return query;
      },
      canvasToTempFilePath: (opt) => {
        opt.success({ tempFilePath: `/tmp/export_${opt.destWidth}x${opt.destHeight}.png` });
      }
    } : {})
  };
  global.getApp = () => null;
  global.getCurrentPages = () => [];

  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(ROOT)) delete require.cache[key];
  }

  let pageConfig = null;
  global.Page = (cfg) => { pageConfig = cfg; };

  return {
    storage,
    navigations,
    canvases,
    getShareMenuArgs: () => shareMenuArgs,
    getWisdomCalls: () => wisdomCalls,
    loadPage: (rel) => {
      pageConfig = null;
      require(path.join(ROOT, rel));
      return {
        ...pageConfig,
        data: JSON.parse(JSON.stringify(pageConfig.data)),
        setData(patch, cb) {
          Object.assign(this.data, patch);
          if (typeof cb === 'function') cb();
        }
      };
    }
  };
}

function makeDay(date = '2026-12-30', overrides = {}) {
  return {
    date,
    version: 2,
    totalLitCells: 11,
    visibleCapacity: 63,
    activeSceneCount: 4,
    hiddenRecordedCount: 1,
    hasCustomOrder: false,
    reflection: '这是私人感悟，绝对不应出现在分享链接里',
    scenes: [
      { sceneKey: 'washing', name: '刷牙洗漱', iconKey: 'washing', category: 'high', isCustom: false, sortOrder: 0, maxCells: 3, effectiveMaxCells: 3, litCells: 3 },
      { sceneKey: 'work', name: '工作', iconKey: 'work', category: 'high', isCustom: false, sortOrder: 3, maxCells: 8, effectiveMaxCells: 8, litCells: 5 },
      { sceneKey: 'custom_tea', name: '饮茶:静坐', iconKey: 'tea', category: 'custom', isCustom: true, sortOrder: 16, maxCells: 12, effectiveMaxCells: 12, litCells: 2 },
      { sceneKey: 'eating', name: '吃饭', iconKey: 'eating', category: 'high', isCustom: false, sortOrder: 1, maxCells: 3, effectiveMaxCells: 3, litCells: 0 }
    ],
    hiddenRecordedItems: [
      { sceneKey: 'walk_old', name: '午间散步', iconKey: 'walking', isCustom: true, isHidden: true, maxCells: 2, effectiveMaxCells: 2, litCells: 1 }
    ],
    legacySummary: { recordCount: 1, totalCount: 4 },
    ...overrides
  };
}

test('instantShare encodes and decodes personal stats safely without private fields', () => {
  setupWx();
  const instantShare = require(path.join(ROOT, 'subpackages/instant/utils/instantShare.js'));

  const snapshot = instantShare.buildShareSnapshot({
    rawDay: makeDay('2026-12-30'),
    date: '2026-12-30',
    today: '2026-12-30',
    userName: '  晨光\n行者  ',
    userAvatar: '/images/avatar.png',
    highestLevelBadge: { id: 'level-3', name: 'LV3.修行中' },
    quote: '把心安放在当下，100% 觉察。'
  });

  assert.equal(snapshot.userName, '晨光 行者');
  assert.equal(snapshot.userAvatar, '');
  assert.equal(snapshot.badgeName, 'LV3.修行中');
  assert.equal(snapshot.progressPercent, 17);
  assert.equal(snapshot.month, undefined);
  assert.equal(snapshot.allTime, undefined);
  assert.equal(snapshot.topScenes[0].sceneKey, 'work');
  assert.equal(snapshot.topScenes[0].litCells, 5);
  assert.equal(snapshot.topScenes.some(s => s.sceneKey === 'walk_old'), true);
  assert.equal(snapshot.topScenes.find(s => s.sceneKey === 'custom_tea').cells.length, 10);

  const query = instantShare.buildShareQuery(snapshot);
  assert.doesNotMatch(query, /私人感悟|BJ001|wx_u1|avatar|(?:^|&)(?:mt|md|at|ad|as|sp)=/);
  assert.match(query, /shared=1/);
  assert.match(query, /tc=11/);

  const params = Object.fromEntries(new URLSearchParams(query).entries());
  const parsed = instantShare.readSharePayload(params);
  assert.equal(parsed.isSharedView, true);
  assert.equal(parsed.date, '2026-12-30');
  assert.equal(parsed.dateLabel, '12月30日');
  assert.equal(parsed.userName, '晨光 行者');
  assert.equal(parsed.userAvatar, '');
  assert.equal(parsed.badgeName, 'LV3.修行中');
  assert.equal(parsed.totalLitCells, 11);
  assert.equal(parsed.visibleCapacity, 63);
  assert.equal(parsed.activeSceneCount, 4);
  assert.equal(parsed.legacyCount, 4);
  assert.equal(parsed.month, undefined);
  assert.equal(parsed.allTime, undefined);
  assert.equal(parsed.quote, '把心安放在当下，100% 觉察。');
  assert.equal(parsed.topScenes[0].sceneKey, 'work');
  assert.equal(parsed.topScenes[0].litCells, 5);
  assert.equal(parsed.topScenes[2].name, '饮茶 静坐');
  assert.equal(instantShare.buildShareTitle(parsed), '晨光 行者 · 今日即刻觉察 11 次');
});

test('instantShare handles encoded prefix values and corrupted options', () => {
  setupWx();
  const instantShare = require(path.join(ROOT, 'subpackages/instant/utils/instantShare.js'));

  const decoded = instantShare.readSharePayload({
    shared: '1',
    d: 'invalid-date',
    n: 'n1%3A%E5%A4%A7%E5%A4%A7',
    b: 'b1%3ALV5.%E6%8E%A2%E7%B4%A2%E8%80%85',
    tc: '-5',
    cap: 'abc',
    sc: '2',
    q: 'q1%3A%25E5%25AD%2597%25E9%259D%25A2',
    top: 'p:nonexistent:3:3~c:invalid_icon:喝茶:4:5'
  });
  assert.equal(decoded.date, '');
  assert.equal(decoded.userName, '大大');
  assert.equal(decoded.badgeName, 'LV5.探索者');
  assert.equal(decoded.totalLitCells, 0);
  assert.equal(decoded.visibleCapacity, 0);
  assert.equal(decoded.topScenes.length, 1);
  assert.equal(decoded.topScenes[0].iconKey, 'spark');
  assert.equal(decoded.topScenes[0].litCells, 4);
  assert.equal(decoded.quote, '%E5%AD%97%E9%9D%A2');
});

test('instantShareImage draws 500x400 cover with today stats only and releases canvas', async () => {
  const env = setupWx();
  const instantShare = require(path.join(ROOT, 'subpackages/instant/utils/instantShare.js'));
  const instantShareImage = require(path.join(ROOT, 'subpackages/instant/utils/instantShareImage.js'));
  const snapshot = instantShare.buildShareSnapshot({
    rawDay: makeDay('2026-12-30'),
    date: '2026-12-30',
    today: '2026-12-30',
    userName: '晨光',
    highestLevelBadge: { name: 'LV3.修行中' }
  });

  const coverPath = await instantShareImage.generateInstantShareCover({ _isUnloaded: false }, snapshot);
  assert.equal(coverPath, '/tmp/export_1000x800.png');
  const coverTexts = env.canvases['#instantShareCoverCanvas'].ops
    .filter(op => op[0] === 'fillText')
    .map(op => op[1]);
  assert.ok(coverTexts.includes('晨光'));
  assert.ok(coverTexts.includes('覆盖场景'));
  assert.ok(coverTexts.includes('4 个'));
  assert.ok(coverTexts.includes('完成度 17%'));
  assert.ok(!coverTexts.some(text => /累计|本月/.test(text)));
  assert.equal(env.canvases['#instantShareCoverCanvas'].canvas.width, 1);
});

test('instantAwareness shares only today stats without fetching historical stats', async () => {
  const seenUrls = [];
  const env = setupWx({
    userNickname: '觉察者A',
    unlockedBadges: [{ id: 'level-2' }, { id: 'level-4' }],
    requests: (opt) => {
      seenUrls.push(opt.url);
      opt.success({ statusCode: 200, header: {}, data: { success: true, data: makeDay('2026-12-30') } });
    }
  });

  const page = env.loadPage('subpackages/instant/pages/instantAwareness/instantAwareness.js');
  page.onLoad({ date: '2026-12-30' });
  assert.deepEqual(env.getShareMenuArgs().menus, ['shareAppMessage', 'shareTimeline']);
  page._visible = true;
  page.data.date = '2026-12-30';
  page.data.today = '2026-12-30';
  page.onReady();
  await page.loadDay('2026-12-30', { force: true });
  await page.loadShareSupplement();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  assert.ok(!seenUrls.some(u => u.includes('/stats')));
  assert.equal(env.getWisdomCalls(), 1);

  const shareApp = page.onShareAppMessage();
  assert.match(shareApp.title, /觉察者A · 今日即刻觉察 11 次/);
  assert.match(shareApp.path, /^\/subpackages\/instant\/pages\/instantAwareness\/instantAwareness\?shared=1/);
  assert.match(shareApp.path, /LV4/);
  assert.doesNotMatch(shareApp.path, /私人感悟|BJ001|wx_u1|(?:&|\?)(?:mt|md|at|ad|as|sp)=/);
  const resolved = await shareApp.promise;
  assert.equal(resolved.path, shareApp.path);
  assert.equal(resolved.imageUrl, '/tmp/export_1000x800.png');

  const timeline = page.onShareTimeline();
  assert.match(timeline.query, /^shared=1/);
  assert.equal(timeline.imageUrl, '/tmp/export_1000x800.png');
  page.onHide();
});

test('instantAwareness shared view requires no binding, never fetches owner data, and preserves sender card', async () => {
  let requests = 0;
  const env = setupWx({
    owner: null,
    requests: () => { requests += 1; }
  });
  const instantShare = require(path.join(ROOT, 'subpackages/instant/utils/instantShare.js'));
  const senderSnapshot = instantShare.buildShareSnapshot({
    rawDay: makeDay('2026-12-28'),
    date: '2026-12-28',
    today: '2026-12-30',
    userName: '远方道友',
    highestLevelBadge: { name: 'LV6.坚持者' }
  });
  const options = Object.fromEntries(new URLSearchParams(instantShare.buildShareQuery(senderSnapshot)).entries());
  // Even if legacy cumulative query params arrive, they are ignored.
  options.at = '200';
  options.ad = '40';
  options.mt = '50';

  const page = env.loadPage('subpackages/instant/pages/instantAwareness/instantAwareness.js');
  page.onLoad(options);
  page.onShow();
  await page.onPullDownRefresh();

  assert.equal(page.data.isSharedView, true);
  assert.equal(page.data.requiresBinding, false);
  assert.equal(page.data.shareCard.userName, '远方道友');
  assert.equal(page.data.shareCard.isPastDate, true);
  assert.equal(page.data.shareCard.badgeName, 'LV6.坚持者');
  assert.equal(page.data.shareCard.month, undefined);
  assert.equal(page.data.shareCard.allTime, undefined);
  assert.equal(requests, 0);

  const reshare = page.onShareAppMessage();
  assert.match(reshare.title, /远方道友 · 12月28日即刻觉察 11 次/);
  assert.doesNotMatch(reshare.path, /(?:&|\?)(?:mt|md|at|ad|as|sp)=/);

  page.startOwnInstant();
  assert.equal(env.navigations.at(-1), 'redirect:/subpackages/instant/pages/instantAwareness/instantAwareness');
});

test('instantAwareness WXML uses menu-only sharing with daily stats only', () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'subpackages/instant/pages/instantAwareness/instantAwareness.wxml'), 'utf8');
  assert.doesNotMatch(wxml, /openShareModal|shareModalVisible|open-type="share"|saveSharePoster|instantPosterCanvas|summary-share-btn/);
  assert.doesNotMatch(wxml, /累计觉察|累计场景|poster-summary-wrap|shareCard\.allTime\b|shareCard\.month\b/);
  assert.match(wxml, /wx:if="\{\{isSharedView && shareCard\}\}"/);
  assert.match(wxml, /id="instantShareCoverCanvas"/);
  assert.match(wxml, /<student-binding-reminder wx:if="\{\{!isSharedView\}\}"/);
});

test('instantShare uses current maxCells over stale effectiveMaxCells and keeps overflow count', () => {
  setupWx();
  const instantShare = require(path.join(ROOT, 'subpackages/instant/utils/instantShare.js'));

  const snapshot = instantShare.buildShareSnapshot({
    rawDay: makeDay('2026-12-30', {
      scenes: [
        { sceneKey: 'work', name: '工作', iconKey: 'work', category: 'high', isCustom: false, sortOrder: 0, maxCells: 10, effectiveMaxCells: 20, litCells: 6 },
        { sceneKey: 'walking', name: '走路', iconKey: 'walking', category: 'high', isCustom: false, sortOrder: 1, maxCells: 10, effectiveMaxCells: 20, litCells: 12 }
      ],
      hiddenRecordedItems: []
    }),
    date: '2026-12-30',
    today: '2026-12-30',
    userName: '晨光'
  });

  const walking = snapshot.topScenes.find(s => s.sceneKey === 'walking');
  const work = snapshot.topScenes.find(s => s.sceneKey === 'work');
  assert.equal(work.maxCells, 10);
  assert.equal(work.effectiveMaxCells, 10);
  assert.equal(work.cells.length, 10);
  assert.equal(work.cells.filter(Boolean).length, 6);
  assert.equal(walking.maxCells, 10);
  assert.equal(walking.effectiveMaxCells, 12);
  assert.equal(walking.cells.length, 10);
  assert.equal(walking.cells.filter(Boolean).length, 10);

  const query = instantShare.buildShareQuery(snapshot);
  assert.match(decodeURIComponent(new URLSearchParams(query).get('top')), /p:walking:12:10/);
  const parsed = instantShare.readSharePayload(Object.fromEntries(new URLSearchParams(query).entries()));
  const parsedWalking = parsed.topScenes.find(s => s.sceneKey === 'walking');
  assert.equal(parsedWalking.litCells, 12);
  assert.equal(parsedWalking.maxCells, 10);
  assert.equal(parsedWalking.effectiveMaxCells, 12);
  assert.equal(parsedWalking.cells.filter(Boolean).length, 10);
});
