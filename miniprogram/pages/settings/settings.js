const preferences = require('../../utils/practicePreferences.js');
const { CUES, readCues, saveCue, vibrate } = require('../../utils/timerCues.js');

function cueRows(cues) {
  return [
    { stage: 'start', label: '起坐铃声' },
    { stage: 'end', label: '下坐铃声' }
  ].map(({ stage, label }) => ({
    stage, label,
    options: CUES.map(cue => cue.name + (cue.id === stage ? '（默认）' : '')),
    index: CUES.indexOf(cues[stage]),
    previewLabel: cues[stage].id === 'vibrate' ? '试震' : '试听'
  }));
}

Page({
  data: {
    launchTab: 'sitting', recordsVisible: true, readError: false,
    cueRows: [], cueReadError: false, previewStage: ''
  },

  onShow() {
    this._account = null;
    try {
      this._account = preferences.currentAccountKey();
      this.setData({ ...preferences.getLaunchSettings(), readError: false });
    } catch (_) {
      this.setData({ launchTab: '', recordsVisible: false, readError: true });
    }
    try {
      const rows = this._account ? cueRows(readCues()) : [];
      this.setData({ cueRows: rows, cueReadError: !rows.length });
    } catch (_) {
      this.setData({ cueRows: [], cueReadError: true });
    }
  },

  savePreference(action) {
    try {
      if (this._account !== preferences.currentAccountKey()) {
        this.onShow();
        wx.showToast({ title: '账号已变化，请重新设置', icon: 'none' });
        return;
      }
      action();
    } catch (_) {
      this.onShow();
      wx.showToast({ title: '设置未能保存，请重试', icon: 'none' });
    }
  },

  selectLaunchTab(event) {
    const tab = event.currentTarget.dataset.tab;
    this.savePreference(() => {
      if (tab === this.data.launchTab) return;
      preferences.saveLaunchTab(tab);
      this.setData({ launchTab: tab });
    });
  },

  selectCue(event) {
    const { stage } = event.currentTarget.dataset;
    const index = Number(event.detail.value);
    const row = this.data.cueRows.find(item => item.stage === stage);
    if (!row || !CUES[index]) return;
    this.stopPreview();
    this.savePreference(() => {
      if (index === row.index) return;
      this.setData({ cueRows: cueRows(saveCue(stage, CUES[index])) });
    });
  },

  previewCue(event) {
    const { stage } = event.currentTarget.dataset;
    const row = this.data.cueRows.find(item => item.stage === stage);
    const wasPlaying = this.data.previewStage === stage;
    this.stopPreview();
    if (!row || wasPlaying) return;
    const cue = CUES[row.index];
    if (cue.id === 'vibrate') {
      this.setData({ previewStage: stage });
      this._cancelVibration = vibrate(success => {
        this._cancelVibration = null;
        this.setData({ previewStage: '' });
        if (!success) wx.showToast({ title: '当前设备无法震动', icon: 'none' });
      });
      return;
    }

    const failed = () => {
      this.stopPreview();
      wx.showToast({ title: '试听失败，请重试', icon: 'none' });
    };
    try {
      const player = wx.createInnerAudioContext();
      this._preview = player;
      this.setData({ previewStage: stage });
      player.onEnded(() => { if (this._preview === player) this.stopPreview(); });
      player.onError(() => { if (this._preview === player) failed(); });
      player.src = cue.src;
      if (this._preview === player) player.play();
    } catch (_) { failed(); }
  },

  stopPreview() {
    if (this._cancelVibration) {
      this._cancelVibration();
      this._cancelVibration = null;
    }
    if (this.data.previewStage) this.setData({ previewStage: '' });
    const player = this._preview;
    if (!player) return;
    this._preview = null;
    try { player.destroy(); }
    catch (_) { console.warn('试听播放器释放失败'); }
  },

  onHide() { this.stopPreview(); },
  onUnload() { this.stopPreview(); },

  goToPracticeSettings() {
    wx.navigateTo({ url: '/pages/practiceSettings/practiceSettings' });
  }
});
