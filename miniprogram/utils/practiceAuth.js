const config = require('./practiceConfig.js');
const profileCache = require('./profileCache.js');

const GUEST_ABSENT_TTL = 5 * 60 * 1000;
const RESTORE_PROFILE_FIELDS = [
  'nickName', 'avatarUrl', 'isCustomAvatar', 'profileComplete', 'dataSource',
  'migrationStatus', 'gender', 'country', 'province', 'city'
];

let pendingGuestFetch = null;
let guestAbsent = null;

function failure(code, message) { return Object.assign(new Error(message), { code }); }

function isGuestAccount(account) {
  return !account || typeof account !== 'string' || /^(local_|guest)/.test(account);
}

function isProfilePageActive() {
  try {
    const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
    const top = pages && pages[pages.length - 1];
    return !!(top && top.route === 'pages/profile/profile');
  } catch (_) {
    return false;
  }
}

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

async function fetchCloudProfile(payload) {
  const cloudApi = require('./cloudApi.js');
  let timer;
  let response;
  try {
    response = await Promise.race([
      cloudApi.callCloudFunction('meditationManager', payload),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('学号绑定状态加载超时，请重试')), 10000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
  const result = response && response.result;
  const profile = result && result.data;
  if (!result || result.success !== true || !(profile === null || profile && typeof profile === 'object' && !Array.isArray(profile))) {
    throw new Error(result && result.error || '学号绑定状态加载失败，请重试');
  }
  return profile;
}

function fetchGuestProfile() {
  if (pendingGuestFetch) return pendingGuestFetch;
  const request = fetchCloudProfile({ type: 'getUserProfile' });
  pendingGuestFetch = request;
  request.then(
    () => { if (pendingGuestFetch === request) pendingGuestFetch = null; },
    () => { if (pendingGuestFetch === request) pendingGuestFetch = null; }
  );
  return request;
}

function extractBinding(profile) {
  const bound = !!(profile && profile.bijingBound === true &&
    typeof profile.bijingStudentNumber === 'string' && profile.bijingStudentNumber.trim());
  return {
    bound,
    binding: {
      bijingBound: bound,
      bijingStudentNumber: bound ? profile.bijingStudentNumber.trim().toUpperCase() : '',
      bijingBindingVersion: bound ? profile.bijingBindingVersion || null : null
    }
  };
}

// Login only saves display fields. Recover the server binding before deciding
// that a student needs to bind again, without overwriting a newer local change.
async function restoreDataBinding(account, isCurrent = () => true) {
  const snapshot = bindingSnapshot();
  const profile = await fetchCloudProfile({ type: 'getUserProfile', openid: account });
  if (!isCurrent() || !profileCache.isCurrentAccount(account) || snapshot !== bindingSnapshot()) {
    throw new Error('账号或绑定已变化，请重试');
  }
  if (profile && (profile._openid || profile.openid) && (profile._openid || profile.openid) !== account) {
    throw new Error('账号资料不匹配，请重新登录');
  }
  const { binding } = extractBinding(profile);
  profileCache.rememberBijingBinding(binding, account);
  profileCache.updateProfile({ ...binding, _openid: account }, account);
  wx.setStorageSync(`bijingStatus_${account}`, { account, updatedAt: Date.now(), binding });
  return getOwner();
}

// When local storage is cleared or reset, silently check whether this WeChat
// account already has a cloud profile before treating the user as a new guest.
async function restoreSessionFromCloud({ force = false, commit = true } = {}) {
  const startingAccount = profileCache.currentAccount();
  if (!isGuestAccount(startingAccount)) {
    const owner = getOwner();
    return { status: 'signed_in', account: startingAccount, bound: !!owner, owner };
  }
  if (!force && guestAbsent && guestAbsent.account === startingAccount &&
      Date.now() - guestAbsent.at >= 0 && Date.now() - guestAbsent.at < GUEST_ABSENT_TTL) {
    return { status: 'guest', account: startingAccount, bound: false, owner: null };
  }
  const startingPendingRevision = profileCache.pendingSnapshot(startingAccount).revision;
  const profile = await fetchGuestProfile();
  if (profile === null) {
    const current = profileCache.currentAccount();
    if (isGuestAccount(current)) guestAbsent = { account: current, at: Date.now() };
    return { status: 'guest', account: current, bound: false, owner: null };
  }
  const rawOpenid = profile._openid || profile.openid;
  if (typeof rawOpenid !== 'string' || !rawOpenid.trim() || isGuestAccount(rawOpenid.trim())) {
    throw new Error('账号资料不匹配，请重新登录');
  }
  const account = rawOpenid.trim();
  const { bound, binding } = extractBinding(profile);
  if (!commit || isProfilePageActive()) {
    return { status: 'deferred', account, bound, owner: null };
  }
  const current = profileCache.currentAccount();
  if (current === account) {
    return { status: 'restored', account, bound, owner: getOwner() };
  }
  if (!isGuestAccount(current) ||
      (current !== startingAccount && (startingAccount !== '' || profileCache.pendingSnapshot(current).revision !== 0)) ||
      profileCache.pendingSnapshot(startingAccount).revision !== startingPendingRevision) {
    throw new Error('账号或绑定已变化，请重试');
  }
  const displayPatch = {};
  for (const field of RESTORE_PROFILE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(profile, field) && profile[field] !== undefined) {
      displayPatch[field] = profile[field];
    }
  }
  guestAbsent = null;
  wx.setStorageSync('userOpenId', account);
  profileCache.rememberBijingBinding(binding, account);
  const existingInfo = wx.getStorageSync('userInfo') || {};
  const existingOwner = existingInfo._openid || existingInfo.openid;
  if (existingOwner && existingOwner !== account) {
    wx.setStorageSync('userInfo', {});
    try { wx.setStorageSync('userNickname', ''); } catch (_) {}
  }
  const saved = profileCache.updateProfile({ ...displayPatch, ...binding, _openid: account }, account);
  try {
    const previousLogin = wx.getStorageSync('userLoginData') || {};
    wx.setStorageSync('userLoginData', {
      ...(previousLogin.openid === account ? previousLogin : {}),
      openid: account,
      userInfo: saved,
      loginTime: previousLogin.openid === account && previousLogin.loginTime
        ? previousLogin.loginTime : new Date().toISOString(),
      profileVersion: '2.0'
    });
  } catch (_) {}
  wx.setStorageSync(`bijingStatus_${account}`, { account, updatedAt: Date.now(), binding });
  try {
    require('./badgeManager.js').migrateBadges(current || startingAccount, account);
  } catch (_) {}
  try {
    const app = typeof getApp === 'function' ? getApp() : null;
    if (app && typeof app.refreshSyncAlert === 'function') app.refreshSyncAlert({ force: true });
    if (app && typeof app.refreshTabBars === 'function') app.refreshTabBars();
    if (app && typeof app.refreshRecordBackups === 'function') app.refreshRecordBackups();
    if (app && typeof app.resumeRecordBackups === 'function') app.resumeRecordBackups();
    if (app && typeof app.resumePracticeRecords === 'function') app.resumePracticeRecords();
  } catch (_) {}
  return { status: 'restored', account, bound, owner: getOwner() };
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
function clearSession() {
  guestAbsent = null;
}

module.exports = {
  getOwner, isGuestAccount, restoreDataBinding, restoreSessionFromCloud,
  hasCachedUnboundBinding, authorize, getAccessToken, clearSession
};
