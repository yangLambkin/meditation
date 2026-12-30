const preferences = require('./practicePreferences.js');
const custom = require('./customPracticeApi.js');
const instantSceneApi = require('./instantSceneApi.js');
const RECORD_ENTRY_KEY = 'practiceRecordEntry';

function openSettings() {
  wx.navigateTo({ url: '/pages/practiceSettings/practiceSettings' });
}

function customEntryVisible(owner, practiceId) {
  try {
    if (!custom.getHiddenIds(owner).includes(practiceId)) return true;
    wx.showToast({ title: '功课入口已更新，请重新选择', icon: 'none' });
  } catch (_) {
    wx.showToast({ title: '暂时无法读取功课入口，请稍后重试', icon: 'none' });
  }
  return false;
}

function switchToRecords({ type, practiceId }, owner) {
  if (practiceId && !customEntryVisible(owner, practiceId)) return;
  if (!practiceId && type === 'instant' && instantSceneApi.enabled()) {
    wx.navigateTo({ url: '/subpackages/instant/pages/instantAwareness/instantAwareness' });
    return;
  }
  const request = practiceId ? { owner, practiceId } : type;
  const fail = () => {
    try { wx.removeStorageSync(RECORD_ENTRY_KEY); } catch (_) {}
    wx.showToast({ title: '暂时无法打开功课，请重试', icon: 'none' });
  };
  try {
    wx.setStorageSync(RECORD_ENTRY_KEY, request);
    wx.switchTab({ url: '/pages/practices/practices', fail });
  } catch (_) { fail(); }
}

function takeRecordEntry() {
  try {
    const request = wx.getStorageSync(RECORD_ENTRY_KEY);
    if (request) wx.removeStorageSync(RECORD_ENTRY_KEY);
    return request;
  } catch (_) {
    wx.showToast({ title: '暂时无法打开功课，请重试', icon: 'none' });
  }
}

function openCustomRecord(page, owner, choice, entry) {
  if (!(entry && page.data.screen === 'history') && !customEntryVisible(owner, choice.practiceId)) return false;
  const practice = { id: choice.practiceId, name: choice.name, mode: choice.mode,
    unit: choice.mode === 'journal' ? null : choice.unit };
  page.setData({ detail: null, recordContext: { owner, practice, ...(entry ? { entry } : {}) } });
  return true;
}

function showEntryOptions(page, owner, practices, refreshFailed = false) {
  const entryLoading = practices === null && !refreshFailed;
  let entryOptions = entryLoading ? [] : preferences.getVisiblePractices();
  let entryHint = '';
  if (refreshFailed) {
    entryHint = practices ? '自定义功课刷新失败，显示上次的列表。' : '自定义功课暂未载入，可在「我的功课」中重试。';
  }
  if (practices && practices.length) {
    try { entryOptions = entryOptions.concat(custom.getVisibleEntries(owner, practices)); }
    catch (_) { entryHint = '暂时无法读取我的功课显示设置，请稍后重试。'; }
  }
  page.setData({ entryOptions, entryLoading, entryHint, showEntryPicker: true });
}

async function choosePractice(page, onChoose) {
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
    if (choice.practiceId || preferences.getVisiblePractices().some(item => item.type === type)) onChoose(choice, owner);
  },
  openEntrySettings() {
    if (finishSelection(this)) openSettings();
  }
};

module.exports = { choosePractice, pickerMethods, openSettings, openCustomRecord, switchToRecords, takeRecordEntry,
  recordsVisible: preferences.getRecordsVisible };
