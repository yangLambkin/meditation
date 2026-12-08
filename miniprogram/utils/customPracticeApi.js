const auth = require('./practiceAuth.js');
const { sameOwner, assertOwner } = require('./practiceApi.js');
const { getRecordDisplayDate } = require('./practiceDay.js');
const config = require('./practiceConfig.js');
const cloudApi = require('./cloudApi.js');

const inFlight = new Map();
const definitionLists = new Map();

function storageKey(owner, prefix = 'custom_practice_pending_v1') {
  assertOwner(owner);
  return prefix + ':' +
    [owner.openid, owner.studentNumber, owner.bindingVersion].map(encodeURIComponent).join(':');
}

function definitionList(owner) {
  const key = storageKey(owner, 'custom_practice_active_v1');
  if (!definitionLists.has(key)) {
    definitionLists.set(key, { key, request: null, readers: 0 });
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

function invalidateLists(owner, clearDefinitions, bindingError) {
  const cache = definitionList(owner);
  cache.request = null;
  cache.bindingError = bindingError;
  if (!clearDefinitions) loadStoredList(cache);
  cache.practices = null;
  if (clearDefinitions) cache.active = null;
  try {
    // An entry write can change the edit lock. The active picker still needs only names and units.
    if (cache.active) wx.setStorageSync(cache.key, cache.active);
    else wx.removeStorageSync(cache.key);
  } catch (_) {}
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
      invalidateLists(owner, true, error);
    }
    throw error;
  }
  return result.data;
}

function readDefinitions(owner, refresh) {
  const cache = definitionList(owner);
  if (!refresh && cache.request) return cache.request;
  const work = request(owner, { action: 'list', query: { status: 'all' } }).then(practices => {
    if (cache.request !== work) {
      if (cache.bindingError) throw cache.bindingError;
      return cache.request || readDefinitions(owner, false);
    }
    const active = activeDefinitions(practices);
    if (!active) throw new Error('未收到完整的自定义功课列表，请重试');
    cache.active = active;
    cache.practices = practices.map(managementDefinition);
    cache.bindingError = null;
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

function getVisibleEntries(owner, practices) {
  const hidden = new Set(getHiddenIds(owner));
  return practices.filter(item => item && validId(item.id) && !item.archivedAt && !hidden.has(item.id))
    .map(item => ({
      type: 'custom-' + item.id, practiceId: item.id, name: item.name, unit: item.unit || '条',
      // Older cached definitions stored only the unit. Journal definitions have no unit.
      mode: item.mode || (item.unit == null ? 'journal' : 'count')
    }));
}

function entries(owner, practiceId, query) {
  return request(owner, { action: 'entries', practiceId, query });
}

async function todayValue(owner, practiceId, practiceDate, calendarDate) {
  let value = 0;
  const seen = new Set();
  // The entries API filters by calendar date and returns the newest records first.
  // Before 02:00 the current practice day spans two calendar dates.
  for (const date of new Set([calendarDate, practiceDate])) {
    const query = { month: date.slice(0, 7), date, pageSize: 100 };
    for (let page = 1; ; page++) {
      const result = await entries(owner, practiceId, { ...query, page });
      for (const record of result.records) {
        const day = getRecordDisplayDate(record);
        if (day < practiceDate) return value;
        if (day === practiceDate && !seen.has(record.id)) {
          value += record.amount ?? 1;
          seen.add(record.id);
        }
      }
      if (!result.records.length || page * result.pageSize >= result.total) break;
    }
  }
  return value;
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
    invalidateLists(owner, operation.action === 'createPractice' || operation.action === 'updatePractice');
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

async function save(owner, { action, practiceId, entryId, payload }) {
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
  return retry(owner);
}

module.exports = { getOwner: auth.getOwner, sameOwner, list, managementDefinition, getCachedPractices, getCachedActivePractices, getHiddenIds, setPracticeVisible, getVisibleEntries,
  entries, todayValue, pending, save, retry };
