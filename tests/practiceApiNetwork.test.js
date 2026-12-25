const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const filename = path.join(__dirname, '../miniprogram/utils/practiceApi.js');
const source = fs.readFileSync(filename, 'utf8');
const OWNER = { openid: 'alice', studentNumber: 'A1', bindingVersion: 'v1' };
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup({ request } = {}) {
  let owner = { ...OWNER };
  let now = Date.parse('2026-12-25T13:47:00+08:00');
  let nextTimerId = 0;
  const timers = new Map();
  const waits = [];
  const requests = [];
  const storage = new Map();
  const config = { baseUrl: 'https://data.bijing.life', practicesEnabled: true, sittingMirrorEnabled: true, serviceAccessToken: 'tok' };
  const auth = { getOwner: () => owner && { ...owner }, getAccessToken: async () => 'tok', clearSession() {} };
  const wx = {
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key),
    request(options) {
      requests.push(options);
      if (request) request(options, requests.length);
      else options.success({ statusCode: 200, data: { success: true, data: { records: [] } } });
      return { abort() {} };
    }
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, exports: module.exports, wx,
    setTimeout(callback, ms) {
      const id = ++nextTimerId;
      timers.set(id, { due: now + ms, callback, ms });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    require: name => name === './practiceAuth.js' ? auth : config
  }, { filename });
  return {
    api: module.exports,
    requests,
    waits,
    setOwner(next) { owner = next ? { ...next } : null; },
    async settle(promise) {
      let done = false, value, error;
      promise.then(res => { done = true; value = res; }, err => { done = true; error = err; });
      for (let i = 0; i < 40 && !done; i++) {
        await tick();
        if (done) break;
        const next = [...timers.entries()].sort((a, b) => a[1].due - b[1].due)[0];
        if (next) {
          timers.delete(next[0]);
          now = next[1].due;
          waits.push(next[1].ms);
          next[1].callback();
        }
      }
      if (!done) throw new Error('promise did not settle');
      if (error) throw error;
      return value;
    }
  };
}

test('GET requests automatically retry transient ERR_NETWORK_CHANGED and succeed without surfacing raw errors', async () => {
  const h = setup({
    request(options, attempt) {
      if (attempt <= 2) {
        options.fail({ errMsg: 'request:fail errcode:-21 cronet_error_code:-21 error_msg:net::ERR_NETWORK_CHANGED' });
        return;
      }
      options.success({ statusCode: 200, data: { success: true, data: { records: [{ id: 1 }] } } });
    }
  });
  const data = await h.settle(h.api.feed({ startDate: '2026-12-23', endDate: '2026-12-25' }));
  assert.deepEqual(data, { records: [{ id: 1 }] });
  assert.equal(h.requests.length, 3);
  assert.deepEqual(h.waits, [300, 800]);
});

test('GET request exhaustion formats Cronet ERR_NETWORK_CHANGED into friendly Chinese and keeps rawErrMsg off message', async () => {
  const raw = 'request:fail errcode:-21 cronet_error_code:-21 error_msg:net::ERR_NETWORK_CHANGED';
  const h = setup({ request(options) { options.fail({ errMsg: raw }); } });
  await assert.rejects(h.settle(h.api.summary({ startDate: '2026-12-25', endDate: '2026-12-25' })), error => {
    assert.equal(error.code, 'NETWORK_ERROR');
    assert.equal(error.message, '网络发生切换，连接已中断，请重试');
    assert.doesNotMatch(error.message, /request:fail|cronet_error_code|ERR_NETWORK_CHANGED/);
    assert.equal(error.rawErrMsg, raw);
    return true;
  });
  assert.equal(h.requests.length, 3);
  assert.deepEqual(h.waits, [300, 800]);
});

test('definite offline GET errors fail fast without retry delays', async () => {
  const h = setup({
    request(options) {
      options.fail({ errMsg: 'request:fail errcode:-106 cronet_error_code:-106 error_msg:net::ERR_INTERNET_DISCONNECTED' });
    }
  });
  await assert.rejects(h.settle(h.api.feed({ startDate: '2026-12-23', endDate: '2026-12-25' })), error => {
    assert.equal(error.code, 'NETWORK_ERROR');
    assert.equal(error.message, '当前无网络连接，请检查网络后重试');
    return true;
  });
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.waits, []);
});

test('GET retry aborts immediately when account or binding changes during backoff', async () => {
  const h = setup({
    request(options) {
      options.fail({ errMsg: 'request:fail errcode:-21 cronet_error_code:-21 error_msg:net::ERR_NETWORK_CHANGED' });
      h.setOwner({ ...OWNER, bindingVersion: 'v2' });
    }
  });
  await assert.rejects(h.settle(h.api.feed({})), { code: 'ACCOUNT_CHANGED' });
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.waits, [300]);
});

test('non-GET write requests do not retry internally, format network errors, and advance mutationVersion on success', async () => {
  let failWrite = true;
  const h = setup({
    request(options) {
      if (failWrite) options.fail({ errMsg: 'request:fail errcode:-21 cronet_error_code:-21 error_msg:net::ERR_NETWORK_CHANGED' });
      else options.success({ statusCode: 200, data: { success: true, data: { id: 9 } } });
    }
  });
  assert.equal(h.api.getMutationVersion(), 0);
  await assert.rejects(h.settle(h.api.create('walking', { durationMinutes: 10 }, 'req-1', OWNER)), error => {
    assert.equal(error.code, 'NETWORK_ERROR');
    assert.equal(error.message, '网络发生切换，连接已中断，请重试');
    return true;
  });
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.waits, []);
  assert.equal(h.api.getMutationVersion(), 0);

  failWrite = false;
  await h.settle(h.api.create('walking', { durationMinutes: 10 }, 'req-1', OWNER));
  assert.equal(h.api.getMutationVersion(), 1);
});

test('read timeout uses a read-specific message while write timeout notes preserved pending data', async () => {
  const h = setup({ request() {} });
  await assert.rejects(h.settle(h.api.feed({})), error => {
    assert.equal(error.code, 'REQUEST_TIMEOUT');
    assert.equal(error.message, '功课读取超时，请重试');
    return true;
  });
  await assert.rejects(h.settle(h.api.create('walking', {}, 'req-2', OWNER)), error => {
    assert.equal(error.code, 'REQUEST_TIMEOUT');
    assert.equal(error.message, '功课请求超时，已保留待上传内容');
    return true;
  });
});
