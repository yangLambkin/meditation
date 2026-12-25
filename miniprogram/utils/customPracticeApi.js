const auth = require('./practiceAuth.js');
const { sameOwner, assertOwner } = require('./practiceApi.js');
const { getPracticeDate, getRecordDisplayDate } = require('./practiceDay.js');
const { addBusinessDays, isDateLabel } = require('./dateUtil.js');
const config = require('./practiceConfig.js');
const cloudApi = require('./cloudApi.js');

const inFlight = new Map();
const definitionLists = new Map();
const TODAY_VALUES_PREFIX = 'custom_practice_today_v1';
const HISTORY_CACHE_MS = 30000;
const HISTORY_TEXT_LIMIT = 256 * 1024;

function storageKey(owner, prefix = 'custom_practice_pending_v1') {
  assertOwner(owner);
  return prefix + ':' +
    [owner.openid, owner.studentNumber, owner.bindingVersion].map(encodeURIComponent).join(':');
}

function definitionList(owner) {
  const key = storageKey(owner, 'custom_practice_active_v1');
  if (!definitionLists.has(key)) {
    definitionLists.set(key, { key, request: null, readers: 0, bindingRevision: 0, definitionRevision: 0, entryRevisions: new Map() });
  }
  return definitionLists.get(key);
}

function validDefinition(item) {
  return item && validId(item.id) && typeof item.name === 'string' && (item.unit == null || typeof item.unit === 'string');
}

function managementDefinition({ id, name, mode, unit, archivedAt, hasRecords, recordCount }) {
  return {
    id, name, mode: mode || (unit == null ? 'journal' : 'count'), unit: unit ?? null, archivedAt: archivedAt || null,
    hasRecords: hasRecords ?? (recordCount == null || Number(recordCount) !== 0)
  };
}

function activeDefinitions(practices) {
  if (!Array.isArray(practices) || !practices.every(validDefinition)) return null;
  return practices.filter(item => !item.archivedAt).map(({ id, name, mode, unit }) => ({
    id, name, ...(mode ? { mode } : {}), unit: unit ?? null
  }));
}

function loadStoredList(cache) {
  if (cache.practices !== undefined) return;
  let stored;
  try { stored = wx.getStorageSync(cache.key); } catch (_) { return; }
  const rows = stored && stored.practices;
  cache.practices = Array.isArray(rows) && rows.every(item => validDefinition(item) &&
    typeof item.hasRecords === 'boolean' && (item.archivedAt === null || typeof item.archivedAt === 'string')) ? rows : null;
  // Earlier versions stored only active definitions, without archive or edit-lock information.
  cache.active = activeDefinitions(cache.practices || stored);
}

function getCachedPractices(owner) {
  if (!config.practicesEnabled) return null;
  const cache = definitionList(owner);
  loadStoredList(cache);
  return cache.practices ?? null;
}

function getCachedActivePractices(owner) {
  if (!config.practicesEnabled) return null;
  const cache = definitionList(owner);
  loadStoredList(cache);
  return cache.active ?? null;
}

function getCachedTodayValues(owner, practiceDate, { includePreviousDays = false } = {}) {
  try {
    const stored = wx.getStorageSync(storageKey(owner, TODAY_VALUES_PREFIX));
    if (!isDateLabel(practiceDate) || !stored || !isDateLabel(stored.date) || !stored.values || typeof stored.values !== 'object') {
      return {};
    }
    const start = addBusinessDays(practiceDate, -2);
    const sameDay = stored.date === practiceDate;
    if (!sameDay && (!includePreviousDays || stored.date < start || stored.date > practiceDate)) return {};
    const storedStart = sameDay ? start : addBusinessDays(stored.date, -2);
    const values = {};
    for (const [id, item] of Object.entries(stored.values)) {
      if (!item || !Number.isFinite(item.value) || item.value < 0) continue;
      const { mode, unit, value, recent } = item;
      const validRecent = Array.isArray(recent) && recent.every(row => row && validId(row.id) &&
        typeof row.occurredAt === 'string' && typeof row.body === 'string' &&
        (mode === 'journal' || Number.isFinite(row.amount)) &&
        isDateLabel(row.displayDate) && row.displayDate >= storedStart && row.displayDate <= stored.date);
      if (sameDay) {
        values[id] = { mode, unit, value };
        if (validRecent) values[id].recent = recent;
      } else if (validRecent) {
        const overlapping = recent.filter(row => row.displayDate >= start && row.displayDate <= practiceDate);
        if (overlapping.length) values[id] = { mode, unit, value: null, recent: overlapping };
      }
    }
    return values;
  } catch (_) {}
  return {};
}

function cacheTodayValues(owner, practiceDate, entries) {
  if (!entries.length) return;
  const values = getCachedTodayValues(owner, practiceDate);
  let changed = false;
  for (const { practiceId, mode, unit, value, recent, totalError } of entries) {
    if (totalError || !Number.isFinite(value) || value < 0) continue;
    const next = { mode, unit, value };
    if (recent) next.recent = recent.map(({ id, occurredAt, displayDate, amount, body }) =>
      ({ id, occurredAt, displayDate, amount: amount ?? null, body: body || '' }));
    // A correction to the text or an earlier day can leave today's total unchanged.
    if (JSON.stringify(values[practiceId]) === JSON.stringify(next)) continue;
    values[practiceId] = next;
    changed = true;
  }
  if (changed) storeTodayValues(storageKey(owner, TODAY_VALUES_PREFIX), { date: practiceDate, values });
}

function storeTodayValues(key, snapshot) {
  try { wx.setStorageSync(key, snapshot); }
  catch (_) {
    // Long journals can exceed WeChat's per-key limit. Retain the small totals
    // without letting an older copy of the entries survive a failed replacement.
    const values = {};
    for (const [id, { mode, unit, value }] of Object.entries(snapshot.values)) values[id] = { mode, unit, value };
    try { wx.setStorageSync(key, { date: snapshot.date, values }); }
    catch (_) { try { wx.removeStorageSync(key); } catch (_) {} }
  }
}

// Pages can outlive a write on another page. Their recent records
// are reusable only while both the binding and this practice are unchanged.
function getEntriesRevision(owner, practiceId) {
  const cache = definitionList(owner);
  return cache.bindingRevision + (cache.entryRevisions.get(practiceId) || 0);
}

function getDefinitionRevision(owner) {
  const cache = definitionList(owner);
  return cache.bindingRevision + cache.definitionRevision;
}

// Hand the history page the complete calendar months the records tab just
// fetched. Never infer month coverage from the persisted three-day preview.
function getHistorySnapshot(owner) {
  const cache = definitionList(owner);
  if (cache.snapshot && Date.now() >= cache.snapshot.expiresAt) cache.snapshot = null;
  if (cache.request) return null;
  return cache.snapshot;
}

// Replace the previous contribution, including edits across the 02:00 cutoff.
// A confirmed deletion has no replacement entry.
function mergeRecentEntry(item, today, id, entry) {
  const { occurredAt, amount = null, body = '' } = entry || {};
  const displayDate = entry && getRecordDisplayDate({ occurredAt });
  const existing = item.recent?.find(row => row.id === id);
  const recent = (item.recent || []).filter(row => row.id !== id);
  if (displayDate && displayDate >= addBusinessDays(today, -2) && displayDate <= today) {
    recent.unshift({ id, occurredAt, displayDate, amount, body });
  }
  const before = existing?.displayDate === today ? existing.amount ?? 1 : 0;
  const after = displayDate === today ? amount ?? 1 : 0;
  return { ...item, recent, value: item.value == null ? null : item.value - before + after };
}

function updateTodayValues(owner, practiceId, created) {
  const key = storageKey(owner, TODAY_VALUES_PREFIX);
  try {
    if (!practiceId) return wx.removeStorageSync(key);
    const stored = wx.getStorageSync(key);
    if (!stored?.values?.[practiceId]) return;
    const { date, values } = stored;
    const previous = values[practiceId];
    if (created && date === getPracticeDate() && Array.isArray(previous.recent)) {
      values[practiceId] = mergeRecentEntry(previous, date, created.id, created);
    } else delete values[practiceId];
    storeTodayValues(key, { date, values });
  } catch (_) {
    // If the cache cannot be rewritten, avoid restoring a known stale total.
    try { wx.removeStorageSync(key); } catch (_) {}
  }
}

function invalidateLists(owner, { entryPracticeId, created, bindingError } = {}) {
  const cache = definitionList(owner);
  cache.request = null;
  cache.snapshot = null;
  cache.bindingError = bindingError;
  if (entryPracticeId) {
    loadStoredList(cache);
    cache.entryRevisions.set(entryPracticeId, (cache.entryRevisions.get(entryPracticeId) || 0) + 1);
  } else {
    cache.active = null;
    cache.definitionRevision++;
  }
  if (bindingError) cache.bindingRevision++;
  if (entryPracticeId || bindingError) updateTodayValues(owner, entryPracticeId, created);
  cache.practices = null;
  try {
    // An entry write can change the edit lock. The active picker still needs only names and units.
    if (cache.active) wx.setStorageSync(cache.key, cache.active);
    else wx.removeStorageSync(cache.key);
  } catch (_) {}
}

function invalidateBinding(owner, error) {
  if (sameOwner(owner, auth.getOwner()) && definitionList(owner).bindingError !== error) {
    invalidateLists(owner, { bindingError: error });
  }
}

function pending(owner) {
  return wx.getStorageSync(storageKey(owner)) || null;
}

function uuid() {
  // Operation identity only. Authorization comes from the cloud binding.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, field => {
    const n = Math.floor(Math.random() * 16);
    return (field === 'x' ? n : (n & 3) | 8).toString(16);
  });
}

async function request(owner, operation) {
  assertOwner(owner);
  if (!config.practicesEnabled) throw new Error('功课记录暂未开放');
  const response = await cloudApi.callCloudFunction('bijingSync', {
    ...operation, type: 'customPractices', expectedOpenid: owner.openid,
    expectedStudentNumber: owner.studentNumber, expectedBindingVersion: owner.bindingVersion
  });
  assertOwner(owner);
  const result = response && response.result;
  if (!result || result.success !== true || result.data == null) {
    const error = Object.assign(new Error(result && result.error || '暂未收到服务确认，请重试'), {
      status: result && result.status, code: result && result.code
    });
    if (['BINDING_INVALID', 'AUTH_REQUIRED', 'ACCOUNT_CHANGED', 'IDENTITY_MISMATCH'].includes(error.code)) {
      invalidateBinding(owner, error);
    }
    throw error;
  }
  return result.data;
}

function readDefinitions(owner, refresh) {
  const cache = definitionList(owner);
  if (!refresh && cache.request) return cache.request;
  cache.snapshot = null;
  const work = request(owner, { action: 'list', query: { status: 'all' } }).then(practices => {
    if (cache.request !== work) {
      if (cache.bindingError) throw cache.bindingError;
      return cache.request || readDefinitions(owner, false);
    }
    const active = activeDefinitions(practices);
    if (!active) throw new Error('未收到完整的自定义功课列表，请重试');
    const previousActive = cache.active;
    cache.active = active;
    cache.practices = practices.map(managementDefinition);
    if (previousActive && JSON.stringify(previousActive) !== JSON.stringify(active)) {
      cache.definitionRevision++;
    }
    cache.bindingError = null;
    cache.snapshot = { definitions: practices, months: new Map(), textSize: 0,
      expiresAt: Date.now() + HISTORY_CACHE_MS };
    try { wx.setStorageSync(cache.key, { practices: cache.practices }); } catch (_) {}
    return practices;
  }, error => {
    if (cache.request && cache.request !== work) return cache.request;
    throw error;
  }).finally(() => {
    // Older overlapping reads must still be able to adopt the newest result.
    if (--cache.readers === 0) cache.request = null;
  });
  cache.readers++;
  cache.request = work;
  return work;
}

async function list(owner, status = 'all', { refresh = false } = {}) {
  if (status !== 'all' && status !== 'active') return request(owner, { action: 'list', query: { status } });
  const practices = await readDefinitions(owner, refresh);
  return status === 'active' ? practices.filter(item => !item.archivedAt) : practices;
}

function validId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function getHiddenIds(owner) {
  const hidden = wx.getStorageSync(storageKey(owner, 'custom_practice_hidden_v1'));
  return Array.isArray(hidden) ? hidden.filter(validId) : [];
}

function setPracticeVisible(owner, practiceId, visible) {
  if (!validId(practiceId) || typeof visible !== 'boolean') throw new Error('功课显示设置无效');
  const hidden = getHiddenIds(owner);
  const currentlyVisible = !hidden.includes(practiceId);
  if (currentlyVisible === visible) return visible;
  wx.setStorageSync(storageKey(owner, 'custom_practice_hidden_v1'),
    visible ? hidden.filter(id => id !== practiceId) : [...hidden, practiceId]);
  return visible;
}

function entryOption(item) {
  return {
    type: 'custom-' + item.id, practiceId: item.id, name: item.name, unit: item.unit || '条',
    // Older cached definitions stored only the unit. Journal definitions have no unit.
    mode: item.mode || (item.unit == null ? 'journal' : 'count')
  };
}

function getVisibleEntries(owner, practices) {
  const hidden = new Set(getHiddenIds(owner));
  return practices.filter(item => item && validId(item.id) && !item.archivedAt && !hidden.has(item.id)).map(entryOption);
}

function entries(owner, practiceId, query) {
  return request(owner, { action: 'entries', practiceId, query });
}

async function recentEntries(owner, practiceId, startDate, endDate, calendarDate) {
  const records = [];
  const seen = new Set();
  const snapshot = getHistorySnapshot(owner);
  // The three-day window can cross a month boundary. The API returns each
  // calendar month's newest entries first, including the next day's 00:00–02:00.
  const months = new Set([calendarDate.slice(0, 7), startDate.slice(0, 7)]);
  for (const month of months) {
    for (let page = 1; ; page++) {
      const result = await entries(owner, practiceId, { month, page, pageSize: 100 });
      if (snapshot && page === 1 && result.records.length === result.total && snapshot === getHistorySnapshot(owner)) {
        const size = result.records.reduce((n, row) => n + (row.body || '').length, 0);
        if (snapshot.textSize + size <= HISTORY_TEXT_LIMIT) {
          snapshot.months.set(practiceId + ':' + month, result.records);
          snapshot.textSize += size;
        }
      }
      for (const record of result.records) {
        const displayDate = getRecordDisplayDate(record);
        if (displayDate < startDate) return records;
        if (displayDate <= endDate && !seen.has(record.id)) {
          records.push({ ...record, displayDate });
          seen.add(record.id);
        }
      }
      if (!result.records.length || page * result.pageSize >= result.total) break;
    }
  }
  return records;
}

function confirmed(operation, data) {
  if (operation.action === 'deleteEntry') return data === true;
  if (!validId(data.id)) return false;
  if (operation.action === 'createPractice') return true;
  if (operation.action === 'updatePractice') return data.id === operation.practiceId;
  return data.practiceId === operation.practiceId && (!operation.entryId || data.id === operation.entryId);
}

async function send(owner, operation) {
  const key = storageKey(owner);
  const clear = () => {
    if (pending(owner)?.requestId === operation.requestId) wx.removeStorageSync(key);
  };
  try {
    const data = await request(owner, operation);
    if (!confirmed(operation, data)) {
      throw new Error('服务端尚未确认本次保存，请重试');
    }
    const entryWrite = ['createEntry', 'updateEntry', 'deleteEntry'].includes(operation.action);
    const created = operation.action === 'createEntry' ? { ...operation.payload, ...data } : null;
    invalidateLists(owner, entryWrite ? { entryPracticeId: operation.practiceId, created } : {});
    clear();
    return data;
  } catch (error) {
    // These are explicit business rejections from the operation endpoint.
    // Unknown outcomes retain the same payload and key across restarts.
    if ([400, 404, 409, 422].includes(error.status)) clear();
    throw error;
  }
}

async function retry(owner) {
  const key = storageKey(owner);
  if (inFlight.has(key)) return inFlight.get(key);
  const operation = pending(owner);
  if (!operation) throw new Error('没有待确认的操作');
  const work = send(owner, operation);
  inFlight.set(key, work);
  try { return await work; }
  finally { inFlight.delete(key); }
}

async function save(owner, { action, practiceId, entryId, payload }, onQueued) {
  const key = storageKey(owner);
  if (!config.practicesEnabled) throw new Error('功课记录暂未开放');
  if (pending(owner)) throw new Error('请先重试待确认的操作');
  const requestId = uuid();
  const operation = { action, requestId };
  if (practiceId !== undefined) operation.practiceId = practiceId;
  if (entryId !== undefined) operation.entryId = entryId;
  if (payload !== undefined) operation.payload = { ...payload };
  if (action === 'createEntry') operation.payload.clientEntryId = requestId;
  wx.setStorageSync(key, operation);
  if (onQueued) onQueued(operation);
  return retry(owner);
}

module.exports = { getOwner: auth.getOwner, sameOwner, list, managementDefinition, getCachedPractices, getCachedActivePractices, getCachedTodayValues, cacheTodayValues, getHiddenIds, setPracticeVisible, getVisibleEntries, entryOption,
  entries, recentEntries, getDefinitionRevision, getEntriesRevision, getHistorySnapshot, mergeRecentEntry, invalidateBinding, pending, save, retry };
