const { currentAccountKey } = require('./practicePreferences.js');

const STORAGE_PREFIX = 'timer_cues_v1';
const VIBRATION_COUNT = 3;
const LONG_VIBRATION_MS = 400;
const VIBRATION_GAP_MS = 600;
const CUES = [
  { id: 'start', name: '起坐原声', src: '/modules/timer/audio/起坐.mp3' },
  { id: 'end', name: '下坐原声', src: '/modules/timer/audio/收坐.mp3' },
  { id: 'chime', name: '引磬声', src: '/modules/timer/audio/引磬声.mp3' },
  { id: 'vibrate', name: `仅震动（${VIBRATION_COUNT}次）` }
];

// 只接受内置选项。单项缺失或损坏时，另一项仍沿用用户的选择。
function resolveCue(stage, id) {
  return CUES.find(cue => cue.id === id) || CUES.find(cue => cue.id === stage);
}

function readCues(key = currentAccountKey(STORAGE_PREFIX)) {
  const saved = wx.getStorageSync(key) || {};
  return { start: resolveCue('start', saved.start), end: resolveCue('end', saved.end) };
}

function saveCue(stage, cue) {
  if (!['start', 'end'].includes(stage) || !CUES.includes(cue)) throw new Error('无效的静坐提醒');
  const key = currentAccountKey(STORAGE_PREFIX);
  const cues = readCues(key);
  cues[stage] = cue;
  wx.setStorageSync(key, { start: cues.start.id, end: cues.end.id });
  return cues;
}

function getTimerCue(stage) {
  try { return readCues()[stage]; }
  catch (_) { return resolveCue(stage); }
}

// 微信单次长震约 400 毫秒，时长固定。每轮接续两次长震，再停顿 600 毫秒。
function vibrate(onFinish) {
  let timer = null;
  let count = 0;

  function cancel() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function finish(success) {
    if (timer === null) return;
    cancel();
    onFinish(success);
  }

  function startRound() {
    const current = ++count;
    const active = () => timer !== null && current === count;
    let extensionPending = true;
    timer = setTimeout(() => {
      if (!active()) return;
      timer = current < VIBRATION_COUNT
        ? setTimeout(() => { if (active()) startRound(); }, LONG_VIBRATION_MS + VIBRATION_GAP_MS)
        : setTimeout(() => finish(true), LONG_VIBRATION_MS);

      // 有些设备会限制连续长震，接续失败仍保留后面的提醒。
      if (extensionPending) {
        extensionPending = false;
        try { wx.vibrateLong({ fail() {} }); }
        catch (_) { /* 本轮已请求过一次长震 */ }
      }
    }, LONG_VIBRATION_MS);

    const failed = () => { if (active()) finish(false); };
    const fallback = () => {
      if (!active() || !extensionPending) return;
      extensionPending = false;
      try { wx.vibrateShort({ type: 'heavy', fail: failed }); }
      catch (_) { failed(); }
    };
    try { wx.vibrateLong({ fail: fallback }); }
    catch (_) { fallback(); }
  }

  startRound();
  return timer === null ? null : cancel;
}

module.exports = { CUES, readCues, saveCue, getTimerCue, vibrate };
