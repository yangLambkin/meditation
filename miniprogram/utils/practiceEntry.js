const preferences = require('./practicePreferences.js');
const custom = require('./customPracticeApi.js');

function openSettings() {
  wx.navigateTo({ url: '/pages/practiceSettings/practiceSettings' });
}

function openCustomRecord(page, owner, choice, entry) {
  try {
    if (!(entry && page.data.screen === 'history') && custom.getHiddenIds(owner).includes(choice.practiceId)) {
      wx.showToast({ title: '功课入口已更新，请重新选择', icon: 'none' });
      return false;
    }
  } catch (_) {
    wx.showToast({ title: '暂时无法读取功课入口，请稍后重试', icon: 'none' });
    return false;
  }
  const practice = { id: choice.practiceId, name: choice.name, mode: choice.mode,
    unit: choice.mode === 'journal' ? null : choice.unit };
  page.setData({ recordContext: { owner, practice, ...(entry ? { entry } : {}) } });
  return true;
}

function showEntryOptions(page, owner, practices, refreshFailed = false) {
  const entryLoading = practices === null && !refreshFailed;
  let entryOptions = entryLoading ? [] : preferences.getVisiblePractices();
  let entryHint = '';
  if (refreshFailed) {
    entryHint = practices ? '我的功课刷新失败，显示上次的列表。' : '我的功课暂未载入，可从下方「我的功课」重试。';
  }
  if (practices && practices.length) {
    try { entryOptions = entryOptions.concat(custom.getVisibleEntries(owner, practices)); }
    catch (_) { entryHint = '暂时无法读取我的功课显示设置，请稍后重试。'; }
  }
  page.setData({ entryOptions, entryLoading, entryHint, showEntryPicker: true });
}

async function choosePractice(page, onChoose) {
  if (page.data.recordContext) return;
  let owner;
  try {
    page._entryAccount = preferences.currentAccountKey();
    owner = page._entryOwner = custom.getOwner();
    page._choosePractice = onChoose;
    showEntryOptions(page, owner, owner ? custom.getCachedActivePractices(owner) : []);
  } catch (_) {
    page.closeEntryPicker();
    wx.showToast({ title: '暂时无法读取功课入口，请稍后重试', icon: 'none' });
    return;
  }
  if (!owner) return;
  let practices;
  let refreshFailed = false;
  try {
    practices = await custom.list(owner, 'active');
  } catch (_) { refreshFailed = true; }
  if (page._choosePractice !== onChoose) return;
  if (!custom.sameOwner(owner, custom.getOwner())) {
    page.closeEntryPicker();
    return;
  }
  showEntryOptions(page, owner, refreshFailed ? custom.getCachedActivePractices(owner) : practices, refreshFailed);
}

function finishSelection(page) {
  if (!page.data.showEntryPicker) return false;
  const account = page._entryAccount;
  const owner = page._entryOwner;
  page.closeEntryPicker();
  try {
    const current = custom.getOwner();
    if (preferences.currentAccountKey() === account && ((!owner && !current) || custom.sameOwner(owner, current))) return true;
  } catch (_) {}
  wx.showToast({ title: '账号已变化，请重新选择功课', icon: 'none' });
  return false;
}

const pickerMethods = {
  closeEntryPicker() {
    this._entryAccount = null;
    this._entryOwner = null;
    this._choosePractice = null;
    this.setData({ showEntryPicker: false, entryOptions: [] });
  },
  selectPracticeEntry(event) {
    const type = event.detail.type;
    const onChoose = this._choosePractice;
    const owner = this._entryOwner;
    const choice = this.data.showEntryPicker && this.data.entryOptions.find(item => item.type === type);
    if (!finishSelection(this) || !choice) return;
    if (choice.practiceId) {
      openCustomRecord(this, owner, choice);
    } else if (preferences.getVisiblePractices().some(item => item.type === type)) onChoose(type);
  },
  closeRecordForm() {
    this.setData({ recordContext: null });
  },
  onRecordSaved() {
    if (!this.data.recordContext) return;
    const editing = !!this.data.recordContext.entry;
    this.closeRecordForm();
    wx.showToast({ title: editing ? '已更新' : '已保存', icon: 'success' });
    if (this.data.screen === 'home' || this.data.screen === 'history') return this.refresh();
  },
  onRecordInvalidBinding(event) {
    if (!this.data.recordContext) return;
    this.closeRecordForm();
    wx.showToast({ title: event.detail.message, icon: 'none' });
    if (this.data.screen === 'home' || this.data.screen === 'history') return this.refresh();
  },
  openEntrySettings() {
    if (finishSelection(this)) openSettings();
  },
  openCustomPracticeEntry() {
    if (finishSelection(this)) wx.navigateTo({ url: '/subpackages/custom/pages/practices/practices' });
  }
};

module.exports = { choosePractice, pickerMethods, openSettings, openCustomRecord, recordsVisible: preferences.getRecordsVisible };
