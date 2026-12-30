const practiceAuth = require('../../../../utils/practiceAuth.js');
const practiceApi = require('../../../../utils/practiceApi.js');
const practiceDay = require('../../../../utils/practiceDay.js');
const practiceConfig = require('../../../../utils/practiceConfig.js');
const instantSceneApi = require('../../../../utils/instantSceneApi.js');
const catalog = require('../../../../utils/instantSceneCatalog.js');
const dateUtil = require('../../../../utils/dateUtil.js');
const profileCache = require('../../../../utils/profileCache.js');
const badgeManager = require('../../../../utils/badgeManager.js');
const dailyWisdom = require('../../../../utils/dailyWisdom.js');
const instantShare = require('../../utils/instantShare.js');
const instantShareImage = require('../../utils/instantShareImage.js');

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const CATEGORY_ORDER = ['high', 'medium', 'challenge', 'custom'];
const FLUSH_DEBOUNCE_MS = 600;
const SHARE_COVER_DEBOUNCE_MS = 500;
const SHARE_COVER_FALLBACK = '/images/practice-share.png';

function readUserProfile() {
  let profile = {};
  try { profile = profileCache.readProfile() || {}; } catch (_) {}
  let storedNickname = '';
  try { storedNickname = wx.getStorageSync('userNickname') || ''; } catch (_) {}
  const userName = (typeof profile.nickName === 'string' && profile.nickName.trim())
    || (typeof storedNickname === 'string' && storedNickname.trim())
    || '觉察者';
  const userAvatar = typeof profile.avatarUrl === 'string' ? profile.avatarUrl : '';
  let highestLevelBadge = null;
  try {
    const badges = typeof badgeManager.loadBadgesFromStorage === 'function'
      ? Object.values(badgeManager.loadBadgesFromStorage() || {})
      : (badgeManager.getUnlockedBadges() || []);
    const levelBadges = badges.filter(b => b && b.category === 'level' && b.isUnlocked && typeof b.id === 'string');
    if (levelBadges.length) {
      highestLevelBadge = levelBadges.reduce((max, badge) => {
        const cur = parseInt(badge.id.split('-')[1], 10);
        const prev = max ? parseInt(max.id.split('-')[1], 10) : -1;
        return cur > prev ? badge : max;
      }, null);
    }
  } catch (_) {}
  return { userName, userAvatar, highestLevelBadge };
}

function readCachedWisdom(date, today) {
  if (date && today && date < today) return instantShare.DEFAULT_QUOTE;
  try {
    const saved = wx.getStorageSync('dailyWisdom');
    if (saved && saved.day === date && typeof saved.content === 'string' && saved.content.trim()) {
      return saved.content.trim();
    }
  } catch (_) {}
  return instantShare.DEFAULT_QUOTE;
}

function shareCoverKey(snapshot) {
  return JSON.stringify({
    d: snapshot.date,
    p: snapshot.isPastDate,
    n: snapshot.userName,
    b: snapshot.badgeName,
    tc: snapshot.totalLitCells,
    cap: snapshot.visibleCapacity,
    pp: snapshot.progressPercent,
    sc: snapshot.activeSceneCount,
    top: (snapshot.topScenes || []).slice(0, 3).map(s => [s.name, s.litCells]),
    q: snapshot.quote
  });
}

function formatDateHeading(date, today) {
  if (!dateUtil.isDateLabel(date)) return '';
  const [, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.parse(`${date}T00:00:00Z`));
  const week = WEEKDAYS[dt.getUTCDay()] || '';
  const tag = date === today ? '今天' : date === dateUtil.addBusinessDays(today, -1) ? '昨天' : '';
  return { label: `${m}月${d}日`, week, tag };
}

function buildCells(litCells, effectiveMaxCells) {
  const total = Math.max(1, Math.min(20, Number(effectiveMaxCells) || 10));
  const lit = Math.max(0, Math.min(total, Number(litCells) || 0));
  const cells = [];
  for (let i = 0; i < total; i++) cells.push(i < lit ? 1 : 0);
  return { cells, cols: total > 10 ? 10 : total };
}

function decorateDayScene(scene) {
  const effectiveMax = Math.max(Number(scene.effectiveMaxCells || scene.maxCells || 10), Number(scene.litCells || 0));
  const { cells, cols } = buildCells(scene.litCells, effectiveMax);
  const lit = Number(scene.litCells) || 0;
  return {
    ...scene,
    litCells: lit,
    maxCells: Number(scene.maxCells) || 10,
    effectiveMaxCells: effectiveMax,
    iconSrc: catalog.iconPath(scene.iconKey),
    cells,
    cellCols: cols,
    isFull: lit >= Number(scene.maxCells || 10)
  };
}

function buildGroups(scenes, hasCustomOrder) {
  if (hasCustomOrder) {
    return [{ key: 'custom_order', label: '', scenes }];
  }
  const map = new Map();
  for (const scene of scenes) {
    const key = scene.category || 'custom';
    const list = map.get(key) || [];
    list.push(scene);
    map.set(key, list);
  }
  return CATEGORY_ORDER
    .filter(key => map.has(key))
    .map(key => ({ key, label: catalog.CATEGORY_LABELS[key] || '', scenes: map.get(key) }));
}

function fallbackDay(date, cachedScenes) {
  const base = cachedScenes && Array.isArray(cachedScenes.scenes)
    ? cachedScenes.scenes.filter(s => !s.isHidden)
    : catalog.PRESET_SCENES;
  const visibleCapacity = base.reduce((sum, s) => sum + (Number(s.maxCells) || 10), 0);
  return {
    date,
    version: 0,
    totalLitCells: 0,
    visibleCapacity,
    activeSceneCount: 0,
    hiddenRecordedCount: 0,
    hasCustomOrder: !!(cachedScenes && cachedScenes.hasCustomOrder),
    reflection: '',
    scenes: base.map(s => ({ ...s, litCells: 0, effectiveMaxCells: Number(s.maxCells) || 10, nameSnapshot: null })),
    hiddenRecordedItems: [],
    legacySummary: { recordCount: 0, totalCount: 0 }
  };
}

function recalcDay(rawDay) {
  const scenes = rawDay.scenes || [];
  const hidden = rawDay.hiddenRecordedItems || [];
  const visibleSum = scenes.reduce((sum, s) => sum + (Number(s.litCells) || 0), 0);
  const hiddenSum = hidden.reduce((sum, s) => sum + (Number(s.litCells) || 0), 0);
  const visibleCapacity = scenes.reduce((sum, s) => sum + (Number(s.maxCells) || 10), 0);
  const activeSceneCount = scenes.filter(s => Number(s.litCells) > 0).length +
    hidden.filter(s => Number(s.litCells) > 0).length;
  return {
    ...rawDay,
    totalLitCells: visibleSum + hiddenSum,
    hiddenRecordedCount: hiddenSum,
    visibleCapacity,
    activeSceneCount
  };
}

Page({
  data: {
    enabled: true,
    bound: true,
    requiresBinding: false,
    loading: false,
    error: '',
    today: '',
    date: '',
    dateLabel: '',
    dateWeek: '',
    isPastDate: false,
    totalLitCells: 0,
    visibleCapacity: 91,
    progressPercent: 0,
    activeSceneCount: 0,
    hiddenRecordedCount: 0,
    hiddenRecordedItems: [],
    showHiddenItems: false,
    hasCustomOrder: false,
    scenes: [],
    groups: [],
    legacySummary: { recordCount: 0, totalCount: 0 },
    reflection: '',
    showReflection: false,
    reflectionDirty: false,
    reflectionSaving: false,
    syncStatus: 'idle',
    syncText: '',
    editTarget: null,
    editValue: '',
    editError: '',
    isSharedView: false,
    shareCard: null
  },

  onLoad(options = {}) {
    this._isUnloaded = false;
    this._shareCanvasReady = false;
    if (typeof wx.showShareMenu === 'function') {
      wx.showShareMenu({ menus: ['shareAppMessage', 'shareTimeline'], fail() {} });
    }
    const isSharedView = !!(options && (options.shared === '1' || Object.prototype.hasOwnProperty.call(options, 'tc')));
    if (isSharedView) {
      const shareCard = instantShare.readSharePayload(options);
      this.setData({
        enabled: true,
        isSharedView: true,
        bound: true,
        requiresBinding: false,
        loading: false,
        date: shareCard.date,
        dateLabel: shareCard.dateLabel,
        dateWeek: shareCard.dateWeek,
        isPastDate: shareCard.isPastDate,
        shareCard
      });
      return;
    }
    const today = practiceDay.getPracticeDate();
    const requested = options && typeof options.date === 'string' && dateUtil.isDateLabel(options.date) && options.date <= today
      ? options.date
      : today;
    this._isHistoryEdit = requested < today;
    this.setData({
      enabled: practiceConfig.practicesEnabled === true && practiceConfig.instantSceneEnabled === true,
      isSharedView: false,
      today,
      date: requested
    });
    this.updateDateDisplay(requested, today);
  },

  onReady() {
    this._shareCanvasReady = true;
    if (this.data.isSharedView && this.data.shareCard) {
      this.prepareShareCover(this.data.shareCard);
    } else if (this._rawDay) {
      this.scheduleShareCover();
    }
  },

  onShow() {
    this._visible = true;
    if (this.data.isSharedView) return;
    const today = practiceDay.getPracticeDate();
    const prevDate = this.data.date;
    const date = (!this._isHistoryEdit || prevDate > today) ? today : (prevDate || today);
    if (prevDate && prevDate !== date) {
      this.commitPendingReflection();
      this.clearFlushTimer();
    }
    this.setData({ today, date });
    this.updateDateDisplay(date, today);
    if (this._stopPracticeDayWatch) this._stopPracticeDayWatch();
    this._stopPracticeDayWatch = practiceDay.watchPracticeDate(() => {
      if (!this._visible) return;
      const nextToday = practiceDay.getPracticeDate();
      this.setData({ today: nextToday });
      if (!this._isHistoryEdit && this.data.date !== nextToday) {
        this.switchDate(nextToday);
      } else {
        this.updateDateDisplay(this.data.date, nextToday);
      }
    });
    this.loadDay(date);
    const owner = practiceAuth.getOwner();
    if (owner && instantSceneApi.getPendingDates(owner).length) {
      this.flushNow();
    }
  },

  onHide() {
    this._visible = false;
    this.clearShareCoverTimer();
    this.clearShareSupplementTimer();
    if (this.data.isSharedView) return;
    if (this._stopPracticeDayWatch) this._stopPracticeDayWatch();
    this._stopPracticeDayWatch = null;
    this.commitPendingReflection();
    this.clearFlushTimer();
    this.flushNow();
  },

  onUnload() {
    this._isUnloaded = true;
    this._visible = false;
    this.clearShareCoverTimer();
    this.clearShareSupplementTimer();
    if (this.data.isSharedView) return;
    if (this._stopPracticeDayWatch) this._stopPracticeDayWatch();
    this._stopPracticeDayWatch = null;
    this.commitPendingReflection();
    this.clearFlushTimer();
    this.flushNow();
  },

  async onPullDownRefresh() {
    if (this.data.isSharedView) {
      wx.stopPullDownRefresh();
      return;
    }
    try {
      await this.flushNow();
      await this.loadDay(this.data.date, { force: true });
    } finally {
      wx.stopPullDownRefresh();
    }
  },

  updateDateDisplay(date, today) {
    const heading = formatDateHeading(date, today);
    this.setData({
      dateLabel: heading.label || date,
      dateWeek: heading.week || '',
      isPastDate: !!(date && today && date < today)
    });
  },

  ownerCurrent(owner) {
    return practiceApi.sameOwner(owner, practiceAuth.getOwner());
  },

  applyDaySnapshot(rawDay) {
    const normalized = recalcDay(rawDay);
    this._rawDay = normalized;
    const decorated = (normalized.scenes || []).map(decorateDayScene);
    const hiddenItems = (normalized.hiddenRecordedItems || []).map(item => ({
      ...item,
      iconSrc: catalog.iconPath(item.iconKey)
    }));
    const pending = this._owner ? instantSceneApi.getPendingDay(this._owner, normalized.date) : null;
    const pendingDraft = this._pendingReflection && this._pendingReflection.date === normalized.date
      ? this._pendingReflection
      : null;
    const reflectionDirty = !!(pendingDraft || (pending && pending.reflection !== undefined));
    const progressPercent = normalized.visibleCapacity > 0
      ? Math.min(100, Math.round(normalized.totalLitCells / normalized.visibleCapacity * 100))
      : 0;
    this.setData({
      totalLitCells: normalized.totalLitCells,
      visibleCapacity: normalized.visibleCapacity,
      progressPercent,
      activeSceneCount: normalized.activeSceneCount,
      hiddenRecordedCount: normalized.hiddenRecordedCount,
      hiddenRecordedItems: hiddenItems,
      hasCustomOrder: !!normalized.hasCustomOrder,
      scenes: decorated,
      groups: buildGroups(decorated, !!normalized.hasCustomOrder),
      legacySummary: normalized.legacySummary || { recordCount: 0, totalCount: 0 },
      reflection: pendingDraft ? pendingDraft.text : (normalized.reflection || ''),
      reflectionDirty,
      ...(pending ? { syncStatus: pending.lastError ? 'error' : 'pending', syncText: pending.lastError ? '待同步 · 重试' : '待同步' } : {})
    });
    this.scheduleShareCover();
  },

  async loadDay(date, { force = false } = {}) {
    if (!this.data.enabled) return;
    const owner = practiceAuth.getOwner();
    if (!owner) {
      this._owner = null;
      this._rawDay = null;
      this.setData({ bound: false, requiresBinding: true, loading: false, scenes: [], groups: [], error: '' });
      return;
    }
    this._owner = owner;
    const req = this._loadReq = {};
    const pending = instantSceneApi.getPendingDay(owner, date);
    const cachedDay = !force ? instantSceneApi.getCachedDay(owner, date) : null;
    if (cachedDay) {
      this.applyDaySnapshot(pending ? instantSceneApi.applyPendingToDay(cachedDay, pending) : cachedDay);
    } else if (!this._rawDay || this._rawDay.date !== date) {
      const seed = fallbackDay(date, instantSceneApi.getCachedScenes(owner));
      this.applyDaySnapshot(pending ? instantSceneApi.applyPendingToDay(seed, pending) : seed);
    }
    this.setData({ bound: true, requiresBinding: false, loading: !cachedDay, error: '' });

    try {
      const serverDay = await instantSceneApi.getDay(owner, date);
      if (this._loadReq !== req || !this.ownerCurrent(owner) || this.data.date !== date) return;
      const latestPending = instantSceneApi.getPendingDay(owner, date);
      this.applyDaySnapshot(latestPending ? instantSceneApi.applyPendingToDay(serverDay, latestPending) : serverDay);
      if (!latestPending) this.setData({ syncStatus: 'idle', syncText: '' });
      this.scheduleShareSupplement();
    } catch (err) {
      if (this._loadReq !== req || !this.ownerCurrent(owner) || this.data.date !== date) return;
      const requiresBinding = ['AUTH_REQUIRED', 'ACCOUNT_CHANGED', 'BINDING_INVALID', 'IDENTITY_MISMATCH'].includes(err && err.code);
      this.setData({
        error: (err && err.message) || '数据读取失败，请稍后重试',
        requiresBinding,
        ...(requiresBinding ? { bound: false, scenes: [], groups: [] } : {})
      });
    } finally {
      if (this._loadReq === req) this.setData({ loading: false });
    }
  },

  async switchDate(nextDate) {
    if (!dateUtil.isDateLabel(nextDate) || nextDate > this.data.today || nextDate === this.data.date) return;
    this.clearShareSupplementTimer();
    this.commitPendingReflection();
    this.clearFlushTimer();
    const prevDate = this.data.date;
    const owner = this._owner;
    if (owner && this.ownerCurrent(owner) && instantSceneApi.getPendingDay(owner, prevDate)) {
      instantSceneApi.flushDate(owner, prevDate);
    }
    this._isHistoryEdit = nextDate < this.data.today;
    this.setData({
      date: nextDate,
      showHiddenItems: false,
      editTarget: null,
      reflectionDirty: false,
      reflectionSaving: false,
      syncStatus: 'idle',
      syncText: '',
      error: ''
    });
    this.updateDateDisplay(nextDate, this.data.today);
    await this.loadDay(nextDate);
  },

  async onPickBackfillDate(event) {
    const nextDate = event && event.detail && event.detail.value;
    const today = practiceDay.getPracticeDate();
    if (today !== this.data.today) this.setData({ today });
    if (!dateUtil.isDateLabel(nextDate) || nextDate > today || nextDate === this.data.date) return;
    await this.switchDate(nextDate);
  },

  async returnToToday() {
    const today = practiceDay.getPracticeDate();
    this.setData({ today });
    if (this.data.date === today) return;
    await this.switchDate(today);
  },

  openSettings() {
    wx.navigateTo({ url: '/subpackages/instant/pages/instantSceneSettings/instantSceneSettings' });
  },

  openOldFormFallback() {
    wx.switchTab({ url: '/pages/practices/practices' });
  },

  goBind() {
    wx.switchTab({ url: '/pages/me/me' });
  },

  onBindingChange() {
    this.loadDay(this.data.date, { force: true });
  },

  toggleHiddenItems() {
    this.setData({ showHiddenItems: !this.data.showHiddenItems });
  },

  toggleReflection() {
    this.setData({ showReflection: !this.data.showReflection });
  },

  clearFlushTimer() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
  },

  scheduleFlush() {
    this.clearFlushTimer();
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this.flushNow();
    }, FLUSH_DEBOUNCE_MS);
  },

  async flushNow() {
    const owner = this._owner;
    if (!owner || !this.ownerCurrent(owner)) return;
    const pendingDates = instantSceneApi.getPendingDates(owner);
    if (!pendingDates.length) return;
    const currentDate = this.data.date;
    if (this._visible) this.setData({ syncStatus: 'saving', syncText: '保存中…' });

    for (const d of pendingDates) {
      if (!this.ownerCurrent(owner)) return;
      const result = await instantSceneApi.flushDate(owner, d);
      if (!this.ownerCurrent(owner)) return;
      if (d === currentDate && this._visible) {
        if (result.synced) {
          if (result.day) this.applyDaySnapshot(result.day);
          this.setData({ syncStatus: 'idle', syncText: '' });
        } else if (result.stale) {
          this.scheduleFlush();
        } else if (result.conflict) {
          if (result.day) this.applyDaySnapshot(result.day);
          this.setData({ syncStatus: 'synced', syncText: '已同步最新' });
          wx.showToast({ title: result.message || '已在其他设备更新，已刷新', icon: 'none', duration: 2800 });
        } else {
          this.setData({ syncStatus: 'error', syncText: '待同步 · 重试' });
        }
      }
    }
  },

  retrySync() {
    this.flushNow();
  },

  commitLocalChange(nextRawDay, change) {
    this.commitPendingReflection();
    const owner = this._owner;
    if (!owner || !this.ownerCurrent(owner)) {
      this.loadDay(this.data.date, { force: true });
      return false;
    }
    const previous = this._rawDay;
    try {
      instantSceneApi.stageDayChange(owner, this.data.date, recalcDay(nextRawDay), change);
      this.applyDaySnapshot(nextRawDay);
      this.setData({ syncStatus: 'pending', syncText: '保存中…' });
      this.scheduleFlush();
      return true;
    } catch (err) {
      if (previous) this.applyDaySnapshot(previous);
      wx.showToast({ title: (err && err.message) || '本机保存失败，请重试', icon: 'none' });
      return false;
    }
  },

  applySceneCount(sceneKey, nextLit) {
    const raw = this._rawDay;
    if (!raw) return false;
    const target = (raw.scenes || []).find(s => s.sceneKey === sceneKey);
    if (!target) return false;
    const nextScenes = raw.scenes.map(s => (s.sceneKey === sceneKey ? { ...s, litCells: nextLit } : s));
    return this.commitLocalChange({ ...raw, scenes: nextScenes }, { updatesByKey: { [sceneKey]: nextLit } });
  },

  incrementScene(event) {
    if (!this.data.bound || !this._rawDay || this.data.editTarget) return;
    const sceneKey = event.currentTarget.dataset.key;
    const scene = (this._rawDay.scenes || []).find(s => s.sceneKey === sceneKey);
    if (!scene) return;
    const current = Number(scene.litCells) || 0;
    const cap = Number(scene.maxCells) || 10;
    if (current >= cap) {
      wx.showToast({
        title: `已达上限 ${cap} 次，可在「场景设置」调整`,
        icon: 'none',
        duration: 2000
      });
      return;
    }
    if (this.applySceneCount(sceneKey, current + 1) && typeof wx.vibrateShort === 'function') {
      try { wx.vibrateShort({ type: 'light' }); } catch (_) {}
    }
  },

  decrementScene(event) {
    if (!this.data.bound || !this._rawDay || this.data.editTarget) return;
    const sceneKey = event.currentTarget.dataset.key;
    const scene = (this._rawDay.scenes || []).find(s => s.sceneKey === sceneKey);
    if (!scene) return;
    const current = Number(scene.litCells) || 0;
    if (current <= 0) return;
    if (this.applySceneCount(sceneKey, current - 1) && typeof wx.vibrateShort === 'function') {
      try { wx.vibrateShort({ type: 'light' }); } catch (_) {}
    }
  },

  openSceneEditor(event) {
    if (!this.data.bound || !this._rawDay) return;
    const sceneKey = event.currentTarget.dataset.key;
    const scene = (this._rawDay.scenes || []).find(s => s.sceneKey === sceneKey);
    if (!scene) return;
    this.setData({
      editTarget: decorateDayScene(scene),
      editValue: String(scene.litCells || 0),
      editError: ''
    });
  },

  closeSceneEditor() {
    this.setData({ editTarget: null, editError: '' });
  },

  noop() {},

  onEditValueInput(event) {
    this.setData({ editValue: event.detail.value, editError: '' });
  },

  stepEditValue(event) {
    const target = this.data.editTarget;
    if (!target) return;
    const delta = Number(event.currentTarget.dataset.delta);
    const current = Number(this.data.editValue) || 0;
    const allowedMax = delta > 0 ? Math.max(target.maxCells, target.litCells) : target.effectiveMaxCells;
    const next = Math.max(0, Math.min(delta > 0 && current >= target.maxCells ? target.maxCells : allowedMax, current + delta));
    if (delta > 0 && current >= target.maxCells && next === current) {
      this.setData({ editError: `当前上限为 ${target.maxCells} 次，可在「场景设置」中调高` });
      return;
    }
    this.setData({ editValue: String(next), editError: '' });
  },

  saveSceneEditor() {
    const target = this.data.editTarget;
    if (!target) return;
    const text = String(this.data.editValue || '').trim();
    const num = Number(text);
    if (!/^(0|[1-9]\d*)$/.test(text) || !Number.isSafeInteger(num) || num < 0) {
      this.setData({ editError: '请输入非负整数' });
      return;
    }
    if (num > target.maxCells && num > target.litCells) {
      this.setData({ editError: `当前上限为 ${target.maxCells} 次，如需更多请前往「场景设置」调高` });
      return;
    }
    if (this.applySceneCount(target.sceneKey, num)) {
      this.setData({ editTarget: null, editError: '' });
    }
  },

  clearSingleScene() {
    const target = this.data.editTarget;
    if (!target) return;
    if (this.applySceneCount(target.sceneKey, 0)) {
      this.setData({ editTarget: null, editError: '' });
    }
  },

  commitPendingReflection() {
    if (this._reflectionTimer) {
      clearTimeout(this._reflectionTimer);
      this._reflectionTimer = null;
    }
    if (!this._pendingReflection || !this._rawDay) return true;
    const pending = this._pendingReflection;
    if (pending.date !== this._rawDay.date) {
      this._pendingReflection = null;
      return true;
    }
    const owner = this._owner;
    if (!owner || !this.ownerCurrent(owner)) {
      this._pendingReflection = null;
      return false;
    }
    try {
      const nextRaw = recalcDay({ ...this._rawDay, reflection: pending.text });
      instantSceneApi.stageDayChange(owner, nextRaw.date, nextRaw, { reflection: pending.text });
      this._rawDay = nextRaw;
      this._pendingReflection = null;
      return true;
    } catch (err) {
      wx.showToast({ title: (err && err.message) || '感悟保存失败，请重试', icon: 'none' });
      return false;
    }
  },

  onReflectionInput(event) {
    const raw = this._rawDay;
    if (!raw) return;
    const text = event.detail.value;
    if (text.length > 5000) return;
    // Update only the text & status so typing never re-renders all battery cells.
    this._pendingReflection = { date: raw.date, text };
    this.setData({
      reflection: text,
      reflectionDirty: true,
      syncStatus: 'pending',
      syncText: '保存中…'
    });
    if (this._reflectionTimer) clearTimeout(this._reflectionTimer);
    this._reflectionTimer = setTimeout(() => {
      if (this.commitPendingReflection()) {
        this.scheduleFlush();
      }
    }, 400);
  },

  async saveReflection() {
    if (this.data.reflectionSaving || !this.data.bound || !this._rawDay) return;
    const owner = this._owner;
    if (!owner || !this.ownerCurrent(owner)) {
      this.loadDay(this.data.date, { force: true });
      return;
    }
    const targetDate = this.data.date;
    const hadPendingDraft = !!(this._pendingReflection && this._pendingReflection.date === targetDate);
    if (!this.commitPendingReflection()) return;
    const pendingDay = instantSceneApi.getPendingDay(owner, targetDate);
    if (!hadPendingDraft && !pendingDay) {
      this.setData({ reflectionDirty: false });
      wx.showToast({ title: '已保存', icon: 'success', duration: 1500 });
      return;
    }
    this.clearFlushTimer();
    this.setData({ reflectionSaving: true, syncStatus: 'saving', syncText: '保存中…' });
    try {
      let result = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!this.ownerCurrent(owner) || this.data.date !== targetDate) return;
        result = await instantSceneApi.flushDate(owner, targetDate);
        if (!this.ownerCurrent(owner) || this.data.date !== targetDate) return;
        if (!result.stale) break;
      }
      const stillTyping = this._pendingReflection && this._pendingReflection.date === targetDate;
      if (result && result.synced) {
        if (result.day) this.applyDaySnapshot(result.day);
        if (!stillTyping) this.setData({ reflectionDirty: false, syncStatus: 'idle', syncText: '' });
        if (this._visible) wx.showToast({ title: '已保存', icon: 'success', duration: 1500 });
      } else if (result && result.conflict) {
        if (result.day) this.applyDaySnapshot(result.day);
        this.setData({ syncStatus: 'synced', syncText: '已同步最新' });
        if (this._visible) {
          wx.showToast({ title: result.message || '已在其他设备更新，已刷新', icon: 'none', duration: 2800 });
        }
      } else if (result && result.stale) {
        this.setData({ syncStatus: 'pending', syncText: '保存中…' });
        this.scheduleFlush();
      } else {
        this.setData({ syncStatus: 'error', syncText: '待同步 · 重试' });
        if (this._visible) wx.showToast({ title: '已存本机，稍后重试同步', icon: 'none', duration: 2200 });
      }
    } finally {
      if (this.data.date === targetDate) {
        this.setData({ reflectionSaving: false });
      }
    }
  },

  clearShareCoverTimer() {
    if (this._coverTimer) {
      clearTimeout(this._coverTimer);
      this._coverTimer = null;
    }
  },

  clearShareSupplementTimer() {
    if (this._shareSupplementTimer) {
      clearTimeout(this._shareSupplementTimer);
      this._shareSupplementTimer = null;
    }
  },

  scheduleShareSupplement() {
    if (this._isUnloaded || this._visible === false || this.data.isSharedView || !this.data.bound) return;
    this.clearShareSupplementTimer();
    this._shareSupplementTimer = setTimeout(() => {
      this._shareSupplementTimer = null;
      this.loadShareSupplement();
    }, SHARE_COVER_DEBOUNCE_MS);
  },

  scheduleShareCover() {
    if (this._isUnloaded || !this._shareCanvasReady || this._visible === false) return;
    if (typeof wx.createSelectorQuery !== 'function' || typeof wx.canvasToTempFilePath !== 'function') return;
    this.clearShareCoverTimer();
    this._coverTimer = setTimeout(() => {
      this._coverTimer = null;
      this.prepareShareCover();
    }, SHARE_COVER_DEBOUNCE_MS);
  },

  buildCurrentShareSnapshot() {
    if (this.data.isSharedView && this.data.shareCard) return this.data.shareCard;
    const { userName, userAvatar, highestLevelBadge } = readUserProfile();
    const quote = this._shareWisdom && this._shareWisdom.date === this.data.date
      ? this._shareWisdom.content
      : readCachedWisdom(this.data.date, this.data.today);
    const rawDay = this._rawDay || {
      date: this.data.date,
      totalLitCells: this.data.totalLitCells,
      visibleCapacity: this.data.visibleCapacity,
      activeSceneCount: this.data.activeSceneCount,
      scenes: this.data.scenes,
      hiddenRecordedItems: this.data.hiddenRecordedItems,
      legacySummary: this.data.legacySummary
    };
    return instantShare.buildShareSnapshot({
      rawDay,
      date: this.data.date,
      today: this.data.today,
      userName,
      userAvatar,
      highestLevelBadge,
      quote
    });
  },

  loadShareSupplement() {
    if (this.data.isSharedView || !this.data.bound || !this._owner || !this.ownerCurrent(this._owner)) return Promise.resolve();
    const owner = this._owner;
    const date = this.data.date;
    const today = this.data.today;
    if (!date || !today || date !== today || (this._shareWisdom && this._shareWisdom.date === date)) {
      return Promise.resolve();
    }
    return Promise.resolve()
      .then(() => dailyWisdom.getDailyWisdom())
      .then(result => {
        if (this._isUnloaded || this.data.date !== date || !this.ownerCurrent(owner)) return;
        if (result && typeof result.content === 'string' && result.content.trim()) {
          this._shareWisdom = { date, content: result.content.trim() };
          this.prepareShareCover(this.buildCurrentShareSnapshot());
        }
      })
      .catch(() => {});
  },

  startOwnInstant() {
    wx.redirectTo({
      url: '/subpackages/instant/pages/instantAwareness/instantAwareness',
      fail: () => wx.switchTab({ url: '/pages/practices/practices' })
    });
  },

  prepareShareCover(snapshot = this.buildCurrentShareSnapshot()) {
    if (this._isUnloaded || !this._shareCanvasReady) return Promise.resolve(SHARE_COVER_FALLBACK);
    if (typeof wx.createSelectorQuery !== 'function' || typeof wx.canvasToTempFilePath !== 'function') {
      return Promise.resolve(SHARE_COVER_FALLBACK);
    }
    const key = shareCoverKey(snapshot);
    if (this._shareCoverKey === key && this._shareCoverPath) {
      return Promise.resolve(this._shareCoverPath);
    }
    if (this._shareCoverTask && this._shareCoverTask.key === key) {
      return this._shareCoverTask.promise;
    }
    const task = { key, promise: null };
    task.promise = instantShareImage.generateInstantShareCover(this, snapshot)
      .then(path => {
        if (this._isUnloaded || !path) return SHARE_COVER_FALLBACK;
        this._shareCoverKey = key;
        this._shareCoverPath = path;
        return path;
      })
      .catch(() => SHARE_COVER_FALLBACK)
      .finally(() => {
        if (this._shareCoverTask === task) this._shareCoverTask = null;
      });
    this._shareCoverTask = task;
    return task.promise;
  },

  resolveShareCover(snapshot) {
    return new Promise(resolve => {
      let settled = false;
      const finish = imageUrl => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ imageUrl: imageUrl || SHARE_COVER_FALLBACK });
      };
      const timer = setTimeout(() => finish(SHARE_COVER_FALLBACK), 2500);
      this.prepareShareCover(snapshot).then(finish, () => finish(SHARE_COVER_FALLBACK));
    });
  },

  onShareAppMessage() {
    const snapshot = this.buildCurrentShareSnapshot();
    const key = shareCoverKey(snapshot);
    const title = instantShare.buildShareTitle(snapshot);
    const path = `/subpackages/instant/pages/instantAwareness/instantAwareness?${instantShare.buildShareQuery(snapshot)}`;
    const imageUrl = (this._shareCoverKey === key && this._shareCoverPath) || SHARE_COVER_FALLBACK;
    const share = { title, path, imageUrl };
    if (typeof wx.createSelectorQuery !== 'function' || typeof wx.canvasToTempFilePath !== 'function') {
      return share;
    }
    return {
      ...share,
      promise: this.resolveShareCover(snapshot).then(cover => ({ ...share, ...cover }))
    };
  },

  onShareTimeline() {
    const snapshot = this.buildCurrentShareSnapshot();
    const key = shareCoverKey(snapshot);
    return {
      title: instantShare.buildShareTitle(snapshot),
      query: instantShare.buildShareQuery(snapshot),
      imageUrl: (this._shareCoverKey === key && this._shareCoverPath) || SHARE_COVER_FALLBACK
    };
  }
});
