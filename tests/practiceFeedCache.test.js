const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const filename = path.join(__dirname, '../miniprogram/utils/practiceApi.js');
const source = fs.readFileSync(filename, 'utf8');
const owner = { openid: 'alice', studentNumber: 'A1', bindingVersion: 'v1' };
const date = '2026-12-14';
const records = [
  { id: 1, type: 'walking', occurredAt: '2026-12-14 08:00:00', durationMinutes: 20, reflection: '专注' },
  { id: 1, type: 'observation', occurredAt: '2026-12-13 01:30:00', content: '静'.repeat(5000) }
];

function client() {
  const storage = new Map();
  const config = { baseUrl: 'https://example.test', practicesEnabled: true, sittingMirrorEnabled: true };
  const auth = { getOwner: () => owner, getAccessToken: async () => 'test-token' };
  const wx = {
    getStorageSync: key => structuredClone(storage.get(key)),
    setStorageSync: (key, value) => storage.set(key, structuredClone(value)),
    removeStorageSync: key => storage.delete(key),
    request: ({ success }) => success({ statusCode: 200, data: { success: true, data: { id: 1 } } })
  };
  const reopen = () => {
    const module = { exports: {} };
    vm.runInNewContext(source, { module, wx, setTimeout, clearTimeout,
      require: name => name === './practiceAuth.js' ? auth : config }, { filename });
    return module.exports;
  };
  return { api: reopen(), reopen, wx, config, auth, storage };
}

test('the complete system feed survives reopening for its practice day, including a confirmed empty feed', () => {
  const { api, reopen } = client();
  const cards = [{ type: 'walking', value: 20, records: 1 }];
  assert.equal(api.getCachedHomeFeed(owner, date), null);
  api.cacheHomeFeed(owner, date, records, cards);
  const sameDay = reopen().getCachedHomeFeed(owner, date);
  assert.equal(sameDay.sameDay, true);
  assert.deepEqual(sameDay.records, records);
  assert.deepEqual(sameDay.cards, cards);
  for (const nextDate of ['2026-12-15', '2026-12-16']) {
    const carried = reopen().getCachedHomeFeed(owner, nextDate);
    assert.equal(carried.sameDay, false);
    assert.equal(carried.date, date);
    assert.deepEqual(carried.records, records);
    assert.equal(carried.cards, undefined, 'previous-day totals must not carry over to a new day');
  }
  assert.equal(api.getCachedHomeFeed(owner, '2026-12-17'), null);
  assert.equal(api.getCachedHomeFeed(owner, '2026-12-13'), null);
  api.cacheHomeFeed(owner, date, []);
  const empty = reopen().getCachedHomeFeed(owner, date);
  assert.equal(empty.sameDay, true);
  assert.deepEqual(empty.records, []);
});

test('owner, binding and feature checks guard all feed storage operations', () => {
  const { api, config, auth, storage } = client();
  api.cacheHomeFeed(owner, date, records);
  for (const changed of [{ openid: 'bob' }, { studentNumber: 'B2' }, { bindingVersion: 'v2' }]) {
    const next = { ...owner, ...changed };
    auth.getOwner = () => next;
    assert.equal(api.getCachedHomeFeed(next, date), null);
    assert.equal(api.getCachedHomeFeed(owner, date), null);
    api.cacheHomeFeed(owner, date, []);
    api.clearHomeFeed(owner);
  }
  auth.getOwner = () => owner;
  for (const [account, enabled] of [[null, true], [owner, false]]) {
    config.practicesEnabled = enabled;
    api.cacheHomeFeed(account, date, []);
    api.clearHomeFeed(account);
    assert.equal(api.getCachedHomeFeed(account, date), null);
  }
  config.practicesEnabled = true;
  assert.equal(storage.size, 1);
  assert.deepEqual(api.getCachedHomeFeed(owner, date).records, records);
  api.clearHomeFeed(owner);
  assert.equal(api.getCachedHomeFeed(owner, date), null);
});

test('malformed or unavailable storage is a cache miss and a failed replacement drops old rows', () => {
  const { api, wx, storage } = client();
  api.cacheHomeFeed(owner, date, records);
  storage.values().next().value.records[0].reflection = {};
  assert.equal(api.getCachedHomeFeed(owner, date), null);
  api.cacheHomeFeed(owner, date, records);
  wx.setStorageSync = () => { throw new Error('full'); };
  api.cacheHomeFeed(owner, date, []);
  assert.equal(api.getCachedHomeFeed(owner, date), null);
  wx.getStorageSync = wx.removeStorageSync = () => { throw new Error('unavailable'); };
  assert.equal(api.getCachedHomeFeed(owner, date), null);
  api.clearHomeFeed(owner);
});

test('only successful system record and sitting mirror writes invalidate the cached feed', async () => {
  const { api, wx } = client();
  for (const write of [
    () => api.create('walking', {}, 'create', owner),
    () => api.update('walking', 1, {}, 'update', owner),
    () => api.remove('walking', 1, 'delete', owner),
    () => api.mirror('source', 'upsert', {}, 'mirror', owner),
    () => api.mirror('source', 'delete', {}, 'remove-mirror', owner)
  ]) {
    api.cacheHomeFeed(owner, date, records);
    await api.feed();
    assert.deepEqual(api.getCachedHomeFeed(owner, date).records, records);
    await write();
    assert.equal(api.getCachedHomeFeed(owner, date), null);
  }
  api.cacheHomeFeed(owner, date, records);
  wx.request = ({ success }) => success({ statusCode: 400, data: { success: false } });
  await assert.rejects(api.remove('walking', 1, 'failed', owner), { code: 'HTTP_400' });
  assert.deepEqual(api.getCachedHomeFeed(owner, date).records, records);
});
