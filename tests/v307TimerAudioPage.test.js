const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const pagePath = path.join(__dirname, '../miniprogram/pages/timer/timer.js');
const contentSecPath = path.join(__dirname, '../miniprogram/utils/contentSec.js');
const START_AUDIO = '/modules/timer/audio/起坐.mp3';
const END_AUDIO = '/modules/timer/audio/收坐.mp3';
const CHIME_AUDIO = '/modules/timer/audio/引磬声.mp3';
const GUEST_CUES = 'timer_cues_v1:guest';
const VIBRATION_SETTINGS = { [GUEST_CUES]: { start: 'vibrate', end: 'vibrate' } };
const GUIDE_AUDIO = 'https://example.test/meditation-guide.mp3';

function createPage({
  withGuide = false, isCountdown = true, initialStorage = {}, checkText = async () => true,
  recordCheckin, backgroundUpload = async () => ({ success: true }), networkType,
  contentSecRequest = () => new Promise(() => {}), navigateTo, failWrite = () => false
} = {}) {
  let definition;
  const epoch = Date.parse('2026-09-18T08:00:00+08:00');
  let now = epoch;
  const vibrations = [];
  let nextTimerId = 0;
  const timers = new Map();
  const players = [];
  const audioCalls = [];
  const navigations = [];
  const modals = [];
  const toasts = [];
  const listeners = { show: new Set(), hide: new Set() };
  const storage = new Map(Object.entries(initialStorage));
  const records = [];
  const uploads = [];
  const imagePrefetches = [];

  function createAudioPlayer() {
    let src = '';
    const callbacks = { play: new Set(), ended: new Set(), error: new Set() };
    const player = {
      paused: true,
      currentTime: 0,
      destroyed: false,
      get src() { return src; },
      set src(value) {
        src = value;
        this.currentTime = 0;
        audioCalls.push({ action: 'src', player: this, src });
      },
      play() {
        assert.equal(this.destroyed, false, 'a destroyed player must never be restarted');
        this.paused = false;
        audioCalls.push({ action: 'play', player: this, src });
        for (const callback of callbacks.play) callback();
      },
      pause() {
        this.paused = true;
        audioCalls.push({ action: 'pause', player: this, src });
      },
      stop() {
        this.paused = true;
        this.currentTime = 0;
        audioCalls.push({ action: 'stop', player: this, src });
      },
      destroy() {
        this.paused = true;
        this.destroyed = true;
        audioCalls.push({ action: 'destroy', player: this, src });
      },
      onPlay(callback) { callbacks.play.add(callback); },
      onEnded(callback) { callbacks.ended.add(callback); },
      onError(callback) { callbacks.error.add(callback); },
      onWaiting() {},
      onCanplay() {},
      emitEnded() {
        this.paused = true;
        // Retain registered callbacks so tests can deliver a queued callback after unload.
        for (const callback of callbacks.ended) callback();
      },
      emitError() {
        for (const callback of callbacks.error) callback({ errCode: 10001, errMsg: 'queued audio error' });
      }
    };
    players.push(player);
    return player;
  }

  function addTimer(callback, delay, interval = false) {
    const id = ++nextTimerId;
    timers.set(id, { callback, due: now + delay, delay, interval });
    return id;
  }

  const wx = {
    createInnerAudioContext: createAudioPlayer,
    vibrateLong: () => vibrations.push(now - epoch),
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => {
      if (failWrite(key, value)) throw new Error('storage unavailable');
      storage.set(key, value);
    },
    onAppShow: callback => listeners.show.add(callback),
    onAppHide: callback => listeners.hide.add(callback),
    offAppShow: callback => listeners.show.delete(callback),
    offAppHide: callback => listeners.hide.delete(callback),
    setKeepScreenOn: options => options.success?.({}),
    showModal: options => modals.push(options),
    showToast: options => toasts.push(options),
    getNetworkType: options => options.success?.({ networkType }),
    hideKeyboard() {},
    navigateTo(options) {
      navigations.push(options.url);
      if (navigateTo) return navigateTo(options);
      page.onHide();
      options.success?.({});
    },
    cloud: {
      init() {},
      getTempFileURL: options => options.success?.({ fileList: [] }),
      callFunction: contentSecRequest
    }
  };

  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }

  const clock = {
    Date: ClockDate,
    setTimeout: (callback, delay) => addTimer(callback, delay),
    clearTimeout: id => timers.delete(id)
  };

  let contentSec = { checkText };
  if (networkType !== undefined) {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(contentSecPath, 'utf8'), {
      wx, module, ...clock, console: { log() {}, warn() {}, error() {} }
    }, { filename: contentSecPath });
    contentSec = module.exports;
  }

  const checkin = {
        recordCheckin(...args) {
          const result = recordCheckin ? recordCheckin(...args) : { success: true };
          if (!result || !result.success) return result;
          records.push(args);
          // The manager owns background failures; the page receives only the local save result.
          if (networkType !== 'none') uploads.push(Promise.resolve(backgroundUpload(...args)).catch(() => {}));
          return result;
        },
        recordCheckinWithSync() {
          assert.fail('timer completion must not wait for or repeat the background upload');
        }
      };
  const controllerModule = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../miniprogram/modules/timer-v307/countdownSession.js'), 'utf8'), {
    module: controllerModule, Date: ClockDate, console,
    setInterval: (callback, delay) => addTimer(callback, delay, true),
    clearInterval: id => timers.delete(id)
  });
  const countdown = controllerModule.exports.createCountdownSessionController({ api: wx,
    recordCheckin: (...args) => checkin.recordCheckin(...args) });
  const application = { getCountdownSession: () => countdown };

  function loadUtility(request, parent = pagePath) {
    const filename = require.resolve(path.resolve(path.dirname(parent), request));
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
      wx, module, ...clock, require: name => loadUtility(name, filename)
    }, { filename });
    return module.exports;
  }

  vm.runInNewContext(fs.readFileSync(pagePath, 'utf8'), {
    wx,
    getApp: () => application,
    ...clock,
    console: { log() {}, warn() {}, error() {} },
    setInterval: (callback, delay) => addTimer(callback, delay, true),
    clearInterval: id => timers.delete(id),
    require(request) {
      if (request === '../../utils/checkin') return checkin;
      if (request === '../../utils/contentSec') return contentSec;
      if (request === '../../utils/timerCues.js') return loadUtility(request);
      if (request === '../../utils/dailyCardImage') return {
        prepareNextImage() { imagePrefetches.push(true); }
      };
      assert.equal(request, '../../modules/timer-v307/screenBrightness');
      return { createScreenBrightnessController: () => ({ dim() {}, restore() {} }) };
    },
    Page: page => { definition = page; }
  }, { filename: pagePath });

  let page = {
    ...definition,
    data: structuredClone(definition.data),
    setData(values) { Object.assign(this.data, values); }
  };
  page.onLoad({});
  page.onShow();
  page.setData({
    ...(initialStorage.timerState ? {} : { isCountdown }),
    backgroundMusic: withGuide ? 'default' : 'none',
    defaultMusicUrl: GUIDE_AUDIO
  });

  function advance(milliseconds) {
    const target = now + milliseconds;
    for (;;) {
      const next = [...timers].filter(([, timer]) => timer.due <= target)
        .sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0];
      if (!next) break;
      const [id, timer] = next;
      now = timer.due;
      if (timer.interval) timer.due += timer.delay;
      else timers.delete(id);
      timer.callback();
    }
    now = target;
  }

  return {
    page, players, audioCalls, navigations, modals, toasts, records, uploads, storage, advance, imagePrefetches,
    jump: milliseconds => { now += milliseconds; },
    plays: () => audioCalls.filter(call => call.action === 'play').map(call => call.src),
    countdown, timers, wx, vibrations,
    recreatePage() {
      page = { ...definition, data: structuredClone(definition.data),
        setData(values) { Object.assign(this.data, values); } };
      page.onLoad({}); page.onShow(); return page;
    },
    emitApp: event => {
      if (event === 'hide') countdown.appHide(); else countdown.appShow();
      for (const callback of [...listeners[event]]) callback();
    }
  };
}

test('timing starts immediately but 起坐 waits until exactly five seconds in either mode', () => {
  for (const isCountdown of [true, false]) {
    const { page, players, plays, advance } = createPage({ isCountdown });
    assert.deepEqual(plays(), []);
    page.startTimer();
    assert.equal(page.data.isRunning, true);
    assert.deepEqual(plays(), []);
    advance(1000);
    assert.equal(page.data.elapsedTime, 1, 'the initial wait is included in meditation time');
    advance(3999);
    assert.deepEqual(plays(), [], 'no cue may play at 4,999 ms');
    advance(1);
    assert.equal(page.data.elapsedTime, 5);
    assert.deepEqual(plays(), [START_AUDIO]);
    assert.equal(players[0].loop, false);
    assert.equal(players[0].obeyMuteSwitch, false);
    players[0].emitEnded();
    assert.deepEqual(plays(), [START_AUDIO]);
  }
});

test('either original bell can be used at either stage, with the guide following only the opening cue', () => {
  const h = createPage({ withGuide: true, initialStorage: { [GUEST_CUES]: { start: 'end', end: 'start' } } });
  h.page.startTimer();
  h.advance(5000);
  assert.deepEqual(h.plays(), [END_AUDIO]);
  h.players[0].emitEnded();
  assert.deepEqual(h.plays(), [END_AUDIO, GUIDE_AUDIO]);
  h.page.handleStop();
  h.players[0].emitEnded();
  assert.deepEqual(h.plays(), [END_AUDIO, GUIDE_AUDIO, START_AUDIO]);
});

test('both cues read the current account preference when triggered and can use the same chime', () => {
  assert.ok(fs.statSync(path.join(__dirname, '../miniprogram', CHIME_AUDIO)).size > 0);
  const key = 'timer_cues_v1:account:owner%2F1';
  const h = createPage({ initialStorage: { userOpenId: 'owner/1', [GUEST_CUES]: { start: 'end', end: 'start' } } });
  h.page.applyDuration(1);
  h.page.startTimer();
  h.storage.set(key, { start: 'chime', end: 'end' });
  h.advance(5000);
  assert.deepEqual(h.plays(), [CHIME_AUDIO]);
  h.players[0].emitEnded();
  h.storage.set(key, { start: 'chime', end: 'chime' });
  h.advance(55000);
  assert.deepEqual(h.plays(), [CHIME_AUDIO, CHIME_AUDIO]);
  assert.equal(h.page.data.completionDuration, 1);
});

// Each of the three pulses joins two 400 ms long vibrations, with 600 ms between pulses.
const vibrationTimes = start => [0, 400, 1400, 1800, 2800, 3200].map(offset => start + offset);

test('three extended vibrations follow the preparation delay and repeat at the deadline or manual stop', () => {
  for (const isCountdown of [true, false]) {
    const h = createPage({ isCountdown, initialStorage: VIBRATION_SETTINGS });
    h.page.applyDuration(1);
    h.page.startTimer();
    h.advance(4000);
    h.page.pauseTimer();
    h.advance(10000);
    h.page.startTimer();
    h.advance(56000);
    if (!isCountdown) h.page.handleStop();
    assert.equal(h.page.data.isRunning, false);
    h.page.handleStop();
    h.page.onHide(); // Switching tabs within the app lets the closing cue finish.
    h.advance(5000);
    assert.deepEqual(h.vibrations, [...vibrationTimes(15000), ...vibrationTimes(70000)]);
    assert.deepEqual(h.plays(), []);
    assert.equal(h.page.data.completionDuration, 1);
  }
});

test('remaining vibrations are cancelled when a cue is interrupted or replaced', () => {
  for (const [name, interrupt, expected] of [
    ['pause and resume', h => { h.page.pauseTimer(); h.page.startTimer(); }, [5000]],
    ['reset', h => h.page.resetTimer(), [5000]],
    ['app exit', h => h.emitApp('hide'), [5000]],
    ['unload', h => h.page.onUnload(), [5000]],
    ['early stop', h => h.page.handleStop(), [5000, ...vibrationTimes(5200)]],
    ['restart', h => { h.page.handleStop(); h.page.startTimer(); }, [5000, 5200]]
  ]) {
    const h = createPage({ initialStorage: VIBRATION_SETTINGS });
    h.page.startTimer();
    h.advance(5200);
    interrupt(h);
    h.advance(4000);
    assert.deepEqual(h.vibrations, expected, name);
  }
});

test('failed long vibrations fall back to one short vibration per pulse without delaying the guide', () => {
  const h = createPage({ withGuide: true, initialStorage: { [GUEST_CUES]: { start: 'vibrate', end: 'chime' } } });
  h.wx.vibrateShort = h.wx.vibrateLong;
  h.wx.vibrateLong = options => options.fail({ errMsg: 'unavailable' });
  h.page.startTimer();
  h.advance(5000);
  assert.deepEqual(h.vibrations, [5000]);
  assert.deepEqual(h.plays(), [GUIDE_AUDIO]);
  h.advance(4000);
  assert.deepEqual(h.vibrations, [5000, 6400, 7800]);
  h.page.handleStop();
  assert.deepEqual(h.plays(), [GUIDE_AUDIO, CHIME_AUDIO]);
});

test('a device that limits back-to-back vibrations still receives all three reminders', () => {
  const h = createPage({ initialStorage: VIBRATION_SETTINGS });
  const record = h.wx.vibrateLong;
  let requests = 0;
  h.wx.vibrateLong = options => {
    if (++requests % 2 === 1) record();
    else options.fail({ errMsg: 'busy' });
  };
  h.page.startTimer();
  h.advance(9000);
  assert.deepEqual(h.vibrations, [5000, 6400, 7800]);
  assert.deepEqual(h.toasts, []);
});

test('a device without vibration support gives one warning per cue and stays silent', () => {
  const h = createPage({ initialStorage: VIBRATION_SETTINGS });
  delete h.wx.vibrateLong;
  h.page.startTimer();
  h.advance(9000);
  assert.equal(h.toasts.length, 1);
  assert.match(h.toasts[0].title, /震动/);
  assert.deepEqual(h.plays(), []);
  assert.equal(h.page.data.isRunning, true);
});

test('invalid cue ids fall back independently and an unreadable identity never borrows guest preferences', () => {
  for (const [initialStorage, expected] of [
    [{ [GUEST_CUES]: { start: 'unknown', end: 'chime' } }, [START_AUDIO, CHIME_AUDIO]],
    [{ [GUEST_CUES]: { start: 'chime', end: 'https://example.test/bell.mp3' } }, [CHIME_AUDIO, END_AUDIO]],
    [{ userOpenId: {}, [GUEST_CUES]: { start: 'chime', end: 'chime' } }, [START_AUDIO, END_AUDIO]]
  ]) {
    const h = createPage({ initialStorage });
    h.page.startTimer();
    h.advance(5000);
    h.page.handleStop();
    assert.deepEqual(h.plays(), expected);
  }
});

test('the guide waits until 起坐 finishes', () => {
  const { page, players, plays, advance } = createPage({ withGuide: true });
  page.startTimer();
  assert.deepEqual(plays(), []);
  advance(4999);
  assert.deepEqual(plays(), [], 'the initial wait must also keep the guide silent');
  advance(1);
  assert.deepEqual(plays(), [START_AUDIO]);
  players[0].emitEnded();
  assert.deepEqual(plays(), [START_AUDIO, GUIDE_AUDIO]);
});

test('pausing during the five-second wait freezes its remaining time until the timer resumes', () => {
  for (const pauseAt of [0, 2000, 4999]) {
    const { page, players, plays, advance } = createPage({ withGuide: true });
    page.startTimer();
    advance(pauseAt);
    page.pauseTimer();
    advance(10000);
    assert.deepEqual(plays(), [], `paused after ${pauseAt} ms`);
    page.startTimer();
    assert.deepEqual(plays(), [], 'resuming a pending cue must not play it immediately');
    advance(4999 - pauseAt);
    assert.deepEqual(plays(), [], '4,999 ms of cumulative running time is still silent');
    advance(1);
    assert.deepEqual(plays(), [START_AUDIO]);
    players[0].emitEnded();
    assert.deepEqual(plays(), [START_AUDIO, GUIDE_AUDIO]);
  }
});

test('multiple pauses preserve the cumulative five-second wait without adding another full delay', () => {
  const { page, plays, advance } = createPage({ withGuide: true });
  page.startTimer();
  advance(1200);
  page.pauseTimer();
  advance(10000);
  page.startTimer();
  advance(800);
  page.pauseTimer();
  advance(10000);
  page.startTimer();
  advance(2999);
  assert.deepEqual(plays(), []);
  advance(1);
  assert.deepEqual(plays(), [START_AUDIO]);
});

test('pausing and resuming 起坐 preserves its playback position and does not start the guide early', () => {
  const { page, players, audioCalls, plays, advance } = createPage({ withGuide: true });
  page.startTimer();
  advance(5000);
  const cue = players[0];
  cue.currentTime = 12.5;
  page.pauseTimer();
  assert.equal(cue.paused, true);
  const resumeIndex = audioCalls.length;
  page.startTimer();
  assert.equal(cue.currentTime, 12.5);
  assert.equal(cue.paused, false);
  assert.equal(audioCalls.slice(resumeIndex).some(call => call.player === cue && ['src', 'stop'].includes(call.action)), false);
  assert.deepEqual(plays(), [START_AUDIO, START_AUDIO]);
  cue.emitEnded();
  assert.deepEqual(plays(), [START_AUDIO, START_AUDIO, GUIDE_AUDIO]);
});

test('resuming after 起坐 finished resumes the guide without replaying 起坐', () => {
  const { page, players, plays, advance } = createPage({ withGuide: true });
  page.startTimer();
  advance(5000);
  players[0].emitEnded();
  const guide = players.find(player => player.src === GUIDE_AUDIO);
  guide.currentTime = 7;
  page.pauseTimer();
  assert.equal(guide.paused, true);
  page.startTimer();
  assert.equal(guide.currentTime, 7);
  assert.deepEqual(plays(), [START_AUDIO, GUIDE_AUDIO, GUIDE_AUDIO]);
});

test('countdown completion replaces a still-playing 起坐 with 收坐 and never starts the guide afterward', () => {
  const { page, players, plays, advance, toasts } = createPage({ withGuide: true });
  page.setData({ totalTime: 6, remainingTime: 6 });
  page.startTimer();
  advance(6000);
  assert.equal(page.data.isRunning, false);
  assert.deepEqual(plays(), [START_AUDIO, END_AUDIO]);
  assert.equal(toasts.at(-1).title, '不足1分钟，本次不会记录');
  players[0].emitEnded();
  advance(1000);
  assert.deepEqual(plays(), [START_AUDIO, END_AUDIO]);
});

test('countdown completion during the initial wait cancels 起坐 and plays only 收坐', () => {
  const { page, players, plays, advance, toasts } = createPage({ withGuide: true });
  page.setData({ totalTime: 2, remainingTime: 2 });
  page.startTimer();
  advance(2000);
  assert.equal(page.data.isRunning, false);
  assert.deepEqual(plays(), [END_AUDIO]);
  assert.equal(toasts.at(-1).title, '不足1分钟，本次不会记录');
  players[0].emitEnded();
  advance(10000);
  assert.deepEqual(plays(), [END_AUDIO], 'the canceled opening cue must not fire later');
});

test('manual stop plays 收坐 in both modes, including paused and still-waiting sessions', () => {
  for (const isCountdown of [true, false]) {
    for (const pauseFirst of [false, true]) {
      for (const stopAt of [1000, 5000]) {
        const { page, plays, navigations, advance } = createPage({ isCountdown });
        page.startTimer();
        advance(stopAt);
        if (pauseFirst) page.pauseTimer();
        page.handleStop();
        const expected = stopAt < 5000 ? [END_AUDIO] : [START_AUDIO, END_AUDIO];
        assert.deepEqual(plays(), expected, `countdown=${isCountdown}, paused=${pauseFirst}, stopAt=${stopAt}`);
        assert.deepEqual(navigations, []);
        page.stopTimer();
        advance(6000);
        assert.deepEqual(plays(), expected, 'stopping must cancel the pending cue and an idle stop must remain silent');
      }
    }
  }
});

test('manual stop under one minute shows a toast without opening a record in either mode', () => {
  for (const isCountdown of [true, false]) {
    for (const pauseFirst of [false, true]) {
      for (const stopAt of [0, 1000, 30000, 59999]) {
        const { page, navigations, toasts, advance } = createPage({ isCountdown });
        page.startTimer();
        advance(stopAt);
        if (pauseFirst) {
          page.pauseTimer();
          advance(120000);
        }
        page.handleStop();
        assert.deepEqual(navigations, []);
        assert.equal(toasts.length, 1);
        assert.equal(toasts[0].title, '不足1分钟，本次不会记录');
        assert.equal(toasts[0].icon, 'none');
        assert.equal(page.data.isRunning, false);
        assert.equal(page.data.isPaused, false);
        assert.equal(page.data.timerInterval, null);
        page.handleStop();
        assert.equal(toasts.length, 1, 'repeated stops must not show another toast');
      }
    }
  }
});

test('manual stop rounds elapsed minutes down once a full minute has elapsed in either mode', () => {
  for (const isCountdown of [true, false]) {
    for (const [seconds, minutes] of [[60, 1], [89, 1], [90, 1], [119, 1], [120, 2], [629, 10], [630, 10]]) {
      const { page, navigations, toasts, advance } = createPage({ isCountdown });
      page.applyDuration(30);
      page.startTimer();
      advance(seconds * 1000);
      page.handleStop();
      assert.deepEqual(navigations, []);
      assert.equal(page.data.completionDuration, minutes);
      assert.equal(page.data.showCompletionDialog, true);
      assert.deepEqual(toasts, []);
      assert.equal(page.data.isRunning, false);
      assert.equal(page.data.isPaused, false);
      assert.equal(page.data.timerInterval, null);
    }
  }
});

test('manual stop excludes completed and current pauses from the recorded duration', () => {
  for (const isCountdown of [true, false]) {
    for (const stopWhilePaused of [false, true]) {
      const { page, navigations, advance } = createPage({ isCountdown });
      page.startTimer();
      advance(60000);
      page.pauseTimer();
      advance(300000);
      page.startTimer();
      advance(90000);
      if (stopWhilePaused) {
        page.pauseTimer();
        advance(180000);
      }
      page.handleStop();
      assert.deepEqual(navigations, []);
      assert.equal(page.data.completionDuration, 2);
    }
  }
});

test('idle or repeated manual stops do not open another record', () => {
  for (const isCountdown of [true, false]) {
    const { page, navigations, advance } = createPage({ isCountdown });
    page.handleStop();
    assert.deepEqual(navigations, []);
    page.startTimer();
    advance(120000);
    page.handleStop();
    page.handleStop();
    assert.deepEqual(navigations, []);
    assert.equal(page.data.completionDuration, 2);
    assert.equal(page.data.showCompletionDialog, true);
  }
});

test('reset, mode changes, and duration changes cancel the cue without playing 收坐', () => {
  const changes = {
    reset: page => page.resetTimer(),
    mode: page => page.toggleMode({ detail: { value: false } }),
    duration: page => page.selectDuration({ currentTarget: { dataset: { value: 10 } } }),
    customDuration(page) {
      page.setData({ isValidCustomTime: true, customTimeInput: '12' });
      page.confirmCustomTime();
    }
  };
  for (const [name, change] of Object.entries(changes)) {
    for (const pauseFirst of [false, true]) {
      for (const changeAt of [2000, 5000]) {
        const { page, players, plays, advance } = createPage({ withGuide: true });
        page.startTimer();
        advance(changeAt);
        if (pauseFirst) page.pauseTimer();
        change(page);
        assert.equal(page.data.isRunning, false, name);
        assert.equal(page.data.isPaused, false, name);
        assert.equal(players[0].paused, true, name);
        players[0].emitEnded();
        advance(6000);
        assert.deepEqual(plays(), changeAt < 5000 ? [] : [START_AUDIO], `${name}, paused=${pauseFirst}, changeAt=${changeAt}`);
      }
    }
  }
});

test('a new session interrupts 收坐 and waits its own five seconds before 起坐 starts from the beginning', () => {
  const { page, players, plays, advance } = createPage();
  page.startTimer();
  advance(5000);
  page.stopTimer();
  players[0].currentTime = 8;
  page.startTimer();
  assert.equal(players[0].paused, true, 'the old closing cue must stop during the new wait');
  advance(4999);
  assert.deepEqual(plays(), [START_AUDIO, END_AUDIO]);
  advance(1);
  assert.equal(players[0].currentTime, 0);
  assert.deepEqual(plays(), [START_AUDIO, END_AUDIO, START_AUDIO]);
});

test('resetting during the wait gives a new session a full five-second delay', () => {
  const { page, plays, advance } = createPage({ withGuide: true });
  page.startTimer();
  advance(4000);
  page.resetTimer();
  page.startTimer();
  advance(1000);
  assert.deepEqual(plays(), [], 'the previous session deadline cannot trigger the new opening cue');
  advance(3999);
  assert.deepEqual(plays(), []);
  advance(1);
  assert.deepEqual(plays(), [START_AUDIO]);
});

test('the optional reflection dialog allows 收坐 to finish while the timer page is hidden', () => {
  const { page, players, plays, navigations, advance } = createPage({ isCountdown: false });
  page.startTimer();
  advance(60000);
  page.handleStop();
  page.onHide();
  assert.equal(navigations.length, 0);
  assert.equal(page.data.showCompletionDialog, true);
  assert.equal(players[0].src, END_AUDIO);
  assert.equal(players[0].paused, false);
  players[0].emitEnded();
  assert.deepEqual(plays(), [START_AUDIO, END_AUDIO]);
});

test('closing during 收坐 stops it in either lifecycle order and preserves the unsaved completion on return', () => {
  const completions = [
    { isCountdown: true, automatic: true },
    { isCountdown: true, automatic: false },
    { isCountdown: false, automatic: false }
  ];
  for (const { isCountdown, automatic } of completions) {
    for (const pageHidesFirst of [false, true]) {
      const { page, players, plays, records, storage, advance, emitApp } = createPage({ isCountdown, withGuide: true });
      const scenario = `countdown=${isCountdown}, automatic=${automatic}, pageHidesFirst=${pageHidesFirst}`;
      if (automatic) page.setData({ totalTime: 60, remainingTime: 60 });
      page.startTimer();
      advance(60000);
      if (!automatic) page.handleStop();
      page.onCompletionInput({ detail: { value: '下次打开继续填写' } });
      const completion = { ...page.pendingCompletion };
      const beforeExit = plays();
      assert.equal(players[0].src, END_AUDIO, scenario);
      assert.equal(players[0].paused, false, scenario);
      players[0].currentTime = 8;

      if (pageHidesFirst) page.onHide();
      emitApp('hide');
      assert.equal(players[0].paused, true, `app hide must stop 收坐 immediately: ${scenario}`);
      assert.equal(players[0].destroyed, true, `app hide must release the native cue context: ${scenario}`);
      assert.equal(page.audioPlayer, null, scenario);
      if (!pageHidesFirst) page.onHide();
      players[0].emitEnded();
      advance(60000);
      emitApp('show');
      page.onShow();
      advance(6000);

      assert.equal(players[0].paused, true, scenario);
      assert.equal(players.length, 1, 'returning must not recreate the old cue player');
      assert.deepEqual(plays(), beforeExit, 'returning or a queued audio callback must not restart audio');
      assert.equal(page.data.isRunning, false, scenario);
      assert.equal(page.data.showCompletionDialog, true, scenario);
      assert.equal(page.data.completionText, completion.text, scenario);
      assert.deepEqual({ ...page.pendingCompletion }, completion, scenario);
      assert.deepEqual({ ...storage.get('timerPendingCompletion') }, completion, scenario);
      assert.equal(records.length, 0, 'closing and returning must not submit the unfinished reflection');
    }
  }
});

test('closing from the daily page stops 收坐 without saving twice and a new session still plays 起坐 after five seconds', async () => {
  for (const isCountdown of [true, false]) {
    const { page, players, plays, records, storage, navigations, advance, emitApp } = createPage({ isCountdown });
    page.startTimer();
    const sessionId = page.sessionId;
    advance(60000);
    page.handleStop();
    await page.confirmCompletionAndViewDaily();
    assert.deepEqual(navigations, ['/pages/daily/daily1']);
    assert.equal(players[0].src, END_AUDIO);
    assert.equal(players[0].paused, false, 'navigation within the app allows 收坐 to finish');
    assert.equal(records.length, 1);
    const beforeExit = plays();

    emitApp('hide');
    assert.equal(players[0].paused, true, 'closing from another page must stop the retained timer player');
    assert.equal(players[0].destroyed, true, 'closing from another page must also release the native cue context');
    players[0].emitEnded();
    advance(60000);
    emitApp('show');
    page.onShow();
    await page.confirmCompletion();
    assert.deepEqual(plays(), beforeExit, 'returning must not replay the saved session cue');
    assert.equal(records.length, 1);
    assert.equal(records[0][4], sessionId);
    assert.equal(storage.get('timerPendingCompletion'), null);

    page.startTimer();
    assert.notEqual(page.sessionId, sessionId);
    advance(4999);
    assert.deepEqual(plays(), beforeExit);
    assert.equal(page.audioPlayer, null, 'only the next cue needs a new native player');
    advance(1);
    assert.deepEqual(plays(), [...beforeExit, START_AUDIO]);
    assert.notEqual(page.audioPlayer, players[0]);
    assert.equal(records.length, 1, 'starting another session must not resubmit the saved completion');
  }
});

test('callbacks from the destroyed closing cue cannot interrupt the next opening cue or start its guide early', () => {
  for (const event of ['emitEnded', 'emitError']) {
    const { page, players, plays, advance, emitApp } = createPage({ withGuide: true });
    page.startTimer();
    advance(5000);
    page.handleStop();
    const closingPlayer = page.audioPlayer;
    assert.equal(closingPlayer.src, END_AUDIO);

    emitApp('hide');
    page.onHide();
    emitApp('show');
    page.onShow();
    page.startTimer();
    advance(5000);
    const openingPlayer = page.audioPlayer;
    assert.notEqual(openingPlayer, closingPlayer);
    assert.equal(closingPlayer.destroyed, true);

    closingPlayer[event]();
    assert.equal(page.currentSessionSound, 'start', 'old events must not clear the new cue state');
    assert.equal(openingPlayer.paused, false);
    assert.equal(players.length, 2, 'old events must not create the guide player');
    assert.deepEqual(plays(), [START_AUDIO, END_AUDIO, START_AUDIO]);

    openingPlayer.emitEnded();
    assert.deepEqual(plays(), [START_AUDIO, END_AUDIO, START_AUDIO, GUIDE_AUDIO]);
  }
});

test('unloading destroys the cue player and queued callbacks cannot start or restart audio', () => {
  for (const cue of ['waiting', 'start', 'end']) {
    const { page, players, plays, advance, emitApp } = createPage({ withGuide: true });
    page.startTimer();
    advance(cue === 'waiting' ? 2000 : 5000);
    if (cue === 'end') page.stopTimer();
    const beforeUnload = plays();
    page.onUnload();
    assert.equal(players[0].destroyed, true);
    players[0].emitEnded();
    emitApp('hide');
    emitApp('show');
    advance(6000);
    assert.deepEqual(plays(), beforeUnload);
  }
});


test('completion saves an empty reflection once and closes the dialog without opening the daily page', async () => {
  const { page, records, navigations, advance, toasts, storage } = createPage();
  page.setData({ totalTime: 60, remainingTime: 60 });
  page.startTimer();
  const sessionId = page.sessionId;
  advance(60000);
  assert.equal(page.data.showCompletionDialog, true);
  assert.equal(page.data.showStopButton, false);
  assert.equal(page.data.showResetButton, false);
  assert.deepEqual(navigations, []);
  await Promise.all([page.confirmCompletion(), page.confirmCompletion()]);
  assert.equal(records.length, 1);
  assert.equal(records[0][0], 1);
  assert.equal(records[0][1].length, 0);
  assert.equal(records[0][2].length, 0);
  assert.equal(records[0][4], sessionId);
  assert.deepEqual(navigations, [], 'the primary completion action stays on the timer');
  assert.equal(page.data.showCompletionDialog, false);
  assert.equal(page.data.isSavingCompletion, false);
  assert.equal(page.data.isCompletionSaved, false);
  page.onShow();
  assert.equal(page.data.showCompletionDialog, false);
  assert.deepEqual(toasts, [], 'saving a completed timer does not show an upload result');
  assert.equal(storage.get('timerPendingCompletion'), null, 'upload retry must not reopen completion for a second save');
});

test('completion preloads the card and keeps the dialog stable until navigation and return finish', async () => {
  let route;
  const { page, advance, records, navigations, imagePrefetches } = createPage({
    navigateTo: options => { route = options; }
  });
  page.startTimer();
  assert.equal(imagePrefetches.length, 0);
  advance(60000);
  page.handleStop();
  assert.equal(imagePrefetches.length, 1, 'the image request starts while the reflection dialog is visible');
  await page.confirmCompletionAndViewDaily();
  assert.equal(page.data.showCompletionDialog, true, 'confirmation must not expose the timer behind the dialog');
  assert.equal(page.data.isSavingCompletion, true);
  await page.confirmCompletionAndViewDaily();
  assert.equal(navigations.length, 1, 'double taps cannot start concurrent routes');
  assert.equal(records.length, 1);
  page.onHide();
  route.success({});
  assert.equal(page.data.showCompletionDialog, true, 'the outgoing view remains stable during the native slide');
  page.onShow();
  assert.equal(page.data.showCompletionDialog, false);
  assert.equal(page.data.isSavingCompletion, false);
  assert.equal(page.data.isCompletionSaved, false);
  page.startTimer();
  assert.equal(page.data.isRunning, true);
});

test('failed navigation can retry opening the saved card without recording or moderating twice', async () => {
  for (const throws of [false, true]) {
    let route;
    let shouldFail = true;
    const checked = [];
    const { page, advance, records, navigations, toasts, storage } = createPage({
      checkText: async text => { checked.push(text); return true; },
      navigateTo(options) {
        route = options;
        if (throws && shouldFail) throw new Error('route failed');
      }
    });
    page.startTimer();
    advance(60000);
    page.handleStop();
    page.onCompletionInput({ detail: { value: '很平静' } });
    await page.confirmCompletionAndViewDaily();
    if (!throws) route.fail({ errMsg: 'navigateTo:fail' });
    assert.equal(page.data.showCompletionDialog, true);
    assert.equal(page.data.isSavingCompletion, false);
    assert.equal(page.data.isCompletionSaved, true);
    assert.equal(storage.get('timerPendingCompletion'), null);
    assert.equal(toasts.at(-1).title, '记录已保存，日签打开失败，请重试');
    page.startTimer();
    assert.equal(page.data.isRunning, false, 'the saved completion remains available for navigation retry');
    shouldFail = false;
    await Promise.all([page.confirmCompletionAndViewDaily(), page.confirmCompletionAndViewDaily()]);
    assert.equal(records.length, 1);
    assert.deepEqual(checked, ['很平静']);
    assert.equal(navigations.length, 2);
    page.onHide();
    route.success({});
    page.onShow();
    assert.equal(page.data.showCompletionDialog, false);
  }
});

test('a saved completion can finish on the timer after daily navigation fails without another save or text check', async () => {
  for (const throws of [false, true]) {
    let route;
    const checked = [];
    const { page, advance, records, navigations, storage } = createPage({
      checkText: async text => { checked.push(text); return true; },
      navigateTo(options) {
        route = options;
        if (throws) throw new Error('route failed');
      }
    });
    page.startTimer();
    const completedId = page.sessionId;
    advance(60000);
    page.handleStop();
    page.onCompletionInput({ detail: { value: '已保存的感受' } });
    await page.confirmCompletionAndViewDaily();
    if (!throws) route.fail({ errMsg: 'navigateTo:fail' });
    assert.equal(page.data.isCompletionSaved, true);
    assert.equal(page.data.isSavingCompletion, false);
    assert.equal(page.data.showCompletionDialog, true);
    assert.equal(storage.get('timerPendingCompletion'), null);
    assert.equal(records.length, 1);
    await Promise.all([page.confirmCompletion(), page.confirmCompletion()]);
    assert.equal(page.data.showCompletionDialog, false);
    assert.equal(page.data.isCompletionSaved, false);
    assert.equal(page.data.isSavingCompletion, false);
    assert.equal(page.data.completionText, '');
    assert.deepEqual(checked, ['已保存的感受']);
    assert.equal(records.length, 1);
    assert.deepEqual(navigations, ['/pages/daily/daily1']);
    await page.confirmCompletionAndViewDaily();
    assert.equal(navigations.length, 1, 'a queued daily click after finishing cannot reopen the old record');
    page.startTimer();
    assert.equal(page.data.isRunning, true);
    assert.notEqual(page.sessionId, completedId);
  }
});

test('mixed completion clicks save once and keep the destination chosen by the first click', async () => {
  for (const isCountdown of [true, false]) {
    for (const viewDaily of [false, true]) {
      let resolveCheck;
      let route;
      const checked = [];
      const { page, advance, records, navigations } = createPage({
        isCountdown,
        checkText(text) {
          checked.push(text);
          return new Promise(resolve => { resolveCheck = resolve; });
        },
        navigateTo: options => { route = options; }
      });
      page.startTimer();
      advance(60000);
      page.handleStop();
      page.onCompletionInput({ detail: { value: '一次确认' } });
      const pending = viewDaily ? page.confirmCompletionAndViewDaily() : page.confirmCompletion();
      assert.equal(page.data.isSavingCompletion, true);
      await (viewDaily ? page.confirmCompletion() : page.confirmCompletionAndViewDaily());
      assert.equal(records.length, 0);
      assert.deepEqual(checked, ['一次确认']);
      resolveCheck(true);
      await pending;
      assert.equal(records.length, 1);
      assert.deepEqual(navigations, viewDaily ? ['/pages/daily/daily1'] : []);
      if (viewDaily) {
        assert.equal(page.data.showCompletionDialog, true);
        assert.equal(page.data.isSavingCompletion, true);
        await page.confirmCompletion();
        await page.confirmCompletionAndViewDaily();
        assert.equal(page.data.showCompletionDialog, true, 'a pending route must retain its outgoing dialog');
        assert.equal(navigations.length, 1);
        page.onHide();
        route.success({});
        page.onShow();
      } else {
        assert.equal(page.data.showCompletionDialog, false);
        await page.confirmCompletionAndViewDaily();
        assert.deepEqual(navigations, [], 'a queued secondary click cannot change a completed stay action');
      }
      assert.equal(page.data.isSavingCompletion, false);
      assert.equal(page.data.isCompletionSaved, false);
      assert.equal(records.length, 1);
      assert.deepEqual(checked, ['一次确认']);
    }
  }
});

test('a background reflection check saves once and preserves the chosen completion destination without auto-navigation', async () => {
  for (const isCountdown of [true, false]) {
    for (const viewDaily of [false, true]) {
      let resolveCheck;
      const { page, advance, records, navigations, emitApp, storage } = createPage({
        isCountdown,
        checkText: () => new Promise(resolve => { resolveCheck = resolve; })
      });
      page.startTimer();
      advance(60000);
      page.handleStop();
      page.onCompletionInput({ detail: { value: '安静' } });
      const pending = viewDaily ? page.confirmCompletionAndViewDaily() : page.confirmCompletion();
      page.onHide();
      emitApp('hide');
      resolveCheck(true);
      await pending;
      assert.equal(records.length, 1);
      assert.deepEqual(navigations, []);
      assert.equal(page.pendingCompletion, null);
      assert.equal(storage.get('timerPendingCompletion'), null);
      assert.equal(page.data.isSavingCompletion, false);
      assert.equal(page.data.isCompletionSaved, viewDaily);
      assert.equal(page.data.showCompletionDialog, viewDaily);
      emitApp('show');
      page.onShow();
      assert.deepEqual(navigations, [], 'returning to the timer must not resume a navigation implicitly');
      if (viewDaily) {
        await page.confirmCompletionAndViewDaily();
        assert.deepEqual(navigations, ['/pages/daily/daily1']);
        assert.equal(records.length, 1);
      } else {
        page.startTimer();
        assert.equal(page.data.isRunning, true);
      }
    }
  }
});

test('a late navigation failure stays silent while hidden and allows retry on return', async () => {
  let route;
  const { page, advance, records, navigations, toasts } = createPage({
    navigateTo: options => { route = options; }
  });
  page.startTimer();
  advance(60000);
  page.handleStop();
  await page.confirmCompletionAndViewDaily();
  page.onHide();
  route.fail({ errMsg: 'navigateTo:fail' });
  assert.deepEqual(toasts, []);
  assert.equal(page.data.isSavingCompletion, false);
  page.onShow();
  await page.confirmCompletionAndViewDaily();
  assert.equal(records.length, 1);
  assert.equal(navigations.length, 2);
});

test('both timer modes finish locally and a late upload result cannot interrupt the next session', async () => {
  for (const ending of ['count-up stop', 'countdown stop', 'countdown automatic']) {
    for (const outcome of ['success', 'failure', 'rejection']) {
      let resolveUpload;
      let rejectUpload;
      const uploadCalls = [];
      const { page, records, uploads, advance, toasts, storage, navigations } = createPage({
        isCountdown: ending !== 'count-up stop',
        backgroundUpload(...args) {
          uploadCalls.push(args);
          return new Promise((resolve, reject) => { resolveUpload = resolve; rejectUpload = reject; });
        }
      });
      const totalTime = ending === 'countdown automatic' ? 60 : 120;
      page.setData({ totalTime, remainingTime: totalTime });
      page.startTimer();
      const completedSessionId = page.sessionId;
      advance(60000);
      if (ending !== 'countdown automatic') page.handleStop();
      assert.deepEqual(navigations, [], ending);
      await Promise.all([page.confirmCompletion(), page.confirmCompletion()]);
      assert.deepEqual(navigations, [], ending);
      page.onShow();
      assert.equal(page.data.isSavingCompletion, false, 'completion releases controls before the upload finishes');
      assert.equal(page.data.showCompletionDialog, false);
      assert.equal(toasts.length, 0);
      assert.equal(records.length, 1);
      assert.equal(uploadCalls.length, 1);
      assert.equal(uploadCalls[0][4], records[0][4]);
      assert.equal(uploadCalls[0][3], records[0][3]);
      assert.equal(storage.get('timerPendingCompletion'), null, 'the saved record owns recovery while upload is in flight');
      page.startTimer();
      assert.equal(page.data.isRunning, true, 'a new session can start before the upload finishes');
      assert.notEqual(page.sessionId, completedSessionId);
      const nextSessionId = page.sessionId;
      const nextState = structuredClone(storage.get('timerState'));
      if (outcome === 'rejection') rejectUpload(new Error('network disconnected'));
      else resolveUpload({ success: outcome === 'success', cloudSynced: outcome === 'success' });
      await Promise.all(uploads);
      assert.equal(page.data.isRunning, true);
      assert.equal(page.sessionId, nextSessionId);
      assert.deepEqual(structuredClone(storage.get('timerState')), nextState);
      assert.equal(page.data.showCompletionDialog, false);
      assert.equal(page.data.completionNotice, '');
      assert.deepEqual(toasts, [], `${ending}: ${outcome} must stay silent`);
      await page.confirmCompletion();
      assert.equal(records.length, 1);
      assert.equal(uploadCalls.length, 1);
      assert.deepEqual(navigations, [], 'late uploads and repeated confirms must not navigate');
    }
  }
});

test('timer upload timeout stays silent after local completion and reopening does not record again', async () => {
  let resolveUpload;
  const { page, records, uploads, advance, toasts, storage } = createPage({
    backgroundUpload: () => new Promise(resolve => { resolveUpload = resolve; })
  });
  page.setData({ totalTime: 60, remainingTime: 60 });
  page.startTimer();
  advance(60000);
  await page.confirmCompletion();
  page.onShow();
  advance(12299);
  assert.equal(page.data.isSavingCompletion, false);
  assert.equal(page.data.showCompletionDialog, false);
  assert.equal(toasts.length, 0);
  page.onUnload();
  page.setData = () => { throw new Error('a completed upload cannot update an unloaded page'); };
  advance(1);
  resolveUpload({ success: true, cloudSynced: false, syncErrorCode: 'CLOUD_TIMEOUT' });
  await Promise.all(uploads);
  assert.deepEqual(toasts, []);
  assert.equal(records.length, 1);
  const reopened = createPage({ initialStorage: Object.fromEntries(storage) });
  assert.equal(reopened.page.data.showCompletionDialog, false);
  assert.deepEqual(reopened.toasts, []);
  await reopened.page.confirmCompletion();
  assert.equal(reopened.records.length, 0);
});

test('a background timer completion keeps its neutral notice after an upload failure', async () => {
  let resolveUpload;
  const { page, records, uploads, advance, emitApp, storage } = createPage({
    isCountdown: false,
    backgroundUpload: () => new Promise(resolve => { resolveUpload = resolve; })
  });
  page.startTimer();
  advance(60000);
  emitApp('hide');
  assert.equal(records.length, 1);
  assert.equal(storage.get('timerPendingCompletion'), null);
  assert.equal(storage.get('timerCompletionNotice'), '正计时已结束，1分钟已存本机');
  page.onUnload();
  page.setData = () => { throw new Error('a completed upload cannot update an unloaded page'); };
  resolveUpload({ success: true, cloudSynced: false, syncErrorCode: 'CLOUD_TIMEOUT' });
  await Promise.all(uploads);
  assert.equal(storage.get('timerCompletionNotice'), '正计时已结束，1分钟已存本机');
  const reopened = createPage({ initialStorage: Object.fromEntries(storage) });
  assert.equal(reopened.records.length, 0);
  assert.equal(reopened.toasts.at(-1).title, '正计时已结束，1分钟已存本机');
});

test('optional reflection is checked and recorded as text with no emotion', async () => {
  const checked = [];
  let releaseCheck;
  const { page, records, advance } = createPage({
    isCountdown: false,
    checkText: text => { checked.push(text); return new Promise(resolve => { releaseCheck = resolve; }); }
  });
  page.startTimer();
  advance(120000);
  page.handleStop();
  page.onCompletionInput({ detail: { value: '  很安静  ' } });
  const pending = page.confirmCompletion();
  await page.confirmCompletion();
  assert.equal(records.length, 0);
  assert.deepEqual(checked, ['很安静']);
  releaseCheck(true);
  await pending;
  assert.equal(records.length, 1);
  assert.equal(records[0][2][0].text, '很安静');
  assert.equal(records[0][2][0].emotion.length, 0);
});

test('count-up and countdown save offline reflections locally without contacting the cloud or duplicate records', async () => {
  for (const isCountdown of [false, true]) {
    let cloudRequests = 0;
    const { page, records, storage, advance, toasts } = createPage({
      isCountdown,
      networkType: 'none',
      contentSecRequest() {
        cloudRequests += 1;
        return new Promise(() => {});
      }
    });
    page.setData({ totalTime: 120, remainingTime: 120 });
    page.startTimer();
    const sessionId = page.sessionId;
    advance(120000);
    if (!isCountdown) page.handleStop();
    const endedAt = page.pendingCompletion.endedAt;
    page.onCompletionInput({ detail: { value: '  离线时也很安静  ' } });

    await Promise.all([page.confirmCompletion(), page.confirmCompletion()]);

    assert.equal(cloudRequests, 0, 'known offline status must skip cloud moderation');
    assert.equal(records.length, 1);
    assert.equal(records[0][0], 2);
    assert.equal(records[0][2][0].text, '离线时也很安静');
    assert.equal(records[0][3], endedAt);
    assert.equal(records[0][4], sessionId);
    page.onShow();
    assert.equal(page.data.isSavingCompletion, false);
    assert.equal(page.data.showCompletionDialog, false);
    assert.equal(page.pendingCompletion, null);
    assert.equal(storage.get('timerPendingCompletion'), null);
    assert.deepEqual(toasts, [], 'an offline timer completion does not show an upload failure');
    await page.confirmCompletion();
    assert.equal(records.length, 1);

    const reopened = createPage({ initialStorage: Object.fromEntries(storage), networkType: 'none' });
    await reopened.page.confirmCompletion();
    assert.equal(reopened.records.length, 0, 'reopening must not save an offline completion a second time');
  }
});

test('both timer modes release saving within 1500 ms when the network request hangs', async () => {
  for (const isCountdown of [false, true]) {
    let resolveRequest;
    const { page, records, advance } = createPage({
      isCountdown,
      networkType: 'wifi',
      contentSecRequest: () => new Promise(resolve => { resolveRequest = resolve; })
    });
    page.setData({ totalTime: 60, remainingTime: 60 });
    page.startTimer();
    advance(60000);
    if (!isCountdown) page.handleStop();
    page.onCompletionInput({ detail: { value: '弱网时的感受' } });
    const pending = page.confirmCompletion();
    await page.confirmCompletion();
    assert.equal(page.data.isSavingCompletion, true);
    advance(1499);
    await Promise.resolve();
    assert.equal(records.length, 0);
    advance(1);
    await pending;

    assert.equal(records.length, 1);
    assert.equal(records[0][2][0].text, '弱网时的感受');
    page.onShow();
    assert.equal(page.data.isSavingCompletion, false);
    assert.equal(page.data.showCompletionDialog, false);
    resolveRequest({ result: { success: true, safe: true } });
    await Promise.resolve();
    await page.confirmCompletion();
    assert.equal(records.length, 1, 'a late network response cannot save the completed session again');
  }
});

test('an online rejected reflection stays editable and either completion action can retry after clearing it', async () => {
  for (const isCountdown of [false, true]) {
    for (const action of ['confirmCompletion', 'confirmCompletionAndViewDaily']) {
      const { page, records, advance, storage, navigations } = createPage({
        isCountdown,
        networkType: 'wifi',
        contentSecRequest: async () => ({ result: { success: true, safe: false } })
      });
      page.setData({ totalTime: 60, remainingTime: 60 });
      page.startTimer();
      advance(60000);
      if (!isCountdown) page.handleStop();
      page.onCompletionInput({ detail: { value: 'blocked' } });
      await page[action]();
      assert.equal(records.length, 0);
      assert.deepEqual(navigations, []);
      assert.equal(page.data.showCompletionDialog, true);
      assert.equal(page.data.isSavingCompletion, false);
      assert.equal(page.data.isCompletionSaved, false);
      assert.equal(page.data.completionText, 'blocked');
      assert.equal(storage.get('timerPendingCompletion').text, 'blocked');
      page.onCompletionInput({ detail: { value: '' } });
      await page[action]();
      assert.equal(records.length, 1);
      assert.deepEqual(navigations, action === 'confirmCompletion' ? [] : ['/pages/daily/daily1']);
      page.onShow();
      assert.equal(page.data.showCompletionDialog, false);
      assert.equal(page.data.isSavingCompletion, false);
    }
  }
});

test('count-up ends on background with the actual duration and never accrues offline time', () => {
  for (const pauseFirst of [false, true]) {
    const { page, records, storage, advance, emitApp, toasts } = createPage({ isCountdown: false });
    page.startTimer();
    advance(125000);
    if (pauseFirst) { page.pauseTimer(); advance(120000); }
    const beforeHide = page.calculateElapsedTime();
    emitApp('hide');
    assert.equal(records.length, 1);
    assert.equal(records[0][0], 2);
    assert.equal(page.data.elapsedTime, beforeHide);
    assert.equal(page.data.isRunning, false);
    assert.equal(page.data.isPaused, false);
    assert.equal(page.data.timerInterval, null);
    assert.equal(page.startSoundTimer, null);
    assert.equal(storage.get('timerState'), null);
    advance(3600000);
    emitApp('show');
    page.onShow();
    assert.equal(page.data.elapsedTime, beforeHide);
    assert.match(toasts.at(-1).title, /正计时已结束/);
    assert.equal(records.length, 1);
    page.onUnload();
    assert.equal(records.length, 1);
  }
});

test('closing an unfinished count-up shorter than one minute does not create a record or restart the cue', () => {
  const { page, records, plays, advance, emitApp } = createPage({ isCountdown: false });
  page.startTimer();
  advance(2000);
  emitApp('hide');
  advance(60000);
  assert.equal(records.length, 0);
  assert.deepEqual(plays(), []);
  assert.equal(page.data.isRunning, false);
});

test('exiting a running or paused countdown stops it immediately and records only completed minutes once', () => {
  for (const pauseFirst of [false, true]) {
    for (const pageHidesFirst of [false, true]) {
      const { page, records, storage, advance, emitApp, toasts } = createPage();
      page.startTimer();
      const sessionId = page.sessionId;
      advance(125000);
      if (pauseFirst) { page.pauseTimer(); advance(120000); }
      if (pageHidesFirst) page.onHide();
      emitApp('hide');
      if (!pageHidesFirst) page.onHide();
      assert.equal(page.data.isRunning, false);
      assert.equal(page.data.isPaused, false);
      assert.equal(page.data.elapsedTime, 125);
      assert.equal(page.data.remainingTime, page.data.totalTime - 125);
      assert.equal(page.data.timerInterval, null);
      assert.equal(page.startSoundTimer, null);
      assert.equal(page.data.showStopButton, false);
      assert.equal(page.data.showResetButton, false);
      assert.equal(storage.get('timerState').status, 'exited');
      assert.equal(records.length, 1);
      assert.equal(records[0][0], 2);
      assert.equal(records[0][4], sessionId);
      const endedAt = records[0][3];
      emitApp('hide');
      advance(3600000);
      emitApp('show');
      page.onShow();
      assert.equal(page.data.isRunning, false);
      assert.equal(page.data.elapsedTime, 125);
      assert.equal(page.data.remainingTime, page.data.totalTime - 125);
      assert.match(toasts.at(-1).title, /倒计时已结束/);
      assert.equal(records.length, 1);
      assert.equal(records[0][3], endedAt);
      page.onUnload();
      assert.equal(records.length, 1);
      const reopened = createPage({ initialStorage: Object.fromEntries(storage) });
      assert.equal(reopened.page.data.isRunning, false);
      assert.equal(reopened.records.length, 0);
    }
  }
});

test('exiting a countdown silences pending 起坐, playing 起坐, and playing guide audio', () => {
  for (const sound of ['waiting', 'start', 'guide']) {
    const { page, players, plays, records, advance, emitApp } = createPage({ withGuide: true });
    page.startTimer();
    advance(sound === 'waiting' ? 2000 : 5000);
    if (sound === 'guide') players[0].emitEnded();
    const beforeExit = plays();
    emitApp('hide');
    assert.ok(players.every(player => player.paused), sound);
    players[0].emitEnded();
    advance(3600000);
    emitApp('show');
    page.onShow();
    assert.deepEqual(plays(), beforeExit, 'exit must cancel pending cues without playing 收坐');
    assert.equal(page.data.isRunning, false);
    assert.equal(records.length, 0, 'less than a minute must not create a record');
  }
});

test('page recreation continues the foreground countdown; a real exit still ends it', () => {
  const h = createPage();
  h.page.startTimer();
  const sessionId = h.page.sessionId;
  h.advance(90000);
  h.page.onUnload();
  h.page.setData = () => { throw new Error('unloaded page cannot render'); };
  assert.equal(h.countdown.getSnapshot().isRunning, true);
  assert.equal(h.records.length, 0);
  h.advance(30000);
  const reopened = h.recreatePage();
  assert.equal(reopened.sessionId, sessionId);
  assert.equal(reopened.data.elapsedTime, 120);
  assert.equal(reopened.data.remainingTime, 300);
  assert.equal(h.plays().filter(src => src === START_AUDIO).length, 1);
  h.emitApp('hide');
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0][0], 2);
  h.emitApp('show'); reopened.onShow(); reopened.startTimer();
  assert.equal(reopened.data.elapsedTime, 0);
  assert.notEqual(reopened.sessionId, sessionId);
});

test('countdown checkpoints recover only the last known duration after an exit without callbacks', () => {
  const { page, storage, advance } = createPage();
  page.startTimer();
  advance(127000);
  const state = storage.get('timerState');
  assert.equal(state.elapsedTime, 125);
  assert.equal(state.saveTime, state.startTimestamp + 125000);
  for (const isPaused of [false, true]) {
    const savedAt = Date.parse('2026-09-17T08:00:00+08:00');
    const reopened = createPage({ initialStorage: {
      timerState: {
        ...state, isRunning: !isPaused, isPaused, status: isPaused ? 'paused' : 'running', saveTime: savedAt,
        startTimestamp: savedAt - 125000, pauseTimestamp: isPaused ? savedAt : 0
      }
    } });
    assert.equal(reopened.page.data.isRunning, false);
    assert.equal(reopened.page.data.isPaused, false);
    assert.equal(reopened.page.data.elapsedTime, 0);
    assert.equal(reopened.page.data.remainingTime, reopened.page.data.totalTime);
    assert.equal(reopened.records.length, 1);
    assert.equal(reopened.records[0][0], 2);
    assert.equal(reopened.records[0][3], savedAt);
    assert.equal(reopened.records[0][4], state.sessionId);
    assert.equal(reopened.storage.get('timerState').status, 'exited');
  }
});

test('a delayed countdown exit cannot record more than its configured duration', () => {
  const { page, records, jump, emitApp } = createPage();
  page.setData({ totalTime: 60, remainingTime: 60 });
  page.startTimer();
  const startedAt = page.data.startTimestamp;
  jump(125000);
  emitApp('hide');
  assert.equal(page.data.isRunning, false);
  assert.equal(page.data.elapsedTime, 60);
  assert.equal(page.data.remainingTime, 0);
  assert.equal(records.length, 1);
  assert.equal(records[0][0], 1);
  assert.equal(records[0][3], startedAt + 60000);
});

test('unloading a count-up records it once and ends the session', () => {
  const { page, records, advance } = createPage({ isCountdown: false });
  page.startTimer();
  advance(90000);
  page.onUnload();
  assert.equal(records.length, 1);
  assert.equal(records[0][0], 1);
  assert.equal(page.data.isRunning, false);
});

test('either completion action can retry a failed save with the original session id, timestamp and reflection', async () => {
  for (const action of ['confirmCompletion', 'confirmCompletionAndViewDaily']) {
    const attempts = [];
    const { page, storage, advance, toasts, navigations } = createPage({
      recordCheckin(...args) {
        attempts.push(args);
        if (attempts.length === 1) throw new Error('disk busy');
        return { success: true };
      }
    });
    page.startTimer();
    advance(60000);
    page.handleStop();
    page.onCompletionInput({ detail: { value: '继续保留感受' } });
    await page[action]();
    assert.equal(page.data.showCompletionDialog, true);
    assert.equal(page.data.isSavingCompletion, false, 'a local write failure must release both save actions');
    assert.equal(page.data.isCompletionSaved, false);
    assert.equal(storage.get('timerPendingCompletion').text, '继续保留感受');
    assert.equal(toasts.at(-1).title, '保存失败，请重试');
    assert.deepEqual(navigations, [], 'a failed save must never open the daily page');
    advance(60000);
    await page[action]();
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0][3], attempts[1][3]);
    assert.equal(attempts[0][4], attempts[1][4]);
    assert.equal(attempts[1][2][0].text, '继续保留感受');
    assert.deepEqual(navigations, action === 'confirmCompletion' ? [] : ['/pages/daily/daily1']);
    page.onShow();
    assert.equal(page.data.showCompletionDialog, false);
    assert.equal(page.data.isSavingCompletion, false);
    assert.equal(storage.get('timerPendingCompletion'), null);
    assert.equal(toasts.length, 1, 'successful retry adds no upload result notification');
  }
});

test('a restored count-up uses its last foreground checkpoint without adding closed time', () => {
  const savedAt = Date.parse('2026-09-17T08:00:00+08:00');
  const { page, records, storage } = createPage({ initialStorage: {
    timerState: {
      sessionId: 'timer_saved', isCountdown: false, isRunning: true, isPaused: false,
      elapsedTime: 125, totalTime: 1800, saveTime: savedAt, startTimestamp: savedAt - 125000,
      totalPausedTime: 0, pauseTimestamp: 0
    }
  } });
  assert.equal(records.length, 1);
  assert.equal(records[0][0], 2);
  assert.equal(records[0][3], savedAt);
  assert.equal(records[0][4], 'timer_saved');
  assert.equal(page.data.isRunning, false);
  assert.equal(storage.get('timerState'), null);
});

test('unfinished reflection restores the same completion and text after reopening', async () => {
  const completion = { sessionId: 'timer_pending', duration: 7, endedAt: 1720000000000, text: '坐得很稳' };
  const { page, records } = createPage({ initialStorage: { timerPendingCompletion: completion } });
  assert.equal(page.data.showCompletionDialog, true);
  assert.equal(page.data.completionText, completion.text);
  page.startTimer();
  assert.equal(page.data.isRunning, false);
  await page.confirmCompletion();
  assert.equal(records[0][3], completion.endedAt);
  assert.equal(records[0][4], completion.sessionId);
});

test('either timer mode can start a fresh session immediately after completing without navigation', async () => {
  for (const isCountdown of [true, false]) {
    const { page, advance, records, navigations, storage } = createPage({ isCountdown });
    page.startTimer();
    const firstId = page.sessionId;
    advance(60000);
    page.handleStop();
    page.onCompletionInput({ detail: { value: '已结束' } });
    await page.confirmCompletion();
    assert.deepEqual(navigations, []);
    assert.equal(page.data.showCompletionDialog, false);
    assert.equal(page.data.completionText, '');
    assert.equal(page.data.isSavingCompletion, false);
    assert.equal(page.data.isCompletionSaved, false);
    assert.equal(page.pendingCompletion, null);
    assert.equal(storage.get('timerPendingCompletion'), null);
    assert.equal(records.length, 1);
    assert.equal(records[0][2][0].text, '已结束');
    page.startTimer();
    assert.equal(page.data.isRunning, true, 'the next session must not need an onShow cleanup');
    assert.notEqual(page.sessionId, firstId);
    assert.equal(page.data.elapsedTime, 0);
    assert.equal(page.data.showStopButton, true);
    assert.equal(page.data.showResetButton, true);
    assert.equal(records.length, 1);
  }
});

test('opening the timer selects the first recommendation in its saved order, even when 30 remains available', () => {
  for (const durations of [[20, 7, 10], [60, 30, 7], ['15', 0, 'invalid', 10, 15, 181]]) {
    const { page } = createPage({ initialStorage: { timerRecommendedDurations: durations } });
    const first = Number(durations[0]);
    assert.equal(page.data.duration, first);
    assert.equal(page.data.durationText, `${first} 分钟`);
    assert.equal(page.data.totalTime, first * 60);
    assert.equal(page.data.remainingTime, first * 60);
    assert.equal(page.data.displayTime, `${String(first).padStart(2, '0')}:00`);
    page.startTimer();
    assert.equal(page.data.totalTime, first * 60);
  }
});

test('an empty recommendation list remains empty and custom durations still work', () => {
  const { page } = createPage({ initialStorage: { timerRecommendedDurations: [] } });
  assert.equal(page.data.timeOptions.length, 0);
  assert.equal(page.data.duration, 7);
  page.applyDuration(42);
  assert.equal(page.data.displayTime, '42:00');
});

test('removing the selected recommendation updates an idle timer but keeps an explicit custom duration', () => {
  const { page } = createPage({ initialStorage: { timerRecommendedDurations: [10, 30, 60] } });
  page.applyDuration(30);
  page.removeRecommendedDuration({ currentTarget: { dataset: { value: 30 } } });
  assert.equal(page.data.duration, 10);
  assert.equal(page.data.totalTime, 600);
  assert.equal(page.data.remainingTime, 600);
  assert.equal(page.data.displayTime, '10:00');
  page.applyDuration(42);
  page.removeRecommendedDuration({ currentTarget: { dataset: { value: 10 } } });
  assert.equal(page.data.duration, 42);
});

test('moving recommendations in either direction persists their order and respects the ends of the list', () => {
  const { page, storage } = createPage({ initialStorage: { timerRecommendedDurations: [10, 30, 60] } });
  page.showTimePicker();
  page.toggleDurationEditing();
  const move = (value, offset) => page.moveRecommendedDuration({ currentTarget: { dataset: { value, offset } } });
  move(30, -1);
  assert.deepEqual(Array.from(storage.get('timerRecommendedDurations')), [30, 10, 60]);
  move(10, 1);
  assert.deepEqual(Array.from(storage.get('timerRecommendedDurations')), [30, 60, 10]);
  move(30, -1);
  move(10, 1);
  move(99, 1);
  assert.deepEqual(Array.from(storage.get('timerRecommendedDurations')), [30, 60, 10]);
  assert.equal(page.data.showTimePicker, true);
  assert.equal(page.data.editingDurations, true);
  const reopened = createPage({ initialStorage: Object.fromEntries(storage) }).page;
  assert.deepEqual(Array.from(reopened.data.timeOptions, item => item.value), [30, 60, 10]);
  assert.equal(reopened.data.duration, 30);
});

test('editing and adding recommendations preserve manual order without duplicating durations', () => {
  const { page, storage } = createPage({ initialStorage: { timerRecommendedDurations: [60, 10, 30] } });
  page.editRecommendedDuration({ currentTarget: { dataset: { value: 10 } } });
  page.onCustomTimeInput({ detail: { value: '15' } });
  page.confirmCustomTime();
  assert.deepEqual(Array.from(storage.get('timerRecommendedDurations')), [60, 15, 30]);
  page.addRecommendedDuration();
  page.onCustomTimeInput({ detail: { value: '7' } });
  page.confirmCustomTime();
  assert.deepEqual(Array.from(storage.get('timerRecommendedDurations')), [60, 15, 30, 7]);
  page.editRecommendedDuration({ currentTarget: { dataset: { value: 30 } } });
  page.onCustomTimeInput({ detail: { value: '60' } });
  page.confirmCustomTime();
  assert.deepEqual(Array.from(storage.get('timerRecommendedDurations')), [15, 60, 7]);
});

test('recommended durations can be added, edited, removed, reordered and restored without changing a running session', () => {
  const { page, storage, advance } = createPage();
  page.startTimer();
  advance(10000);
  page.addRecommendedDuration();
  page.onCustomTimeInput({ detail: { value: '12' } });
  page.confirmCustomTime();
  assert.ok(page.data.timeOptions.some(item => item.value === 12));
  assert.equal(page.data.isRunning, true);
  page.editRecommendedDuration({ currentTarget: { dataset: { value: 12 } } });
  page.onCustomTimeInput({ detail: { value: '25' } });
  page.confirmCustomTime();
  assert.equal(page.data.timeOptions.some(item => item.value === 12), false);
  assert.ok(page.data.timeOptions.some(item => item.value === 25));
  page.removeRecommendedDuration({ currentTarget: { dataset: { value: 7 } } });
  page.toggleDurationEditing();
  page.moveRecommendedDuration({ currentTarget: { dataset: { value: 60, offset: -1 } } });
  assert.equal(page.data.duration, 7);
  assert.equal(page.data.totalTime, 420);
  assert.equal(page.data.elapsedTime, 10);
  assert.equal(page.data.isRunning, true);
  const saved = storage.get('timerRecommendedDurations');
  const restored = createPage({ initialStorage: { timerRecommendedDurations: saved } }).page;
  assert.deepEqual(Array.from(restored.data.timeOptions, item => item.value), Array.from(saved));
  assert.equal(saved.includes(7), false);
});

test('custom time accepts only whole minutes within 1 to 180 and can be selected without becoming a recommendation', () => {
  const { page, storage } = createPage();
  for (const value of ['', '0', '-1', '181', '12x', '1.5']) {
    page.onCustomTimeInput({ detail: { value } });
    assert.equal(page.data.isValidCustomTime, false, value);
  }
  page.chooseCustomDuration();
  page.onCustomTimeInput({ detail: { value: '42' } });
  page.confirmCustomTime();
  assert.equal(page.data.duration, 42);
  assert.equal(page.data.remainingTime, 2520);
  assert.equal(page.data.displayTime, '42:00');
  assert.equal(storage.has('timerRecommendedDurations'), false);
});


test('reopening a countdown never fills the remaining duration with time spent outside the app', async () => {
  const startTimestamp = Date.parse('2026-09-18T01:59:00+08:00');
  const { page, records } = createPage({ initialStorage: {
    timerState: {
      sessionId: 'timer_countdown', isCountdown: true, isRunning: true, isPaused: false,
      elapsedTime: 30, totalTime: 60, saveTime: startTimestamp + 30000, startTimestamp,
      totalPausedTime: 0, pauseTimestamp: 0
    }
  } });
  assert.equal(page.data.isRunning, false);
  assert.equal(page.data.showStopButton, false);
  assert.equal(page.data.showResetButton, false);
  assert.equal(page.data.showCompletionDialog, false);
  assert.equal(page.data.elapsedTime, 0);
  assert.equal(page.data.remainingTime, page.data.totalTime);
  await page.confirmCompletion();
  assert.equal(records.length, 0, 'only 30 seconds were completed before exiting');
});

test('count-up background completion notice survives restarting the page', () => {
  const { page, storage, emitApp, advance } = createPage({ isCountdown: false });
  page.startTimer();
  advance(60000);
  emitApp('hide');
  const reopened = createPage({ initialStorage: Object.fromEntries(storage) });
  assert.equal(reopened.toasts.at(-1).title, '正计时已结束，1分钟已存本机');
  assert.equal(reopened.toasts.at(-1).icon, 'none');
  assert.equal(reopened.records.length, 0);
  assert.equal(reopened.storage.get('timerCompletionNotice'), '');
});

test('a locally saved timer completion is not resubmitted by foreground or page recovery', async () => {
  const { page, storage, records, advance, emitApp, toasts } = createPage();
  page.startTimer();
  advance(60000);
  page.handleStop();
  await page.confirmCompletion();
  assert.equal(records.length, 1);
  assert.equal(page.pendingCompletion, null);
  assert.equal(storage.get('timerPendingCompletion'), null);
  assert.deepEqual(toasts, []);
  emitApp('hide');
  emitApp('show');
  page.onShow();
  await page.confirmCompletion();
  assert.equal(records.length, 1);
  const reopened = createPage({ initialStorage: Object.fromEntries(storage) });
  assert.equal(reopened.page.data.showCompletionDialog, false);
  await reopened.page.confirmCompletion();
  assert.equal(reopened.records.length, 0, 'the shared upload queue owns unfinished cloud uploads');
});


test('count-up ends at the 24-hour limit in foreground updates and timestamp resynchronization', async () => {
  for (const method of ['updateForegroundTimer', 'syncTimerTime']) {
    const { page, records, jump } = createPage({ isCountdown: false });
    page.startTimer();
    const startedAt = page.data.startTimestamp;
    jump(86400000 - 1000);
    page[method]();
    assert.equal(page.data.isRunning, true, method);
    jump(1000);
    page[method]();
    assert.equal(page.data.isRunning, false, method);
    assert.equal(page.data.elapsedTime, 86400);
    assert.equal(page.data.completionDuration, 1440);
    assert.equal(page.data.showResetButton, false);
    await page.confirmCompletion();
    assert.equal(records.length, 1);
    assert.equal(records[0][0], 1440);
    assert.equal(records[0][3], startedAt + 86400000);
  }
});

test('delayed updates or background exits cannot create a record over 1440 minutes', async () => {
  for (const action of ['updateForegroundTimer', 'syncTimerTime', 'appHide']) {
    const { page, records, jump, emitApp } = createPage({ isCountdown: false });
    page.startTimer();
    const startedAt = page.data.startTimestamp;
    jump(90000000);
    if (action === 'appHide') emitApp('hide');
    else page[action]();
    await page.confirmCompletion();
    assert.equal(page.data.isRunning, false, action);
    assert.equal(records.length, 1);
    assert.equal(records[0][0], 1440);
    assert.equal(records[0][3], startedAt + 86400000);
  }
});


test('foreground ticker loss and corrupted display recover without restarting or short records', async () => {
  const h = createPage();
  h.page.applyDuration(30);
  h.page.startTimer();
  const sessionId = h.page.sessionId;
  h.advance(65000);
  const ticker = [...h.timers].find(([, task]) => task.interval && task.delay === 1000);
  assert.ok(ticker);
  h.timers.delete(ticker[0]);
  h.page.setData({ isRunning: false, remainingTime: 0, displayTime: '00:00' });
  h.advance(5000);
  assert.equal(h.page.data.isRunning, true);
  assert.equal(h.page.data.remainingTime, 1730);
  assert.equal(h.page.sessionId, sessionId);
  assert.equal(h.records.length, 0);
  assert.deepEqual(h.plays(), [START_AUDIO]);
  h.advance(1730000);
  assert.equal(h.page.pendingCompletion.duration, 30);
  assert.equal(h.plays().filter(src => src === END_AUDIO).length, 1);
  await h.page.confirmCompletion();
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0][4], sessionId);
});

test('an unexplained early finish is rejected but the explicit stop still works', () => {
  const h = createPage();
  h.page.applyDuration(30); h.page.startTimer(); h.advance(125000);
  h.page.finishSession(125, { silent: true });
  h.page.handleTimerFinished();
  assert.equal(h.page.data.isRunning, true);
  assert.equal(h.records.length, 0);
  assert.equal(h.page.pendingCompletion, null);
  h.page.handleStop();
  assert.equal(h.page.data.isRunning, false);
  assert.equal(h.page.pendingCompletion.duration, 2);
});

test('app exit after unloading still saves once even when resource cleanup throws', () => {
  const h = createPage();
  h.page.startTimer(); h.advance(125000);
  h.page.stopBackgroundMusic = () => { throw new Error('native stop failed'); };
  h.page.restoreScreenSettings = () => { throw new Error('native brightness failed'); };
  h.page.onUnload();
  assert.equal(h.records.length, 0);
  h.emitApp('hide'); h.emitApp('hide');
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0][0], 2);
  h.emitApp('show');
  const fresh = h.recreatePage();
  h.advance(10000);
  assert.equal(fresh.data.isRunning, false);
  assert.equal(h.records.length, 1);
});

test('a pause arriving at the deadline cannot revive the completed countdown', () => {
  const h = createPage();
  h.page.applyDuration(1); h.page.startTimer(); h.jump(60000);
  h.page.pauseTimer();
  assert.equal(h.page.data.isRunning, false);
  assert.equal(h.page.data.isPaused, false);
  assert.equal(h.page.pendingCompletion.duration, 1);
  assert.equal(h.plays().filter(src => src === END_AUDIO).length, 1);
});

test('a failed display update does not block completion or repeat its sound on return', () => {
  const h = createPage();
  h.page.applyDuration(1); h.page.startTimer(); h.advance(59000);
  const setData = h.page.setData;
  let failed = false;
  h.page.setData = function(values) {
    if (!failed && 'elapsedTime' in values) { failed = true; throw new Error('one frame failed'); }
    setData.call(this, values);
  };
  h.advance(1000);
  assert.equal(h.page.pendingCompletion.duration, 1);
  h.page.onShow();
  assert.equal(h.page.data.isRunning, false);
  assert.equal(h.page.data.showCompletionDialog, true);
  assert.equal(h.plays().filter(src => src === END_AUDIO).length, 1);
});

test('completion reflection survives page recreation within the same App runtime', async () => {
  const h = createPage();
  h.page.applyDuration(1); h.page.startTimer(); h.advance(60000);
  h.page.onCompletionInput({ detail: { value: '保留这段感受' } });
  h.page.saveDurationOptions([20, 7, 10]);
  h.page.onUnload();
  const fresh = h.recreatePage();
  assert.equal(fresh.data.duration, 1);
  assert.equal(fresh.data.completionDuration, 1);
  assert.equal(fresh.data.showCompletionDialog, true);
  assert.equal(fresh.data.completionText, '保留这段感受');
  await fresh.confirmCompletion();
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0][2][0].text, '保留这段感受');
  assert.equal(h.plays().filter(src => src === END_AUDIO).length, 1);
});

test('a cold countdown checkpoint shows its newly saved completion notice only once', () => {
  const startTimestamp = Date.parse('2026-09-18T07:00:00+08:00');
  const h = createPage({ initialStorage: { timerState: {
    sessionId: 'cold-notice', isCountdown: true, isRunning: true, isPaused: false,
    elapsedTime: 125, totalTime: 1800, saveTime: startTimestamp + 125000,
    startTimestamp, totalPausedTime: 0, pauseTimestamp: 0
  } } });
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0][0], 2);
  assert.deepEqual(h.toasts.map(item => item.title), ['倒计时已结束，2分钟已存本机']);
  h.page.onShow();
  assert.equal(h.toasts.length, 1);
});

test('a cancelled countdown cannot restore its discarded progress after page recreation', () => {
  const h = createPage();
  h.page.startTimer(); h.advance(125000); h.page.resetTimer(); h.page.onUnload();
  const fresh = h.recreatePage();
  assert.equal(fresh.data.elapsedTime, 0);
  assert.equal(fresh.data.remainingTime, fresh.data.totalTime);
  assert.equal(fresh.data.isRunning, false);
  assert.equal(fresh.data.isPaused, false);
  assert.equal(h.records.length, 0);
});

for (const restart of ['page recreation', 'cold startup']) {
  test(`settled countdowns use current recommendations after ${restart}`, async () => {
    for (const ending of ['timeout', 'manual', 'app hide', 'under one minute']) {
      const h = createPage();
      h.page.applyDuration(ending === 'timeout' ? 1 : 7);
      h.page.startTimer();
      const oldSessionId = h.page.sessionId;
      h.advance(ending === 'timeout' ? 60000 : ending === 'under one minute' ? 30000 : 65000);
      if (ending === 'app hide') {
        h.emitApp('hide');
        h.emitApp('show');
      } else {
        if (ending !== 'timeout') h.page.handleStop();
        await h.page.confirmCompletion();
      }
      h.page.onShow();
      const savedRecords = ending === 'under one minute' ? 0 : 1;
      assert.equal(h.records.length, savedRecords, ending);
      assert.equal(h.page.pendingCompletion, null, ending);
      h.page.saveDurationOptions([20, 7, 10]);
      h.page.onUnload();
      const reopened = restart === 'cold startup'
        ? createPage({ initialStorage: structuredClone(Object.fromEntries(h.storage)) }) : h;
      const fresh = restart === 'cold startup' ? reopened.page : h.recreatePage();

      assert.equal(fresh.data.duration, 20, ending);
      assert.equal(fresh.data.displayTime, '20:00', ending);
      assert.equal(fresh.data.elapsedTime, 0, ending);
      assert.equal(fresh.data.isRunning, false, ending);
      assert.equal(fresh.data.isPaused, false, ending);
      assert.equal(fresh.data.showCompletionDialog, false, ending);
      assert.equal(reopened.records.length, restart === 'cold startup' ? 0 : savedRecords, ending);
      const playsBeforeStart = reopened.plays().length;
      fresh.startTimer();
      assert.notEqual(fresh.sessionId, oldSessionId, ending);
      assert.equal(fresh.data.isRunning, true, ending);
      assert.equal(reopened.countdown.getSnapshot().totalTime, 1200, ending);
      assert.equal(reopened.plays().length, playsBeforeStart, 'the new opening cue still waits five seconds');
    }
  });
}

test('a paused countdown keeps its session when recommendations change before page recreation', () => {
  const h = createPage();
  h.page.startTimer(); h.advance(65000); h.page.pauseTimer();
  const sessionId = h.page.sessionId;
  h.page.saveDurationOptions([20, 7, 10]);
  h.page.onUnload(); h.advance(30000);
  const fresh = h.recreatePage();
  assert.equal(fresh.sessionId, sessionId);
  assert.equal(fresh.data.duration, 7);
  assert.equal(fresh.data.isPaused, true);
  assert.equal(fresh.data.elapsedTime, 65);
  assert.equal(fresh.data.remainingTime, 355);
  fresh.startTimer(); h.advance(1000);
  assert.equal(fresh.sessionId, sessionId);
  assert.equal(fresh.data.elapsedTime, 66);
  assert.equal(h.records.length, 0);
});

test('manual countdown completion retains its reset display on return and recreation', () => {
  const h = createPage();
  h.page.startTimer(); h.advance(125000); h.page.handleStop();
  h.page.onShow();
  assert.equal(h.page.data.elapsedTime, 0);
  assert.equal(h.page.data.remainingTime, h.page.data.totalTime);
  h.page.onUnload();
  const fresh = h.recreatePage();
  assert.equal(fresh.data.elapsedTime, 0);
  assert.equal(fresh.pendingCompletion.duration, 2);
  assert.equal(h.plays().filter(src => src === END_AUDIO).length, 1);
});

test('a stale paused page cannot resume a countdown already ended by app exit', () => {
  const h = createPage();
  h.page.startTimer(); h.advance(65000); h.page.pauseTimer();
  const setData = h.page.setData;
  h.page.setData = () => { throw new Error('render interrupted during exit'); };
  h.emitApp('hide');
  h.page.setData = setData;
  h.emitApp('show');
  const playCount = h.plays().length;
  h.page.startTimer();
  assert.equal(h.countdown.getSnapshot().status, 'exited');
  assert.equal(h.page.data.isRunning, false);
  assert.equal(h.page.data.isPaused, false);
  assert.equal(h.plays().length, playCount);
  assert.equal(h.records.length, 1);
});

test('an old countdown terminal state cannot hide a newer count-up completion draft', async () => {
  const h = createPage();
  h.page.startTimer(); h.advance(65000); h.page.handleStop();
  await h.page.confirmCompletion(); h.page.onShow();
  h.page.toggleMode({ detail: { value: false } });
  h.page.startTimer(); h.advance(125000); h.page.handleStop();
  const completionId = h.page.pendingCompletion.sessionId;
  h.page.onCompletionInput({ detail: { value: '正计时感受' } });
  h.page.onUnload();
  const fresh = h.recreatePage();
  assert.equal(fresh.pendingCompletion.sessionId, completionId);
  assert.equal(fresh.data.completionText, '正计时感受');
  await fresh.confirmCompletion();
  assert.equal(h.records.length, 2);
  assert.equal(h.records[1][4], completionId);
  assert.equal(h.records[1][2][0].text, '正计时感受');
});

test('repeated native render failures are throttled without stopping the countdown', () => {
  const h = createPage();
  h.page.startTimer();
  h.page.setData = () => { throw new Error('same render failure'); };
  h.advance(29000);
  assert.equal(h.countdown.getSnapshot().isRunning, true);
  const faults = h.storage.get('timerDiagnostics').filter(item => item.type === 'render_countdown_error');
  assert.equal(faults.length, 1);
});

test('a countdown finishing during foreground page reconstruction announces once on reattach', () => {
  const h = createPage();
  h.page.applyDuration(1); h.page.startTimer(); h.advance(59000); h.page.onUnload();
  h.advance(1000);
  assert.equal(h.countdown.getSnapshot().status, 'completed');
  const fresh = h.recreatePage();
  assert.equal(fresh.data.showCompletionDialog, true);
  assert.equal(fresh.pendingCompletion.duration, 1);
  assert.equal(h.plays().filter(src => src === END_AUDIO).length, 1);
  fresh.onUnload(); h.recreatePage();
  assert.equal(h.plays().filter(src => src === END_AUDIO).length, 1);
});

test('leaving the app discards a deferred completion cue without losing its completed record', () => {
  const h = createPage();
  h.page.applyDuration(1); h.page.startTimer(); h.advance(59000); h.page.onUnload();
  h.advance(1000); h.emitApp('hide'); h.emitApp('show');
  const fresh = h.recreatePage();
  assert.equal(fresh.pendingCompletion.duration, 1);
  assert.equal(fresh.data.showCompletionDialog, true);
  assert.equal(h.plays().filter(src => src === END_AUDIO).length, 0);
});

test('a completed countdown restores its full ring and selected time through confirmation, return and the next start', async () => {
  for (const changeDuration of [false, true]) {
    const h = createPage();
    let selectedTime = '01:00';
    const fullRing = () => {
      assert.equal(h.page.data.progressAngleLeft, 0);
      assert.equal(h.page.data.progressAngleRight, 0);
      assert.equal(h.page.data.isProgressAnimating, false);
      assert.equal(h.page.data.displayTime, selectedTime);
    };
    h.page.applyDuration(1);
    h.page.startTimer();
    const sessionId = h.page.sessionId;
    h.advance(60000);
    fullRing();
    assert.equal(h.countdown.getSnapshot().elapsedTime, 60);
    assert.equal(h.countdown.getSnapshot().remainingTime, 0);
    assert.equal(h.page.pendingCompletion.duration, 1);
    h.page.onShow();
    fullRing();
    await h.page.confirmCompletion();
    h.page.onShow();
    fullRing();
    assert.equal(h.records.length, 1);
    assert.equal(h.records[0][0], 1);
    assert.equal(h.records[0][4], sessionId);
    if (changeDuration) {
      h.page.selectDuration({ currentTarget: { dataset: { value: 10 } } });
      selectedTime = '10:00';
    }
    fullRing();
    h.page.startTimer();
    fullRing();
    assert.equal(h.page.data.isRunning, true);
    assert.notEqual(h.page.sessionId, sessionId);
    h.advance(1000);
    assert.ok(h.page.data.progressAngleLeft < 0);
    assert.equal(h.page.data.isProgressAnimating, true);
  }
});

test('stopping either timer mode restores its idle display without changing its record policy', () => {
  for (const isCountdown of [true, false]) {
    for (const ending of ['manual', 'reset', 'app exit', 'delayed app exit']) {
      const h = createPage({ isCountdown });
      h.page.startTimer();
      h.advance(125000);
      const activeTime = isCountdown ? '04:55' : '02:05';
      assert.equal(h.page.data.displayTime, activeTime);
      if (ending === 'manual') {
        h.page.pauseTimer();
        assert.equal(h.page.data.displayTime, activeTime);
        h.page.handleStop();
      } else if (ending === 'reset') h.page.resetTimer();
      else {
        if (ending === 'delayed app exit') h.jump(600000);
        h.emitApp('hide');
        h.emitApp('show');
      }
      h.page.onShow();
      assert.equal(h.page.data.progressAngleLeft, 0, ending);
      assert.equal(h.page.data.progressAngleRight, 0, ending);
      assert.equal(h.page.data.isProgressAnimating, false, ending);
      assert.equal(h.page.data.displayTime, isCountdown ? '07:00' : '00:00', ending);
      assert.equal(h.page.data.isRunning, false, ending);
      assert.equal(h.records.length, ending.includes('app exit') ? 1 : 0, ending);
      if (ending === 'manual') assert.equal(h.page.pendingCompletion.duration, 2);
      if (ending.includes('app exit')) {
        const expectedDuration = ending === 'app exit' ? 2 : isCountdown ? 7 : 12;
        assert.equal(h.records[0][0], expectedDuration);
      }
    }
  }
});

test('only countdown ticks animate the ring; pause, resume and page restore retain its progress', () => {
  const h = createPage();
  h.page.startTimer();
  assert.equal(h.page.data.isProgressAnimating, false);
  h.advance(125000);
  const angles = [h.page.data.progressAngleLeft, h.page.data.progressAngleRight];
  assert.ok(angles[0] < 0);
  assert.equal(h.page.data.isProgressAnimating, true);
  h.page.pauseTimer();
  h.advance(30000);
  assert.deepEqual([h.page.data.progressAngleLeft, h.page.data.progressAngleRight], angles);
  assert.equal(h.page.data.displayTime, '04:55');
  assert.equal(h.page.data.isProgressAnimating, false);
  h.page.startTimer();
  assert.deepEqual([h.page.data.progressAngleLeft, h.page.data.progressAngleRight], angles);
  assert.equal(h.page.data.displayTime, '04:55');
  assert.equal(h.page.data.isProgressAnimating, false);
  h.page.onUnload();
  const fresh = h.recreatePage();
  assert.deepEqual([fresh.data.progressAngleLeft, fresh.data.progressAngleRight], angles);
  assert.equal(fresh.data.displayTime, '04:55');
  assert.equal(fresh.data.isProgressAnimating, false);
  h.advance(1000);
  assert.ok(fresh.data.progressAngleLeft < angles[0]);
  assert.equal(fresh.data.displayTime, '04:54');
  assert.equal(fresh.data.isProgressAnimating, true);
});


test('V3 recovers a count-up completion embedded by the newer timer after a separate draft write failed', () => {
  const completion = { sessionId: 'new-timer-countup', duration: 12, endedAt: 1700000000000, text: '静心感受' };
  const state = { isCountdown: false, isRunning: false, isPaused: false, status: 'exited',
    sessionId: completion.sessionId, pendingCompletion: completion };
  const h = createPage({ initialStorage: { timerState: state } });
  assert.deepEqual({ ...h.page.pendingCompletion }, completion);
  assert.equal(h.page.data.showCompletionDialog, true);
  assert.equal(h.page.data.completionText, completion.text);
  assert.deepEqual({ ...h.storage.get('timerPendingCompletion') }, completion);
});

test('V3 keeps the embedded count-up draft if storage still rejects the separate copy', () => {
  const completion = { sessionId: 'new-timer-failed-write', duration: 12, endedAt: 1700000000000, text: '保留草稿' };
  const state = { isCountdown: false, isRunning: false, isPaused: false, status: 'exited',
    sessionId: completion.sessionId, pendingCompletion: completion };
  const h = createPage({ initialStorage: { timerState: state }, failWrite: key => key === 'timerPendingCompletion' });
  assert.deepEqual({ ...h.page.pendingCompletion }, completion);
  assert.equal(h.page.data.showCompletionDialog, true);
  assert.deepEqual(h.storage.get('timerState'), state);
});

test('saving a recovered embedded draft after storage recovers clears its durable copies exactly once', () => {
  const completion = { sessionId: 'new-timer-retry', duration: 12, endedAt: 1700000000000, text: '恢复后保存' };
  const state = { isCountdown: false, isRunning: false, isPaused: false, status: 'exited',
    sessionId: completion.sessionId, pendingCompletion: completion };
  let unavailable = true;
  const h = createPage({ initialStorage: { timerState: state },
    failWrite: key => unavailable && key === 'timerPendingCompletion' });
  unavailable = false;
  assert.ok(h.page.saveCompletedSession(completion.text));
  assert.equal(h.records.length, 1);
  assert.equal(h.storage.get('timerPendingCompletion'), null);
  assert.equal(h.storage.get('timerState'), null);
  h.page.onUnload();
  assert.equal(h.recreatePage().pendingCompletion, null);
  assert.equal(h.records.length, 1);
});

test('a different standalone completion does not erase an embedded count-up draft', () => {
  const standalone = { sessionId: 'standalone', duration: 3, endedAt: 1700000000000, text: '第一条' };
  const embedded = { sessionId: 'embedded', duration: 12, endedAt: 1700000001000, text: '第二条' };
  const state = { isCountdown: false, isRunning: false, isPaused: false, status: 'exited',
    sessionId: embedded.sessionId, pendingCompletion: embedded };
  const h = createPage({ initialStorage: { timerState: state, timerPendingCompletion: standalone } });
  assert.equal(h.page.pendingCompletion.sessionId, standalone.sessionId);
  assert.deepEqual(h.storage.get('timerState'), state);
  assert.ok(h.page.saveCompletedSession(standalone.text));
  h.page.closeCompletionDialog();
  assert.equal(h.page.pendingCompletion.sessionId, embedded.sessionId);
  assert.equal(h.page.data.showCompletionDialog, true);
  assert.equal(h.page.data.completionText, embedded.text);
  h.page.startTimer();
  assert.equal(h.page.data.isRunning, false, 'the second draft blocks a new session');
  h.page.onUnload();
  const next = h.recreatePage();
  assert.equal(next.pendingCompletion.sessionId, embedded.sessionId);
  assert.equal(next.data.completionText, embedded.text);
});

test('an invalid embedded completion is not shown or copied into the standalone draft', () => {
  for (const completion of [
    { sessionId: 'wrong-id', duration: 12, endedAt: 1700000000000 },
    { sessionId: 'session', duration: 0, endedAt: 1700000000000 },
    { sessionId: 'session', duration: 12, endedAt: 0 }
  ]) {
    const state = { isCountdown: false, isRunning: false, isPaused: false, status: 'exited',
      sessionId: 'session', pendingCompletion: completion };
    const h = createPage({ initialStorage: { timerState: state } });
    assert.equal(h.page.pendingCompletion, null);
    assert.equal(h.page.data.showCompletionDialog, false);
    assert.equal(h.storage.get('timerPendingCompletion'), undefined);
    assert.deepEqual(h.storage.get('timerState'), state);
  }
});
