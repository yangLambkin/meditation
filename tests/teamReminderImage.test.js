const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createReminderImage } = require('../miniprogram/subpackages/team/utils/reminderImage');
const { selectReminderMembers } = require('../miniprogram/subpackages/team/utils/reminderText');

const flush = () => new Promise(resolve => setImmediate(resolve));
const report = { businessDate: '2026-09-21', settings: { dailyGoalMinutes: 60 } };
const member = (nickname, overrides = {}) => ({ nickname, todayStatus: 'below_goal',
  todayMinutes: 26, todayMinutesLabel: '26', remainingMinutesLabel: '34',
  todayPracticeCount: 1, statusLabel: '时长不足', progress: 43, ...overrides });

function harness({ getImageInfo, cloud, decode, exportImage } = {}) {
  const text = [];
  const fills = [];
  const images = [];
  const exports = [];
  const downloads = [];
  const sources = [];
  const stack = [];
  let currentPath = [];
  const context = {
    font: '14px sans-serif', textAlign: 'left',
    measureText(value) {
      const size = Number(this.font.match(/(\d+)px/)[1]);
      return { width: Array.from(String(value)).reduce((sum, character) => sum + size * (character.charCodeAt(0) > 255 ? 1 : 0.55), 0) };
    },
    fillText(value, x, y) { text.push({ value: String(value), x, y, font: this.font, color: this.fillStyle, width: this.measureText(value).width }); },
    fillRect(x, y, width, height) { fills.push({ kind: 'rect', color: this.fillStyle, x, y, width, height }); },
    beginPath() { currentPath = []; },
    moveTo(x, y) { currentPath.push([x, y]); },
    lineTo(x, y) { currentPath.push([x, y]); },
    quadraticCurveTo(...points) { for (let i = 0; i < points.length; i += 2) currentPath.push(points.slice(i, i + 2)); },
    closePath() {}, arc() {}, clip() {}, stroke() {},
    fill() { fills.push({ kind: 'path', color: this.fillStyle, points: [...currentPath] }); },
    scale(x, y) { this.transform = [x, y]; },
    save() { stack.push({ font: this.font, textAlign: this.textAlign, fillStyle: this.fillStyle }); },
    restore() { Object.assign(this, stack.pop()); },
    drawImage(...args) { images.push(args); }
  };
  const canvas = {
    getContext(kind) { assert.equal(kind, '2d'); return context; },
    createImage() {
      const image = { width: 120, height: 80 };
      Object.defineProperty(image, 'src', { set(source) {
        sources.push(source);
        if (decode) decode(image, source);
        else queueMicrotask(() => image.onload && image.onload());
      } });
      return image;
    }
  };
  // Match the native canvas limit reported by affected WeChat clients.
  for (const dimension of ['width', 'height']) {
    let size = 0;
    Object.defineProperty(canvas, dimension, {
      get: () => size,
      set(value) {
        if (value > 16383) throw new RangeError(`set ${dimension} out of range: ${value} > 16383`);
        size = value;
      }
    });
  }
  const wxApi = {
    cloud,
    getImageInfo(options) {
      downloads.push(options.src);
      if (getImageInfo) return getImageInfo(options);
      options.success({ path: `wxfile://download-${downloads.length}.png` });
    },
    canvasToTempFilePath(options) {
      exports.push(options);
      if (exportImage) return exportImage(options);
      options.success({ tempFilePath: 'wxfile://reminder.png' });
    }
  };
  return { canvas, wxApi, context, text, fills, images, exports, downloads, sources,
    generate: (members, options = {}) => createReminderImage({ canvas, wxApi, report, members, ...options }) };
}

test('exports only selected unmet cards in list order, preserving their labels and practice details', async () => {
  const h = harness();
  const allMembers = [member('修一', { todayMinutes: 30, todayMinutesLabel: '30', remainingMinutesLabel: '30', progress: 50 }),
    member('已达标同学', { todayStatus: 'qualified', todayMinutes: 60 }),
    member('玉亭', { todayStatus: 'not_practiced', statusLabel: '尚未练习', todayMinutes: 0,
      todayMinutesLabel: '0', todayPracticeCount: 0, progress: 0 }), member('俊池', { isCreator: true })];
  const selected = selectReminderMembers({ ...report, members: allMembers });
  const result = await h.generate(selected, { teamName: '一起冥想' });
  const values = h.text.map(item => item.value);
  const firstCard = h.fills.find(fill => fill.kind === 'path' && fill.color === '#ffffff');
  const firstCardTop = Math.min(...firstCard.points.map(point => point[1]));
  assert.ok(['一起冥想', '2026-09-21 · 今日练习提醒'].every(value =>
    h.text.some(item => item.value === value && item.y < firstCardTop)));

  assert.deepEqual(values.filter(value => ['玉亭', '俊池', '修一', '已达标同学'].includes(value)), ['玉亭', '俊池', '修一']);
  assert.ok(values.includes('今天的练习，还未开始'));
  assert.ok(values.includes('距离目标还差 34 分钟'));
  assert.ok(values.includes('团长'));
  assert.equal(values.filter(value => value === '1 条记录').length, 2);
  assert.equal(values.filter(value => value === ' / 60 分钟').length, 3);
  assert.deepEqual(h.text.filter(item => item.color === '#ffffff').map(item => item.value), ['玉', '俊', '修']);
  assert.equal(h.exports.length, 1);
  assert.equal(result.tempFilePath, 'wxfile://reminder.png');
  assert.equal(h.exports[0].canvas, h.canvas);
  assert.equal(h.exports[0].fileType, 'png');
  assert.equal(h.exports[0].destWidth, result.width);
  assert.equal(h.exports[0].destHeight, result.height);
  assert.ok(h.text.filter(item => ['0', '26', '30'].includes(item.value)).every(item => item.x === 52));
  const tracks = h.fills.filter(fill => fill.kind === 'path' && fill.color === '#f2f4f6');
  assert.equal(tracks.length, 3);
  assert.ok(tracks.every(track => Math.min(...track.points.map(point => point[0])) === 52));
});

test('without a daily goal the unpracticed cards omit target minutes and progress tracks', async () => {
  const h = harness();
  await h.generate([member('未练习', { todayStatus: 'not_practiced', todayMinutesLabel: '0', todayPracticeCount: 0 })],
    { report: { businessDate: '2026-09-21', settings: { dailyGoalMinutes: null } } });
  assert.ok(h.text.some(item => item.value === ' 分钟'));
  assert.equal(h.text.some(item => item.value.includes('/ 60')), false);
  assert.equal(h.fills.some(fill => fill.kind === 'path' && fill.color === '#f2f4f6'), false);
});

test('all 50 cards fit within a bounded canvas, including the last card and outer padding', async () => {
  const h = harness();
  const members = Array.from({ length: 50 }, (_, index) => member(`同学${index + 1}`));
  const result = await h.generate(members);
  assert.ok(result.width <= 16383 && result.height <= 16383);
  assert.ok(result.width * result.height <= 32 * 1024 * 1024);
  assert.ok(result.width >= 1000, 'large teams retain enough pixels for readable text');
  assert.equal(h.text.filter(item => /^同学\d+$/.test(item.value)).length, 50);
  const cards = h.fills.filter(fill => fill.kind === 'path' && fill.color === '#ffffff');
  assert.equal(cards.length, 50);
  const logicalHeight = h.fills.find(fill => fill.kind === 'rect' && fill.color === '#f8f9fb').height;
  const lastBottom = Math.max(...cards[49].points.map(point => point[1]));
  assert.equal(logicalHeight - lastBottom, 24);
  assert.equal(logicalHeight * h.context.transform[1], result.height);
});

test('exports all 55 reminders from a 69-member team on clients with a 16383-pixel canvas limit', async () => {
  const h = harness();
  const members = Array.from({ length: 69 }, (_, index) => member(`同学${index + 1}`,
    index < 14 ? { todayStatus: 'not_practiced', statusLabel: '尚未练习', todayMinutes: 0,
      todayMinutesLabel: '0', todayPracticeCount: 0, progress: 0 }
      : index >= 55 ? { todayStatus: 'qualified', todayMinutes: 60 } : {}));
  const selected = selectReminderMembers({ ...report, members });
  let displaySize;
  const result = await h.generate(selected, { teamName: '霍格沃茨（三期）百日筑基营',
    resizeCanvas: (width, height) => { displaySize = { width, height }; } });
  assert.equal(selected.length, 55);
  assert.ok(result.height <= 16383);
  assert.deepEqual(displaySize, { width: result.width, height: result.height });
  assert.equal(h.canvas.width, result.width);
  assert.equal(h.canvas.height, result.height);
  assert.equal(h.exports.length, 1);
  assert.equal(h.exports[0].height, result.height);
  assert.equal(h.exports[0].destHeight, result.height);
  assert.deepEqual(h.text.filter(item => /^同学\d+$/.test(item.value)).map(item => item.value),
    selected.map(item => item.nickname));
  const cards = h.fills.filter(fill => fill.kind === 'path' && fill.color === '#ffffff');
  assert.equal(cards.length, 55);
  const logicalHeight = h.fills.find(fill => fill.kind === 'rect' && fill.color === '#f8f9fb').height;
  assert.equal(logicalHeight - Math.max(...cards[54].points.map(point => point[1])), 24);
});

test('expanded teams can export all 500 reminder cards without truncating the list or exceeding canvas limits', async () => {
  const h = harness();
  const result = await h.generate(Array.from({ length: 500 }, (_, index) => member(`同学${index + 1}`)));
  assert.equal(h.exports.length, 1);
  assert.ok(result.width > 0 && result.height > 0);
  assert.ok(result.width <= 16383 && result.height <= 16383);
  assert.ok(result.width * result.height <= 32 * 1024 * 1024);
  assert.equal(h.text.filter(item => /^同学\d+$/.test(item.value)).length, 500);
  const cards = h.fills.filter(fill => fill.kind === 'path' && fill.color === '#ffffff');
  assert.equal(cards.length, 500);
  const logicalHeight = h.fills.find(fill => fill.kind === 'rect' && fill.color === '#f8f9fb').height;
  assert.equal(logicalHeight - Math.max(...cards[499].points.map(point => point[1])), 24);
  assert.equal(h.exports[0].destHeight, result.height);
});

test('long names wrap in full and increase card height without overlapping the subtitle or badge', async () => {
  const h = harness();
  const nickname = '这是一位名字非常非常长而且不应该被省略的同学🙂'.repeat(3);
  await h.generate([member(nickname, { isCreator: true })]);
  const nameParts = h.text.filter(item => item.font === '500 28px sans-serif');
  assert.equal(nameParts.map(item => item.value).join(''), nickname);
  assert.ok(nameParts.length > 2);
  const badge = h.text.find(item => item.value === '时长不足');
  assert.ok(nameParts.every(item => item.x + item.width < badge.x));
  const subtitle = h.text.find(item => item.value === '距离目标还差 34 分钟');
  assert.ok(subtitle.y > nameParts[nameParts.length - 1].y + 28);
  const minutes = h.text.find(item => item.value === '26');
  assert.ok(minutes.y > subtitle.y + 22);
});

test('deputy badges fit their text and wrap below a name without colliding with the subtitle', async () => {
  for (const nickname of ['小林', '一二三四五六七八九十一二']) {
    const h = harness();
    await h.generate([member(nickname, { isDeputy: true })]);
    const role = h.text.find(item => item.value === '副团长');
    const tag = h.fills.find(fill => fill.kind === 'path' && fill.color === '#f9f7f3');
    const tagLeft = Math.min(...tag.points.map(point => point[0]));
    const tagRight = Math.max(...tag.points.map(point => point[0]));
    assert.equal(role.x - tagLeft, 8);
    assert.equal(tagRight - role.x - role.width, 8);
    const name = h.text.find(item => item.font === '500 28px sans-serif');
    const subtitle = h.text.find(item => item.value === '距离目标还差 34 分钟');
    if (nickname.length > 2) assert.ok(role.y > name.y + 28);
    else assert.ok(role.x > name.x + name.width);
    assert.ok(subtitle.y > role.y + 20);
    assert.equal(h.text.some(item => item.value === '团长'), false);
  }
  const h = harness();
  await h.generate([member('新团长', { isCreator: true, isDeputy: true })]);
  assert.equal(h.text.filter(item => item.value === '团长').length, 1);
  assert.equal(h.text.some(item => item.value === '副团长'), false);
});

test('loads local and HTTPS avatars and crops non-square images to a circle', async () => {
  const h = harness();
  await h.generate([member('本地', { avatar: '/images/custom-avatar.png' }), member('网络', { avatar: 'https://example.com/avatar.jpg' })]);
  assert.deepEqual(h.downloads, ['https://example.com/avatar.jpg']);
  assert.deepEqual(h.sources, ['/images/custom-avatar.png', 'wxfile://download-1.png']);
  assert.equal(h.images.length, 2);
  assert.deepEqual(h.images[0].slice(1, 5), [20, 0, 80, 80]);
  assert.equal(h.text.some(item => item.color === '#ffffff'), false);
});

test('cloud avatars support direct cloud download and temporary URL resolution', async () => {
  const direct = harness({ cloud: { downloadFile: () => Promise.resolve({ tempFilePath: 'wxfile://cloud.png' }) } });
  await direct.generate([member('云头像', { avatar: 'cloud://avatar.png' })]);
  assert.deepEqual(direct.sources, ['wxfile://cloud.png']);
  const url = harness({ cloud: { getTempFileURL(options) {
    options.success({ fileList: [{ status: 0, tempFileURL: 'https://example.com/cloud.png' }] });
    return Promise.resolve({ fileList: [{ status: 0, tempFileURL: 'https://example.com/cloud.png' }] });
  } } });
  await url.generate([member('云头像', { avatar: 'cloud://avatar.png' })]);
  assert.deepEqual(url.downloads, ['https://example.com/cloud.png']);
  assert.equal(url.images.length, 1);
});

test('legacy placeholder avatars render nickname initials without loading the shared ME image', async () => {
  const h = harness();
  await h.generate([member('  ripples', { avatar: '/images/avatar.png' }),
    member('小林', { avatar: '/images/userLogin.png' }), member('', { avatar: '/images/avatar-1.png' })]);
  assert.deepEqual(h.text.filter(item => item.color === '#ffffff').map(item => item.value), ['R', '小', '友']);
  assert.equal(h.sources.length, 0);
  assert.equal(h.images.length, 0);
});

test('failed avatar downloads or decoding fall back without losing any cards', async () => {
  const h = harness({ getImageInfo: () => Promise.reject(new Error('offline')),
    decode: image => queueMicrotask(() => image.onerror()), cloud: { downloadFile: options => options.fail(new Error('missing')) } });
  await h.generate([member('网络失败', { avatar: 'https://example.com/a.png' }),
    member('解码失败', { avatar: '/images/b.png' }), member('云图失败', { avatar: 'cloud://c.png' })]);
  assert.deepEqual(h.text.filter(item => item.color === '#ffffff').map(item => item.value), ['网', '解', '云']);
  assert.equal(h.images.length, 0);
  assert.equal(h.exports.length, 1);
});

test('avatar downloads have bounded concurrency', async () => {
  const pending = [];
  let active = 0;
  let peak = 0;
  const h = harness({ getImageInfo(options) { active++; peak = Math.max(peak, active); pending.push(options); } });
  const generating = h.generate(Array.from({ length: 10 }, (_, index) => member(`同学${index}`, { avatar: `https://example.com/${index}.png` })));
  await flush();
  assert.equal(pending.length, 4);
  while (pending.length) {
    const request = pending.shift();
    active--;
    request.success({ path: 'wxfile://avatar.png' });
    await flush();
  }
  await generating;
  assert.equal(h.downloads.length, 10);
  assert.equal(peak, 4);
});

test('stalled avatars share a seven-second budget and late responses cannot redraw the result', async () => {
  let now = 0;
  let nextTimer = 0;
  const timers = new Map();
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../miniprogram/subpackages/team/utils/reminderImage.js'), 'utf8'), {
    require: request => {
      if (request === '../../../utils/practicePreferences.js') return require('../miniprogram/utils/practicePreferences.js');
      assert.equal(request, '../../../utils/avatar.js');
      return require('../miniprogram/utils/avatar.js');
    },
    module, Date: { now: () => now },
    setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, at: now + delay }); return id; },
    clearTimeout: id => timers.delete(id)
  });
  const requests = [];
  const h = harness({ getImageInfo: options => { requests.push(options); } });
  const generating = module.exports.createReminderImage({ canvas: h.canvas, wxApi: h.wxApi, report,
    members: Array.from({ length: 50 }, (_, index) => member(`同学${index}`, { avatar: `https://example.com/${index}.png` })) });
  async function advance(milliseconds) {
    now += milliseconds;
    for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.callback(); }
    await flush();
  }
  await advance(4000);
  assert.equal(requests.length, 8);
  await advance(3000);
  await generating;
  assert.equal(h.text.filter(item => item.value === '同').length, 50);
  assert.equal(timers.size, 0);
  requests.forEach(request => request.success({ path: 'wxfile://late.png' }));
  assert.equal(h.sources.length, 0);
  assert.equal(h.exports.length, 1);
});

test('cancellation during avatar loading prevents canvas drawing and export', async () => {
  let current = true;
  let request;
  const h = harness({ getImageInfo: options => { request = options; } });
  const generating = h.generate([member('取消', { avatar: 'https://example.com/a.png' })], { isCurrent: () => current });
  current = false;
  request.success({ path: 'wxfile://avatar.png' });
  await assert.rejects(generating, { code: 'REMINDER_CANCELLED' });
  assert.equal(h.fills.length, 0);
  assert.equal(h.exports.length, 0);
  assert.equal(h.sources.length, 0);
});

test('cancellation after drawing discards a late exported image', async () => {
  let current = true;
  let request;
  const h = harness({ exportImage: options => { request = options; } });
  const generating = h.generate([member('取消')], { isCurrent: () => current });
  await flush();
  current = false;
  request.success({ tempFilePath: 'wxfile://stale.png' });
  await assert.rejects(generating, { code: 'REMINDER_CANCELLED' });
});

test('canvas export errors and invalid results produce readable errors', async () => {
  for (const exportImage of [options => options.fail(new Error('out of memory')), () => Promise.resolve({}),
    () => { throw new Error('unavailable'); }]) {
    const h = harness({ exportImage });
    await assert.rejects(h.generate([member('同学')]), /提醒图片生成失败，请重试/);
  }
});

test('invalid reports, empty lists and qualified members cannot produce an image', async () => {
  const h = harness();
  await assert.rejects(h.generate([member('同学')], { report: null }), /数据不完整/);
  await assert.rejects(h.generate([member('同学')], { report: { settings: {} } }), /数据不完整/);
  await assert.rejects(h.generate([]), /没有需要提醒/);
  await assert.rejects(h.generate([member('达标', { todayStatus: 'qualified' })]), /数据不完整/);
  await assert.rejects(h.generate(Array.from({ length: 501 }, () => member('同学'))), /团队成员数据异常/);
  assert.equal(h.exports.length, 0);
});

 test('waits for the native canvas dimensions before drawing and exporting the full image', async () => {
  const h = harness();
  let release;
  let size;
  const generating = h.generate([member('同学')], { resizeCanvas: (width, height) => {
    size = { width, height };
    return new Promise(resolve => { release = resolve; });
  } });
  await flush();
  assert.equal(h.exports.length, 0);
  assert.equal(h.fills.length, 0);
  release();
  const result = await generating;
  assert.deepEqual(size, { width: result.width, height: result.height });
  assert.equal(h.canvas.width, size.width);
  assert.equal(h.canvas.height, size.height);
  assert.equal(h.exports[0].width, size.width);
  assert.equal(h.exports[0].height, size.height);
});

test('count practice reminder images display count units in the goal and shortfall', async () => {
  for (const [practiceType, unit] of [['kindness', '件'], ['observation', '条']]) {
    const h = harness();
    await h.generate([member('同学', { statusLabel: '数量不足' })], { report: { ...report, unit, practiceType } });
    assert.equal(h.text.some(item => item.value === `距离目标还差 34 ${unit}`), true);
    assert.equal(h.text.some(item => item.value === ` / 60 ${unit}`), true);
    assert.equal(h.text.some(item => item.value.includes('分钟')), false);
  }
});

const multiReport = { businessDate: '2026-09-21', multiPractice: true, settings: { dailyGoalMinutes: 1 } };
const multiMember = (overrides = {}) => member('多功课同学', { todayMinutes: 9999, todayMinutesLabel: '9999',
  statusLabel: '部分未完成', practices: [
    { practiceType: 'sitting', name: '静坐觉察', unit: '分钟', hasGoal: true, dailyGoalMinutes: 20,
      todayMinutes: 12, todayMinutesLabel: '12', todayStatus: 'below_goal', statusLabel: '时长不足', progress: 60, todayPracticeCount: 2 },
    { practiceType: 'instant', name: '即刻觉察', unit: '次', hasGoal: true, dailyGoalMinutes: 10,
      todayMinutes: 10, todayMinutesLabel: '10', todayStatus: 'qualified', statusLabel: '已达标', progress: 100, todayPracticeCount: 1 },
    { practiceType: 'kindness', name: '日行一善', unit: '件', hasGoal: false, dailyGoalMinutes: null,
      todayMinutes: 0, todayMinutesLabel: '0', todayStatus: 'not_practiced', statusLabel: '尚未练习', progress: 0, todayPracticeCount: 0 }
  ], ...overrides });

test('multi-practice reminders show every homework with its own value, target, unit and progress', async () => {
  const h = harness();
  await h.generate([multiMember({ isDeputy: true })], { report: multiReport });
  const values = h.text.map(item => item.value);
  for (const value of ['多功课同学', '副团长', '部分未完成', '已完成 1 / 3 项功课', '静坐觉察', '即刻觉察', '日行一善',
    '12', '10', '0', ' / 20 分钟', ' / 10 次', ' 件', '2 条记录', '1 条记录', '时长不足', '已达标', '尚未练习']) {
    assert.ok(values.includes(value), value);
  }
  assert.equal(values.includes('9999'), false, 'the synthetic aggregate amount is never rendered');
  assert.equal(values.includes(' / 1 分钟'), false, 'the synthetic aggregate goal is never rendered');
  const tracks = h.fills.filter(fill => fill.kind === 'path' && fill.color === '#f2f4f6');
  assert.equal(tracks.length, 2);
  const green = h.fills.find(fill => fill.kind === 'path' && fill.color === '#50a67a');
  assert.equal(Math.max(...green.points.map(point => point[0])) - Math.min(...green.points.map(point => point[0])), 646);
  const names = h.text.filter(item => ['静坐觉察', '即刻觉察', '日行一善'].includes(item.value));
  const quantities = h.text.filter(item => ['12', '10', '0'].includes(item.value));
  for (let index = 0; index < names.length; index++) {
    assert.ok(quantities[index].y > names[index].y + 24);
    if (index + 1 < names.length) assert.ok(names[index + 1].y > quantities[index].y + 32);
  }
});

test('multi-practice reminders include partly practiced classmates when no homework has a daily goal', async () => {
  const h = harness();
  const current = multiMember({ practices: multiMember().practices.map((practice, index) => ({ ...practice,
    hasGoal: false, dailyGoalMinutes: null, todayStatus: index === 0 ? 'practiced' : 'not_practiced',
    statusLabel: index === 0 ? '已练习' : '尚未练习', todayMinutes: index === 0 ? 12 : 0, todayMinutesLabel: index === 0 ? '12' : '0' })) });
  await h.generate([current], { report: { ...multiReport, settings: { dailyGoalMinutes: null } } });
  assert.ok(h.text.some(item => item.value === '已完成 1 / 3 项功课'));
  assert.equal(h.text.some(item => item.value.includes(' / 20') || item.value.includes(' / 10')), false);
  assert.equal(h.fills.some(fill => fill.kind === 'path' && fill.color === '#f2f4f6'), false);
});

test('multi-practice reminder export retains the last homework and padding within native canvas bounds', async () => {
  const h = harness();
  const result = await h.generate(Array.from({ length: 55 }, (_, index) => multiMember({ nickname: `同学${index + 1}` })), { report: multiReport });
  assert.equal(h.text.filter(item => item.value === '日行一善').length, 55);
  assert.ok(result.width > 0 && result.height <= 16383);
  assert.ok(result.width * result.height <= 32 * 1024 * 1024);
  const cards = h.fills.filter(fill => fill.kind === 'path' && fill.color === '#ffffff');
  const logicalHeight = h.fills.find(fill => fill.kind === 'rect' && fill.color === '#f8f9fb').height;
  assert.equal(logicalHeight - Math.max(...cards.at(-1).points.map(point => point[1])), 24);
  assert.ok(h.text.at(-1).y + 22 < logicalHeight - 24);
});

test('incomplete multi-practice reminder data fails before exporting a misleading card', async () => {
  const h = harness();
  for (const practices of [undefined, [], [{ ...multiMember().practices[0], unit: '' }],
    [{ ...multiMember().practices[0], dailyGoalMinutes: null }],
    [multiMember().practices[0], multiMember().practices[0]]]) {
    await assert.rejects(h.generate([multiMember({ practices })], { report: multiReport }), /数据不完整/);
  }
  assert.equal(h.exports.length, 0);
});
