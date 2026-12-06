const test = require('node:test');
const assert = require('node:assert/strict');
const { timerHarness, START_AUDIO, END_AUDIO } = require('./helpers/timerRuntimeHarness');

function cueHarness({ audioOptions = 'ready', suppressPlay = false } = {}) {
  const h = timerHarness();
  const options = [];
  const vibrations = [];
  const controls = new Map();
  h.api.setInnerAudioOption = request => {
    options.push(request);
    if (audioOptions === 'ready') request.success?.({});
    if (audioOptions === 'failed') request.fail?.({ errMsg: 'audio configuration unavailable' });
    if (audioOptions === 'throw') throw new Error('audio configuration unavailable');
  };
  h.api.vibrateShort = request => vibrations.push(request);
  const createPlayer = h.api.createInnerAudioContext;
  h.api.createInnerAudioContext = () => {
    const player = createPlayer();
    const control = { suppressPlay };
    controls.set(player, control);
    const emit = player.emit;
    player.emit = function (event, payload) {
      if (event === 'Play' && control.suppressPlay) return;
      emit.call(this, event, payload);
    };
    return player;
  };
  return { ...h, options, vibrations, controls };
}

function finishCountdown(h, { duration = 1 } = {}) {
  const page = h.mount();
  page.applyDuration(duration);
  page.startTimer();
  h.advance(5000);
  const opening = page.audioPlayer;
  opening.emit('Ended');
  h.advance(duration * 60000 - 5000);
  return { page, opening, closing: page.audioPlayer };
}

test('closing bell gets a fresh player and ignores delayed opening events', () => {
  const h = cueHarness();
  const { page, opening, closing } = finishCountdown(h, { duration: 40 });
  assert.notEqual(closing, opening, 'a long-idle opening player cannot own the closing bell');
  assert.equal(opening.destroyed, true);
  assert.equal(h.played(END_AUDIO).length, 1);
  opening.emit('Ended');
  opening.emit('Error', { errCode: 10001, errMsg: 'queued opening event' });
  assert.equal(page.currentSessionSound, 'end');
  assert.equal(page.audioPlayer, closing);
  assert.equal(h.played(END_AUDIO).length, 1);
  assert.equal(page.pendingCompletion.duration, 40);
});

test('each new bell waits for current global output options before requesting playback', () => {
  const h = cueHarness({ audioOptions: 'pending' });
  const page = h.mount();
  page.applyDuration(1);
  page.startTimer();
  h.advance(5000);
  assert.equal(h.options.length, 1);
  assert.equal(h.options[0].obeyMuteSwitch, false);
  assert.equal(h.options[0].speakerOn, true);
  assert.equal(h.played(START_AUDIO).length, 0);
  page.audioPlayer.emit('Canplay');
  assert.equal(h.played(START_AUDIO).length, 0, 'readiness cannot bypass output configuration');
  h.options[0].success({});
  assert.equal(h.played(START_AUDIO).length, 1);
  page.audioPlayer.emit('Ended');
  h.advance(55000);
  assert.equal(page.data.showCompletionDialog, true);
  assert.equal(h.options.length, 2);
  assert.equal(h.options[1].obeyMuteSwitch, false);
  assert.equal(h.options[1].speakerOn, true);
  assert.equal(h.played(END_AUDIO).length, 0);
  h.options[1].success({});
  h.options[1].success({});
  assert.equal(h.played(END_AUDIO).length, 1, 'duplicate native callbacks cannot duplicate the bell');
});

test('resuming a manually paused opening bell reapplies output options and keeps its position', () => {
  const h = cueHarness({ audioOptions: 'pending' });
  const page = h.mount();
  page.startTimer();
  h.advance(5000);
  h.options[0].success({});
  const opening = page.audioPlayer;
  opening.currentTime = 4;
  page.pauseTimer();
  page.startTimer();
  assert.equal(h.options.length, 2);
  assert.equal(h.played(START_AUDIO).length, 1);
  assert.equal(page.audioPlayer, opening);
  assert.equal(opening.currentTime, 4);
  h.options[1].success({});
  assert.equal(h.played(START_AUDIO).length, 2);
  assert.equal(opening.currentTime, 4);
});

for (const failure of ['failed', 'throw', 'pending']) {
  test(`output option ${failure} falls back without blocking the countdown or bell`, () => {
    const h = cueHarness({ audioOptions: failure });
    const page = h.mount();
    page.startTimer();
    h.advance(5000);
    assert.equal(h.options.length, 1);
    if (failure === 'pending') {
      assert.equal(h.played(START_AUDIO).length, 0);
      h.advance(999);
      assert.equal(h.played(START_AUDIO).length, 0);
      h.advance(1);
    }
    assert.equal(h.played(START_AUDIO).length, 1);
    assert.equal(page.data.isRunning, true);
    if (failure === 'pending') {
      h.options[0].success({});
      assert.equal(h.played(START_AUDIO).length, 1, 'late success must not replay the fallback');
    }
  });
}

for (const action of ['pause', 'reset', 'new-session', 'audio-interruption', 'app-hide', 'unload']) {
  test(`late output configuration cannot restart an opening bell after ${action}`, () => {
    const h = cueHarness({ audioOptions: 'pending' });
    const page = h.mount();
    page.startTimer();
    h.advance(5000);
    assert.equal(h.options.length, 1);
    const pending = h.options[0];
    if (action === 'pause') page.pauseTimer();
    if (action === 'reset') page.resetTimer();
    if (action === 'new-session') { page.resetTimer(); page.startTimer(); }
    if (action === 'audio-interruption') h.audioBegin();
    if (action === 'app-hide') h.hide();
    if (action === 'unload') page.onUnload();
    pending.success({});
    h.advance(1500);
    assert.equal(h.played(START_AUDIO).length, 0);
    if (action === 'pause' || action === 'audio-interruption' || action === 'app-hide') {
      if (action === 'pause') page.startTimer();
      if (action === 'audio-interruption') h.audioEnd();
      if (action === 'app-hide') h.show();
      assert.equal(h.options.length, 2);
      assert.equal(h.played(START_AUDIO).length, 0);
      h.options[1].success({});
      assert.equal(h.played(START_AUDIO).length, 1);
    }
  });
}

test('closing bell native error rebuilds once and repeated failure preserves the completion draft', async () => {
  const h = cueHarness();
  const { page, closing } = finishCountdown(h);
  const completion = structuredClone(page.pendingCompletion);
  closing.emit('Error', { errCode: 10001, errMsg: 'decoder unavailable' });
  h.advance(1000);
  const retry = page.audioPlayer;
  assert.notEqual(retry, closing);
  assert.equal(closing.destroyed, true);
  assert.equal(h.played(END_AUDIO).length, 2);
  assert.equal(h.options.length, 3, 'retry must reapply global output options');
  retry.emit('Error', { errCode: 10001, errMsg: 'decoder still unavailable' });
  h.advance(15000);
  retry.emit('Error', { errCode: 10001, errMsg: 'duplicate native failure' });
  assert.equal(h.played(END_AUDIO).length, 2, 'native failure recovery is bounded');
  assert.ok(h.toasts.length > 0, 'a failed audible reminder must be visible');
  assert.equal(h.vibrations.length, 1);
  assert.deepEqual(structuredClone(page.pendingCompletion), completion);
  assert.deepEqual(h.storage.get('timerPendingCompletion'), completion);
  await page.confirmCompletion();
  await page.confirmCompletion();
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0][4], completion.sessionId);
});

test('a delayed Canplay retries the same unstarted native player once', () => {
  const h = cueHarness({ suppressPlay: true });
  const page = h.mount();
  page.startTimer();
  h.advance(5000);
  const opening = page.audioPlayer;
  assert.equal(h.played(START_AUDIO).length, 1);
  opening.emit('Canplay');
  h.advance(500);
  assert.equal(page.audioPlayer, opening);
  assert.equal(h.played(START_AUDIO).length, 2);
  opening.emit('Canplay');
  h.advance(500);
  assert.equal(h.played(START_AUDIO).length, 2);
});

test('a Canplay arriving after Play cannot replay an already started bell', () => {
  const h = cueHarness();
  const page = h.mount();
  page.startTimer();
  h.advance(5000);
  page.audioPlayer.emit('Canplay');
  h.advance(500);
  assert.equal(h.played(START_AUDIO).length, 1);
});

test('synchronous source errors rebuild the closing cue without playing the replacement twice', () => {
  const h = cueHarness();
  const createPlayer = h.api.createInnerAudioContext;
  let failed = false;
  h.api.createInnerAudioContext = () => {
    const player = createPlayer();
    let src = '';
    Object.defineProperty(player, 'src', {
      get: () => src,
      set(value) {
        src = value;
        if (value === END_AUDIO && !failed) {
          failed = true;
          player.emit('Error', { errCode: 10002, errMsg: 'source decoding failed' });
        }
      }
    });
    return player;
  };
  const { page } = finishCountdown(h);
  assert.equal(failed, true);
  assert.equal(h.played(END_AUDIO).length, 1);
  assert.equal(h.options.length, 2, 'only the replacement closing cue requests output options');
  assert.equal(page.currentSessionSound, 'end');
  assert.equal(page.pendingCompletion.duration, 1);
});

test('synchronous Error emitted by failed-cue stop cannot recurse or repeat failure notices', () => {
  const h = cueHarness();
  const { page, closing } = finishCountdown(h);
  closing.emit('Error', { errCode: 10001 });
  const retry = page.audioPlayer;
  const stop = retry.stop;
  retry.stop = function () {
    stop.call(this);
    this.emit('Error', { errCode: 10001, errMsg: 'stop reported another failure' });
  };
  assert.doesNotThrow(() => retry.emit('Error', { errCode: 10001 }));
  assert.equal(h.played(END_AUDIO).length, 2);
  assert.equal(h.toasts.length, 1);
  assert.equal(h.vibrations.length, 1);
  assert.equal(page.currentSessionSound, null);
  assert.equal(page.pendingCompletion.duration, 1);
});

test('an opening player whose stop throws cannot block the closing cue or completion', () => {
  const h = cueHarness();
  const page = h.mount();
  page.applyDuration(1);
  page.startTimer();
  h.advance(5000);
  const opening = page.audioPlayer;
  opening.stop = () => { throw new Error('native stop unavailable'); };
  assert.doesNotThrow(() => h.advance(55000));
  assert.notEqual(page.audioPlayer, opening);
  assert.equal(h.played(END_AUDIO).length, 1);
  assert.equal(page.pendingCompletion.duration, 1);
  assert.equal(page.data.showCompletionDialog, true);
});

test('a closing cue that never reports Play times out after ten seconds and rebuilds only once', () => {
  const h = cueHarness();
  const page = h.mount();
  page.applyDuration(1);
  page.startTimer();
  h.advance(5000);
  page.audioPlayer.emit('Ended');
  const createPlayer = h.api.createInnerAudioContext;
  h.api.createInnerAudioContext = () => {
    const player = createPlayer();
    h.controls.get(player).suppressPlay = true;
    return player;
  };
  h.advance(55000);
  const closing = page.audioPlayer;
  assert.equal(h.played(END_AUDIO).length, 1);
  h.advance(9999);
  assert.equal(h.played(END_AUDIO).length, 1);
  h.advance(1);
  assert.notEqual(page.audioPlayer, closing);
  assert.equal(h.played(END_AUDIO).length, 2);
  h.advance(10000);
  assert.equal(h.vibrations.length, 1);
  assert.equal(h.toasts.length, 1);
  h.advance(30000);
  assert.equal(h.played(END_AUDIO).length, 2);
  assert.equal(page.pendingCompletion.duration, 1);
});

test('Ended without Play is treated as failure and preserves the closing reminder through one retry', () => {
  const h = cueHarness({ suppressPlay: true });
  const page = h.mount();
  page.setData({ totalTime: 2, remainingTime: 2 });
  page.startTimer();
  h.advance(2000);
  const closing = page.audioPlayer;
  closing.emit('Ended');
  const retry = page.audioPlayer;
  assert.notEqual(retry, closing);
  assert.equal(h.played(END_AUDIO).length, 2);
  assert.equal(page.currentSessionSound, 'end');
  retry.emit('Ended');
  assert.equal(h.played(END_AUDIO).length, 2);
  assert.equal(h.vibrations.length, 1);
});

test('a decoding failure before resumed playback retains the saved start position on retry', () => {
  const h = cueHarness({ suppressPlay: true });
  const page = h.mount();
  page.startTimer();
  page.playSessionSound('start', { position: 4 });
  const resumed = page.audioPlayer;
  assert.equal(resumed.currentTime, 0, 'native progress has not arrived yet');
  assert.equal(resumed.startTime, 4);
  resumed.emit('Error', { errCode: 10001, errMsg: 'decode failed before resume' });
  assert.notEqual(page.audioPlayer, resumed);
  assert.equal(page.audioPlayer.startTime, 4);
  assert.equal(h.played(START_AUDIO).length, 2);
});

for (const countdown of [true, false]) {
  for (const guide of [true, false]) {
    const minutes = countdown ? 30 : 40;
    test(`${minutes}-minute ${countdown ? 'countdown' : 'count-up'} ${guide ? 'with' : 'without'} guide refreshes closing output options after a one-minute pause`, () => {
      const h = cueHarness();
      const page = h.mount({ countdown, guide });
      page.applyDuration(minutes);
      page.startTimer();
      const startedAt = page.data.startTimestamp;
      const sessionId = page.sessionId;
      h.advance(5000);
      page.audioPlayer.emit('Ended');
      h.advance(55000);
      page.pauseTimer();
      h.advance(60000);
      page.startTimer();
      assert.equal(page.data.totalPausedTime, 60000);
      // Model global audio configuration being lost during the long silent stretch.
      h.api.setInnerAudioOption = request => h.options.push(request);
      h.advance((minutes - 1) * 60000);
      if (!countdown) page.handleStop();
      assert.equal(h.played(END_AUDIO).length, 0);
      assert.equal(h.options.length, 2);
      assert.equal(h.options[1].obeyMuteSwitch, false);
      assert.equal(h.options[1].speakerOn, true);
      assert.equal(page.pendingCompletion.duration, minutes);
      assert.equal(page.pendingCompletion.sessionId, sessionId);
      assert.equal(page.pendingCompletion.endedAt, startedAt + (minutes + 1) * 60000);
      h.options[1].success({});
      assert.equal(h.played(END_AUDIO).length, 1);
      assert.equal(page.data.isRunning, false);
    });
  }
}
