const config = require('./practiceConfig.js');
const auth = require('./practiceAuth.js');
const TIMEOUT_MS = 10000;
const GET_RETRY_DELAYS_MS = [300, 800];
const DAY_MS = 24 * 60 * 60 * 1000;
let mutationVersion = 0;

function isDateLabel(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const timestamp = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date;
}
function addDays(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function error(code, message, details = {}) {
  return Object.assign(new Error(message), { code }, details);
}
function isOfflineNetworkError(raw = '') {
  return /ERR_INTERNET_DISCONNECTED|(?:cronet_error_code|errcode):-?106\b/i.test(raw);
}
function formatNetworkError(raw, isRead) {
  const text = typeof raw === 'string' ? raw : '';
  if (/ERR_NETWORK_CHANGED|(?:cronet_error_code|errcode):-?21\b/i.test(text)) {
    return '网络发生切换，连接已中断，请重试';
  }
  if (isOfflineNetworkError(text)) {
    return '当前无网络连接，请检查网络后重试';
  }
  if (/timeout|ERR_TIMED_OUT|(?:cronet_error_code|errcode):-?7\b/i.test(text)) {
    return isRead ? '功课读取超时，请重试' : '功课请求超时，已保留待上传内容';
  }
  return '网络连接异常，请稍后重试';
}
function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
function sameOwner(a, b) {
  return !!(a && b && a.openid === b.openid && a.studentNumber === b.studentNumber &&
    String(a.bindingVersion) === String(b.bindingVersion) && (!a.memberId || !b.memberId || a.memberId === b.memberId));
}
function assertOwner(owner) {
  if (!owner) throw error('AUTH_REQUIRED', '请先绑定本人必经账号');
  if (!sameOwner(owner, auth.getOwner())) throw error('ACCOUNT_CHANGED', '账号或绑定已变化，请切回原账号后重试');
}
function enabled(mirror) { return mirror ? config.sittingMirrorEnabled === true : config.practicesEnabled === true; }

// Keep only the latest complete, unfiltered three-day feed for each binding.
function homeFeedKey(owner) {
  if (!enabled() || !owner || !sameOwner(owner, auth.getOwner())) return null;
  return 'practice_home_feed_v1:' +
    [owner.openid, owner.studentNumber, owner.bindingVersion].map(encodeURIComponent).join(':');
}
function getCachedHomeFeed(owner, practiceDate) {
  try {
    const key = homeFeedKey(owner);
    const stored = key && wx.getStorageSync(key);
    if (!isDateLabel(practiceDate) || !isDateLabel(stored?.date) || !Array.isArray(stored.records)) return null;
    const recentStart = addDays(practiceDate, -2);
    if (stored.date < recentStart || stored.date > practiceDate) return null;
    if (!stored.records.every(row => row && row.id != null && typeof row.type === 'string' &&
      (row.content == null || typeof row.content === 'string') &&
      (row.reflection == null || typeof row.reflection === 'string'))) return null;
    const sameDay = stored.date === practiceDate;
    if (!sameDay) {
      return { date: stored.date, records: stored.records, sameDay: false };
    }
    const cards = stored.cards;
    if (cards && (!Array.isArray(cards) || !cards.every(card => card && typeof card.type === 'string' &&
        Number.isFinite(card.value) && Number.isFinite(card.records)))) return null;
    return { ...stored, sameDay: true };
  } catch (_) { return null; }
}
function clearHomeFeed(owner) {
  try {
    const key = homeFeedKey(owner);
    if (key) wx.removeStorageSync(key);
  } catch (_) {}
}
function cacheHomeFeed(owner, practiceDate, records, cards) {
  try {
    const key = homeFeedKey(owner);
    if (key && practiceDate && Array.isArray(records)) {
      wx.setStorageSync(key, { date: practiceDate, records, ...(cards ? { cards } : {}) });
    }
  } catch (_) {
    // A large replacement may exceed the storage limit. Never fall back to deleted rows.
    clearHomeFeed(owner);
  }
}

function queryString(params = {}) {
  const parts = Object.keys(params).filter(key => params[key] !== undefined && params[key] !== null && params[key] !== '')
    .map(key => `${encodeURIComponent(key)}=${encodeURIComponent(params[key])}`);
  return parts.length ? `?${parts.join('&')}` : '';
}
function retryAfter(header = {}) {
  const value = header['Retry-After'] || header['retry-after'];
  if (!value) return 0;
  if (/^\d+(\.\d+)?$/.test(String(value))) return Math.ceil(Number(value) * 1000);
  const until = Date.parse(value);
  return Number.isFinite(until) ? Math.max(0, until - Date.now()) : 0;
}
function transport(options) {
  const isRead = String(options.method || 'GET').toUpperCase() === 'GET';
  return new Promise((resolve, reject) => {
    let settled = false, task;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    const timer = setTimeout(() => {
      finish(reject, error('REQUEST_TIMEOUT', isRead ? '功课读取超时，请重试' : '功课请求超时，已保留待上传内容', { retryable: true }));
      if (task && typeof task.abort === 'function') task.abort();
    }, TIMEOUT_MS);
    try {
      task = wx.request({ ...options, timeout: TIMEOUT_MS,
        success: result => finish(resolve, result),
        fail: reason => {
          const rawErrMsg = reason && typeof reason.errMsg === 'string' ? reason.errMsg : '';
          finish(reject, error('NETWORK_ERROR', formatNetworkError(rawErrMsg, isRead), {
            retryable: true, transient: !isOfflineNetworkError(rawErrMsg), ...(rawErrMsg ? { rawErrMsg } : {})
          }));
        } });
    } catch (reason) {
      const rawErrMsg = reason && typeof reason.message === 'string' ? reason.message : '';
      finish(reject, error('NETWORK_ERROR', formatNetworkError(rawErrMsg, isRead), {
        retryable: true, transient: !isOfflineNetworkError(rawErrMsg), ...(rawErrMsg ? { rawErrMsg } : {})
      }));
    }
  });
}
async function sendWithReadRetry(options, owner, mirror) {
  const isRead = String(options.method || 'GET').toUpperCase() === 'GET';
  for (let attempt = 0; ; attempt++) {
    try {
      return await transport(options);
    } catch (reason) {
      if (!isRead || reason.code !== 'NETWORK_ERROR' || reason.transient === false || attempt >= GET_RETRY_DELAYS_MS.length) {
        throw reason;
      }
      await wait(GET_RETRY_DELAYS_MS[attempt]);
      if (!enabled(mirror)) throw error('FEATURE_DISABLED', mirror ? '静坐镜像同步暂未开放，待办已保留' : '功课记录暂未开放，待办已保留');
      assertOwner(owner);
    }
  }
}
async function request(path, { method = 'GET', payload, requestId, owner = auth.getOwner(), mirror = false } = {}) {
  if (!enabled(mirror)) throw error('FEATURE_DISABLED', mirror ? '静坐镜像同步暂未开放，待办已保留' : '功课记录暂未开放，待办已保留');
  assertOwner(owner);
  for (let refresh = 0; refresh < 2; refresh++) {
    const token = await auth.getAccessToken();
    assertOwner(owner);
    const result = await sendWithReadRetry({ url: config.baseUrl.replace(/\/$/, '') + path, method,
      ...(payload !== undefined ? { data: payload } : {}),
      header: { 'Content-Type': 'application/json', 'X-Access-Token': token,
        'X-Expected-Student-Number': owner.studentNumber, 'X-Expected-Binding-Version': String(owner.bindingVersion),
        ...(requestId ? { 'Idempotency-Key': requestId } : {}) } }, owner, mirror);
    assertOwner(owner);
    const status = Number(result.statusCode), body = result.data;
    if (status === 401 && refresh === 0) { auth.clearSession(); continue; }
    if (status === 401 && config.serviceAccessToken) {
      throw error('AUTH_UNAVAILABLE', '功课服务暂时无法连接，请稍后重试，内容已保留', { status });
    }
    // 发布顺序允许小程序先遇到尚未部署的路由。仅非 OpenAPI 格式的
    // 404 视为接口未就绪，真实记录不存在等业务 404 仍交由调用方处理。
    if (status === 404 && (!body || typeof body !== 'object' || typeof body.success !== 'boolean')) {
      throw error('API_UNAVAILABLE', '功课接口尚未就绪，待部署后自动重试，内容已保留', { status });
    }
    if (status >= 200 && status < 300 && body && body.success === true && Object.prototype.hasOwnProperty.call(body, 'data')) {
      if (method !== 'GET') {
        mutationVersion++;
        clearHomeFeed(owner);
      }
      return body.data;
    }
    if (status >= 200 && status < 300 && (!body || body.success !== false)) {
      throw error('INVALID_RESPONSE', '功课请求未收到完整确认，已保留原请求以便重试', { status, retryable: true });
    }
    const message = body && (typeof body.error === 'string' ? body.error : body.error && body.error.message) ||
      body && body.message || '功课请求未获确认，请重试';
    throw error(body && (body.code || body.error && body.error.code) || (status === 401 ? 'AUTH_REQUIRED' : `HTTP_${status}`), message,
      { status, retryAfterMs: retryAfter(result.header), retryable: status === 408 || status === 425 || status === 429 || status >= 500 || !status });
  }
}
const recordPath = type => `/api/openapi/practices/${encodeURIComponent(type)}/records`;
module.exports = {
  request, sameOwner, assertOwner, getCachedHomeFeed, cacheHomeFeed, clearHomeFeed,
  getMutationVersion: () => mutationVersion,
  feed: params => request('/api/openapi/practices/feed' + queryString(params)),
  summary: params => request('/api/openapi/practices/summary' + queryString(params)),
  list: (type, params) => request(recordPath(type) + queryString(params)),
  create: (type, payload, requestId, owner) => request(recordPath(type), { method: 'POST', payload, requestId, owner }),
  update: (type, id, payload, requestId, owner) => request(`${recordPath(type)}/${encodeURIComponent(id)}`, { method: 'PUT', payload, requestId, owner }),
  remove: (type, id, requestId, owner) => request(`${recordPath(type)}/${encodeURIComponent(id)}`, { method: 'DELETE', requestId, owner }),
  mirror: (sourceId, operation, payload, requestId, owner) => request(`/api/openapi/practices/sitting/sources/meditation/${encodeURIComponent(sourceId)}`,
    { method: operation === 'delete' ? 'DELETE' : 'PUT', payload, requestId, owner, mirror: true })
};
