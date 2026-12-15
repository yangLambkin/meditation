const config = require('./practiceConfig.js');
const profileCache = require('./profileCache.js');

function failure(code, message) { return Object.assign(new Error(message), { code }); }

function sameBinding(left, right) {
  return left.bijingBound === right.bijingBound && (!left.bijingBound ||
    String(left.bijingStudentNumber || '').trim().toUpperCase() === String(right.bijingStudentNumber || '').trim().toUpperCase() &&
    String(left.bijingBindingVersion || '') === String(right.bijingBindingVersion || ''));
}

// This is local queue ownership, not server-verified personal authorization.
// All new requests pass through this module so login can replace the shared
// service credential without changing forms, queries or persisted tasks.
function getOwner() {
  try {
    const openid = wx.getStorageSync('userOpenId');
    if (!openid || typeof openid !== 'string') return null;
    const profile = wx.getStorageSync('userInfo') || {};
    const cached = wx.getStorageSync(`bijingStatus_${openid}`);
    const profileOpenid = profile._openid || profile.openid;
    if (profileOpenid && profileOpenid !== openid) return null;
    const binding = cached && cached.account === openid && cached.binding
      ? cached.binding : profile;
    // A partially saved bind/unbind must pause rather than reuse an old owner.
    if (binding !== profile && typeof profile.bijingBound === 'boolean' &&
        !sameBinding(profile, binding)) return null;
    const confirmed = profileCache.getConfirmedBijingBinding(openid);
    if (confirmed && !sameBinding(binding, confirmed)) return null;
    if (binding.bijingBound !== true || typeof binding.bijingStudentNumber !== 'string' ||
        !binding.bijingStudentNumber.trim()) return null;
    return { openid, studentNumber: binding.bijingStudentNumber.trim().toUpperCase(),
      bindingVersion: typeof binding.bijingBindingVersion === 'string' ? binding.bijingBindingVersion : '' };
  } catch (_) { return null; }
}

function bindingSnapshot() {
  const account = profileCache.currentAccount();
  const profile = profileCache.readProfile();
  return JSON.stringify([account, profile._openid || profile.openid || '', profile.bijingBound,
    profile.bijingStudentNumber, profile.bijingBindingVersion, wx.getStorageSync(`bijingStatus_${account}`),
    profileCache.getConfirmedBijingBinding(account)]);
}

function hasCachedUnboundBinding(account) {
  if (!account || !profileCache.isCurrentAccount(account)) return false;
  const profile = profileCache.readProfile();
  const profileAccount = profile._openid || profile.openid;
  if (profileAccount && profileAccount !== account) return false;
  const cached = wx.getStorageSync(`bijingStatus_${account}`);
  const bindings = [profileCache.getConfirmedBijingBinding(account), cached && cached.account === account && cached.binding];
  if (profileAccount === account) bindings.push(profile);
  return bindings.some(binding => binding && binding.bijingBound === false) &&
    ![...bindings, profile].some(binding => binding && (binding.bijingBound === true || binding.bijingStudentNumber));
}

// Login only saves display fields. Recover the server binding before deciding
// that a student needs to bind again, without overwriting a newer local change.
async function restoreDataBinding(account, isCurrent = () => true) {
  const cloudApi = require('./cloudApi.js');
  const snapshot = bindingSnapshot();
  let timer;
  let response;
  try {
    response = await Promise.race([
      cloudApi.callCloudFunction('meditationManager', { type: 'getUserProfile', openid: account }),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('学号绑定状态加载超时，请重试')), 10000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (!isCurrent() || !profileCache.isCurrentAccount(account) || snapshot !== bindingSnapshot()) {
    throw new Error('账号或绑定已变化，请重试');
  }
  const result = response && response.result;
  const profile = result && result.data;
  if (!result || result.success !== true || !(profile === null || profile && typeof profile === 'object' && !Array.isArray(profile))) {
    throw new Error(result && result.error || '学号绑定状态加载失败，请重试');
  }
  if (profile && (profile._openid || profile.openid) && (profile._openid || profile.openid) !== account) {
    throw new Error('账号资料不匹配，请重新登录');
  }
  const bound = !!(profile && profile.bijingBound === true &&
    typeof profile.bijingStudentNumber === 'string' && profile.bijingStudentNumber.trim());
  const binding = { bijingBound: bound, bijingStudentNumber: bound ? profile.bijingStudentNumber.trim().toUpperCase() : '',
    bijingBindingVersion: bound ? profile.bijingBindingVersion || null : null };
  profileCache.rememberBijingBinding(binding, account);
  profileCache.updateProfile({ ...binding, _openid: account }, account);
  wx.setStorageSync(`bijingStatus_${account}`, { account, updatedAt: Date.now(), binding });
  return getOwner();
}

async function authorize() {
  const owner = getOwner();
  if (!owner) throw failure('AUTH_REQUIRED', '请先在「我」中登录并绑定学号');
  if (!config.serviceAccessToken) throw failure('AUTH_UNAVAILABLE', '功课接口凭证尚未配置');
  return owner;
}

async function getAccessToken() {
  await authorize();
  return config.serviceAccessToken;
}

// The temporary shared credential has no per-user cached session to clear.
function clearSession() {}

module.exports = { getOwner, restoreDataBinding, hasCachedUnboundBinding, authorize, getAccessToken, clearSession };
