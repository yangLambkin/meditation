const practiceApi = require('../../utils/practiceApi.js');
const practiceQueue = require('../../utils/practiceQueue.js');
const practiceAuth = require('../../utils/practiceAuth.js');
const practiceConfig = require('../../utils/practiceConfig.js');
const practiceEntry = require('../../utils/practiceEntry.js');
const customPracticeApi = require('../../utils/customPracticeApi.js');
const customHistory = require('../../utils/customPracticeHistory.js');
const instantSceneApi = require('../../utils/instantSceneApi.js');
const instantSceneCatalog = require('../../utils/instantSceneCatalog.js');
const practicePreferences = require('../../utils/practicePreferences.js');
const practiceDay = require('../../utils/practiceDay.js');
const practiceSitting = require('../../utils/practiceSitting.js');
const dateUtil = require('../../utils/dateUtil.js');

const TYPES = [
  { type: 'all', name: '全部功课', unit: '' },
  ...practicePreferences.PRACTICES
];
const TYPE_MAP = TYPES.reduce((map, item) => { map[item.type] = item; return map; }, {});
const BEIJING_OFFSET = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const FORM_DATE_WINDOW_DAYS = 14;
const CUSTOM_READ_BATCH_SIZE = 4;
const HISTORY_PAGE_SIZE = 40;
const RECORD_PREVIEW_LENGTH = 30;
const SHARE_TITLE = '功课记录 · 觉察日常，记录成长';
const SHARE_IMAGE = '/images/practice-share.png';
const TIMELINE_SHARE_IMAGE = '/images/practice-share-timeline.png';

function nowParts(timestamp = Date.now()) {
  const value = new Date(timestamp + BEIJING_OFFSET).toISOString();
  return { date: value.slice(0, 10), time: value.slice(11, 16), occurredAt: value.slice(0, 19).replace('T', ' ') };
}
function formDateBounds(editing = false, timestamp = Date.now()) {
  return { today: nowParts(timestamp).date,
    formMinDate: editing ? '' : nowParts(timestamp - (FORM_DATE_WINDOW_DAYS - 1) * DAY_MS).date };
}
function monthEnd(month) {
  const [year, monthNumber] = month.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const end = `${month}-${String(lastDay).padStart(2, '0')}`;
  const today = practiceDay.getPracticeDate();
  return end < today ? end : today;
}
function monthLabel(month) {
  const [year, monthNumber] = month.split('-');
  return `${year}年${Number(monthNumber)}月`;
}
function unpack(value) { return value && value.success !== undefined ? value.data || {} : value || {}; }
function ownerKey() { return JSON.stringify(practiceAuth.getOwner() || null); }
function visiblePracticeKey() { return JSON.stringify(practicePreferences.getVisiblePractices().map(item => item.type)); }
function homeContextKey(today) {
  try { return JSON.stringify([practicePreferences.currentAccountKey(), ownerKey(), today]); }
  catch (_) { return null; }
}
function sanitizeErrorMessage(text, fallback) {
  if (typeof text !== 'string' || !text.trim()) return fallback;
  if (/ERR_NETWORK_CHANGED|(?:cronet_error_code|errcode):-?21\b/i.test(text)) {
    return '网络发生切换，连接已中断，请重试';
  }
  if (/ERR_INTERNET_DISCONNECTED|(?:cronet_error_code|errcode):-?106\b/i.test(text)) {
    return '当前无网络连接，请检查网络后重试';
  }
  if (/^request:fail\b|cronet_error_code|ERR_NETWORK_|ERR_INTERNET_|ERR_CONNECTION_|ERR_TIMED_OUT|cloud\.callFunction:fail/i.test(text)) {
    return '网络连接异常，请稍后重试';
  }
  return text;
}
function message(error, fallback) { return sanitizeErrorMessage(error && (error.userMessage || error.message), fallback); }
function readFailure(error, fallback) {
  const code = error && error.code;
  if (['AUTH_REQUIRED', 'ACCOUNT_CHANGED', 'BINDING_INVALID', 'IDENTITY_MISMATCH'].includes(code)) {
    return { title: '请先确认账号绑定', message: '请在「我」中登录并确认学号绑定，再回来查看功课。',
      requiresBinding: true, actionText: '前往「我」' };
  }
  if (['AUTH_UNAVAILABLE', 'API_UNAVAILABLE'].includes(code)) {
    return { title: '功课服务暂未就绪', message: '功课记录服务暂时不可用，请稍后重新加载。',
      requiresBinding: false, actionText: '重新加载' };
  }
  return { title: '暂时无法读取', message: message(error, fallback), requiresBinding: false, actionText: '重新加载' };
}
function quantity(record) {
  if (record.type === 'observation') return 1;
  return Number(record.type === 'instant' ? record.count : record.type === 'kindness' ? record.quantity || record.deedCount || 1 : record.durationMinutes) || 0;
}
function recordPreview(record) {
  const reflection = (record.reflection || '').trim();
  const text = (reflection || record.content || '').replace(/\s+/g, ' ').trim();
  const characters = Array.from(text);
  return characters.slice(0, RECORD_PREVIEW_LENGTH).join('') + (characters.length > RECORD_PREVIEW_LENGTH ? '…' : '');
}
function formatInstantScenePreview(summary) {
  if (!summary || !Array.isArray(summary.items) || !summary.items.length) return '';
  const head = summary.items.slice(0, 4).map(item => `${item.name} ${item.litCells}`).join('、');
  const suffix = summary.items.length > 4 ? '…' : '';
  return `${summary.activeSceneCount || summary.items.length} 个场景：${head}${suffix}`;
}
function decorate(record) {
  const meta = TYPE_MAP[record.type] || TYPE_MAP.sitting;
  const source = record.source;
  const isInstantScene = record.type === 'instant' && source === 'instant_scene';
  const mirrored = !!(record.sourceRecordId || source === 'meditation' || source && (source.system === 'meditation' || source.sourceSystem === 'meditation'));
  // 镜像的 API 权限只允许读取；这里通过来源 ID 管理原静坐，再由原流程同步。
  const canManageSitting = record.type === 'sitting' && !!practiceSitting.sourceId(record);
  const occurredAt = typeof record.occurredAt === 'string' ? record.occurredAt.replace('T', ' ') : '';
  const displayDate = practiceDay.getRecordDisplayDate(record);
  const clockTimeLabel = isInstantScene ? '全天场景' : (occurredAt ? occurredAt.slice(11, 16) : '未记录时间');
  const isNextDay = !isInstantScene && occurredAt.slice(0, 10) > displayDate && clockTimeLabel < '02:00';
  return { ...record, displayDate, isInstantScene,
    key: `${record.type}:${record.id}`, typeName: meta.name, unit: meta.unit,
    quantity: quantity(record), clockTimeLabel,
    timeLabel: isInstantScene ? '全天场景' : (isNextDay ? `次日${Number(clockTimeLabel.slice(0, 2))}${clockTimeLabel.slice(2)}` : clockTimeLabel),
    occurredAt, mirrored,
    canEdit: !isInstantScene && (canManageSitting || record.type !== 'sitting' && record.canEdit !== false),
    canDelete: !isInstantScene && (canManageSitting || record.type !== 'sitting' && record.canDelete !== false),
    preview: isInstantScene ? formatInstantScenePreview(record.sceneSummary) : recordPreview(record) };
}
function buildInstantRanking(byScene, sortBy) {
  const list = Array.isArray(byScene) ? byScene : [];
  const active = list.filter(item => Number(item.totalCount) > 0).map(item => ({
    ...item,
    iconSrc: instantSceneCatalog.iconPath(item.iconKey)
  }));
  active.sort((a, b) => sortBy === 'days'
    ? (b.activeDays - a.activeDays || b.totalCount - a.totalCount)
    : (b.totalCount - a.totalCount || b.activeDays - a.activeDays));
  const max = Math.max(0, ...active.map(item => sortBy === 'days' ? item.activeDays : item.totalCount));
  const ranked = active.map(item => {
    const metric = sortBy === 'days' ? item.activeDays : item.totalCount;
    return { ...item, percent: metric > 0 && max > 0 ? Math.max(4, Math.round(metric / max * 100)) : 0 };
  });
  const zeroScenes = list
    .filter(item => Number(item.totalCount) === 0 && !item.isHidden && !item.isDeleted)
    .map(item => ({ ...item, iconSrc: instantSceneCatalog.iconPath(item.iconKey) }));
  return { ranked, zeroScenes };
}
function groupsFor(records) {
  const byDate = new Map();
  records.forEach(record => {
    if (!byDate.has(record.displayDate)) byDate.set(record.displayDate, { date: record.displayDate, records: [] });
    byDate.get(record.displayDate).records.push(record);
  });
  return [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date));
}
function historyTime(row) {
  // Match the system cursor's sort key for older records with no clock time.
  return row.occurredAt || row.recordDate + ' 00:00:00';
}
function decorateCustomRecord(record, practice) {
  const journal = practice.mode === 'journal';
  // A new row uses its request UUID until the server assigns an entry ID.
  const saved = Number.isSafeInteger(record.id) && record.id > 0;
  return {
    ...decorate({ id: record.id, type: practice.type, occurredAt: record.occurredAt,
      recordDate: record.occurredAt.slice(0, 10), displayDate: record.displayDate,
      content: journal ? record.body : '', reflection: journal ? '' : record.body,
      canEdit: saved && record.canEdit !== false, canDelete: saved && record.canDelete !== false }),
    practiceId: practice.practiceId, typeName: practice.name, unit: practice.unit,
    quantity: journal ? 1 : record.amount, contentLabel: '正文', showReflection: !journal
  };
}
function deleteCustomEntry(owner, { practiceId, id: entryId }) {
  const queued = customPracticeApi.pending(owner);
  if (!queued) return customPracticeApi.save(owner, { action: 'deleteEntry', practiceId, entryId });
  // Only retry a timeout for this exact entry, never a different pending write.
  if (queued.action === 'deleteEntry' && queued.practiceId === practiceId && queued.entryId === entryId) {
    return customPracticeApi.retry(owner);
  }
  throw new Error('请先到「我的功课」重试待确认的操作');
}
function metricCards(stats) {
  const byType = stats && (stats.totals || stats.byType || stats.types || stats.totalsByType) || {};
  return TYPES.slice(1).map(meta => {
    const item = Array.isArray(byType) ? byType.find(row => row.type === meta.type) || {} : byType[meta.type] || {};
    const value = typeof item === 'number' ? item : item.totalValue ?? item.quantity ?? item.total ?? (meta.type === 'instant' ? item.count : meta.type === 'kindness' ? item.deedCount ?? item.totalCount : item.durationMinutes ?? item.totalDurationMinutes) ?? 0;
    return { ...meta,
      value: Number(value) || 0, records: Number(item.recordCount || item.records || 0) };
  });
}
function quantityLabel(value) {
  return value >= 10000 ? `${Math.round(value / 1000) / 10}万` : String(value);
}
function dailyMetric(day, type) {
  if (type === 'all') return { value: Number(day.recordCount) || 0, records: day.recordCount };
  if (type.startsWith('custom-')) return { value: day.customValue || 0, records: day.recordCount };
  return metricCards(day).find(card => card.type === type);
}
function makeCalendar(month, daily, type, selectedDate) {
  if (!/^\d{4}-\d{2}$/.test(month)) return [];
  const [year, monthNumber] = month.split('-').map(Number);
  const leading = (new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay() + 6) % 7;
  const length = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const rows = [];
  const byDate = {};
  (Array.isArray(daily) ? daily : []).forEach(item => { byDate[item.date || item.recordDate] = item; });
  const today = practiceDay.getPracticeDate();
  for (let i = 0; i < Math.ceil((leading + length) / 7) * 7; i++) {
    if (i % 7 === 0) rows.push([]);
    const day = i - leading + 1;
    if (day < 1 || day > length) { rows[rows.length - 1].push({ key: `blank-${i}`, empty: true }); continue; }
    const date = `${month}-${String(day).padStart(2, '0')}`;
    const stats = byDate[date] || {};
    const { value, records: recordCount } = dailyMetric(stats, type);
    rows[rows.length - 1].push({ key: date, day, date, value, valueLabel: quantityLabel(value), active: value > 0 || Number(recordCount) > 0,
      selected: selectedDate === date, today: today === date, future: date > today });
  }
  const maxValue = rows.reduce((max, week) => week.reduce((value, day) =>
    day.future ? value : Math.max(value, day.value || 0), max), 0);
  rows.forEach(week => week.forEach(day => {
    if (!day.empty) day.level = !day.future && day.value > 0 ? Math.max(1, Math.ceil(day.value / maxValue * 5)) : 0;
  }));
  return rows;
}
function makeTrend(month, daily, type) {
  if (type === 'all' || !/^\d{4}-\d{2}$/.test(month)) return { trend: [], trendMax: 0, trendWidth: 0 };
  const [year, monthNumber] = month.split('-').map(Number);
  const length = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const byDate = {};
  (Array.isArray(daily) ? daily : []).forEach(item => { byDate[item.date || item.recordDate] = item; });
  const trend = Array.from({ length }, (_, index) => {
    const date = `${month}-${String(index + 1).padStart(2, '0')}`;
    const stats = byDate[date] || {};
    const value = Number(stats.quantity ?? stats.total ?? dailyMetric(stats, type).value) || 0;
    return { date, day: index + 1, value, label: quantityLabel(value) };
  });
  const trendMax = Math.max(0, ...trend.map(item => item.value));
  return { trend: trend.map(item => ({ ...item, height: item.value && trendMax ? Math.max(4, Math.round(item.value / trendMax * 130)) : 2 })),
    trendMax, trendWidth: length * 54 };
}
function makeYearMonths(year, daily, type) {
  const today = practiceDay.getPracticeDate();
  const months = Array.from({ length: 12 }, (_, index) => {
    const month = `${year}-${String(index + 1).padStart(2, '0')}`;
    const days = (Array.isArray(daily) ? daily : []).filter(item => (item.date || item.recordDate || '').startsWith(`${month}-`));
    const value = days.reduce((sum, day) => sum + dailyMetric(day, type).value, 0);
    return { month, label: `${index + 1}月`, value, valueLabel: quantityLabel(value), future: month > today.slice(0, 7) };
  });
  const max = Math.max(0, ...months.filter(item => !item.future).map(item => item.value));
  return months.map(item => ({ ...item, percent: item.value > 0 && max ? Math.max(2, Math.round(item.value / max * 100)) : 0 }));
}
function uniqueId() { return `practice_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`; }

module.exports = function createPracticePage(screen = 'home') { return {
  ...practiceEntry.pickerMethods,
  data: {
    screen, homeCards: [], recentRecords: [], recentGroups: [], recentStart: '', todayLabel: '', homeRecentDays: 3,
    homeLoading: false, homeLoaded: false, homeError: '', homeFailure: null,
    todayLoading: false, todayLoaded: false, todayError: '', todayFailure: null,
    homeCardsReady: false, customError: '', customBindingRequired: false, customRecentLoading: false, recordContext: null,
    typeOptions: [TYPES[0]], typeIndex: 0, type: 'all', showTypePicker: false, month: '', monthLabel: '', monthEnd: '', today: '', displayToday: '', selectedDate: '', view: 'detail',
    records: [], groups: [], nextCursor: '', loading: false, loadingMore: false, loaded: false, error: '', feedFailure: null,
    summary: null, summaryError: '', summaryFailure: null, summaryLoading: false, monthCards: [], allTimeCards: [], calendar: [], trend: [], trendMax: 0, trendWidth: 0,
    recordCount: 0, practiceDays: 0, selectedMonthTotal: 0, selectedMonthUnit: '条',
    overviewTotal: 0, overviewUnit: '', overviewLabel: '',
    allTimeRecordCount: 0, allTimePracticeDays: 0,
    statsPeriod: 'month', year: '', periodLabel: '', periodCards: [], periodRecordCount: 0, periodPracticeDays: 0, yearMonths: [],
    cumulativePracticeCount: 0, calendarDayCount: false, customFeedError: '', customSummaryError: '',
    instantMode: false, instantSceneFilter: '', instantSceneFilterIndex: 0,
    instantSceneFilterOptions: [{ sceneKey: '', name: '全部场景' }],
    instantDayCards: [], instantLegacyRecords: [], instantDaysTotal: 0, instantDaysPage: 1, instantDaysHasMore: false,
    instantStats: null, instantRankSort: 'count', instantRanking: [], instantZeroScenes: [], showInstantZero: false,
    dayStatsDate: '', dayStatsLoading: false, dayStatsCards: [], dayStatsRecordCount: 0,
    dayStatsPracticeCount: 0, dayStatsError: '', dayStatsFailure: null, dayCustomError: '',
    pending: [], pendingCount: 0, retrying: false, showPending: false, pendingActionId: '',
    showForm: false, formType: 'walking', formTypeName: '走路觉察', formDate: '', formMinDate: '', formTime: '',
    formValue: '', formContent: '', formReflection: '', formUnit: '分钟', formRecordId: '',
    formEditing: false, formBusy: false, formPending: false, formError: '', formMaxReflection: 5000,
    detail: null, deleting: false, enabled: true
  },

  onLoad(options = {}) {
    this.options = options;
    const displayToday = practiceDay.getPracticeDate();
    const month = displayToday.slice(0, 7);
    this.setData({ month, year: month.slice(0, 4), monthLabel: monthLabel(month), monthEnd: displayToday, displayToday, ...formDateBounds(),
      todayLabel: `${Number(displayToday.slice(5, 7))}月${Number(displayToday.slice(8, 10))}日`,
      view: screen === 'history' && options.view === 'stats' ? 'stats' : 'detail',
      enabled: practiceConfig.practicesEnabled === true });
    this.refreshTypeOptions();
    if (typeof wx.showShareMenu === 'function') {
      wx.showShareMenu({ menus: ['shareAppMessage', 'shareTimeline'] });
    }
  },
  onShow() {
    this._visible = true;
    const currentOwner = ownerKey();
    if (this._owner && this._owner !== currentOwner) {
      this._generation = (this._generation || 0) + 1;
      this._todayCards = null;
      this.setData({ showForm: false, recordContext: null, detail: null, records: [], groups: [], summary: null,
        recentRecords: [], recentGroups: [], homeCards: [],
        error: '', summaryError: '', feedFailure: null, summaryFailure: null });
    }
    this._owner = currentOwner;
    this.syncDisplayDate();
    if (screen === 'history') this.refreshTypeOptions();
    this.setData({ ...formDateBounds(this.data.formEditing), monthEnd: monthEnd(this.data.month) });
    if (this._stopPracticeDayWatch) this._stopPracticeDayWatch();
    this._stopPracticeDayWatch = practiceDay.watchPracticeDate(() => {
      if (!this._visible) return;
      this.syncDisplayDate();
      this.refresh();
    });
    if (this._unsubscribe) this._unsubscribe();
    if (typeof practiceQueue.subscribe === 'function') this._unsubscribe = practiceQueue.subscribe(event => {
      if (!this._visible) return;
      this.refreshPending();
      if (event && event.type === 'flush' && event.sent > 0 &&
          practiceApi.sameOwner(event.owner, practiceAuth.getOwner()) && !this._savingSystem) {
        if (screen === 'home') this.refreshHome({ force: false, forceSystem: true });
        else this.refresh();
      }
    });
    this.refreshPending();
    if (screen === 'home') {
      if (this.data.enabled) this.refreshHome({ force: false });
      this.openRequestedPractice();
    } else {
      this.refresh();
    }
  },
  onHide() {
    if (this.data.showEntryPicker) this.closeEntryPicker();
    this._visible = false;
    if (this._stopPracticeDayWatch) this._stopPracticeDayWatch();
    this._stopPracticeDayWatch = null;
    this._generation = (this._generation || 0) + 1;
    this._recordActionsRequest = null;
    this._sittingEditorRequest = null;
    this._sittingActionVersion = (this._sittingActionVersion || 0) + 1;
    this._deleteConfirmationRequest = null;
    this.closeDayStats();
    // A shared entry may temporarily open a hidden tab; cached visits use the saved preference again.
    if (this.options && this.options.from === 'share') delete this.options.from;
    this.closeTypePicker();
    if (this._unsubscribe) this._unsubscribe();
    this._unsubscribe = null;
  },
  onUnload() { this.onHide(); this._generation = (this._generation || 0) + 1; },
  async onPullDownRefresh() {
    try {
      const reminder = this.selectComponent && this.selectComponent('#binding-reminder');
      if (reminder) await reminder.retryBinding();
      await this.refresh();
    } finally { wx.stopPullDownRefresh(); }
  },
  onReachBottom() {
    if (screen !== 'history' || this.data.view !== 'detail') return;
    if (this.data.instantMode) return this.loadMoreInstantDays();
    this.loadMore();
  },
  onShareAppMessage() {
    return { title: SHARE_TITLE, path: '/pages/practices/practices?from=share', imageUrl: SHARE_IMAGE };
  },
  onShareTimeline() {
    return { title: SHARE_TITLE, query: 'from=share', imageUrl: TIMELINE_SHARE_IMAGE };
  },

  isInstantSceneMode() {
    return screen === 'history' && this.data.type === 'instant' && instantSceneApi.enabled();
  },
  async refresh({ reuseHistory = false } = {}) {
    this.closeDayStats();
    if (!this.data.enabled || this._visible === false) return;
    this.syncDisplayDate();
    if (screen === 'home') return this.refreshHome();
    const previous = this._history;
    const sameView = previous?.current();
    if (previous && !sameView) this.refreshTypeOptions();
    const generation = this._generation = (this._generation || 0) + 1;
    const account = ownerKey();
    const owner = practiceAuth.getOwner();
    const instantMode = this.isInstantSceneMode();
    // Only a new page or a local filter change may reuse a recent read.
    // Pull-to-refresh, writes, returning to the page and retries fetch anew.
    const fresh = !!previous && !(reuseHistory && sameView);
    const snapshot = owner && !fresh && customPracticeApi.getHistorySnapshot(owner);
    const cache = snapshot && (previous?.cache?.snapshot === snapshot ? previous.cache : customHistory.createCache(snapshot));
    const deferYear = this.data.view === 'detail' && this.data.statsPeriod === 'year' && (reuseHistory || previous?.deferYear);
    this._history = { owner, cache, definitions: snapshot?.definitions, deferYear, fresh,
      current: () => generation === this._generation && account === ownerKey() };
    const loadDetails = this.data.view === 'detail' || this.data.statsPeriod === 'month';
    this.setData({ instantMode, loading: loadDetails, loadingMore: false, error: '', summaryError: '', feedFailure: null, summaryFailure: null,
      ...(deferYear ? { summary: null, summaryLoading: false } : {}),
      customFeedError: '', customSummaryError: '', ...(this.data.detail?.practiceId ? { detail: null } : {}),
      records: [], groups: [], nextCursor: '', loaded: false,
      ...(!instantMode ? { instantSceneFilter: '', instantSceneFilterIndex: 0, instantDayCards: [], instantLegacyRecords: [], instantStats: null, instantRanking: [], instantZeroScenes: [] } : {}) });
    this.refreshPending();
    if (instantMode) {
      await Promise.all([loadDetails && this.loadInstantDays(generation, 1), !deferYear && this.loadInstantStats(generation)]);
      return;
    }
    await Promise.all([loadDetails && this.loadFeed(generation), !deferYear && this.loadSummary(generation)]);
  },
  async loadInstantFilterOptions(owner, current) {
    try {
      const data = await instantSceneApi.listScenes(owner, { includeDeleted: true });
      if (!current()) return;
      const list = Array.isArray(data && data.scenes) ? data.scenes : [];
      const options = [{ sceneKey: '', name: '全部场景' }].concat(list.map(item => ({
        sceneKey: item.sceneKey,
        name: item.name + (item.isDeleted ? '（已删除）' : item.isHidden ? '（已隐藏）' : '')
      })));
      const idx = Math.max(0, options.findIndex(item => item.sceneKey === this.data.instantSceneFilter));
      this.setData({ instantSceneFilterOptions: options, instantSceneFilterIndex: idx });
    } catch (_) {}
  },
  async loadInstantDays(generation, page = 1) {
    const history = this._history;
    if (!history || !history.current()) return;
    const owner = history.owner;
    if (!owner) {
      this.handleHistoryBindingFailure({ code: 'AUTH_REQUIRED' });
      return;
    }
    const { month, selectedDate, instantSceneFilter } = this.data;
    if (page === 1) this.loadInstantFilterOptions(owner, history.current);
    try {
      const data = await instantSceneApi.listDays(owner, {
        month,
        ...(selectedDate ? { date: selectedDate } : {}),
        ...(instantSceneFilter ? { sceneKey: instantSceneFilter } : {}),
        page,
        pageSize: HISTORY_PAGE_SIZE
      });
      if (!history.current()) return;
      const incoming = (data.days || []).map(day => ({
        ...day,
        items: (day.items || []).map(item => ({ ...item, iconSrc: instantSceneCatalog.iconPath(item.iconKey) }))
      }));
      const mergedDays = page === 1 ? incoming : this.data.instantDayCards.concat(incoming);
      const legacy = (data.legacyRecords || []).map(row => decorate({ ...row, type: 'instant', source: 'manual' }));
      if (page === 1) {
        history.byKey = new Map();
        for (const row of legacy) history.byKey.set(row.key, row);
      }
      const total = Number(data.total || 0);
      this.setData({
        instantDayCards: mergedDays,
        ...(page === 1 ? { instantLegacyRecords: legacy } : {}),
        instantDaysTotal: total,
        instantDaysPage: page,
        instantDaysHasMore: mergedDays.length < total,
        loaded: true,
        error: '',
        feedFailure: null
      });
    } catch (error) {
      if (history.current() && !this.handleHistoryBindingFailure(error)) {
        this.setData({
          ...(page === 1 ? { instantDayCards: [], instantLegacyRecords: [], instantDaysTotal: 0, instantDaysHasMore: false } : {}),
          error: message(error, '场景明细读取失败，请重试'),
          feedFailure: readFailure(error, '场景明细暂时无法读取，请稍后重试。'),
          loaded: true
        });
      }
    } finally {
      if (history.current()) this.setData({ loading: false, loadingMore: false });
    }
  },
  loadMoreInstantDays() {
    if (!this.data.instantMode || !this.data.instantDaysHasMore || this.data.loading || this.data.loadingMore || this.data.error) return;
    if (!this._history?.current()) return this.refresh();
    this.setData({ loadingMore: true });
    return this.loadInstantDays(this._generation, this.data.instantDaysPage + 1);
  },
  async loadInstantStats(generation) {
    const history = this._history;
    if (!history || !history.current()) return;
    const owner = history.owner;
    if (!owner) {
      this.handleHistoryBindingFailure({ code: 'AUTH_REQUIRED' });
      return;
    }
    const { statsPeriod, month, year, instantSceneFilter, instantRankSort } = this.data;
    this.loadInstantFilterOptions(owner, history.current);
    this.setData({ summaryLoading: true });
    try {
      const data = await instantSceneApi.getStats(owner, {
        period: statsPeriod,
        ...(statsPeriod === 'month' ? { month } : {}),
        ...(statsPeriod === 'year' ? { year } : {}),
        ...(instantSceneFilter ? { sceneKey: instantSceneFilter } : {})
      });
      if (!history.current()) return;
      const dailyShape = (data.daily || []).map(day => ({
        date: day.date,
        recordCount: day.recordCount,
        totals: [{ type: 'instant', recordCount: day.recordCount, totalValue: day.value, unit: '次' }]
      }));
      const { ranked, zeroScenes } = buildInstantRanking(data.byScene, instantRankSort);
      this._instantByScene = data.byScene || [];
      this.setData({
        summary: true,
        instantStats: {
          totalCount: Number(data.totalCount || 0),
          sceneTotalCount: Number(data.sceneTotalCount || 0),
          legacyTotalCount: Number(data.legacyTotalCount || 0),
          practiceDays: Number(data.practiceDays || 0),
          activeSceneCount: Number(data.activeSceneCount || 0)
        },
        instantRanking: ranked,
        instantZeroScenes: zeroScenes,
        periodLabel: statsPeriod === 'allTime' ? '全部已上传记录' : statsPeriod === 'year' ? `${year}年` : monthLabel(month),
        overviewUnit: '次',
        selectedMonthUnit: '次',
        yearMonths: statsPeriod === 'year' ? makeYearMonths(year, dailyShape, 'instant') : [],
        calendar: statsPeriod === 'month' ? makeCalendar(month, dailyShape, 'instant', this.data.selectedDate) : [],
        ...(statsPeriod === 'month' ? makeTrend(month, dailyShape, 'instant') : { trend: [], trendMax: 0, trendWidth: 0 }),
        summaryError: '',
        summaryFailure: null
      });
    } catch (error) {
      if (history.current() && !this.handleHistoryBindingFailure(error)) {
        this.setData({
          summaryError: message(error, '场景统计读取失败，请重试'),
          summaryFailure: readFailure(error, '场景统计暂时无法读取，请稍后重试。')
        });
      }
    } finally {
      if (history.current()) this.setData({ summaryLoading: false });
    }
  },
  onInstantSceneFilterChange(event) {
    const idx = Number(event.detail.value);
    const option = this.data.instantSceneFilterOptions[idx];
    if (!option || option.sceneKey === this.data.instantSceneFilter) return;
    this.setData({ instantSceneFilterIndex: idx, instantSceneFilter: option.sceneKey, selectedDate: '' });
    return this.refresh({ reuseHistory: true });
  },
  selectInstantRankScene(event) {
    const sceneKey = event.currentTarget.dataset.key;
    if (!sceneKey) return;
    const next = this.data.instantSceneFilter === sceneKey ? '' : sceneKey;
    const idx = Math.max(0, this.data.instantSceneFilterOptions.findIndex(item => item.sceneKey === next));
    this.setData({ instantSceneFilter: next, instantSceneFilterIndex: idx, selectedDate: '' });
    return this.refresh({ reuseHistory: true });
  },
  changeInstantRankSort(event) {
    const sortBy = event.currentTarget.dataset.sort === 'days' ? 'days' : 'count';
    if (sortBy === this.data.instantRankSort) return;
    const { ranked, zeroScenes } = buildInstantRanking(this._instantByScene, sortBy);
    this.setData({ instantRankSort: sortBy, instantRanking: ranked, instantZeroScenes: zeroScenes });
  },
  toggleInstantZero() {
    this.setData({ showInstantZero: !this.data.showInstantZero });
  },
  openInstantSceneDay(event) {
    const date = event.currentTarget.dataset.date || this.data.displayToday;
    wx.navigateTo({ url: `/subpackages/instant/pages/instantAwareness/instantAwareness?date=${encodeURIComponent(date)}` });
  },
  editDetailScene() {
    const detail = this.data.detail;
    if (!detail || !detail.isInstantScene) return;
    const date = detail.recordDate;
    this.setData({ detail: null });
    wx.navigateTo({ url: `/subpackages/instant/pages/instantAwareness/instantAwareness?date=${encodeURIComponent(date)}` });
  },
  async readHistoryCustom(period, range) {
    const history = this._history;
    const { owner, current } = history;
    const { type, month, monthEnd } = this.data;
    if (!owner) return [];
    const systemOnly = type !== 'all' && TYPE_MAP[type];
    if (systemOnly && customPracticeApi.getCachedActivePractices(owner)) return [];
    if (!history.definitions) {
      history.definitions = customPracticeApi.list(owner, 'all', { refresh: history.fresh }).then(async definitions => {
        if (!current()) return [];
        history.cache = customHistory.createCache(customPracticeApi.getHistorySnapshot(owner));
        // A selected practice may have been hidden or archived since the last visit.
        if (this.refreshTypeOptions()) await this.refresh({ reuseHistory: true });
        return definitions;
      });
    }
    const definitions = await history.definitions;
    if (!current() || systemOnly) return [];
    if (period === 'allTime') return customHistory.seriesFor(owner, definitions, type);
    const cache = history.cache;
    if (period === 'year') return customHistory.readYear(owner, definitions, type, range.startDate, range.endDate, current, cache);
    // A single first page also supplies the full monthly calendar and trend.
    if (!history.month) {
      history.month = customHistory.readMonth(owner, definitions, type, month, monthEnd, this.data.selectedDate,
        current, cache, history.onPreview).then(({ series, nextPage, oldest }) => {
        history.customPage = nextPage;
        history.customOldest = oldest;
        return series;
      });
    }
    return history.month;
  },
  async historyCustomOrFallback(scope, period, range) {
    const history = this._history;
    try {
      return await this.readHistoryCustom(period, range);
    } catch (error) {
      if (!history.current()) return [];
      if (readFailure(error).requiresBinding) throw error;
      if (!TYPE_MAP[this.data.type]) throw error;
      this.setData({ [scope]: '自定义功课暂未载入，当前仅显示系统功课。' });
      return [];
    }
  },
  handleHistoryBindingFailure(error) {
    const failure = readFailure(error);
    if (!failure.requiresBinding) return false;
    // A later page or a parallel summary may revoke access to an earlier page.
    if (this._history?.owner) customPracticeApi.invalidateBinding(this._history.owner, error);
    this._generation = (this._generation || 0) + 1;
    this._history = null;
    this.closeTypePicker();
    this.refreshTypeOptions();
    const text = message(error, failure.message);
    this.setData({ records: [], groups: [], nextCursor: '', detail: null, recordContext: null,
      summary: null, periodCards: [], monthCards: [], allTimeCards: [], calendar: [], yearMonths: [], trend: [],
      loading: false, loadingMore: false, loaded: true, summaryLoading: false,
      error: text, feedFailure: failure, summaryError: text, summaryFailure: failure,
      dayStatsCards: [], dayStatsLoading: false,
      ...(this.data.dayStatsDate ? { dayStatsError: text, dayStatsFailure: failure } : {}) });
    return true;
  },
  systemMutationVersion() {
    return `${practiceQueue.getConfirmationVersion?.() || 0}:${practiceApi.getMutationVersion?.() || 0}:${instantSceneApi.getMutationVersion?.() || 0}`;
  },
  async refreshHome({ force = true, forceSystem = false, forceCustom = false, customIds = null } = {}) {
    if (!this.data.enabled || this._visible === false) return;
    this.syncDisplayDate();
    this.refreshTypeOptions(true);
    const { displayToday: today, recentStart } = this.data;
    this._homePreferenceKey = visiblePracticeKey();
    this.refreshPending();
    if (!this._homeContextKey) {
      this._generation = (this._generation || 0) + 1;
      const failure = readFailure(null, '当前账号信息无法读取，请稍后重试');
      this.setData({ homeLoading: false, todayLoading: false,
        homeError: failure.message, homeFailure: failure, todayError: failure.message, todayFailure: failure });
      return;
    }
    const account = ownerKey();
    const owner = practiceAuth.getOwner();
    const withSystem = this.data.typeOptions.length > 1;
    const version = practiceQueue.getConfirmationVersion?.() || 0;
    const sysVersion = this.systemMutationVersion();
    const systemDirty = forceSystem || (this._systemSyncedVersion !== null && sysVersion !== this._systemSyncedVersion);
    const needFeed = withSystem && !this._savingSystem && (force || systemDirty || !this._systemFeedSynced || !!this.data.homeError);
    const needSummary = withSystem && !this._savingSystem && (force || systemDirty || !this._systemSummarySynced || !!this.data.todayError);

    const defRev = owner && customPracticeApi.getDefinitionRevision ? customPracticeApi.getDefinitionRevision(owner) : 0;
    const needCustomList = !!owner && (force || forceCustom || !this._customSynced || !!this.data.customError ||
      this._customSyncedDefRev !== defRev || !Array.isArray(this._customEntries));
    const requestedCustomIds = Array.isArray(customIds) && customIds.length ? new Set(customIds) : null;
    const staleCustomIds = !owner ? [] : (this._customEntries || []).filter(item =>
      item.practiceId !== this._savingCustom?.practiceId && (
        (requestedCustomIds && requestedCustomIds.has(item.practiceId)) ||
        item.totalError ||
        item.recent === null ||
        !this._customSyncedEntries ||
        this._customSyncedEntries.get(item.practiceId) !== customPracticeApi.getEntriesRevision(owner, item.practiceId)
      )
    ).map(item => item.practiceId);
    const needCustom = !!owner && (needCustomList || staleCustomIds.length > 0);

    if (!needFeed && !needSummary && !needCustom) {
      this.updateHomeRecords(this._homeFeedRecords);
      return;
    }

    const generation = force ? (this._generation = (this._generation || 0) + 1) : (this._generation || (this._generation = 1));
    const systemGen = (needFeed || needSummary) ? (this._systemGen = (this._systemGen || 0) + 1) : this._systemGen;
    const customGen = needCustom ? (this._customGen = (this._customGen || 0) + 1) : this._customGen;
    const loadingPatch = {};
    if (needFeed) Object.assign(loadingPatch, { homeLoading: true, homeError: '', homeFailure: null });
    if (needSummary) Object.assign(loadingPatch, { todayLoading: true, todayError: '', todayFailure: null });
    else if (!withSystem) loadingPatch.todayLoading = false;
    if (Object.keys(loadingPatch).length) this.setData(loadingPatch);

    // A confirmed upload (including a sitting mirror while this tab was hidden)
    // changes both the feed and totals. Join these reads only after a write.
    const paired = needFeed && needSummary && version !== (this._feedVersion || 0);
    const custom = needCustom && this.loadHomeCustomPractices(generation, customGen, {
      refreshList: needCustomList,
      forceAllEntries: force || forceCustom,
      targetIds: needCustomList ? null : staleCustomIds
    });
    const summary = needSummary && this.loadTodaySummary(generation, systemGen, today, paired);
    const feed = needFeed && this.loadHomeFeed(generation, systemGen, recentStart, today);
    const [records, cards] = await Promise.all([feed, paired && summary]);
    if (!this.homeRequestCurrent(generation, account)) return;
    const systemCurrent = systemGen === this._systemGen;
    if (systemCurrent && !this._savingSystem) {
      if (records) {
        this._homeFeedRecords = records.decorated;
        this._homeFeedRaw = records.raw;
        this._systemFeedSynced = true;
      }
      if (cards) {
        this._todayCards = cards;
        this._systemSummarySynced = true;
      }
      if (records && cards) this._feedVersion = version;
      if ((records || cards) && (this.data.homeLoaded || this.data.recentRecords.length)) {
        this.updateHomeRecords(this._homeFeedRecords);
      }
    }
    if (paired && systemCurrent) this.setData({ todayLoading: false });
    // Without a snapshot, publish the first complete list in one pass.
    if (custom) await custom;
    if (!this.homeRequestCurrent(generation, account)) return;
    const settlePatch = {};
    if (needFeed && systemGen === this._systemGen) settlePatch.homeLoading = false;
    if (needCustom && customGen === this._customGen) settlePatch.customRecentLoading = false;
    if (needFeed && systemGen === this._systemGen || needCustom && customGen === this._customGen) {
      settlePatch.homeLoaded = withSystem ? !!records || this.data.homeLoaded : !this.data.customError;
    }
    this.updateHomeRecords(this._homeFeedRecords, settlePatch);
    const totals = summary ? await summary : null;
    if (!this.homeRequestCurrent(generation, account) || systemGen !== this._systemGen) return;
    if (totals && !this._savingSystem) this._systemSummarySynced = true;
    if ((needFeed || needSummary) && !this._savingSystem &&
        (!needFeed || !!records) && (!needSummary || !!totals) &&
        !this.data.homeError && !this.data.todayError &&
        sysVersion === this.systemMutationVersion()) {
      this._systemSyncedVersion = sysVersion;
      this._feedVersion = version;
    }
    const rawToCache = records ? records.raw : this._homeFeedRaw;
    const totalsToCache = totals || this._todayCards;
    if ((records || totals) && rawToCache && !this._savingSystem &&
        version === (practiceQueue.getConfirmationVersion?.() || 0)) {
      practiceApi.cacheHomeFeed(practiceAuth.getOwner(), today, rawToCache, totalsToCache || undefined);
    }
  },
  async loadHomeCustomPractices(generation, customGen, { refreshList = true, forceAllEntries = true, targetIds = null } = {}) {
    const owner = practiceAuth.getOwner();
    if (!owner) return;
    const account = ownerKey();
    const current = () => customGen === this._customGen && this.homeRequestCurrent(generation, account) && !this.data.homeFailure?.requiresBinding;
    const practiceDate = this.data.displayToday;
    const calendarDate = dateUtil.getCalendarDate();
    this.setData({ customError: '', customBindingRequired: false, customRecentLoading: true });
    try {
      let entries = this._customEntries || [];
      let emptyIds = new Set();
      let syncedDefRev = customPracticeApi.getDefinitionRevision ? customPracticeApi.getDefinitionRevision(owner) : 0;
      if (refreshList) {
        const practices = await customPracticeApi.list(owner, 'active', { refresh: true });
        if (!current()) return;
        syncedDefRev = customPracticeApi.getDefinitionRevision ? customPracticeApi.getDefinitionRevision(owner) : 0;
        emptyIds = new Set(practices.filter(item => item.recordCount === 0).map(item => item.id));
        entries = this.homeCustomEntries(owner, practices, emptyIds);
        this._customEntries = entries;
        if (!this._customSyncedEntries) this._customSyncedEntries = new Map();
        entries.filter(item => emptyIds.has(item.practiceId)).forEach(item => {
          this._customSyncedEntries.set(item.practiceId, item.revision);
        });
        customPracticeApi.cacheTodayValues(owner, practiceDate, entries.filter(item => emptyIds.has(item.practiceId)));
        if (this.data.recentRecords.length) this.updateHomeRecords(this._homeFeedRecords);
        else this.updateHomeCards();
      } else {
        if (!this._customSyncedEntries) this._customSyncedEntries = new Map();
      }
      const targetSet = Array.isArray(targetIds) ? new Set(targetIds) : null;
      const toLoad = entries.filter(item => {
        if (emptyIds.has(item.practiceId) || item.practiceId === this._savingCustom?.practiceId) return false;
        if (forceAllEntries) return true;
        if (targetSet) return targetSet.has(item.practiceId);
        return item.totalError || item.recent === null ||
          this._customSyncedEntries.get(item.practiceId) !== item.revision;
      });
      for (let start = 0; start < toLoad.length; start += CUSTOM_READ_BATCH_SIZE) {
        const batch = toLoad.slice(start, start + CUSTOM_READ_BATCH_SIZE);
        const rows = await Promise.all(batch.map(item =>
          customPracticeApi.recentEntries(owner, item.practiceId, this.data.recentStart, practiceDate, calendarDate).catch(error => {
            if (readFailure(error).requiresBinding) throw error;
            return null;
          })));
        if (!current()) return;
        // A confirmed write can overtake a read started before the editor closed.
        const overtaken = batch.filter(item => item.revision !== customPracticeApi.getEntriesRevision(owner, item.practiceId));
        if (overtaken.length) {
          overtaken.forEach(item => {
            item.revision = customPracticeApi.getEntriesRevision(owner, item.practiceId);
          });
          return this.refreshHome({ force: false, customIds: overtaken.map(item => item.practiceId) });
        }
        batch.forEach((item, index) => {
          // The read can already include a write whose reply is still in flight.
          if (item.practiceId === this._savingCustom?.practiceId) return;
          const records = rows[index];
          item.totalError = records === null;
          if (records) {
            item.recent = records;
            item.value = records.reduce((value, row) => value + (row.displayDate === practiceDate ? row.amount ?? 1 : 0), 0);
            this._customSyncedEntries.set(item.practiceId, item.revision);
          }
        });
        customPracticeApi.cacheTodayValues(owner, practiceDate, batch.filter(item => item.practiceId !== this._savingCustom?.practiceId));
        if (this.data.homeLoaded || this.data.recentRecords.length) this.updateHomeRecords(this._homeFeedRecords);
        else this.updateHomeCards();
      }
      const customError = entries.some(item => item.totalError) ? '部分自定义功课的记录和今日累计未能刷新。' : '';
      if (!customError) {
        this._customSynced = true;
        if (refreshList) this._customSyncedDefRev = syncedDefRev;
      }
      this.setData({ customError });
    } catch (error) {
      if (!current()) return;
      const failure = readFailure(error, '暂时无法读取自定义功课');
      if (failure.requiresBinding) customPracticeApi.invalidateBinding(owner, error);
      this._customEntries = failure.requiresBinding ? [] : this.cachedHomeCustomEntries() || [];
      this.updateHomeRecords(this._homeFeedRecords);
      this.setData({ customError: failure.message, customBindingRequired: failure.requiresBinding });
    }
  },
  homeCustomEntries(owner, practices, emptyIds = new Set()) {
    const previous = new Map((this._customEntries || []).map(item => [item.practiceId, item]));
    let cached;
    return customPracticeApi.getVisibleEntries(owner, practices).map(item => {
      const revision = customPracticeApi.getEntriesRevision(owner, item.practiceId);
      const prior = previous.get(item.practiceId);
      if (emptyIds.has(item.practiceId)) return { ...item, revision, recent: [], value: 0 };
      const reuse = prior?.revision === revision && prior.mode === item.mode && prior.unit === item.unit;
      if (reuse) return { ...item, revision, recent: prior.recent, value: prior.value };
      if (!cached) cached = customPracticeApi.getCachedTodayValues(owner, this.data.displayToday, { includePreviousDays: true });
      const saved = cached[item.practiceId];
      const compatible = saved && saved.mode === item.mode && saved.unit === item.unit;
      // An empty array confirms that the practice has no recent entries.
      // A missing snapshot still needs its first read, even with a cached total.
      return { ...item, revision, recent: compatible ? saved.recent ?? null : null, value: compatible ? saved.value : null };
    });
  },
  cachedHomeCustomEntries() {
    const owner = this._homeContextKey && practiceAuth.getOwner();
    if (!owner) return [];
    try {
      const cached = customPracticeApi.getCachedActivePractices(owner);
      return cached && this.homeCustomEntries(owner, cached);
    } catch (_) {
      return null;
    }
  },
  syncDisplayDate() {
    const displayToday = practiceDay.getPracticeDate();
    const previousToday = this.data.displayToday;
    if (previousToday === displayToday) return;
    // 跟随当前月份跨月；主动查看的历史月份保持不变。
    const followMonth = this.data.month === previousToday.slice(0, 7);
    const month = followMonth ? displayToday.slice(0, 7) : this.data.month;
    const followYear = this.data.year === previousToday.slice(0, 4);
    this.setData({ displayToday, month, ...(followYear ? { year: displayToday.slice(0, 4) } : {}), monthLabel: monthLabel(month), monthEnd: monthEnd(month),
      ...(followMonth && month !== this.data.month ? { selectedDate: '' } : {}),
      ...formDateBounds(this.data.formEditing) });
  },
  syncHomeContext() {
    const timestamp = Date.now();
    const today = practiceDay.getPracticeDate(timestamp);
    const context = homeContextKey(today);
    if (context && context === this._homeContextKey) return false;
    // Reuse only this account/binding's current practice day. A refresh keeps
    // confirmed values visible until their replacements have arrived.
    this._homeContextKey = context;
    this._generation = (this._generation || 0) + 1;
    this._systemGen = (this._systemGen || 0) + 1;
    this._customGen = (this._customGen || 0) + 1;
    this._systemFeedSynced = false;
    this._systemSummarySynced = false;
    this._systemSyncedVersion = null;
    this._customSynced = false;
    this._customSyncedDefRev = null;
    this._customSyncedEntries = new Map();
    const homeRecentDays = 3;
    const recentStart = practiceDay.getPracticeDate(timestamp - (homeRecentDays - 1) * DAY_MS);
    const [, month, day] = today.split('-').map(Number);
    this._todayCards = null;
    this._addedToday = new Map();
    if (!context || this._formOwner !== ownerKey()) this._savingSystem = null;
    this._homeFeedRecords = [];
    this._homeFeedRaw = null;
    this._homeRecordsByKey = new Map();
    this._customEntries = null;
    if (!context || !customPracticeApi.sameOwner(this.data.recordContext?.owner, practiceAuth.getOwner())) {
      this._savingCustom = null;
    }
    this.setData({ displayToday: today, recentStart, homeRecentDays, todayLabel: `${month}月${day}日`,
      records: [], recentRecords: [], recentGroups: [],
      homeCards: [], homeCardsReady: false, customError: '', customBindingRequired: false, customRecentLoading: false,
      homeLoaded: false, homeError: '', homeFailure: null,
      todayLoaded: false, todayError: '', todayFailure: null });
    return true;
  },
  homeCardPatch() {
    const visible = new Set(practicePreferences.getVisiblePractices().map(item => item.type));
    this._homeCardOwner = ownerKey();
    try { this._homeCardAccount = practicePreferences.currentAccountKey(); }
    catch (_) { this._homeCardAccount = null; }
    const todayLoaded = this._todayCards !== null;
    const homeCardsReady = this._customEntries !== null;
    const saving = this._savingCustom || this._savingSystem;
    const homeCards = !homeCardsReady ? [] : (this._todayCards || metricCards(null)).filter(card => visible.has(card.type))
      .concat(this._customEntries.map(({ revision, recent, ...card }) => card))
      .map(card => {
        const loaded = card.practiceId ? card.value != null : todayLoaded;
        if (loaded) this._addedToday.delete(card.type);
        // If a card was tapped before its first total arrived, keep the known
        // increment visible as "+N" until the server supplies the whole day.
        const added = this._addedToday.get(card.type) || 0;
        const pending = saving?.type === card.type && saving.displayDate === this.data.displayToday;
        if (pending || added) {
          const value = (card.value ?? 0) + added + (pending ? saving.quantity : 0);
          return { ...card, value, loaded: true, saving: pending, partial: !loaded,
            valueLabel: (loaded ? '' : '+') + quantityLabel(value) };
        }
        return { ...card, loaded, valueLabel: loaded ? quantityLabel(card.value) : '—' };
      });
    if (JSON.stringify(homeCards) !== JSON.stringify(this.data.homeCards) || todayLoaded !== this.data.todayLoaded ||
        homeCardsReady !== this.data.homeCardsReady) {
      return { homeCards, homeCardsReady, todayLoaded };
    }
    return {};
  },
  updateHomeCards() {
    const patch = this.homeCardPatch();
    if (patch.homeCards) this.setData(patch);
  },
  // Derive both views from the same snapshot and publish them in one setData.
  updateHomeRecords(records, changes = {}) {
    const patch = { ...this.homeCardPatch(), ...changes };
    if (!this.data.homeFailure?.requiresBinding) Object.assign(patch, this.homeRecordsPatch(records));
    if (Object.keys(patch).length) this.setData(patch);
  },
  homeRecordsPatch(records) {
    const visible = new Set(practicePreferences.getVisiblePractices().map(item => item.type));
    const rows = records.filter(record => visible.has(record.type) &&
      record.displayDate >= this.data.recentStart && record.displayDate <= this.data.displayToday);
    const saving = this._savingCustom || this._savingSystem;
    if (saving && saving.displayDate >= this.data.recentStart && saving.displayDate <= this.data.displayToday &&
        (saving.practiceId ? this._customEntries?.some(item => item.type === saving.type) : visible.has(saving.type))) {
      rows.unshift(saving);
    }
    for (const practice of this._customEntries || []) {
      for (const row of practice.recent || []) rows.push(decorateCustomRecord(row, practice));
    }
    if (saving || rows.some(record => record.practiceId)) {
      rows.sort((a, b) => b.displayDate.localeCompare(a.displayDate) || b.occurredAt.localeCompare(a.occurredAt));
    }
    // Only a selected record needs its full text in the view. A list update is limited to 1 MB.
    this._homeRecordsByKey = new Map(rows.map(record => [record.key, record]));
    const recentRecords = rows.map(({ content, reflection, ...preview }) => preview);
    const today = this.data.displayToday;
    const dates = Array.from({ length: this.data.homeRecentDays }, (_, index) =>
      nowParts(Date.parse(`${today}T00:00:00+08:00`) - index * DAY_MS).date);
    const recentGroups = dates.map((date, index) => ({ date,
      label: ['今天', '昨天', '前天'][index],
      dateLabel: `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`,
      records: recentRecords.filter(record => record.displayDate === date)
    })).filter((group, index) => index === 0 || group.records.length);
    const detail = this.data.detail;
    const removed = detail?.practiceId && !this._homeRecordsByKey.has(detail.key);
    if (removed || !this.data.recentGroups.length || JSON.stringify(this.data.recentRecords) !== JSON.stringify(recentRecords)) {
      return { records: recentRecords, recentRecords, recentGroups, ...(removed ? { detail: null } : {}) };
    }
    return {};
  },
  homeRequestCurrent(generation, account) {
    if (generation !== this._generation || account !== ownerKey()) return false;
    if (!this._homeContextKey) return false;
    if (this._homeContextKey !== homeContextKey(practiceDay.getPracticeDate()) || this._homePreferenceKey !== visiblePracticeKey()) {
      this.refreshHome({ force: false });
      return false;
    }
    return true;
  },
  async loadHomeFeed(generation, systemGen, startDate, endDate) {
    const account = ownerKey();
    const current = () => systemGen === this._systemGen && this.homeRequestCurrent(generation, account);
    const records = [], seen = new Set(), cursors = new Set();
    let cursor = '';
    try {
      // Read the complete home window so hidden practices cannot fill the
      // first page and conceal visible records on a later page.
      do {
        if (!current()) return;
        const result = unpack(await practiceApi.feed({ startDate, endDate, type: 'all', dayStartHour: 2, limit: 100,
          ...(cursor ? { cursor } : {}) }));
        if (!current()) return;
        (result.records || []).forEach(record => {
          const key = record.type + ':' + record.id;
          if (!seen.has(key)) { seen.add(key); records.push(record); }
        });
        cursor = result.nextCursor || '';
        if (cursor && cursors.has(cursor)) throw new Error('记录尚未读取完整，请重新加载');
        cursors.add(cursor);
      } while (cursor);
      if (this._savingSystem) return;
      return { raw: records, decorated: records.map(decorate) };
    } catch (error) {
      if (current()) {
        const homeFailure = readFailure(error, '最近记录暂时无法读取，请稍后重试。');
        if (homeFailure.requiresBinding) {
          practiceApi.clearHomeFeed(practiceAuth.getOwner());
          customPracticeApi.invalidateBinding(practiceAuth.getOwner(), error);
          this._homeFeedRecords = [];
          this._homeFeedRaw = null;
          this._homeRecordsByKey.clear();
          this._addedToday.clear();
          this._customEntries = [];
          this._systemFeedSynced = false;
          this._systemSummarySynced = false;
          this._customSynced = false;
          this.updateHomeCards();
          this.setData({ homeLoaded: false, records: [], recentRecords: [], recentGroups: [], detail: null });
        }
        this.setData({ homeError: message(error, '最近记录暂时无法读取，请重试'), homeFailure });
      }
    }
  },
  async loadTodaySummary(generation, systemGen, today, paired) {
    const account = ownerKey();
    const current = () => systemGen === this._systemGen && this.homeRequestCurrent(generation, account);
    try {
      const summary = unpack(await practiceApi.summary({ startDate: today, endDate: today, type: 'all', dayStartHour: 2 }));
      if (!current() || this._savingSystem) return;
      const cards = metricCards(Array.isArray(summary.totals) ? summary : summary.totals || summary.month || {});
      if (paired) return cards;
      this._todayCards = cards;
      this.updateHomeCards();
      this.setData({ todayError: '', todayFailure: null });
      return cards;
    } catch (error) {
      if (current()) {
        const todayFailure = readFailure(error, '今日累计暂时无法读取，请稍后重试。');
        if (todayFailure.requiresBinding) {
          this._todayCards = null;
          this._systemSummarySynced = false;
          this.updateHomeCards();
        }
        this.setData({ todayError: message(error, '今日累计暂时无法读取，请重试'), todayFailure });
      }
    } finally {
      if (!paired && current()) this.setData({ todayLoading: false });
    }
  },
  onRecordSaving(event) {
    const context = this.data.recordContext;
    const { practiceId, requestId, payload } = event.detail;
    if (!context || context.practice.id !== practiceId || !customPracticeApi.sameOwner(context.owner, practiceAuth.getOwner())) return;
    // The picker may have fetched a newer list than the cards.
    if (!this._customEntries?.some(item => item.practiceId === practiceId)) {
      this._customEntries = this.cachedHomeCustomEntries() || [];
    }
    const practice = this._customEntries.find(item => item.practiceId === practiceId);
    if (!practice) return;
    const displayDate = practiceDay.getRecordDisplayDate(payload);
    this._savingCustom = { ...decorateCustomRecord({ ...payload, id: requestId, displayDate }, practice), saving: true };
    this.updateHomeRecords(this._homeFeedRecords);
    if (displayDate < this.data.recentStart) wx.showToast({ title: '正在保存补录…', icon: 'none' });
  },
  onRecordSaveFailed() {
    if (!this._savingCustom) return;
    this._savingCustom = null;
    this.updateHomeRecords(this._homeFeedRecords);
  },
  closeRecordForm() {
    this.setData({ recordContext: null });
  },
  onRecordInvalidBinding(event) {
    this._savingCustom = null;
    if (!this.data.recordContext) return;
    this.closeRecordForm();
    wx.showToast({ title: event.detail.message, icon: 'none' });
    return this.refresh();
  },
  onRecordSaved(event) {
    const context = this.data.recordContext;
    const entry = event?.detail?.entry;
    this._savingCustom = null;
    if (!context) return;
    let applied = false;
    if (entry && context.practice.id === entry.practiceId) {
      applied = this.applyCustomEntryChange(context.owner, entry.practiceId, entry.id, entry);
    }
    this.closeRecordForm();
    wx.showToast({ title: context.entry ? '已更新' : '已保存', icon: 'success' });
    if (screen === 'home') {
      if (applied && this._customSynced && !this.data.customError) return;
      return this.refreshHome({ force: false, ...(entry ? { customIds: [context.practice.id] } : { forceCustom: true }) });
    }
    return this.refresh();
  },
  applyCustomEntryChange(owner, practiceId, entryId, entry) {
    if (screen !== 'home' || !customPracticeApi.sameOwner(owner, practiceAuth.getOwner()) ||
        this._homeContextKey !== homeContextKey(practiceDay.getPracticeDate())) return false;
    // Advance the revision with the confirmed row so a refresh keeps the other entries visible.
    const item = this._customEntries?.find(practice => practice.practiceId === practiceId);
    let complete = false;
    if (item) {
      const hadCompleteSnapshot = item.value != null && Array.isArray(item.recent) && !item.totalError;
      Object.assign(item, customPracticeApi.mergeRecentEntry(item, this.data.displayToday, entryId, entry),
        { revision: customPracticeApi.getEntriesRevision(owner, practiceId) });
      if (item.value == null) {
        this._addedToday.set(item.type, item.recent.reduce((sum, row) =>
          row.displayDate === this.data.displayToday ? sum + (row.amount ?? 1) : sum, 0));
      } else if (hadCompleteSnapshot && Array.isArray(item.recent)) {
        if (!this._customSyncedEntries) this._customSyncedEntries = new Map();
        this._customSyncedEntries.set(practiceId, item.revision);
        customPracticeApi.cacheTodayValues(owner, this.data.displayToday, [item]);
        complete = true;
      }
    }
    this.updateHomeRecords(this._homeFeedRecords);
    return complete;
  },
  openPracticeCard(event) {
    if (this._savingCustom || this._savingSystem) return wx.showToast({ title: '上一条功课正在保存', icon: 'none' });
    if (!this.data.enabled || this.data.formBusy || this.data.recordContext) return;
    let account;
    try { account = practicePreferences.currentAccountKey(); } catch (_) {}
    if (!account || account !== this._homeCardAccount || ownerKey() !== this._homeCardOwner) {
      wx.showToast({ title: '账号已变化，请刷新后再记录', icon: 'none' });
      return;
    }
    const type = event.currentTarget.dataset.type;
    if (!this.data.homeCards.some(card => card.type === type)) return;
    const personal = this._customEntries.find(item => item.type === type);
    if (personal) {
      if (!practiceEntry.openCustomRecord(this, practiceAuth.getOwner(), personal)) {
        this._customEntries = this._customEntries.filter(item => item !== personal);
        this.updateHomeRecords(this._homeFeedRecords);
      }
      return;
    }
    if (!practicePreferences.getVisiblePractices().some(item => item.type === type)) {
      this.updateHomeCards();
      wx.showToast({ title: '功课入口已更新，请重新选择', icon: 'none' });
      return;
    }
    if (type === 'sitting') return this.openSittingForm();
    if (type === 'instant' && instantSceneApi.enabled()) {
      wx.navigateTo({ url: `/subpackages/instant/pages/instantAwareness/instantAwareness?date=${encodeURIComponent(this.data.displayToday)}` });
      return;
    }
    this.openForm(type);
  },
  openRecords(event) {
    const view = event.currentTarget.dataset.view === 'stats' ? 'stats' : 'detail';
    wx.navigateTo({ url: `/pages/practiceHistory/practiceHistory?view=${view}` });
  },
  async loadFeed(generation, cursor) {
    if (generation !== this._generation) return;
    const { type, month, selectedDate } = this.data;
    const history = this._history;
    try {
      if (cursor && history.loadCustom) {
        const page = await customHistory.readPage(history.owner, selectedDate || month, type, history.customPage);
        if (!history.current()) return;
        customHistory.addRecords(history.owner, history.custom, page.records);
        history.customPage = page.nextPage;
        history.customOldest = page.records[page.records.length - 1]?.occurredAt;
        this.showHistoryRecords(null, history.custom, '', true);
        return;
      }
      const system = TYPE_MAP[type] && !history.moreLocal && practiceApi.feed({ month, type, dayStartHour: 2,
        ...(selectedDate ? { date: selectedDate } : {}), ...(cursor ? { cursor: history.cursor } : {}) });
      if (cursor) {
        const response = await system;
        if (history.current()) this.showHistoryRecords(response);
        return;
      }
      // On older servers a preview may be ready before the full month.
      const first = new Promise(resolve => {
        history.onPreview = (series, boundary) => resolve({ series, boundary });
      });
      const complete = this.historyCustomOrFallback('customFeedError', 'month');
      const [response, result] = await Promise.all([system, Promise.race([first, complete])]);
      if (!history.current()) return;
      if (result.boundary) {
        this.showHistoryRecords(response, result.series, result.boundary);
        const series = await complete;
        if (history.current()) this.showHistoryRecords(response, series);
      } else this.showHistoryRecords(response, result);
    } catch (error) {
      if (history.current() && !this.handleHistoryBindingFailure(error)) this.setData({
        ...(!cursor ? { records: [], groups: [], nextCursor: '', detail: null } : {}),
        error: message(error, '暂时无法读取功课记录，请重试'), feedFailure: readFailure(error, '功课记录暂时无法读取，请稍后重试。'), loaded: true });
    } finally {
      history.onPreview = null;
      if (history.current() && (this.data.loading || this.data.loadingMore)) this.setData({ loading: false, loadingMore: false });
    }
  },
  showHistoryRecords(response, series, boundary = '', append = false) {
    const history = this._history;
    if (series) {
      if (!append) history.byKey = new Map();
      history.custom = series;
      for (const { option, rows } of series) {
        for (const entry of rows) {
          if (this.data.selectedDate && entry.displayDate !== this.data.selectedDate) continue;
          const key = option.type + ':' + entry.id;
          if (history.byKey.has(key)) continue;
          history.byKey.set(key, { key, id: entry.id, practiceId: option.practiceId, entry, option,
            displayDate: entry.displayDate, occurredAt: entry.occurredAt });
        }
      }
    }
    if (response) {
      const result = unpack(response);
      const page = (result.records || []).map(decorate);
      for (const record of page) history.byKey.set(record.key, record);
      history.cursor = result.nextCursor || '';
      const last = page[page.length - 1];
      history.oldest = last && historyTime(last);
    }
    // Merge only the prefix covered by both feeds. Read the feed that has
    // reached the newer timestamp next. At equal times custom rows come first.
    const merged = [...history.byKey.values()].filter(row =>
      (!boundary || historyTime(row) >= boundary) &&
      (row.practiceId ? !history.cursor || row.occurredAt >= history.oldest
        : !history.customPage || historyTime(row) > history.customOldest));
    const byId = history.custom[0]?.definition.historyVersion === 1;
    if (history.custom.length) merged.sort((a, b) =>
      b.displayDate.localeCompare(a.displayDate) || b.occurredAt.localeCompare(a.occurredAt) ||
      Number(!!b.practiceId) - Number(!!a.practiceId) || (byId && a.practiceId ? b.id - a.id : 0));
    const limit = (series && !append ? 0 : this.data.records.length) + HISTORY_PAGE_SIZE;
    history.moreLocal = merged.length > limit;
    history.loadCustom = !history.moreLocal && history.customPage && (!history.cursor || history.customOldest >= history.oldest);
    const nextCursor = boundary || history.moreLocal ? 'local' : history.loadCustom ? 'custom' : history.cursor || '';
    // Defer text previews for older pages until they are actually shown.
    const records = merged.slice(0, limit).map(row => {
      if (row.practiceId && row.option) {
        row = decorateCustomRecord(row.entry, row.option);
        history.byKey.set(row.key, row);
      }
      const { content, reflection, ...item } = row;
      return item;
    });
    if (boundary && !records.length) return;
    this.setData({ records, groups: groupsFor(records), nextCursor, error: '', feedFailure: null, loaded: true,
      ...(this.data.detail?.practiceId && !history.byKey.has(this.data.detail.key) ? { detail: null } : {}),
      loading: false, loadingMore: !!boundary });
  },
  async loadSummary(generation) {
    const account = ownerKey();
    const { statsPeriod, year, month: selectedMonth, type } = this.data;
    this.setData({ summaryLoading: true });
    try {
      const range = statsPeriod === 'year'
        ? { startDate: `${year}-01-01`, endDate: year === practiceDay.getPracticeDate().slice(0, 4) ? practiceDay.getPracticeDate() : `${year}-12-31` }
        : { month: selectedMonth };
      // 累计使用接口独立的 allTime，不为读取累计拉取全部历史逐日数据。
      const [response, series] = await Promise.all([
        TYPE_MAP[type] && practiceApi.summary({ ...range, type, dayStartHour: 2 }),
        this.historyCustomOrFallback('customSummaryError', statsPeriod, range)
      ]);
      if (generation !== this._generation || account !== ownerKey()) return;
      const summary = unpack(response);
      const month = Array.isArray(summary.totals) ? summary : summary.totals || summary.month || {};
      const allTime = summary.allTime || summary.cumulative || {};
      const customCards = customHistory.cardsFor(series);
      const cumulative = customHistory.cumulativeCards(series);
      const monthCards = (TYPE_MAP[type] ? metricCards(month) : []).concat(customCards);
      const allTimeCards = (TYPE_MAP[type] ? metricCards(allTime) : []).concat(cumulative).map((card, index) =>
        ({ ...card, monthValue: monthCards[index].value }));
      const selectedCard = monthCards.find(item => item.type === type);
      const recordCount = Number(month.recordCount || month.records || 0) + customCards.reduce((sum, card) => sum + card.records, 0);
      const { daily, practiceDays } = customHistory.mergeDaily(summary.daily, series, Number(month.practiceDays || month.days || 0), type);
      const overviewUnit = selectedCard && selectedCard.unit || '';
      const isCumulative = statsPeriod === 'allTime';
      const periodCards = (isCumulative ? allTimeCards : monthCards).filter(card => type === 'all' || card.type === type);
      const customCount = cumulative.reduce((sum, card) => sum + card.records, 0);
      const allTimeRecordCount = Number(allTime.recordCount || allTime.records || 0) + customCount;
      const allTimePracticeDays = Number(series[0] && !TYPE_MAP[type] ? series[0].definition.activeDays || 0 : allTime.practiceDays || allTime.days || 0);
      // Only per-practice calendar-day counts are available for custom history.
      // Adding these counts would double-count days shared by multiple practices.
      const cumulativePracticeCount = isCumulative && type === 'all' && customCount > 0
        ? periodCards.filter(card => card.records > 0).length : 0;
      this.setData({ summary: true, monthCards, allTimeCards,
        recordCount, practiceDays, cumulativePracticeCount, calendarDayCount: isCumulative && !TYPE_MAP[type],
        overviewTotal: selectedCard && selectedCard.value || 0,
        overviewUnit, overviewLabel: ({ 次: '累计次数', 件: '累计件数', 分钟: '累计时间', 条: '累计条数' })[overviewUnit] || '',
        selectedMonthTotal: type === 'all' ? recordCount : selectedCard && selectedCard.value || 0,
        selectedMonthUnit: type === 'all' ? '条' : overviewUnit,
        allTimeRecordCount, allTimePracticeDays,
        periodLabel: statsPeriod === 'allTime' ? '全部已上传记录' : statsPeriod === 'year' ? `${year}年` : monthLabel(selectedMonth),
        periodCards, periodRecordCount: isCumulative ? allTimeRecordCount : recordCount,
        periodPracticeDays: isCumulative ? allTimePracticeDays : practiceDays,
        yearMonths: statsPeriod === 'year' ? makeYearMonths(year, daily, type) : [],
        calendar: statsPeriod === 'month' ? makeCalendar(selectedMonth, daily, type, this.data.selectedDate) : [],
        ...(statsPeriod === 'month' ? makeTrend(selectedMonth, daily, type) : { trend: [], trendMax: 0, trendWidth: 0 }), summaryError: '', summaryFailure: null });
    } catch (error) {
      if (generation === this._generation && account === ownerKey() && !this.handleHistoryBindingFailure(error)) this.setData({
        summaryError: message(error, '统计暂时无法读取，请重试'), summaryFailure: readFailure(error, '功课统计暂时无法读取，请稍后重试。') });
    } finally {
      if (generation === this._generation && account === ownerKey()) this.setData({ summaryLoading: false });
    }
  },
  loadMore() {
    if (!this.data.nextCursor || this.data.loading || this.data.loadingMore || this.data.error) return;
    if (!this._history?.current()) return this.refresh();
    this.setData({ loadingMore: true });
    return this.loadFeed(this._generation, this.data.nextCursor);
  },
  refreshTypeOptions(restoreCustom = false) {
    const typeOptions = [TYPES[0], ...practicePreferences.getVisiblePractices()];
    if (screen === 'history' && this.data.enabled) {
      const owner = practiceAuth.getOwner();
      if (owner) {
        try {
          const active = customPracticeApi.getCachedActivePractices(owner);
          if (active) typeOptions.push(...customPracticeApi.getVisibleEntries(owner, active));
        } catch (_) {
          // A storage error must not restore hidden entries or block system history.
          if (this._typePickerAccount) wx.showToast({ title: '暂时无法读取自定义功课设置', icon: 'none' });
        }
      }
    }
    const selectedIndex = typeOptions.findIndex(item => item.type === this.data.type);
    const changed = selectedIndex < 0;
    this.setData({ typeOptions, typeIndex: changed ? 0 : selectedIndex,
      ...(changed ? { type: 'all', selectedDate: '' } : {}) });
    const homeContextChanged = screen === 'home' && this.syncHomeContext();
    if (screen === 'home') {
      if (homeContextChanged || restoreCustom) {
        const keepSystemCards = !homeContextChanged && this.data.homeCardsReady && typeOptions.length > 1;
        this._customEntries = this.cachedHomeCustomEntries() ?? (keepSystemCards ? [] : null);
      }
      if (homeContextChanged && this._homeContextKey) {
        const feed = practiceApi.getCachedHomeFeed(practiceAuth.getOwner(), this.data.displayToday);
        if (feed) {
          this._homeFeedRecords = feed.records.map(decorate);
          this._todayCards = feed.sameDay ? feed.cards || null : null;
          if (feed.sameDay && this._customEntries?.every(item => item.recent !== null)) this.setData({ homeLoaded: true });
        }
      }
      const hasCachedRecent = this._homeFeedRecords.some(record =>
        record.displayDate >= this.data.recentStart && record.displayDate <= this.data.displayToday) ||
        this._customEntries?.some(item => item.recent?.length);
      if (this.data.homeLoaded || this.data.recentRecords.length || hasCachedRecent) {
        this.updateHomeRecords(this._homeFeedRecords);
      } else this.updateHomeCards();
    }
    return changed || homeContextChanged;
  },
  openTypePicker() {
    if (!this.data.enabled || this.data.showTypePicker) return;
    try { this._typePickerAccount = practicePreferences.currentAccountKey(); }
    catch (_) { wx.showToast({ title: '暂时无法读取功课入口，请稍后重试', icon: 'none' }); return; }
    this._typePickerOwner = ownerKey();
    if (this.refreshTypeOptions()) this.refresh();
    this.setData({ showTypePicker: true });
  },
  closeTypePicker() {
    this._typePickerAccount = null;
    this._typePickerOwner = null;
    this.setData({ showTypePicker: false });
  },
  openPracticeSettings() {
    this.closeTypePicker();
    practiceEntry.openSettings();
  },
  onTypeChange(event) {
    if (!this.data.showTypePicker) return;
    let currentAccount;
    try { currentAccount = practicePreferences.currentAccountKey(); } catch (_) {}
    if (!currentAccount || this._typePickerAccount !== currentAccount || this._typePickerOwner !== ownerKey()) {
      this.closeTypePicker();
      wx.showToast({ title: '账号已变化，请重新选择功课', icon: 'none' });
      return;
    }
    const detail = event.detail || {};
    const index = Number(detail.value);
    const choice = typeof detail.type === 'string'
      ? this.data.typeOptions.find(item => item.type === detail.type)
      : detail.value !== undefined && detail.value !== '' && Number.isInteger(index) && this.data.typeOptions[index];
    if (!choice) return;
    const filterChanged = this.refreshTypeOptions();
    const typeIndex = this.data.typeOptions.findIndex(item => item.type === choice.type);
    if (typeIndex < 0) {
      if (filterChanged) this.refresh();
      wx.showToast({ title: '功课入口已更新，请重新选择', icon: 'none' });
      return;
    }
    this.closeTypePicker();
    if (this.data.type === choice.type && !filterChanged) return;
    this.setData({ typeIndex, type: choice.type, selectedDate: '' });
    return this.refresh({ reuseHistory: true });
  },
  onMonthChange(event) {
    const month = event.detail.value.slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month > practiceDay.getPracticeDate().slice(0, 7)) return;
    this.setData({ month, year: month.slice(0, 4), monthLabel: monthLabel(month), monthEnd: monthEnd(month), selectedDate: '' });
    return this.refresh({ reuseHistory: true });
  },
  changeStatsPeriod(event) {
    const statsPeriod = event.currentTarget.dataset.period;
    if (!['month', 'year', 'allTime'].includes(statsPeriod) || statsPeriod === this.data.statsPeriod) return;
    this.setData({ view: 'stats', statsPeriod });
    return this.refresh({ reuseHistory: true });
  },
  onYearChange(event) {
    const year = String(event.detail.value).slice(0, 4);
    if (!/^[1-9]\d{3}$/.test(year) || year > practiceDay.getPracticeDate().slice(0, 4) || year === this.data.year) return;
    this.setData({ year });
    return this.refresh({ reuseHistory: true });
  },
  selectYearMonth(event) {
    const month = event.currentTarget.dataset.month;
    if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !month.startsWith(`${this.data.year}-`) || month > practiceDay.getPracticeDate().slice(0, 7)) return;
    this.setData({ statsPeriod: 'month', month, monthLabel: monthLabel(month), monthEnd: monthEnd(month), selectedDate: '' });
    return this.refresh({ reuseHistory: true });
  },
  onDateChange(event) { this.selectDay(event.detail.value); },
  selectCalendarDay(event) { this.selectDay(event.currentTarget.dataset.date); },
  selectDay(date) {
    if (!date || !date.startsWith(`${this.data.month}-`) || date > practiceDay.getPracticeDate()) return;
    this.setData({ selectedDate: date, view: 'detail' });
    return this.refresh({ reuseHistory: true });
  },
  clearDate() { this.setData({ selectedDate: '' }); return this.refresh({ reuseHistory: true }); },
  changeView(event) {
    const view = event.currentTarget.dataset.view;
    this.setData({ view });
    const history = this._history;
    if (!history?.current()) return;
    // Do not queue older months behind a detail request when the user
    // leaves an annual report that is still loading.
    if (view === 'detail' && this.data.statsPeriod === 'year' && this.data.summaryLoading) {
      return this.refresh({ reuseHistory: true });
    }
    const needsSummary = view === 'stats' && history.deferYear;
    const needsFeed = view === 'detail' && !this.data.loaded && !this.data.loading;
    if ((needsSummary || needsFeed) && history.cache?.snapshot &&
        history.cache.snapshot !== customPracticeApi.getHistorySnapshot(history.owner)) {
      return this.refresh({ reuseHistory: true });
    }
    if (needsSummary) {
      history.deferYear = false;
      return this.data.instantMode ? this.loadInstantStats(this._generation) : this.loadSummary(this._generation);
    }
    if (needsFeed) {
      this.setData({ loading: true });
      return this.data.instantMode ? this.loadInstantDays(this._generation, 1) : this.loadFeed(this._generation);
    }
  },
  openDayStats(event) {
    const date = event.currentTarget.dataset.date;
    if (!this.data.enabled || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !date.startsWith(`${this.data.month}-`) || date > practiceDay.getPracticeDate()) return;
    const timestamp = Date.parse(`${date}T00:00:00Z`);
    if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) return;
    if (this.data.dayStatsDate === date && this.data.dayStatsLoading) return;
    this.setData({ dayStatsDate: date });
    return this.loadDayStats(date);
  },
  async readCustomDay(owner, date, current) {
    const snapshot = customPracticeApi.getHistorySnapshot(owner);
    const cache = snapshot && this._history?.cache?.snapshot === snapshot ? this._history.cache : null;
    const definitions = cache ? snapshot.definitions : await customPracticeApi.list(owner, 'active');
    if (!current()) return [];
    const hidden = new Set(customPracticeApi.getHiddenIds(owner));
    const visible = definitions.filter(item => !item.archivedAt && !hidden.has(item.id));
    return customHistory.readDay(owner, visible, date, current, cache);
  },
  async loadDayStats(date) {
    const account = ownerKey();
    const generation = this._generation;
    const request = this._dayStatsRequest = (this._dayStatsRequest || 0) + 1;
    const current = () => request === this._dayStatsRequest && generation === this._generation &&
      account === ownerKey() && date === this.data.dayStatsDate;
    this.setData({ dayStatsLoading: true, dayStatsCards: [], dayStatsRecordCount: 0,
      dayStatsPracticeCount: 0, dayStatsError: '', dayStatsFailure: null, dayCustomError: '' });
    try {
      // A day's complete totals must include all practices, independent of feed filters and pagination.
      const owner = practiceAuth.getOwner();
      const [response, series] = await Promise.all([
        practiceApi.summary({ month: date.slice(0, 7), type: 'all', date, dayStartHour: 2 }),
        owner ? this.readCustomDay(owner, date, current).catch(error => {
          if (readFailure(error).requiresBinding) throw error;
          if (current()) this.setData({ dayCustomError: '自定义功课暂未载入，当前仅显示系统功课。' });
          return [];
        }) : []
      ]);
      if (!current()) return;
      const summary = unpack(response);
      const totals = Array.isArray(summary.totals) ? summary : summary.totals || summary.month || {};
      const visibleTypes = new Set(practicePreferences.getVisiblePractices().map(item => item.type));
      const dayStatsCards = metricCards(totals).filter(card => visibleTypes.has(card.type));
      if (series.length) {
        const hidden = new Set(customPracticeApi.getHiddenIds(owner));
        dayStatsCards.push(...customHistory.cardsFor(series).filter(card => !hidden.has(card.practiceId)));
      }
      this.setData({ dayStatsCards, dayStatsRecordCount: dayStatsCards.reduce((sum, card) => sum + card.records, 0),
        dayStatsPracticeCount: dayStatsCards.filter(card => card.records > 0 || card.value > 0).length });
    } catch (error) {
      if (current() && !this.handleHistoryBindingFailure(error)) this.setData({ dayStatsError: message(error, '当天统计暂时无法读取，请稍后重试。'),
        dayStatsFailure: readFailure(error, '当天统计暂时无法读取，请稍后重试。') });
    } finally {
      if (current()) this.setData({ dayStatsLoading: false });
    }
  },
  closeDayStats() {
    this._dayStatsRequest = (this._dayStatsRequest || 0) + 1;
    this.setData({ dayStatsDate: '', dayStatsLoading: false, dayStatsCards: [], dayStatsRecordCount: 0,
      dayStatsPracticeCount: 0, dayStatsError: '', dayStatsFailure: null, dayCustomError: '' });
  },
  retryDayStats() {
    if (!this.data.dayStatsDate || this.data.dayStatsLoading || !this.data.enabled) return;
    if (this.data.dayStatsFailure && this.data.dayStatsFailure.requiresBinding) return this.openBinding();
    return this.loadDayStats(this.data.dayStatsDate);
  },
  openOriginalHistory() { wx.navigateTo({ url: '/pages/checkinHistory/checkinHistory' }); },
  openOriginalRecord() {
    const record = this.data.detail;
    let date = record && record.recordDate;
    if (record && record.occurredAt) {
      const timestamp = Date.parse(`${record.occurredAt.replace(' ', 'T')}+08:00`);
      if (Number.isFinite(timestamp)) date = nowParts(timestamp - 2 * 60 * 60 * 1000).date;
    }
    wx.navigateTo({ url: date ? `/pages/history/history?date=${encodeURIComponent(date)}` : '/pages/checkinHistory/checkinHistory' });
  },
  openBinding() { wx.switchTab({ url: '/pages/me/me' }); },
  onBindingChange(event) {
    const nextOwner = ownerKey();
    if (!this._visible || nextOwner === this._owner) return;
    // 从快捷入口打开的新草稿可能早于本账号的绑定信息到达。
    const keepDraft = this.data.showForm && !this.data.formEditing && !this.data.formBusy && !this._formTaskId &&
      this._draftAccount === wx.getStorageSync('userOpenId') && this._formOwner === 'null' &&
      this._owner === 'null' && nextOwner !== 'null';
    if (keepDraft) this._formOwner = nextOwner;
    this._owner = nextOwner;
    this.setData({ showForm: keepDraft, recordContext: null, detail: null });
    if (screen === 'history') {
      this.closeTypePicker();
      this.refreshTypeOptions();
      this.setData({ records: [], groups: [], summary: null, nextCursor: '' });
    }
    if (!event.detail.retry) return this.refresh();
  },
  handleReadFailure(event) {
    const scope = event.currentTarget.dataset.scope;
    const failure = scope === 'today' ? this.data.todayFailure : scope === 'home' ? this.data.homeFailure :
      scope === 'summary' ? this.data.summaryFailure : this.data.feedFailure;
    return failure && failure.requiresBinding ? this.openBinding() : this.refresh();
  },
  refreshPending() {
    try {
      const tasks = practiceQueue.getPending();
      const pending = tasks.filter(task => !(screen === 'home' && this.data.formBusy && this._formRequestId &&
        task.requestId === this._formRequestId && task.operation === 'create')).map(task => {
        const deletionQueued = task.operation === 'create' && tasks.some(item => item.operation === 'delete' &&
          (item.dependsOn === task.id || item.recordId === `local:${task.id}`));
        return { ...task, deletionQueued,
          typeName: (TYPE_MAP[task.type] || TYPE_MAP.sitting).name,
          dateLabel: task.payload && (task.payload.recordDate || task.payload.occurredAt && task.payload.occurredAt.slice(0, 10)) || '',
          stateText: deletionQueued ? '已登记删除，将先确认原记录再删除' : task.lastError && (task.lastError.message || task.lastError) || (task.status === 'waiting_source' ? '等待原静坐云端确认' : '待上传'),
          canCancel: task.operation === 'create' && !task.attempts && task.type !== 'sitting' && !deletionQueued,
          canDeletePending: task.kind !== 'mirror' && task.type !== 'sitting' && task.operation === 'create' && !!task.attempts && !deletionQueued };
      });
      this.setData({ pending, pendingCount: pending.length });
    } catch (error) { this.setData({ error: message(error, '待上传记录读取失败，请核对本机存储'),
      feedFailure: readFailure(error, '待上传记录读取失败，请核对本机存储') }); }
  },
  togglePending() { this.setData({ showPending: !this.data.showPending }); },
  async retryPending() {
    if (this.data.retrying) return;
    this.setData({ retrying: true });
    try {
      await require('../../utils/practiceMirror.js').resume();
      await practiceQueue.flush({ manual: true }); this.refreshPending(); await this.refresh();
    }
    catch (error) { wx.showToast({ title: message(error, '上传尚未完成，记录已保留在本机'), icon: 'none' }); }
    finally { this.setData({ retrying: false }); }
  },
  async cancelPending(event) {
    const id = event.currentTarget.dataset.id;
    wx.showModal({ title: '取消待上传记录', content: '取消后这条尚未发送的功课将从本机移除。', confirmText: '取消记录',
      success: result => {
        if (!result.confirm) return;
        try { practiceQueue.cancel(id); this.refreshPending(); }
        catch (error) { wx.showToast({ title: message(error, '记录已发送，请待上传确认后删除'), icon: 'none' }); }
      } });
  },
  deletePending(event) {
    const id = event.currentTarget.dataset.id;
    const task = this.data.pending.find(item => item.id === id);
    if (!task || !task.canDeletePending || this.data.pendingActionId) return;
    const owner = ownerKey();
    wx.showModal({ title: '删除待上传记录', content: '这条记录可能已上传。系统会先确认原记录，再删除同一条记录；网络未恢复时，删除任务会保留在本机。',
      confirmText: '登记删除', confirmColor: '#b45f4e', success: result => { if (result.confirm) this.requestPendingDeletion(id, owner); } });
  },
  async requestPendingDeletion(id, owner) {
    if (this.data.pendingActionId || owner !== ownerKey()) return;
    const task = practiceQueue.getPending().find(item => item.id === id);
    if (!task || task.kind === 'mirror' || task.type === 'sitting' || task.operation !== 'create') return;
    if (practiceQueue.getPending().some(item => item.operation === 'delete' && (item.dependsOn === id || item.recordId === `local:${id}`))) return;
    this.setData({ pendingActionId: id });
    try {
      await practiceQueue.enqueuePractice({ type: task.type, operation: 'delete', recordId: `local:${id}`, payload: {}, requestId: uniqueId() });
      this.refreshPending();
      await practiceQueue.flush({ manual: true });
      if (owner === ownerKey()) await this.refresh();
    } catch (error) { if (owner === ownerKey()) wx.showToast({ title: message(error, '删除登记尚未完成，请重试'), icon: 'none' }); }
    finally { this.setData({ pendingActionId: '' }); this.refreshPending(); }
  },
  openRequestedPractice() {
    const requested = practiceEntry.takeRecordEntry();
    if (!requested) return;
    if (!this.data.enabled) return wx.showToast({ title: '功课录入暂未启用', icon: 'none' });
    if (this._savingCustom || this._savingSystem || this.data.formBusy) {
      return wx.showToast({ title: '上一条功课正在保存', icon: 'none' });
    }
    if (this.data.showForm || this.data.recordContext) {
      return wx.showToast({ title: '请先完成当前记录', icon: 'none' });
    }
    if (typeof requested === 'string') {
      if (requested === 'instant' && instantSceneApi.enabled()) {
        wx.navigateTo({ url: `/subpackages/instant/pages/instantAwareness/instantAwareness?date=${encodeURIComponent(this.data.displayToday)}` });
        return;
      }
      if (TYPE_MAP[requested] && requested !== 'all' && requested !== 'sitting') this.openForm(requested);
      return;
    }
    const owner = practiceAuth.getOwner();
    if (!customPracticeApi.sameOwner(requested.owner, owner)) {
      return wx.showToast({ title: '账号或绑定已变化，请重新选择功课', icon: 'none' });
    }
    // refreshHome 已从选择器共用的缓存恢复当前可见功课，无需等待网络刷新。
    const choice = this._customEntries?.find(item => item.practiceId === requested.practiceId);
    if (!choice) return wx.showToast({ title: '功课入口已更新，请重新选择', icon: 'none' });
    practiceEntry.openCustomRecord(this, owner, choice);
  },
  choosePractice() {
    if (this._savingCustom || this._savingSystem) return wx.showToast({ title: '上一条功课正在保存', icon: 'none' });
    if (this.data.recordContext) return;
    practiceEntry.choosePractice(this, (choice, owner) => {
      if (choice.practiceId) return practiceEntry.openCustomRecord(this, owner, choice);
      if (choice.type === 'sitting') return this.openSittingForm();
      if (choice.type === 'instant' && instantSceneApi.enabled()) {
        wx.navigateTo({ url: `/subpackages/instant/pages/instantAwareness/instantAwareness?date=${encodeURIComponent(this.data.displayToday)}` });
        return;
      }
      this.openForm(choice.type);
    });
  },
  openSittingForm() {
    wx.setStorageSync('practiceSittingEntry', true);
    wx.switchTab({ url: '/pages/index/index' });
  },
  currentCustomRecord(record) {
    if (this.data.recordContext || this._visible === false) return;
    const owner = practiceAuth.getOwner();
    const series = this._history?.custom?.find(item => item.option.practiceId === record.practiceId);
    const practice = series ? series.option : this._customEntries?.find(item => item.practiceId === record.practiceId);
    const entry = (series ? series.rows : practice?.recent)?.find(row => row.id === record.id);
    const current = screen === 'history' ? this._history?.current() && this.findRecord(record.key)
      : this._homeContextKey === homeContextKey(practiceDay.getPracticeDate());
    if (!owner || !entry || !current ||
        (series || practice).revision !== customPracticeApi.getEntriesRevision(owner, record.practiceId)) {
      wx.showToast({ title: '记录已变化，请刷新后重试', icon: 'none' });
      return;
    }
    return { owner, practice, entry };
  },
  openForm(type, record) {
    if (this.data.formBusy || this.data.deleting) return;
    if (!this.data.enabled) { wx.showToast({ title: '功课录入暂未启用', icon: 'none' }); return; }
    if (record?.practiceId) {
      const context = this.currentCustomRecord(record);
      if (!context || !record.canEdit) return;
      return practiceEntry.openCustomRecord(this, context.owner, context.practice, context.entry);
    }
    if (!TYPE_MAP[type] || type === 'all') return;
    if (type === 'sitting') return this.openSittingEditor(record);
    const timestamp = Date.now();
    const now = nowParts(timestamp);
    this._formOwner = ownerKey();
    this._draftAccount = wx.getStorageSync('userOpenId');
    this._formRequestId = uniqueId();
    this._formTaskId = null;
    this._formOccurredAt = record ? record.occurredAt || null : now.occurredAt;
    this._formTimeEdited = false;
    this.setData({ showForm: true, detail: null, formType: type, formTypeName: TYPE_MAP[type].name,
      formUnit: TYPE_MAP[type].unit, formDate: record ? record.recordDate : now.date,
      formTime: record && record.occurredAt ? record.occurredAt.slice(11, 16) : record ? '' : now.time,
      formValue: record ? String(quantity(record)) : type === 'kindness' ? '1' : '', formContent: record && record.content || '',
      formReflection: record && record.reflection || '', formRecordId: record && record.id || '',
      formEditing: !!record, formPending: false, formError: '', formMaxReflection: type === 'kindness' ? 1000 : 5000,
      ...formDateBounds(!!record, timestamp) });
  },
  async openSittingEditor(record) {
    if (!record || !record.canEdit || !practiceSitting.sourceId(record) || this.data.formBusy || this.data.deleting) return;
    const owner = ownerKey();
    const request = this._sittingEditorRequest = {};
    const current = () => this._sittingEditorRequest === request && owner === ownerKey() && this._visible !== false;
    this.setData({ formBusy: true });
    if (wx.showLoading) wx.showLoading({ title: '读取静坐记录', mask: true });
    try {
      const source = await practiceSitting.resolve(record, current);
      if (!current()) return;
      const reflection = await require('../../utils/checkin.js').getEditableCheckinReflection(source.date, practiceSitting.identity(source));
      if (!current()) return;
      const timestamp = dateUtil.getRecordTimestamp(source.timestamp);
      const original = Number.isFinite(timestamp) ? nowParts(timestamp) : { date: source.dayDate, time: '', occurredAt: '' };
      this._formOwner = owner;
      this._formRequestId = uniqueId();
      this._formTaskId = null;
      this._formOccurredAt = original.occurredAt;
      this._formTimeEdited = false;
      this._formOriginalTimestamp = timestamp;
      this._formSittingRecord = source;
      this._sittingEditPayload = null;
      this.setData({ showForm: true, detail: null, formType: 'sitting', formTypeName: TYPE_MAP.sitting.name,
        formUnit: TYPE_MAP.sitting.unit, formDate: original.date, formTime: original.time,
        formValue: String(source.duration), formContent: '', formReflection: reflection, formRecordId: record.id,
        formEditing: true, formPending: false, formError: '', formMaxReflection: 5000, ...formDateBounds(true) });
    } catch (error) {
      if (current()) wx.showToast({ title: message(error, '原静坐记录读取失败，请重试'), icon: 'none', duration: 3500 });
    } finally {
      this.setData({ formBusy: false });
      if (wx.hideLoading) wx.hideLoading();
    }
  },
  closeForm() { if (!this.data.formBusy) this.setData({ showForm: false }); },
  noop() {},
  refreshFormDates() { this.setData(formDateBounds(this.data.formEditing)); },
  onFormDate(event) {
    if (this.data.formBusy || this.data.formPending) return;
    this._formTimeEdited = true;
    this.setData({ formDate: event.detail.value, formError: '', ...formDateBounds(this.data.formEditing) });
  },
  onFormTime(event) {
    if (this.data.formBusy || this.data.formPending) return;
    this._formTimeEdited = true;
    this.setData({ formTime: event.detail.value, formError: '' });
  },
  onFormValue(event) { if (!this.data.formBusy && !this.data.formPending) this.setData({ formValue: event.detail.value, formError: '' }); },
  onFormContent(event) { if (!this.data.formBusy && !this.data.formPending) this.setData({ formContent: event.detail.value, formError: '' }); },
  onFormReflection(event) { if (!this.data.formBusy && !this.data.formPending) this.setData({ formReflection: event.detail.value, formError: '' }); },
  formPayload() {
    const { formType: type, formDate: recordDate, formTime: time } = this.data;
    const now = Date.now();
    const bounds = formDateBounds(this.data.formEditing, now);
    this.setData(bounds);
    const timestamp = Date.parse(`${recordDate}T${time}:00+08:00`);
    // 历史仅日期记录必须由用户补充真实时间，不能替换成打开表单的时间。
    if (this.data.formEditing && !this._formOccurredAt && !this._formTimeEdited) {
      throw new Error('原记录仅有日期，请选择真实发生时间后保存');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(recordDate) || recordDate > bounds.today ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || !Number.isFinite(timestamp) || timestamp > now || nowParts(timestamp).date !== recordDate) {
      throw new Error('请选择有效且不晚于当前的北京时间');
    }
    if (!this.data.formEditing && recordDate < bounds.formMinDate) {
      throw new Error('只能记录最近14天（含今天）的功课，请重新选择发生日期');
    }
    const occurredAt = !this._formTimeEdited && this._formOccurredAt || `${recordDate} ${time}:00`;
    if (type === 'observation') {
      const content = this.data.formContent.trim();
      if (!content || content.length > 5000) throw new Error('请填写 1 至 5000 字的觉察内容');
      return { recordDate, occurredAt, content };
    }
    const reflection = this.data.formReflection.trim();
    if (reflection.length > this.data.formMaxReflection) throw new Error(`感悟不能超过 ${this.data.formMaxReflection} 字`);
    const payload = { recordDate, ...(occurredAt ? { occurredAt } : {}), reflection };
    const value = this.data.formValue.trim();
    const maximum = type === 'instant' ? 1000000 : type === 'kindness' ? 100000 : 1440;
    const unit = type === 'instant' ? '次' : type === 'kindness' ? '件' : '分钟';
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > maximum) {
      throw new Error(`请输入 1 至 ${maximum} ${unit}的整数，单条记录最多 ${maximum} ${unit}`);
    }
    if (type === 'kindness') {
      const content = this.data.formContent.trim();
      if (!content || content.length > 1000) throw new Error('请填写 1 至 1000 字的善事内容');
      payload.content = content;
      payload.quantity = Number(value);
    } else {
      payload[type === 'instant' ? 'count' : 'durationMinutes'] = Number(value);
    }
    return payload;
  },
  showFormFailure(error, fallback) {
    const formError = typeof error === 'string' ? error : message(error, fallback);
    if (this._savingSystem) {
      this._savingSystem = null;
      this.updateHomeRecords(this._homeFeedRecords, { showForm: true, formError });
    } else this.setData({ formError });
    wx.showToast({ title: '保存未完成，请查看提示', icon: 'none', duration: 3000 });
  },
  previewSystemRecord(task, payload) {
    if (screen !== 'home' || this.data.formEditing || !this._homeContextKey ||
        !this.data.homeCards.some(card => card.type === this.data.formType)) return false;
    const row = decorate({ ...payload, type: this.data.formType, id: 'local:' + task.id });
    if (row.displayDate < this.data.recentStart || row.displayDate > this.data.displayToday) return false;
    this._savingSystem = { ...row, saving: true, canEdit: false, canDelete: false };
    this.updateHomeRecords(this._homeFeedRecords, { showForm: false, formPending: true });
    return true;
  },
  confirmSystemRecord(result, payload) {
    const id = result?.createdIds?.[this._formTaskId];
    const saving = this._savingSystem;
    this._savingSystem = null;
    if (!saving || !id) return false;
    const rawRow = { ...payload, type: saving.type, id };
    const row = decorate(rawRow);
    if (this._homeFeedRecords.some(item => item.key === row.key)) return false;
    this._homeFeedRecords = [row, ...this._homeFeedRecords].sort((a, b) =>
      b.displayDate.localeCompare(a.displayDate) || b.occurredAt.localeCompare(a.occurredAt));
    if (Array.isArray(this._homeFeedRaw)) this._homeFeedRaw = [rawRow, ...this._homeFeedRaw];
    if (row.displayDate === this.data.displayToday) {
      const card = this._todayCards?.find(item => item.type === row.type);
      if (card) {
        card.value += row.quantity;
        card.records++;
      } else this._addedToday.set(row.type, (this._addedToday.get(row.type) || 0) + row.quantity);
    }
    // A single confirmed create can update a complete snapshot immediately.
    // If the queue also sent other writes, wait for the full refresh instead.
    if (result.sent === 1 && this.data.homeLoaded && this._todayCards) {
      practiceApi.cacheHomeFeed(practiceAuth.getOwner(), this.data.displayToday, this._homeFeedRecords, this._todayCards);
      return true;
    }
    return false;
  },
  async saveForm() {
    if (!this.data.showForm || this.data.formBusy) return;
    if (this._formOwner !== ownerKey()) {
      this.setData({ formError: '账号或学号绑定已变化，请关闭后重新录入' });
      return;
    }
    if (this.data.formType === 'sitting') return this.saveSittingForm();
    let payload;
    // 已入队内容已冻结；跨日重试继续上传原任务，不能重新按新建日期范围校验。
    try { if (!this._formTaskId) payload = this.formPayload(); }
    catch (error) { this.showFormFailure(error, '请核对填写内容'); return; }
    this.setData({ formBusy: true, formError: '' });
    const formRequestId = this._formRequestId;
    const formOwner = this._formOwner;
    const currentForm = () => this._formRequestId === formRequestId && ownerKey() === formOwner;
    try {
      if (!this._formTaskId) {
        const task = await practiceQueue.enqueuePractice({ type: this.data.formType,
          operation: this.data.formEditing ? 'update' : 'create', recordId: this.data.formRecordId || undefined,
          payload, requestId: this._formRequestId });
        if (!currentForm()) return;
        this._formTaskId = task.id;
        if (!this.previewSystemRecord(task, payload)) this.setData({ formPending: true });
      }
      const result = await practiceQueue.flush({ manual: true });
      if (!currentForm()) return;
      const task = practiceQueue.getPending().find(item => item.id === this._formTaskId);
      if (task) {
        const rejected = practiceQueue.releaseRejected && practiceQueue.releaseRejected(task.id);
        if (rejected) {
          this._formTaskId = null;
          this._formRequestId = uniqueId();
        }
        this.setData({ formPending: !rejected, ...(rejected ? { formBusy: false } : {}) });
        this.showFormFailure(task.lastError, '已保留在本机，尚未上传。重试会继续提交同一条记录。');
        return;
      }
      const closed = { showForm: false, formPending: false, formBusy: false };
      let confirmedInPlace = false;
      if (this._savingSystem) {
        confirmedInPlace = this.confirmSystemRecord(result, payload);
        this.updateHomeRecords(this._homeFeedRecords, closed);
      } else this.setData(closed);
      wx.showToast({ title: this.data.formEditing ? '已更新' : '已记录', icon: 'success' });
      if (screen === 'home') {
        const outsideWindow = !this.data.formEditing && payload &&
          practiceDay.getRecordDisplayDate(payload) < this.data.recentStart;
        const alreadyFresh = (confirmedInPlace || (outsideWindow && result?.sent === 1)) &&
          this._systemFeedSynced && this._systemSummarySynced && !this.data.homeError && !this.data.todayError;
        if (alreadyFresh) {
          this._systemSyncedVersion = this.systemMutationVersion();
          this._feedVersion = practiceQueue.getConfirmationVersion?.() || 0;
        } else {
          await this.refreshHome({ force: false, forceSystem: true });
        }
      } else {
        await this.refresh();
      }
    } catch (error) { if (currentForm()) this.showFormFailure(error, '暂未上传，填写内容已保留，请重试'); }
    finally { if (this._formRequestId === formRequestId) this.setData({ formBusy: false }); this.refreshPending(); }
  },
  async saveSittingForm() {
    let updates;
    try {
      const payload = this.formPayload();
      const source = this._formSittingRecord;
      if (!source) throw new Error('请关闭后重新打开静坐记录');
      // 单改时长或感悟保留原时间的秒、毫秒和手动归属日期。
      const timestamp = !this._formTimeEdited && Number.isFinite(this._formOriginalTimestamp)
        ? this._formOriginalTimestamp : Date.parse(`${payload.occurredAt.replace(' ', 'T')}+08:00`);
      const day = dateUtil.getBusinessDate(timestamp);
      if (timestamp !== this._formOriginalTimestamp && day !== source.dayDate &&
          (source.isBackfill || !dateUtil.isRecentBusinessDate(day))) {
        throw new Error(source.isBackfill ? '补录记录只能在原归属日期内修改时间' : '请选择原归属日期、今天或昨天的时间');
      }
      updates = { duration: payload.durationMinutes, timestamp, reflection: payload.reflection };
    } catch (error) { this.showFormFailure(error, '请核对填写内容'); return; }
    const payloadKey = JSON.stringify(updates);
    if (this._sittingEditPayload !== payloadKey) {
      this._sittingEditPayload = payloadKey;
      this._formRequestId = uniqueId();
    }
    const requestId = this._formRequestId;
    const owner = this._formOwner;
    const current = () => this._formRequestId === requestId && owner === ownerKey();
    this.setData({ formBusy: true, formError: '' });
    try {
      if (updates.reflection && !await require('../../utils/contentSec.js').checkText(updates.reflection, 2, { allowOffline: true, timeoutMs: 1500 })) {
        if (current()) this.showFormFailure('感悟内容未通过检查，请修改后重试');
        return;
      }
      if (!current()) return;
      const source = this._formSittingRecord;
      const result = await require('../../utils/checkin.js').updateCheckin(source.date, practiceSitting.identity(source), updates, { requestId });
      if (!current()) return;
      if (!result || !result.success) throw new Error(result && result.error || '保存失败，请重试');
      this.setData({ showForm: false, formBusy: false });
      if (this._visible !== false) wx.showToast({ title: '已更新，正在同步功课', icon: 'none' });
      const pending = await this.syncSittingChange(source._id, owner);
      if (current() && this._visible !== false) wx.showToast({ title: pending ? '已更新，功课同步待上传' : '已更新', icon: pending ? 'none' : 'success' });
    } catch (error) { if (current()) this.showFormFailure(error, '保存失败，填写内容已保留，请重试'); }
    finally { if (this._formRequestId === requestId) this.setData({ formBusy: false }); this.refreshPending(); }
  },
  async syncSittingChange(sourceId, owner) {
    let failed = false;
    try {
      await require('../../utils/practiceMirror.js').resume();
    } catch (error) {
      failed = true;
      console.warn('原静坐已保存，功课同步待重试:', error);
    }
    if (owner !== ownerKey()) return true;
    this.refreshPending();
    if (screen === 'home') await this.refreshHome({ force: false, forceSystem: true });
    else await this.refresh();
    return failed || this.data.pending.some(task => task.kind === 'mirror' &&
      (task.sourceId === sourceId || task.identity && task.identity.recordId === sourceId));
  },
  findRecord(key) {
    if (screen === 'home') return this._homeRecordsByKey.get(key);
    if (this._history?.byKey && !this._history.current()) return;
    if (this.data.instantMode) {
      const legacy = (this.data.instantLegacyRecords || []).find(item => item.key === key);
      return legacy && { ...this._history?.byKey?.get(key), ...legacy };
    }
    const preview = this.data.records.find(item => item.key === key);
    return preview && { ...this._history?.byKey?.get(key), ...preview };
  },
  openDetail(event) {
    if (this.data.deleting || this.data.formBusy || this.data.showForm) return;
    const record = this.findRecord(event.currentTarget.dataset.key);
    if (record) {
      this._detailOwner = ownerKey();
      this.setData({ detail: { ...record,
        ...(screen === 'home' && record.type === 'sitting' ? { canEdit: false, canDelete: false } : {}),
        contentLabel: record.contentLabel || (record.type === 'observation' ? '觉察内容' : '善事内容'),
        showReflection: record.showReflection ?? (record.type !== 'observation') } });
    }
  },
  showRecordActions(event) {
    if (!event || event.type !== 'longpress') return;
    if (this.data.deleting || this.data.formBusy || this.data.recordContext) return;
    const key = event.currentTarget.dataset.key;
    const record = this.findRecord(key);
    if (!record) return;
    if (record.isInstantScene) {
      wx.showActionSheet({
        itemList: ['编辑当天场景'],
        success: () => {
          wx.navigateTo({ url: `/subpackages/instant/pages/instantAwareness/instantAwareness?date=${encodeURIComponent(record.recordDate)}` });
        }
      });
      return;
    }
    const actions = [];
    if (record.canEdit) actions.push({ text: '编辑功课', type: 'edit' });
    if (record.canDelete) actions.push({ text: '删除记录', type: 'delete' });
    if (!actions.length) { this.openDetail(event); return; }
    const owner = ownerKey();
    const request = this._recordActionsRequest = {};
    wx.showActionSheet({
      itemList: actions.map(action => action.text),
      success: result => {
        if (this._recordActionsRequest !== request) return;
        if (owner !== ownerKey()) { wx.showToast({ title: '账号或学号已变化，请重新打开记录', icon: 'none' }); return; }
        const current = this.findRecord(key);
        const action = actions[result.tapIndex];
        if (!current || !action || this.data.deleting || this.data.formBusy) return;
        if (action.type === 'edit' && current.canEdit) return this.openForm(current.type, current);
        if (action.type === 'delete' && current.canDelete) return this.deleteRecord(current, owner);
      },
      complete: () => { if (this._recordActionsRequest === request) this._recordActionsRequest = null; }
    });
  },
  closeDetail() { if (!this.data.deleting && !this.data.formBusy) this.setData({ detail: null }); },
  editDetail() {
    if (this._detailOwner !== ownerKey()) { wx.showToast({ title: '账号或学号已变化，请重新打开记录', icon: 'none' }); return; }
    const record = this.data.detail;
    if (record && record.canEdit) return this.openForm(record.type, record);
  },
  deleteDetail() {
    this.deleteRecord(this.data.detail, this._detailOwner);
  },
  deleteRecord(record, owner) {
    if (!record || !record.canDelete || this.data.deleting || this.data.formBusy) return;
    if (owner !== ownerKey()) { wx.showToast({ title: '账号或学号已变化，请重新打开记录', icon: 'none' }); return; }
    const request = this._deleteConfirmationRequest = {};
    wx.showModal({ title: record.type === 'sitting' ? '删除这条静坐记录？' : '删除这条功课？',
      content: record.type === 'sitting' ? '原静坐记录也会删除，并更新相关统计。删除后无法恢复，请确认。' :
        record.type === 'kindness' ? '删除后也会更新「做善事」，该操作不可恢复。' : '删除后无法恢复，请确认。',
      confirmText: '删除', confirmColor: '#b45f4e', success: result => {
        if (this._deleteConfirmationRequest !== request) return;
        this._deleteConfirmationRequest = null;
        if (result.confirm) return this.confirmDelete(record, owner);
      } });
  },
  async confirmDelete(record, owner = this._detailOwner) {
    if (this.data.deleting || this.data.formBusy || this._visible === false) return;
    if (owner !== ownerKey()) { wx.showToast({ title: '账号或学号已变化，请重新打开记录', icon: 'none' }); return; }
    const request = this._deleteRequest = {};
    this.setData({ deleting: true });
    try {
      if (record.type === 'sitting') {
        const version = this._sittingActionVersion || 0;
        const current = () => owner === ownerKey() && this._visible !== false && version === (this._sittingActionVersion || 0);
        const source = await practiceSitting.resolve(record, current);
        if (!current()) return;
        const result = await require('../../utils/checkin.js').deleteCheckin(source.date, practiceSitting.identity(source));
        if (owner !== ownerKey()) return;
        if (!result || !result.success) throw new Error(result && result.error || '删除失败，请重试');
        this.setData({ detail: null, deleting: false });
        if (current()) wx.showToast({ title: '已删除，正在同步功课', icon: 'none' });
        const pending = await this.syncSittingChange(source._id, owner);
        if (current() && this._deleteRequest === request) wx.showToast({ title: pending ? '已删除，功课同步待上传' : '已删除', icon: pending ? 'none' : 'success' });
        return;
      }
      let pending = false;
      let customApplied = false;
      if (record.practiceId) {
        const context = this.currentCustomRecord(record);
        if (!context || !this.findRecord(record.key)?.canDelete) return;
        await deleteCustomEntry(context.owner, record);
        if (owner !== ownerKey() || this._visible === false) return;
        customApplied = this.applyCustomEntryChange(context.owner, record.practiceId, record.id, null);
      } else {
        const task = await practiceQueue.enqueuePractice({ type: record.type, operation: 'delete', recordId: record.id, payload: {}, requestId: uniqueId() });
        await practiceQueue.flush({ manual: true });
        if (owner !== ownerKey()) return;
        pending = practiceQueue.getPending().some(item => item.id === task.id);
      }
      this.setData({ detail: null });
      wx.showToast({ title: pending ? '删除待上传，已保留本机' : '已删除', icon: pending ? 'none' : 'success' });
      if (screen === 'home') {
        if (record.practiceId) {
          if (!(customApplied && this._customSynced && !this.data.customError)) {
            await this.refreshHome({ force: false, customIds: [record.practiceId] });
          }
        } else {
          await this.refreshHome({ force: false, forceSystem: true });
        }
      } else {
        await this.refresh();
      }
    } catch (error) {
      if (owner !== ownerKey() || this._visible === false) return;
      wx.showToast({ title: message(error, '删除尚未完成，请重试'), icon: 'none' });
      if (record.practiceId && readFailure(error).requiresBinding) await this.refresh();
    } finally { if (this._deleteRequest === request) this.setData({ deleting: false }); this.refreshPending(); }
  }
}; };
