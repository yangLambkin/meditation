const root = '/api/openapi/practices/custom';

function endpoint({ action, practiceId, entryId }) {
  const validId = id => Number.isSafeInteger(id) && id > 0;
  if (action === 'list') return ['GET', root];
  if (action === 'createPractice') return ['POST', root];
  if (!validId(practiceId)) return null;
  const practice = root + '/' + practiceId;
  if (action === 'updatePractice') return ['PUT', practice];
  const entries = practice + '/entries';
  if (action === 'entries') return ['GET', entries];
  if (action === 'createEntry') return ['POST', entries];
  if (!validId(entryId)) return null;
  if (action === 'updateEntry') return ['PUT', entries + '/' + entryId];
  if (action === 'deleteEntry') return ['DELETE', entries + '/' + entryId];
  return null;
}

async function customPractices(event, { openid, bindings, axios, getApiBase, getAccessToken }) {
  const stale = { success: false, code: 'BINDING_INVALID', error: '学号绑定已变化，请在「我」中确认绑定' };
  if (!openid || openid !== event.expectedOpenid) return stale;
  const route = endpoint(event);
  if (!route) return { success: false, status: 400, error: '自定义功课操作无效' };
  const [method, path] = route;
  const writing = method !== 'GET';
  if (writing && (typeof event.requestId !== 'string' || !/^[!-~]{8,128}$/.test(event.requestId))) {
    return { success: false, status: 400, error: '缺少有效的提交标识' };
  }
  const resolveStudent = () => bindings.resolveBoundStudent(openid, event.expectedStudentNumber, event.expectedBindingVersion);
  try {
    const studentNumber = await resolveStudent();
    if (!studentNumber) return stale;
    // Only forward operations on this member's custom resources. Host, path,
    // credentials and actor identity are never taken from the request body.
    const params = {};
    const queryFields = event.action === 'list' ? ['status'] : ['month', 'date', 'page', 'pageSize'];
    if (!writing) {
      for (const key of queryFields) {
        const value = event.query && event.query[key];
        if (typeof value === 'string' || typeof value === 'number') params[key] = value;
      }
    }
    const response = await axios.request({
      url: getApiBase().replace(/\/$/, '') + path, method, params,
      ...(method === 'POST' || method === 'PUT' ? { data: event.payload } : {}),
      headers: {
        'X-Access-Token': getAccessToken(),
        'X-Expected-Student-Number': studentNumber,
        ...(writing ? { 'Idempotency-Key': event.requestId } : {})
      },
      timeout: 10000, maxRedirects: 0, validateStatus: () => true
    });
    if (await resolveStudent() !== studentNumber) return stale;
    const { status, data } = response;
    if (status >= 200 && status < 300 && data && data.success === true && data.data != null) {
      return { success: true, data: data.data };
    }
    if (status === 403 && data && data.success === false) return stale;
    if ([400, 404, 409, 422].includes(status) && data && data.success === false) {
      return { success: false, status, error: data.message || '功课信息无效，请刷新后重试' };
    }
    return { success: false, code: 'API_UNAVAILABLE', error: '自定义功课暂时无法访问，请稍后重试' };
  } catch (_) {
    return { success: false, code: 'REQUEST_FAILED', error: '未收到自定义功课服务确认，请重试' };
  }
}

module.exports = { customPractices };
