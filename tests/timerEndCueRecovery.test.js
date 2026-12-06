const test = require('node:test');
const assert = require('node:assert/strict');
const { timerHarness, START_AUDIO, END_AUDIO } = require('./helpers/timerRuntimeHarness');

const PENDING_END_CUE = 'timerPendingEndCue';

for (const countdown of [true, false]) {
  test(`${countdown ? 'countdown' : 'count-up'} completion draft write failure cannot suppress its closing bell`, async () => {
    let failCompletionWrite = true;
    const h = recoveryHarness({ failWrite: key => failCompletionWrite && key === 'timerPendingCompletion' });
    let page;
    assert.doesNotThrow(() => { page = finish(h, { countdown }); });
    assert.equal(h.played(END_AUDIO).length, 1);
    assert.equal(page.data.isRunning, false);
    assert.equal(page.pendingCompletion.duration, 1);
    assert.equal(h.storage.get(PENDING_END_CUE).sessionId, page.pendingCompletion.sessionId);
    failCompletionWrite = false;
    progress(h, page.audioPlayer, 19);
    page.audioPlayer.emit('Ended');
    await page.confirmCompletion();
    assert.equal(h.records.length, 1);
    assertNoPendingCue(h);
  });
}

// Exercise the same module on all platforms. Native progress and optional event
// support are independent: polling must work even without onTimeUpdate.
function recoveryHarness({ platform = 'ios', optionalApis = true, ...options } = {}) {
  const h = timerHarness(options);
  h.api.getDeviceInfo = () => ({ platform, system: platform, model: 'simulated device' });
  if (optionalApis) h.api.setInnerAudioOption = request => request.success?.({});
  const vibrations = [];
  h.api.vibrateShort = request => vibrations.push(request);
  const create = h.api.createInnerAudioContext;
  h.api.createInnerAudioContext = () => {
    const player = create();
    player.duration = 19;
    const events = new Map();
    const emit = player.emit;
    player.emit = function (name, payload) {
      emit.call(this, name, payload);
      for (const fn of events.get(name) || []) fn(payload);
    };
    if (optionalApis) {
      for (const name of ['TimeUpdate', 'Pause', 'Stop']) {
        player['on' + name] = fn => {
          if (!events.has(name)) events.set(name, []);
          events.get(name).push(fn);
        };
      }
    }
    return player;
  };
  h.vibrations = vibrations;
  return h;
}

function finish(h, { minutes = 1, countdown = true } = {}) {
  const page = h.mount({ countdown });
  page.applyDuration(minutes);
  page.startTimer();
  h.advance(5000);
  page.audioPlayer.currentTime = 5;
  page.audioPlayer.emit('Ended');
  h.advance(minutes * 60000 - 5000);
  if (!countdown) page.handleStop();
  assert.equal(h.played(END_AUDIO).length, 1);
  return page;
}

function progress(h, player, seconds) {
  for (let index = 0; index < seconds; index += 1) {
    player.currentTime = Math.max(player.currentTime, player.startTime) + 1;
    player.emit('TimeUpdate');
    h.advance(1000);
  }
}

function failCurrentCue(h, message = 'simulated native failure') {
  h.page.audioPlayer.emit('Error', { errCode: 10001, errMsg: message });
}

function failInitialAttempts(h) {
  failCurrentCue(h, 'first native failure');
  failCurrentCue(h, 'retry native failure');
  assert.equal(h.page.data.endCueStatus, 'failed');
  assert.equal(h.played(END_AUDIO).length, 2);
}

function assertNoPendingCue(h) {
  const saved = h.storage.get(PENDING_END_CUE);
  assert.ok(!saved || saved.status === 'played', 'no unacknowledged end cue remains');
}

test('40-minute foreground countdown recovers Play with zero progress at eight seconds', () => {
  const h = recoveryHarness();
  const page = finish(h, { minutes: 40 });
  const closing = page.audioPlayer;
  const sessionId = page.pendingCompletion.sessionId;
  assert.equal(page.cueStarted, true);
  assert.equal(page.data.endCueStatus, 'playing');
  assert.equal(h.storage.get(PENDING_END_CUE).sessionId, sessionId);
  h.advance(7999);
  assert.equal(h.played(END_AUDIO).length, 1);
  h.advance(1);
  assert.notEqual(page.audioPlayer, closing);
  assert.equal(h.played(END_AUDIO).length, 2);
  h.advance(8000);
  assert.equal(page.data.endCueStatus, 'failed');
  assert.equal(h.storage.get(PENDING_END_CUE).status, 'failed');
  assert.equal(page.pendingCompletion.duration, 40);
  h.advance(60000);
  assert.equal(h.played(END_AUDIO).length, 2, 'automatic retry does not loop');
  assert.ok(h.vibrations.length > 0);
});

test('progress followed by a stall rebuilds once from the last reported position', () => {
  const h = recoveryHarness();
  const page = finish(h);
  const closing = page.audioPlayer;
  progress(h, closing, 4);
  h.advance(9000);
  assert.notEqual(page.audioPlayer, closing);
  assert.equal(h.played(END_AUDIO).length, 2);
  assert.equal(page.audioPlayer.startTime, 4);
  assert.equal(h.storage.get(PENDING_END_CUE).position, 4);
  const replacement = page.audioPlayer;
  closing.emit('Ended');
  closing.emit('Error', { errCode: 10001, errMsg: 'late event from old cue' });
  assert.equal(page.audioPlayer, replacement);
  assert.equal(page.data.endCueStatus, 'playing');
  assert.equal(h.played(END_AUDIO).length, 2);
});

for (const platform of ['ios', 'android', 'ohos']) {
  for (const optionalApis of [true, false]) {
    test(`${platform} ${optionalApis ? 'optional events' : 'polling and no output-options API'} preserves a progressing nineteen-second cue`, () => {
      const h = recoveryHarness({ platform, optionalApis });
      const page = finish(h);
      const closing = page.audioPlayer;
      progress(h, closing, 19);
      assert.equal(h.played(END_AUDIO).length, 1);
      assert.equal(page.audioPlayer, closing);
      assert.equal(page.data.endCueStatus, 'playing');
      closing.emit('Ended');
      assert.equal(page.data.endCueStatus, 'played');
      assertNoPendingCue(h);
      h.advance(30000);
      page.onShow();
      h.show();
      assert.equal(h.played(END_AUDIO).length, 1, 'acknowledged cue is not replayed');
      assert.equal(h.vibrations.length, 0);
    });

    test(`${platform} ${optionalApis ? 'optional events' : 'polling and no output-options API'} detects a stalled cue`, () => {
      const h = recoveryHarness({ platform, optionalApis });
      finish(h);
      h.advance(8000);
      assert.equal(h.played(END_AUDIO).length, 2);
      h.advance(8000);
      assert.equal(h.page.data.endCueStatus, 'failed');
      assert.equal(h.storage.get(PENDING_END_CUE).status, 'failed');
    });
  }
}

test('manually paused opening cue does not accumulate stall time or restart itself', () => {
  const h = recoveryHarness();
  const page = h.mount();
  page.startTimer();
  h.advance(5000);
  const opening = page.audioPlayer;
  progress(h, opening, 2);
  page.pauseTimer();
  h.advance(60000);
  assert.equal(h.played(START_AUDIO).length, 1);
  assert.equal(page.audioPlayer, opening);
  assert.equal(page.data.isPaused, true);
  page.startTimer();
  progress(h, opening, 5);
  assert.equal(page.audioPlayer, opening);
  assert.equal(h.played(START_AUDIO).length, 2, 'only explicit resume requests playback');
  opening.emit('Ended');
  assert.equal(page.data.isRunning, true);
});

for (const interruption of ['audio-interruption', 'background']) {
  test(`${interruption} suspends the stall deadline and resumes the same end cue in a fresh player`, () => {
    const h = recoveryHarness();
    const page = finish(h);
    const closing = page.audioPlayer;
    const sessionId = h.storage.get(PENDING_END_CUE).sessionId;
    progress(h, closing, 3);
    if (interruption === 'audio-interruption') h.audioBegin();
    else h.hide({ reason: 2 });
    h.advance(60000);
    assert.equal(h.played(END_AUDIO).length, 1);
    assert.equal(page.audioPlayer, closing);
    assert.notEqual(page.data.endCueStatus, 'failed');
    if (interruption === 'audio-interruption') h.audioEnd();
    else h.show();
    assert.equal(h.played(END_AUDIO).length, 2);
    const resumed = page.audioPlayer;
    assert.notEqual(resumed, closing, 'interruption recovery replaces potentially broken native state');
    assert.equal(resumed.startTime, 3);
    assert.equal(h.storage.get(PENDING_END_CUE).sessionId, sessionId);
    progress(h, resumed, 5);
    assert.equal(page.audioPlayer, resumed);
    assert.equal(page.data.endCueStatus, 'playing');
  });
}

for (const returnType of ['app', 'page']) {
  test(`two native failures retain the reminder and a later ${returnType} return recovers once`, () => {
    const h = recoveryHarness();
    const page = finish(h);
    const sessionId = page.pendingCompletion.sessionId;
    failInitialAttempts(h);
    assert.equal(h.storage.get(PENDING_END_CUE).sessionId, sessionId);
    assert.equal(h.storage.get(PENDING_END_CUE).status, 'failed');
    assert.equal(page.pendingCompletion.sessionId, sessionId);
    if (returnType === 'app') { h.hide({ reason: 2 }); h.show(); }
    else { page.onHide(); page.onShow(); }
    assert.equal(h.played(END_AUDIO).length, 3);
    assert.equal(page.data.endCueStatus, 'playing');
    assert.equal(h.storage.get(PENDING_END_CUE).recoveryAttempts, 1);
    const recovery = page.audioPlayer;
    h.show(); page.onShow(); h.show();
    assert.equal(h.played(END_AUDIO).length, 3, 'duplicate lifecycle notifications cannot restart it');
    recovery.emit('Error', { errCode: 10001, errMsg: 'return recovery failed' });
    h.advance(30000);
    const attempts = h.played(END_AUDIO).length;
    h.hide({ reason: 2 }); h.show(); page.onShow();
    h.advance(30000);
    assert.equal(h.played(END_AUDIO).length, attempts, 'foreground recovery has a durable finite budget');
    assert.equal(page.data.endCueStatus, 'failed');
    assert.equal(h.storage.get(PENDING_END_CUE).sessionId, sessionId);
  });
}

test('manual replay resets the failed reminder budget and succeeds without saving twice', async () => {
  const h = recoveryHarness();
  const page = finish(h);
  failInitialAttempts(h);
  h.hide({ reason: 2 }); h.show();
  failCurrentCue(h, 'automatic foreground recovery failed');
  h.advance(30000);
  assert.equal(page.data.endCueStatus, 'failed');
  assert.equal(h.storage.get(PENDING_END_CUE).recoveryAttempts, 1);
  await page.confirmCompletion();
  assert.equal(h.records.length, 1);
  assert.equal(h.storage.get(PENDING_END_CUE).status, 'failed', 'record saving is not sound delivery');
  const previousAttempts = h.played(END_AUDIO).length;
  page.replayEndCue();
  assert.equal(h.played(END_AUDIO).length, previousAttempts + 1);
  assert.equal(page.data.endCueStatus, 'playing');
  assert.equal(h.storage.get(PENDING_END_CUE).recoveryAttempts, 0);
  const replay = page.audioPlayer;
  assert.equal(replay.startTime, 0, 'user replay starts the complete cue');
  progress(h, replay, 19);
  replay.emit('Ended');
  assert.equal(page.data.endCueStatus, 'played');
  assertNoPendingCue(h);
  await page.confirmCompletion();
  assert.equal(h.records.length, 1);
});

test('a fully played end cue is not delivered again after process recreation', () => {
  const h = recoveryHarness();
  const page = finish(h);
  progress(h, page.audioPlayer, 19);
  page.audioPlayer.emit('Ended');
  assert.equal(page.data.endCueStatus, 'played');
  const cold = recoveryHarness({ stored: h.snapshot(), now: h.now + 1000 });
  const restored = cold.mount();
  assert.equal(cold.played(END_AUDIO).length, 0);
  assertNoPendingCue(cold);
  assert.equal(restored.pendingCompletion.sessionId, page.pendingCompletion.sessionId);
});

for (const countdown of [true, false]) {
  test(`${countdown ? 'countdown' : 'count-up'} failed reminder survives cold restoration independently of its completion draft`, async () => {
    const h = recoveryHarness();
    const page = finish(h, { countdown });
    const sessionId = page.pendingCompletion.sessionId;
    failInitialAttempts(h);
    await page.confirmCompletion();
    assert.equal(h.storage.get('timerPendingCompletion'), null);
    assert.equal(h.storage.get(PENDING_END_CUE).sessionId, sessionId);
    const cold = recoveryHarness({ stored: h.snapshot(), now: h.now + 1000 });
    const restored = cold.mount();
    assert.equal(cold.played(END_AUDIO).length, 1);
    assert.equal(restored.data.endCueStatus, 'playing');
    assert.equal(cold.storage.get(PENDING_END_CUE).sessionId, sessionId);
    cold.show(); restored.onShow();
    assert.equal(cold.played(END_AUDIO).length, 1);
    assert.equal(cold.records.length, 0, 'sound recovery cannot create another practice record');
  });
}

test('a new sitting clears the previous failed reminder and ignores the old player', async () => {
  const h = recoveryHarness();
  const page = finish(h);
  const oldSessionId = page.pendingCompletion.sessionId;
  failInitialAttempts(h);
  const oldPlayer = page.audioPlayer;
  await page.confirmCompletion();
  page.startTimer();
  assert.equal(page.data.isRunning, true);
  assert.notEqual(page.sessionId, oldSessionId);
  assert.equal(page.data.endCueStatus, 'idle');
  assertNoPendingCue(h);
  oldPlayer.emit('Ended');
  oldPlayer.emit('Error', { errCode: 10001, errMsg: 'stale failure from old session' });
  page.onHide(); page.onShow();
  assert.equal(h.played(END_AUDIO).length, 2);
  assert.equal(page.data.endCueStatus, 'idle');
});

test('cold recovery discards a stale reminder that belongs to another active sitting', () => {
  const previous = recoveryHarness();
  finish(previous);
  failInitialAttempts(previous);
  const oldCue = previous.storage.get(PENDING_END_CUE);
  const newer = recoveryHarness({ now: previous.now + 1000 });
  const active = newer.mount();
  active.startTimer();
  newer.advance(1000);
  newer.hide({ reason: 2 });
  const stored = newer.snapshot();
  stored[PENDING_END_CUE] = oldCue;
  const cold = recoveryHarness({ stored, now: newer.now + 1000 });
  const restored = cold.mount();
  assert.equal(restored.sessionId, active.sessionId);
  assert.equal(restored.data.isRunning, true);
  assert.equal(cold.played(END_AUDIO).length, 0);
  assert.equal(restored.data.endCueStatus, 'idle');
  assertNoPendingCue(cold);
});

for (const seconds of [2, 60]) {
  for (const coldStart of [true, false]) {
    test(`${seconds}-second countdown completed without a page retains its cue across ${coldStart ? 'process' : 'page'} recreation`, () => {
      const h = recoveryHarness();
      const page = h.mount();
      page.setData({ totalTime: seconds, remainingTime: seconds });
      page.startTimer();
      const sessionId = page.sessionId;
      page.onUnload();
      h.advance(seconds * 1000);
      assert.equal(h.played(END_AUDIO).length, 0);
      assert.equal(h.storage.get(PENDING_END_CUE).sessionId, sessionId);
      assert.equal(h.storage.get(PENDING_END_CUE).status, 'pending');
      const restoredHarness = coldStart ? recoveryHarness({ stored: h.snapshot(), now: h.now + 1000 }) : h;
      const restored = restoredHarness.mount();
      assert.equal(restoredHarness.played(END_AUDIO).length, 1);
      assert.equal(restored.data.endCueStatus, 'playing');
      assert.equal(restoredHarness.storage.get(PENDING_END_CUE).sessionId, sessionId);
      restoredHarness.show(); restored.onShow();
      assert.equal(restoredHarness.played(END_AUDIO).length, 1);
      if (seconds < 60) assert.equal(restored.pendingCompletion, null);
    });
  }
}

for (const countdown of [true, false]) {
  test(`manual ${countdown ? 'countdown' : 'count-up'} stop below one minute retains a failed cue without a record draft`, () => {
    const h = recoveryHarness();
    const page = h.mount({ countdown });
    page.startTimer();
    h.advance(5000);
    page.audioPlayer.emit('Ended');
    h.advance(5000);
    const sessionId = page.sessionId;
    page.handleStop();
    assert.equal(h.played(END_AUDIO).length, 1);
    assert.equal(page.pendingCompletion, null);
    failInitialAttempts(h);
    assert.equal(h.storage.get(PENDING_END_CUE).sessionId, sessionId);
    assert.equal(h.records.length, 0);
    page.replayEndCue();
    assert.equal(h.played(END_AUDIO).length, 3);
    progress(h, page.audioPlayer, 19);
    page.audioPlayer.emit('Ended');
    assert.equal(page.data.endCueStatus, 'played');
    assert.equal(h.records.length, 0);
  });
}

test('end-cue storage write failure keeps live recovery and never blocks the completion draft', () => {
  let failCueWrite = true;
  const h = recoveryHarness({ failWrite: key => failCueWrite && key === PENDING_END_CUE });
  let page;
  assert.doesNotThrow(() => { page = finish(h); });
  assert.equal(page.data.endCueStatus, 'playing');
  const sessionId = page.pendingCompletion.sessionId;
  failInitialAttempts(h);
  assert.equal(page.pendingCompletion.sessionId, sessionId);
  assert.doesNotThrow(() => { h.hide({ reason: 2 }); h.show(); });
  assert.equal(h.played(END_AUDIO).length, 3);
  failCueWrite = false;
  progress(h, page.audioPlayer, 6);
  assert.equal(h.storage.get(PENDING_END_CUE).sessionId, sessionId);
  assert.equal(h.storage.get(PENDING_END_CUE).status, 'playing');
  assert.equal(page.pendingCompletion.sessionId, sessionId);
});

for (const event of ['onTimeUpdate', 'onWaiting', 'onPause', 'onStop', 'onCanplay']) {
  test(`a client rejecting optional ${event} registration still plays and polls progress`, () => {
    const h = recoveryHarness();
    const create = h.api.createInnerAudioContext;
    h.api.createInnerAudioContext = () => {
      const player = create();
      player[event] = () => { throw new Error('optional native event unsupported'); };
      return player;
    };
    const page = finish(h);
    progress(h, page.audioPlayer, 19);
    assert.equal(h.played(END_AUDIO).length, 1);
    page.audioPlayer.emit('Ended');
    assert.equal(page.data.endCueStatus, 'played');
    assertNoPendingCue(h);
  });
}

test('a missing Ended event at the file tail retries from zero and ignores the old late Ended', () => {
  const h = recoveryHarness();
  const page = finish(h);
  const closing = page.audioPlayer;
  progress(h, closing, 19);
  h.advance(8000);
  const retry = page.audioPlayer;
  assert.notEqual(retry, closing);
  assert.equal(retry.startTime, 0, 'retry cannot seek to an already exhausted clip');
  assert.equal(h.played(END_AUDIO).length, 2);
  closing.emit('Ended');
  assert.equal(page.data.endCueStatus, 'playing');
  assert.equal(h.storage.get(PENDING_END_CUE).status, 'playing');
  progress(h, retry, 19);
  retry.emit('Ended');
  assert.equal(page.data.endCueStatus, 'played');
  assertNoPendingCue(h);
});

test('a delayed native Ended arriving after JS suspension acknowledges delivery before a stale watchdog runs', () => {
  const h = recoveryHarness();
  const page = finish(h);
  const closing = page.audioPlayer;
  progress(h, closing, 2);
  h.advance(30000, { suspended: true });
  closing.currentTime = closing.duration;
  closing.emit('Ended');
  h.advance(10000);
  assert.equal(h.played(END_AUDIO).length, 1);
  assert.equal(page.data.endCueStatus, 'played');
  assertNoPendingCue(h);
});

test('a failed played-acknowledgment write is retried on page return before cold restoration', () => {
  let failCueWrite = false;
  const h = recoveryHarness({ failWrite: key => failCueWrite && key === PENDING_END_CUE });
  const page = finish(h);
  progress(h, page.audioPlayer, 19);
  failCueWrite = true;
  page.audioPlayer.emit('Ended');
  assert.equal(page.data.endCueStatus, 'played');
  assert.equal(h.storage.get(PENDING_END_CUE).status, 'playing', 'disk still contains the unacknowledged copy');
  failCueWrite = false;
  page.onShow();
  assertNoPendingCue(h);
  assert.equal(h.played(END_AUDIO).length, 1);
  const cold = recoveryHarness({ stored: h.snapshot(), now: h.now + 1000 });
  cold.mount();
  assert.equal(cold.played(END_AUDIO).length, 0);
  assertNoPendingCue(cold);
});

test('an unreadable reminder on mount is recovered when storage becomes readable on a later page return', () => {
  const previous = recoveryHarness();
  finish(previous);
  failInitialAttempts(previous);
  const sessionId = previous.storage.get(PENDING_END_CUE).sessionId;
  const h = recoveryHarness({ stored: previous.snapshot(), now: previous.now + 1000 });
  const read = h.api.getStorageSync;
  let failCueRead = true;
  h.api.getStorageSync = key => {
    if (failCueRead && key === PENDING_END_CUE) throw new Error('reminder storage temporarily unreadable');
    return read(key);
  };
  let page;
  assert.doesNotThrow(() => { page = h.mount(); });
  assert.equal(h.played(END_AUDIO).length, 0);
  assert.equal(h.storage.get(PENDING_END_CUE).sessionId, sessionId);
  failCueRead = false;
  page.onShow();
  assert.equal(h.played(END_AUDIO).length, 1);
  assert.equal(page.data.endCueStatus, 'playing');
  assert.equal(h.storage.get(PENDING_END_CUE).sessionId, sessionId);
  page.onShow();
  assert.equal(h.played(END_AUDIO).length, 1);
});

test('manual replay after Ended replaces the old acknowledgment across foreground page recreation', () => {
  const h = recoveryHarness();
  const page = finish(h);
  const sessionId = page.pendingCompletion.sessionId;
  progress(h, page.audioPlayer, 19);
  page.audioPlayer.emit('Ended');
  assert.equal(page.data.endCueStatus, 'played');
  page.replayEndCue();
  assert.equal(h.played(END_AUDIO).length, 2);
  progress(h, page.audioPlayer, 3);
  page.onUnload();
  assert.equal(h.runtime._timerForeground, true, 'page navigation is not an AppHide');
  const restored = h.mount();
  assert.equal(h.played(END_AUDIO).length, 3);
  assert.equal(restored.data.endCueStatus, 'playing');
  assert.equal(h.storage.get(PENDING_END_CUE).sessionId, sessionId);
  restored.onShow();
  assert.equal(h.played(END_AUDIO).length, 3);
});

for (const optionalApis of [true, false]) {
  test(`a cue missing Play uses ${optionalApis ? 'progress events' : 'native position polling'} as startup evidence beyond ten seconds`, () => {
    const h = recoveryHarness({ optionalApis });
    const create = h.api.createInnerAudioContext;
    h.api.createInnerAudioContext = () => {
      const player = create();
      const emit = player.emit;
      player.emit = function (name, payload) {
        if (name === 'Play' && this.src === END_AUDIO) return;
        emit.call(this, name, payload);
      };
      return player;
    };
    const page = finish(h);
    const closing = page.audioPlayer;
    assert.equal(page.cueStarted, false, 'native Play has not been delivered');
    progress(h, closing, 19);
    assert.equal(h.played(END_AUDIO).length, 1);
    assert.equal(page.audioPlayer, closing);
    assert.equal(page.data.endCueStatus, 'playing');
    closing.emit('Ended');
    assert.equal(page.data.endCueStatus, 'played');
    assertNoPendingCue(h);
    assert.equal(h.vibrations.length, 0);
  });
}

for (const event of ['Pause', 'Stop']) {
  test(`unexpected native ${event} recovers the cue once and preserves a reminder on repeated failure`, () => {
    const h = recoveryHarness();
    const page = finish(h);
    const closing = page.audioPlayer;
    progress(h, closing, 3);
    closing.emit(event);
    assert.equal(h.played(END_AUDIO).length, 2);
    assert.notEqual(page.audioPlayer, closing);
    assert.equal(page.audioPlayer.startTime, 3);
    page.audioPlayer.emit(event);
    assert.equal(page.data.endCueStatus, 'failed');
    assert.equal(h.storage.get(PENDING_END_CUE).status, 'failed');
    assert.equal(page.pendingCompletion.duration, 1);
    h.advance(30000);
    assert.equal(h.played(END_AUDIO).length, 2);
  });
}

for (const failure of ['throw', 'fail']) {
  test(`vibrateShort ${failure} falls back to vibrateLong without losing the failed reminder`, () => {
    const h = recoveryHarness();
    const page = finish(h);
    const longVibrations = [];
    h.api.vibrateLong = request => longVibrations.push(request);
    h.api.vibrateShort = request => {
      if (failure === 'throw') throw new Error('short vibration unsupported');
      request.fail?.({ errMsg: 'short vibration unsupported' });
    };
    assert.doesNotThrow(() => failInitialAttempts(h));
    assert.equal(longVibrations.length, 1);
    assert.equal(page.data.endCueStatus, 'failed');
    assert.equal(h.storage.get(PENDING_END_CUE).status, 'failed');
    assert.equal(page.pendingCompletion.duration, 1);
    failCurrentCue(h, 'late failure after the fallback');
    assert.equal(longVibrations.length, 1);
  });
}
