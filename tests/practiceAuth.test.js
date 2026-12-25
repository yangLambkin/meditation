const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function harness() {
  const values = { userOpenId: 'wechat-a', userInfo: { bijingBound: true, bijingStudentNumber: ' bj001 ', bijingBindingVersion: 'version-a' } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../miniprogram/utils/practiceAuth.js'), 'utf8'), {
    module, exports: module.exports, wx: { getStorageSync: key => values[key] },
    require: name => name === './profileCache.js' ? { getConfirmedBijingBinding: () => null }
      : { serviceAccessToken: 'test-credential' },
  });
  return { values, auth: module.exports };
}

test('temporary direct access uses the current local binding and isolated credential configuration', async () => {
  const { values, auth } = harness();
  const owner = await auth.authorize();
  assert.equal(owner.openid, 'wechat-a');
  assert.equal(owner.studentNumber, 'BJ001');
  assert.equal(owner.bindingVersion, 'version-a');
  assert.equal(await auth.getAccessToken(), 'test-credential');
  values.userInfo.bijingBound = false;
  await assert.rejects(auth.getAccessToken(), { code: 'AUTH_REQUIRED' });
});

test('stale profiles and contradictory bind/unbind caches cannot create a new queue owner', () => {
  const { values, auth } = harness();
  values.userInfo._openid = 'wechat-b';
  assert.equal(auth.getOwner(), null);
  delete values.userInfo._openid;
  values.bijingStatus_wechat_a = undefined;
  values['bijingStatus_wechat-a'] = { account: 'wechat-a', binding: { bijingBound: true, bijingStudentNumber: 'BJ001', bijingBindingVersion: 'version-old' } };
  assert.equal(auth.getOwner(), null);
  values['bijingStatus_wechat-a'].binding.bijingBindingVersion = 'version-a';
  assert.equal(auth.getOwner().bindingVersion, 'version-a');
  values.userInfo.bijingBound = false;
  assert.equal(auth.getOwner(), null);
  values.userInfo.bijingBound = true;
  values['bijingStatus_wechat-a'].binding.bijingBound = false;
  assert.equal(auth.getOwner(), null);
});

test('a missing account or failed storage read pauses authorization', async () => {
  const { values, auth } = harness();
  delete values.userOpenId;
  assert.equal(auth.getOwner(), null);
  await assert.rejects(auth.authorize(), { code: 'AUTH_REQUIRED' });
});

function bindingHarness(options = {}) {
  const profileVersion = Object.hasOwn(options, 'profileVersion') ? options.profileVersion : 'version-old';
  const serverVersion = options.serverVersion || 'version-new';
  const account = 'oz-account';
  const binding = version => ({ bijingBound: true, bijingStudentNumber: 'BJ001',
    ...(version === undefined ? {} : { bijingBindingVersion: version }) });
  const values = {
    userOpenId: account,
    userInfo: { _openid: account, nickName: '保留昵称', avatarUrl: 'cloud://avatar', ...binding(profileVersion) },
    userLoginData: { openid: account, userInfo: {} },
    [`bijingStatus_${account}`]: { account, updatedAt: Date.now(), binding: binding(profileVersion) }
  };
  const writeFailures = new Set();
  const calls = [];
  let serverProfile = binding(serverVersion);
  let pendingResponse;
  const wx = {
    getStorageSync: key => structuredClone(values[key]),
    setStorageSync(key, value) {
      if (writeFailures.has(key)) throw new Error('temporary storage failure');
      values[key] = structuredClone(value);
    },
    showLoading() {}, hideLoading() {}, showToast() {},
    showModal(options) { options.success({ confirm: true }); }
  };
  function loadUtility(name, dependencies) {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../miniprogram/utils', name), 'utf8'), {
      module, exports: module.exports, wx, require: name => dependencies[name]
    });
    return module.exports;
  }
  const config = { serviceAccessToken: 'test-credential', practicesEnabled: true };
  const profileCache = loadUtility('profileCache.js', {});
  const auth = loadUtility('practiceAuth.js', { './practiceConfig.js': config, './profileCache.js': profileCache });
  const api = loadUtility('practiceApi.js', { './practiceConfig.js': config, './practiceAuth.js': auth });
  let definition;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../miniprogram/pages/me/me.js'), 'utf8'), {
    Page: value => { definition = value; }, wx, getApp: () => null, console: { error() {} },
    require(name) {
      if (name.endsWith('profileCache.js')) return profileCache;
      if (name.endsWith('checkin.js')) return { isUserLoggedIn: () => true };
      if (name.endsWith('bijingApi.js')) return {
        bindBijing: async studentNumber => ({ success: true, data: {
          studentNumber, bindingVersion: serverProfile.bijingBindingVersion
        } }),
        unbindBijing: async () => ({ success: true })
      };
      if (name.endsWith('cloudApi.js')) return { callCloudFunction: async (...args) => {
        calls.push(args);
        return pendingResponse ? pendingResponse() : { result: { success: true, data: serverProfile } };
      } };
      return {};
    }
  });
  const openPage = () => ({ ...definition, data: structuredClone(definition.data),
    setData(values) { Object.assign(this.data, values); } });
  return { account, values, calls, auth, api, writeFailures, page: openPage(), openPage,
    setServerProfile(value) { serverProfile = value; },
    deferResponse() {
      let resolve;
      const response = new Promise(done => { resolve = done; });
      pendingResponse = () => response;
      return resolve;
    }
  };
}

test('offline reminder accepts explicit unbound data only for the current account with no conflicting binding', () => {
  const h = bindingHarness();
  const unbound = { bijingBound: false, bijingStudentNumber: '' };
  h.values.userInfo = { nickName: '同学' };
  delete h.values[`bijingStatus_${h.account}`];
  assert.equal(h.auth.hasCachedUnboundBinding(h.account), false);
  h.values.userInfo = { ...unbound, _openid: 'another-account' };
  h.values[`bijingStatus_${h.account}`] = { account: h.account, binding: unbound };
  assert.equal(h.auth.hasCachedUnboundBinding(h.account), false);
  h.values.userInfo._openid = h.account;
  assert.equal(h.auth.hasCachedUnboundBinding(h.account), true);
  assert.equal(h.auth.hasCachedUnboundBinding('another-account'), false);
  h.values.userInfo.bijingBound = true;
  assert.equal(h.auth.hasCachedUnboundBinding(h.account), false);
});

for (const reopen of [false, true]) {
test(`a confirmed binding pauses the old owner when both persistent cache writes fail${reopen ? ' and recovers on a recreated page' : ''}`, async () => {
  const h = bindingHarness(), previousOwner = h.auth.getOwner();
  h.writeFailures.add('userInfo');
  h.writeFailures.add(`bijingStatus_${h.account}`);
  await h.page.loadBijingStatus({ force: true });
  assert.equal(h.values.userInfo.bijingBindingVersion, 'version-old');
  assert.equal(h.values[`bijingStatus_${h.account}`].binding.bijingBindingVersion, 'version-old');
  assert.equal(h.page.data.bijingBindingVersion, 'version-new');
  assert.equal(h.auth.getOwner(), null, 'matching persisted caches cannot override a newer server confirmation');
  assert.throws(() => h.api.assertOwner(previousOwner), { code: 'ACCOUNT_CHANGED' });
  h.writeFailures.clear();
  const page = reopen ? h.openPage() : h.page;
  await page.loadBijingStatus();
  assert.equal(h.calls.length, 2);
  assert.equal(h.auth.getOwner().bindingVersion, 'version-new');
  assert.throws(() => h.api.assertOwner(previousOwner), { code: 'ACCOUNT_CHANGED' });
});
}

test('successful unbind and rebind advance the confirmation barrier even after both unbind cache writes fail', async () => {
  const h = bindingHarness();
  await h.page.loadBijingStatus({ force: true });
  const previousOwner = h.auth.getOwner();
  h.writeFailures.add('userInfo');
  h.writeFailures.add(`bijingStatus_${h.account}`);
  await h.page.unbindBijing();
  assert.equal(h.page.data.bijingBound, false);
  assert.equal(h.values.userInfo.bijingBound, true);
  assert.equal(h.auth.getOwner(), null, 'a confirmed unbind immediately pauses the persisted bound owner');
  h.writeFailures.clear();
  h.setServerProfile({ bijingBound: true, bijingStudentNumber: 'BJ001', bijingBindingVersion: 'rebound-version' });
  await h.page.doBindBijing('BJ001');
  assert.equal(h.auth.getOwner().bindingVersion, 'rebound-version', 'a new confirmed bind replaces the unbound barrier');
  assert.throws(() => h.api.assertOwner(previousOwner), { code: 'ACCOUNT_CHANGED' });
});

test('a failed binding-cache save only pauses its own account when switching away and back', async () => {
  const h = bindingHarness();
  const previousProfile = structuredClone(h.values.userInfo);
  h.writeFailures.add('userInfo');
  h.writeFailures.add(`bijingStatus_${h.account}`);
  await h.page.loadBijingStatus({ force: true });
  h.values.userOpenId = 'oz-next';
  h.values.userInfo = { _openid: 'oz-next', bijingBound: true,
    bijingStudentNumber: 'BJ002', bijingBindingVersion: 'next-version' };
  assert.equal(h.auth.getOwner().studentNumber, 'BJ002');
  h.values.userOpenId = h.account;
  h.values.userInfo = previousProfile;
  assert.equal(h.auth.getOwner(), null, 'returning to the old account cannot reuse its stale persisted version');
});

for (const [label, profileVersion] of [['remote rebind', 'version-old'], ['legacy binding migration', undefined]]) {
  test(`confirmed ${label} converges both caches while rejecting the prior task owner`, async () => {
    const h = bindingHarness({ profileVersion });
    const previousOwner = h.auth.getOwner();
    assert.equal(previousOwner.bindingVersion, profileVersion || '');
    await h.page.loadBijingStatus({ force: true });
    const owner = h.auth.getOwner();
    assert.equal(owner.bindingVersion, 'version-new');
    assert.equal(h.values.userInfo.bijingBindingVersion, 'version-new');
    assert.equal(h.values.userLoginData.userInfo.bijingBindingVersion, 'version-new');
    assert.equal(h.values.userInfo.nickName, '保留昵称');
    assert.equal(h.values.userInfo.avatarUrl, 'cloud://avatar');
    assert.equal(h.page.data.bijingBindingVersion, 'version-new');
    assert.throws(() => h.api.assertOwner(previousOwner), { code: 'ACCOUNT_CHANGED' });
    assert.doesNotThrow(() => h.api.assertOwner(owner));
    await h.page.loadBijingStatus();
    assert.equal(h.calls.length, 1, 'converged fresh caches still avoid duplicate server requests');
  });
}

test('contradictory fresh caches pause ownership until another authoritative confirmation', async () => {
  const h = bindingHarness();
  h.values[`bijingStatus_${h.account}`].binding.bijingBindingVersion = 'unconfirmed-version';
  const resolve = h.deferResponse();
  const reading = h.page.loadBijingStatus();
  assert.equal(h.calls.length, 1, 'a fresh display cache cannot suppress reconciliation');
  assert.equal(h.auth.getOwner(), null);
  assert.equal(h.values.userInfo.bijingBindingVersion, 'version-old');
  resolve({ result: { success: true, data: {
    bijingBound: true, bijingStudentNumber: 'BJ001', bijingBindingVersion: 'confirmed-version'
  } } });
  await reading;
  assert.equal(h.auth.getOwner().bindingVersion, 'confirmed-version');
});

for (const failure of ['profile', 'status']) {
  for (const reopen of [false, true]) {
    test(`${failure} cache write failure recovers after server confirmation${reopen ? ' on a recreated page' : ''}`, async () => {
      const h = bindingHarness();
      const key = failure === 'profile' ? 'userInfo' : `bijingStatus_${h.account}`;
      h.writeFailures.add(key);
      await h.page.loadBijingStatus({ force: true });
      assert.equal(h.page.data.bijingBindingVersion, 'version-new');
      assert.equal(h.auth.getOwner(), null, 'partially saved binding cannot authorize requests');
      h.writeFailures.clear();
      const page = reopen ? h.openPage() : h.page;
      await page.loadBijingStatus();
      assert.equal(h.calls.length, 2, 'recovery rechecks the server even while the display cache is fresh');
      assert.equal(h.auth.getOwner().bindingVersion, 'version-new');
      assert.equal(h.values.userInfo.bijingBindingVersion, 'version-new');
      assert.equal(h.values[`bijingStatus_${h.account}`].binding.bijingBindingVersion, 'version-new');
    });
  }
}

test('an account change discards a late binding confirmation before writing either cache', async () => {
  const h = bindingHarness();
  const resolve = h.deferResponse();
  const reading = h.page.loadBijingStatus({ force: true });
  h.values.userOpenId = 'oz-next';
  h.values.userInfo = { _openid: 'oz-next', bijingBound: true,
    bijingStudentNumber: 'BJ002', bijingBindingVersion: 'next-version' };
  resolve({ result: { success: true, data: {
    bijingBound: true, bijingStudentNumber: 'BJ001', bijingBindingVersion: 'version-new'
  } } });
  await reading;
  assert.equal(h.values.userInfo.bijingBindingVersion, 'next-version');
  assert.equal(h.values[`bijingStatus_${h.account}`].binding.bijingBindingVersion, 'version-old');
  assert.equal(h.values['bijingStatus_oz-next'], undefined);
  assert.equal(h.auth.getOwner().studentNumber, 'BJ002');
});

function guestSessionHarness(options = {}) {
  const values = structuredClone(options.storage || { localUserId: 'local_keep_me', userOpenId: 'local_keep_me' });
  const calls = { cloud: [], migrated: [], alerts: 0, tabBars: 0, backups: 0, uploads: 0, practices: 0 };
  let pages = options.pages || [{ route: 'pages/index/index' }];
  let serverReply = options.serverReply;
  let pendingResponse;
  let now = Date.parse('2026-12-25T12:00:00Z');
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const wx = {
    getStorageSync: key => structuredClone(values[key]),
    setStorageSync: (key, value) => { values[key] = structuredClone(value); }
  };
  const app = {
    refreshSyncAlert: () => { calls.alerts++; },
    refreshTabBars: () => { calls.tabBars++; },
    refreshRecordBackups: () => { calls.backups++; },
    resumeRecordBackups: () => { calls.uploads++; },
    resumePracticeRecords: () => { calls.practices++; }
  };
  function loadUtility(name, dependencies) {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../miniprogram/utils', name), 'utf8'), {
      module, exports: module.exports, wx, Date: Clock, setTimeout, clearTimeout,
      getApp: () => app, getCurrentPages: () => pages,
      require: dep => dependencies[dep]
    });
    return module.exports;
  }
  const config = { serviceAccessToken: 'test-credential', practicesEnabled: true };
  const profileCache = loadUtility('profileCache.js', {});
  const auth = loadUtility('practiceAuth.js', {
    './practiceConfig.js': config,
    './profileCache.js': profileCache,
    './cloudApi.js': {
      callCloudFunction: async (...args) => {
        calls.cloud.push(args);
        if (pendingResponse) return pendingResponse();
        return typeof serverReply === 'function' ? serverReply(...args) : serverReply;
      }
    },
    './badgeManager.js': {
      migrateBadges: (from, to) => calls.migrated.push([from, to])
    }
  });
  return {
    values, calls, auth, profileCache,
    setPages(next) { pages = next; },
    setServerReply(next) { serverReply = next; },
    advance(ms) { now += ms; },
    deferResponse() {
      let resolve, reject;
      const response = new Promise((yes, no) => { resolve = yes; reject = no; });
      pendingResponse = () => { pendingResponse = null; return response; };
      return { resolve, reject };
    }
  };
}

test('restoreSessionFromCloud recovers a bound cloud account after storage reset without touching localUserId', async () => {
  const h = guestSessionHarness({
    storage: { localUserId: 'local_123', userOpenId: 'local_123' },
    serverReply: {
      result: {
        success: true,
        data: {
          _openid: 'oz-returning',
          nickName: '老用户',
          avatarUrl: 'cloud://avatar-returning',
          bijingBound: true,
          bijingStudentNumber: ' bj2401 ',
          bijingBindingVersion: 'v2'
        }
      }
    }
  });
  const result = await h.auth.restoreSessionFromCloud();
  assert.equal(result.status, 'restored');
  assert.equal(result.account, 'oz-returning');
  assert.equal(result.bound, true);
  assert.deepEqual(structuredClone(result.owner), { openid: 'oz-returning', studentNumber: 'BJ2401', bindingVersion: 'v2' });
  assert.equal(h.values.localUserId, 'local_123');
  assert.equal(h.values.userOpenId, 'oz-returning');
  assert.equal(h.values.userNickname, '老用户');
  assert.equal(h.values.userInfo.nickName, '老用户');
  assert.equal(h.values.userInfo.avatarUrl, 'cloud://avatar-returning');
  assert.equal(h.values.userInfo.bijingBound, true);
  assert.equal(h.values.userInfo.bijingStudentNumber, 'BJ2401');
  assert.equal(h.values.userLoginData.openid, 'oz-returning');
  assert.equal(h.values['bijingStatus_oz-returning'].binding.bijingBound, true);
  assert.deepEqual(h.calls.migrated, [['local_123', 'oz-returning']]);
  assert.equal(h.calls.alerts, 1);
  assert.equal(h.calls.tabBars, 1);
  assert.equal(h.calls.backups, 1);
});

test('restoreSessionFromCloud caches confirmed new guests within TTL, deduplicates flights, and supports force retry', async () => {
  const h = guestSessionHarness({
    storage: { userOpenId: '' },
    serverReply: { result: { success: true, data: null } }
  });
  const pending = h.deferResponse();
  const [first, second] = [h.auth.restoreSessionFromCloud(), h.auth.restoreSessionFromCloud()];
  assert.equal(h.calls.cloud.length, 1);
  pending.resolve({ result: { success: true, data: null } });
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.status, 'guest');
  assert.equal(r2.status, 'guest');
  const cached = await h.auth.restoreSessionFromCloud();
  assert.equal(cached.status, 'guest');
  assert.equal(h.calls.cloud.length, 1);
  const forced = await h.auth.restoreSessionFromCloud({ force: true });
  assert.equal(forced.status, 'guest');
  assert.equal(h.calls.cloud.length, 2);
  h.advance(5 * 60 * 1000 + 1);
  await h.auth.restoreSessionFromCloud();
  assert.equal(h.calls.cloud.length, 3);
});

test('restoreSessionFromCloud defers committing on the profile page and aborts if manual login started in flight', async () => {
  const h = guestSessionHarness({
    storage: { userOpenId: 'local_123' },
    pages: [{ route: 'pages/profile/profile' }],
    serverReply: {
      result: {
        success: true,
        data: { _openid: 'oz-returning', bijingBound: true, bijingStudentNumber: 'BJ001', bijingBindingVersion: 'v1' }
      }
    }
  });
  const deferredResult = await h.auth.restoreSessionFromCloud();
  assert.equal(deferredResult.status, 'deferred');
  assert.equal(deferredResult.bound, true);
  assert.equal(h.values.userOpenId, 'local_123');

  h.setPages([{ route: 'pages/index/index' }]);
  const pending = h.deferResponse();
  const restoring = h.auth.restoreSessionFromCloud();
  h.profileCache.beginProfileRequest({ nickName: '手动填写中' }, 'local_123');
  pending.resolve({
    result: {
      success: true,
      data: { _openid: 'oz-returning', nickName: '云端旧名', bijingBound: true, bijingStudentNumber: 'BJ001', bijingBindingVersion: 'v1' }
    }
  });
  await assert.rejects(restoring, /账号或绑定已变化/);
  assert.equal(h.values.userOpenId, 'local_123');
});

test('restoreSessionFromCloud handles empty-to-local guest initialization during an in-flight probe', async () => {
  const h = guestSessionHarness({ storage: {} });
  const pending = h.deferResponse();
  const restoring = h.auth.restoreSessionFromCloud();
  h.values.localUserId = 'local_init';
  h.values.userOpenId = 'local_init';
  pending.resolve({
    result: {
      success: true,
      data: { _openid: 'oz-returning', nickName: '老用户', bijingBound: true, bijingStudentNumber: 'BJ999', bijingBindingVersion: 'v3' }
    }
  });
  const result = await restoring;
  assert.equal(result.status, 'restored');
  assert.equal(h.values.userOpenId, 'oz-returning');
  assert.equal(h.values.localUserId, 'local_init');
  assert.deepEqual(h.calls.migrated, [['local_init', 'oz-returning']]);
});
