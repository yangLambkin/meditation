const practiceApi = require('./practiceApi.js');
const practiceAuth = require('./practiceAuth.js');
const practiceConfig = require('./practiceConfig.js');
const { isDateLabel } = require('./dateUtil.js');

const BASE_PATH = '/api/openapi/practices/instant/scenes';
const SCENES_CACHE_PREFIX = 'instant_scenes_cache_v1';
const DAY_CACHE_PREFIX = 'instant_day_cache_v1';
const OUTBOX_PREFIX = 'instant_scene_outbox_v1';

let mutationVersion = 0;
let flushPromise = null;
const inFlightDates = new Map();
const revisionMap = new Map();
const listeners = new Set();

function enabled() {
  return practiceConfig.practicesEnabled === true && practiceConfig.instantSceneEnabled === true;
}

function ownerNamespace(owner) {
  if (!owner || !owner.openid || !owner.studentNumber) return null;
  return [owner.openid, owner.studentNumber, owner.bindingVersion ?? ''].map(encodeURIComponent).join(':');
}

function keyFor(prefix, owner, suffix) {
  const ns = ownerNamespace(owner);
  if (!ns) return null;
  return suffix ? `${prefix}:${ns}:${suffix}` : `${prefix}:${ns}`;
}

function revisionKey(owner, date) {
  return `${ownerNamespace(owner) || ''}:${date}`;
}

function nextRevision(owner, date) {
  const key = revisionKey(owner, date);
  const next = (revisionMap.get(key) || 0) + 1;
  revisionMap.set(key, next);
  return next;
}

function getRevision(owner, date) {
  return revisionMap.get(revisionKey(owner, date)) || 0;
}

function makeRequestId(prefix = 'iscene') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function notify(event) {
  listeners.forEach(fn => {
    try { fn(event); } catch (_) {}
  });
}

function queryString(params = {}) {
  const parts = Object.keys(params)
    .filter(k => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

function readJson(key) {
  if (!key) return null;
  try {
    const val = wx.getStorageSync(key);
    return val && typeof val === 'object' ? val : null;
  } catch (_) {
    return null;
  }
}

function writeJsonStrict(key, value) {
  if (!key) throw Object.assign(new Error('请先绑定本人必经账号'), { code: 'AUTH_REQUIRED' });
  try {
    wx.setStorageSync(key, value);
  } catch (_) {
    throw Object.assign(new Error('未能保存到本机，请释放存储空间后重试'), { code: 'STORAGE_FAILED' });
  }
}

function readOutbox(owner) {
  const key = keyFor(OUTBOX_PREFIX, owner);
  const data = readJson(key);
  if (!data || data.version !== 1 || !data.days || typeof data.days !== 'object') {
    return { version: 1, days: {} };
  }
  return copy(data);
}

function writeOutbox(owner, outbox) {
  const key = keyFor(OUTBOX_PREFIX, owner);
  writeJsonStrict(key, outbox);
  notify({ type: 'outbox', owner });
}

function getCachedScenes(owner = practiceAuth.getOwner()) {
  if (!owner || !practiceApi.sameOwner(owner, practiceAuth.getOwner())) return null;
  const cached = readJson(keyFor(SCENES_CACHE_PREFIX, owner));
  if (!cached || !Array.isArray(cached.scenes)) return null;
  return copy(cached);
}

function cacheScenes(owner, data) {
  try {
    if (!owner || !practiceApi.sameOwner(owner, practiceAuth.getOwner())) return;
    if (data && Array.isArray(data.scenes)) {
      wx.setStorageSync(keyFor(SCENES_CACHE_PREFIX, owner), copy(data));
    }
  } catch (_) {}
}

function getCachedDay(owner, date) {
  if (!owner || !isDateLabel(date) || !practiceApi.sameOwner(owner, practiceAuth.getOwner())) return null;
  const cached = readJson(keyFor(DAY_CACHE_PREFIX, owner, date));
  if (!cached || cached.date !== date || !Array.isArray(cached.scenes)) return null;
  return copy(cached);
}

function cacheDay(owner, day) {
  if (!owner || !day || !isDateLabel(day.date)) return;
  if (!practiceApi.sameOwner(owner, practiceAuth.getOwner())) return;
  writeJsonStrict(keyFor(DAY_CACHE_PREFIX, owner, day.date), copy(day));
}

function getPendingDay(owner, date) {
  if (!owner || !practiceApi.sameOwner(owner, practiceAuth.getOwner())) return null;
  const outbox = readOutbox(owner);
  return outbox.days[date] ? copy(outbox.days[date]) : null;
}

function getPendingDates(owner = practiceAuth.getOwner()) {
  if (!owner || !practiceApi.sameOwner(owner, practiceAuth.getOwner())) return [];
  return Object.keys(readOutbox(owner).days).sort();
}

function applyPendingToDay(day, pending) {
  if (!day || !pending) return day;
  const merged = copy(day);
  if (pending.clearAll) {
    merged.scenes = merged.scenes.map(s => ({ ...s, litCells: 0 }));
    merged.hiddenRecordedItems = [];
  } else if (pending.updatesByKey) {
    const updateMap = pending.updatesByKey;
    merged.scenes = merged.scenes.map(s => (
      Object.prototype.hasOwnProperty.call(updateMap, s.sceneKey)
        ? { ...s, litCells: updateMap[s.sceneKey] }
        : s
    ));
    merged.hiddenRecordedItems = (merged.hiddenRecordedItems || [])
      .map(s => (
        Object.prototype.hasOwnProperty.call(updateMap, s.sceneKey)
          ? { ...s, litCells: updateMap[s.sceneKey] }
          : s
      ))
      .filter(s => s.litCells > 0);
  }
  if (pending.reflection !== undefined) merged.reflection = pending.reflection;
  const visibleSum = merged.scenes.reduce((sum, s) => sum + (Number(s.litCells) || 0), 0);
  const hiddenSum = (merged.hiddenRecordedItems || []).reduce((sum, s) => sum + (Number(s.litCells) || 0), 0);
  merged.totalLitCells = visibleSum + hiddenSum;
  merged.hiddenRecordedCount = hiddenSum;
  merged.activeSceneCount = merged.scenes.filter(s => s.litCells > 0).length +
    (merged.hiddenRecordedItems || []).filter(s => s.litCells > 0).length;
  merged.visibleCapacity = merged.scenes.reduce((sum, s) => sum + (Number(s.maxCells) || 0), 0);
  return merged;
}

/**
 * Persist a local change strictly BEFORE returning or initiating upload.
 * Coalesces rapid taps for the same date into a single outbox entry.
 */
function stageDayChange(owner, date, daySnapshot, change) {
  practiceApi.assertOwner(owner);
  if (!isDateLabel(date)) throw Object.assign(new Error('日期格式不正确'), { code: 'INVALID_DATE' });

  const outbox = readOutbox(owner);
  const existing = outbox.days[date];
  const rev = nextRevision(owner, date);

  let entry;
  if (change.clearAll) {
    entry = {
      requestId: makeRequestId('isclear'),
      date,
      expectedVersion: existing ? existing.expectedVersion : Number(daySnapshot.version || 0),
      clearAll: true,
      updatesByKey: {},
      ...(change.reflection !== undefined ? { reflection: change.reflection } : existing && existing.reflection !== undefined ? { reflection: existing.reflection } : {}),
      localRevision: rev,
      attempts: 0,
      createdAt: Date.now(),
      lastError: ''
    };
  } else {
    const updatesByKey = existing && !existing.clearAll ? { ...(existing.updatesByKey || {}) } : {};
    if (change.updatesByKey) {
      Object.assign(updatesByKey, change.updatesByKey);
    }
    const baseReflection = change.reflection !== undefined
      ? change.reflection
      : (existing ? existing.reflection : undefined);
    entry = {
      requestId: makeRequestId('isday'),
      date,
      expectedVersion: existing ? existing.expectedVersion : Number(daySnapshot.version || 0),
      clearAll: !!(existing && existing.clearAll && !Object.keys(updatesByKey).length),
      updatesByKey,
      ...(baseReflection !== undefined ? { reflection: baseReflection } : {}),
      localRevision: rev,
      attempts: 0,
      createdAt: Date.now(),
      lastError: ''
    };
    if (existing && existing.clearAll && Object.keys(change.updatesByKey || {}).length) {
      // Clear happened first locally; keep clearAll=true only if nothing new replaced it.
      // Otherwise carry forward explicit 0s for every scene so the server reproduces exact state.
      const zeroAll = {};
      for (const s of daySnapshot.scenes || []) zeroAll[s.sceneKey] = 0;
      for (const s of daySnapshot.hiddenRecordedItems || []) zeroAll[s.sceneKey] = 0;
      Object.assign(zeroAll, updatesByKey);
      entry.clearAll = false;
      entry.updatesByKey = zeroAll;
    }
  }

  // Persist both day snapshot and outbox strictly before returning success to UI.
  cacheDay(owner, daySnapshot);
  outbox.days[date] = entry;
  writeOutbox(owner, outbox);
  return { localRevision: rev, entry: copy(entry) };
}

function buildPayload(entry) {
  const payload = { expectedVersion: Number(entry.expectedVersion || 0) };
  if (entry.clearAll) {
    payload.clearAll = true;
  } else {
    payload.updates = Object.keys(entry.updatesByKey || {}).map(sceneKey => ({
      sceneKey,
      litCells: Number(entry.updatesByKey[sceneKey])
    }));
  }
  if (entry.reflection !== undefined) payload.reflection = entry.reflection;
  return payload;
}

async function flushDate(owner, date) {
  practiceApi.assertOwner(owner);
  const flightKey = revisionKey(owner, date);
  if (inFlightDates.has(flightKey)) return inFlightDates.get(flightKey);
  const outbox = readOutbox(owner);
  const entry = outbox.days[date];
  if (!entry) return { synced: true, conflict: false, day: getCachedDay(owner, date) };

  const task = performFlushDate(owner, date, entry);
  inFlightDates.set(flightKey, task);
  try {
    return await task;
  } finally {
    if (inFlightDates.get(flightKey) === task) inFlightDates.delete(flightKey);
  }
}

async function performFlushDate(owner, date, entry) {
  const sentRevision = entry.localRevision;
  const payload = buildPayload(entry);
  if (!payload.clearAll && (!payload.updates || !payload.updates.length) && payload.reflection === undefined) {
    const cleanOutbox = readOutbox(owner);
    delete cleanOutbox.days[date];
    writeOutbox(owner, cleanOutbox);
    return { synced: true, conflict: false, day: getCachedDay(owner, date) };
  }

  try {
    const serverDay = await practiceApi.request(`${BASE_PATH}/days/${encodeURIComponent(date)}`, {
      method: 'PUT',
      payload,
      requestId: entry.requestId,
      owner
    });
    if (!practiceApi.sameOwner(owner, practiceAuth.getOwner())) {
      return { synced: false, accountChanged: true };
    }
    mutationVersion += 1;
    const latestOutbox = readOutbox(owner);
    const current = latestOutbox.days[date];
    if (current && current.localRevision === sentRevision) {
      delete latestOutbox.days[date];
      writeOutbox(owner, latestOutbox);
      try { cacheDay(owner, serverDay); } catch (_) {}
      return { synced: true, conflict: false, stale: false, day: serverDay };
    }
    // Newer local taps occurred while this request was in flight: advance expectedVersion
    // without overwriting the user's newer local state.
    if (current) {
      current.expectedVersion = Number(serverDay.version || current.expectedVersion);
      current.requestId = makeRequestId('isday');
      current.lastError = '';
      writeOutbox(owner, latestOutbox);
    }
    return { synced: false, conflict: false, stale: true, day: serverDay };
  } catch (error) {
    if (!practiceApi.sameOwner(owner, practiceAuth.getOwner())) {
      return { synced: false, accountChanged: true };
    }
    const status = Number(error && error.status);
    const latestOutbox = readOutbox(owner);
    const current = latestOutbox.days[date];
    if (status === 409) {
      // Version conflict or deleted scene: keep server truth as baseline after clearing conflict.
      try {
        const fresh = await practiceApi.request(`${BASE_PATH}/days/${encodeURIComponent(date)}`, { owner });
        if (!practiceApi.sameOwner(owner, practiceAuth.getOwner())) {
          return { synced: false, accountChanged: true };
        }
        if (current && current.localRevision === sentRevision) {
          delete latestOutbox.days[date];
          writeOutbox(owner, latestOutbox);
        }
        try { cacheDay(owner, fresh); } catch (_) {}
        return { synced: false, conflict: true, message: error.message || '该日期已在其他设备更新，已刷新最新数据', day: fresh };
      } catch (_) {}
    }
    if (current) {
      current.attempts = (current.attempts || 0) + 1;
      current.lastError = (error && error.message) || '同步失败，已保留在本机';
      try { writeOutbox(owner, latestOutbox); } catch (_) {}
    }
    return { synced: false, conflict: status === 409, error };
  }
}

async function flushOutbox(owner = practiceAuth.getOwner()) {
  if (!enabled() || !owner || !practiceApi.sameOwner(owner, practiceAuth.getOwner())) {
    return { syncedDates: [], failedDates: [], conflictDates: [] };
  }
  if (flushPromise) return flushPromise;
  flushPromise = (async () => {
    const syncedDates = [];
    const failedDates = [];
    const conflictDates = [];
    const dates = getPendingDates(owner);
    for (const date of dates) {
      if (!practiceApi.sameOwner(owner, practiceAuth.getOwner())) break;
      const result = await flushDate(owner, date);
      if (result.accountChanged) break;
      if (result.synced) syncedDates.push(date);
      else if (result.conflict) conflictDates.push(date);
      else failedDates.push(date);
    }
    return { syncedDates, failedDates, conflictDates };
  })();
  try {
    return await flushPromise;
  } finally {
    flushPromise = null;
  }
}

async function listScenes(owner = practiceAuth.getOwner(), { includeDeleted = false } = {}) {
  const path = `${BASE_PATH}${queryString(includeDeleted ? { includeDeleted: 1 } : {})}`;
  const data = await practiceApi.request(path, { owner });
  if (!includeDeleted) cacheScenes(owner, data);
  return data;
}

async function createScene(owner, payload, requestId = makeRequestId('isnew')) {
  const data = await practiceApi.request(BASE_PATH, { method: 'POST', payload, requestId, owner });
  mutationVersion += 1;
  return data;
}

async function updateScene(owner, sceneKey, payload, requestId = makeRequestId('isupd')) {
  const data = await practiceApi.request(`${BASE_PATH}/${encodeURIComponent(sceneKey)}`, {
    method: 'PUT', payload, requestId, owner
  });
  mutationVersion += 1;
  return data;
}

async function deleteScene(owner, sceneKey, requestId = makeRequestId('isdel')) {
  const data = await practiceApi.request(`${BASE_PATH}/${encodeURIComponent(sceneKey)}`, {
    method: 'DELETE', requestId, owner
  });
  mutationVersion += 1;
  return data;
}

async function reorderScenes(owner, payload, requestId = makeRequestId('issort')) {
  const data = await practiceApi.request(`${BASE_PATH}/order`, {
    method: 'PUT', payload, requestId, owner
  });
  cacheScenes(owner, data);
  mutationVersion += 1;
  return data;
}

async function getDay(owner, date) {
  const data = await practiceApi.request(`${BASE_PATH}/days/${encodeURIComponent(date)}`, { owner });
  const pending = getPendingDay(owner, date);
  if (pending) return applyPendingToDay(data, pending);
  try { cacheDay(owner, data); } catch (_) {}
  return data;
}

async function getCalendar(owner, month) {
  return practiceApi.request(`${BASE_PATH}/calendar${queryString({ month })}`, { owner });
}

async function listDays(owner, params) {
  return practiceApi.request(`${BASE_PATH}/days${queryString(params)}`, { owner });
}

async function getStats(owner, params) {
  return practiceApi.request(`${BASE_PATH}/stats${queryString(params)}`, { owner });
}

module.exports = {
  enabled,
  getMutationVersion: () => mutationVersion,
  getRevision,
  getCachedScenes,
  cacheScenes,
  getCachedDay,
  cacheDay,
  getPendingDay,
  getPendingDates,
  applyPendingToDay,
  stageDayChange,
  flushDate,
  flushOutbox,
  listScenes,
  createScene,
  updateScene,
  deleteScene,
  reorderScenes,
  getDay,
  getCalendar,
  listDays,
  getStats,
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }
};
