const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const source = fs.readFileSync(path.join(__dirname, '../miniprogram/utils/teamManager.js'), 'utf8');
const pageSource = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/team/team.js'), 'utf8');
const quiet = { log() {}, warn() {}, error() {} };
const team = (id, creator = 'owner') => ({ _id: id, name: id, creator, members: [creator], memberCount: 1, isActive: true });
const dataIcon = 'https://data.bijing.life/api/public/teams/avatar?key=checked-icon';
const switchTab = (page, tab) => page.switchTab({ currentTarget: { dataset: { tab } } });
const created = (id, input = {}, overrides = {}) => {
  const teamId = `bijing_${id}`;
  return { success: true, data: { teamId, team: {
    ...team(teamId, input.creator || 'owner'), cloudId: teamId, source: 'bijing',
    name: input.name || teamId, description: input.description || '', icon: input.icon || '/images/icons/team.png',
    practiceType: input.practiceType || 'sitting', creatorName: '服务端团长', deputyLeaders: [],
    practiceStartDate: input.practiceStartDate ?? null, dailyGoalMinutes: input.dailyGoalMinutes ?? null,
    ...overrides
  } } };
};
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function harness({ stored = {}, cloud = async () => ({ success: true, data: [] }), uploadFail = false, seedOwnerAnnotation = true, failSetKeys = [] } = {}) {
  const storage = { userOpenId: 'owner', bijingBound: true, bijingStudentNumber: 'BJ007', bijingBindingVersion: 'v1', ...clone(stored) };
  const getDataOwner = () => storage.userOpenId && storage.bijingBound === true && typeof storage.bijingStudentNumber === 'string' && storage.bijingStudentNumber.trim()
    ? { openid: storage.userOpenId, studentNumber: storage.bijingStudentNumber.trim().toUpperCase(), bindingVersion: storage.bijingBindingVersion || '' } : null;
  const owner = getDataOwner();
  if (seedOwnerAnnotation && owner) {
    const fingerprint = JSON.stringify([owner.openid, owner.studentNumber, String(owner.bindingVersion || '')]);
    for (const key of [`userTeams_${owner.openid}`, `joinedTeams_${owner.openid}`]) {
      if (Array.isArray(storage[key])) storage[key] = storage[key].map(team =>
        /^bijing_[1-9]\d*$/.test(team.cloudId || team._id) && !Object.hasOwn(team, '_dataOwner')
          ? { ...team, _dataOwner: fingerprint } : team);
    }
  }
  const failedWrites = new Set(failSetKeys);
  const calls = [], uploads = [], toasts = [], navigations = [], modals = [], storageReads = [];
  const gateway = {
    getDataOwner,
    isDataTeam: id => typeof id === 'string' && /^bijing_[1-9]\d*$/.test(id),
    async callTeam(type, data, openid = storage.userOpenId || '') {
      const request = { type, data, openid };
      calls.push(clone(request));
      return { result: await cloud(request) };
    },
    async uploadTeamIcon(icon) {
      uploads.push(icon);
      if (uploadFail || typeof icon !== 'string' || !icon.startsWith('cloud://')) throw new Error('请重新选择并审核团队头像');
      return dataIcon;
    }
  };
  const wx = {
    getStorageSync: key => { storageReads.push(key); return clone(storage[key]); },
    setStorageSync: (key, value) => {
      if (failedWrites.has(key)) throw new Error(`storage unavailable: ${key}`);
      storage[key] = clone(value);
    },
    removeStorageSync: key => { delete storage[key]; },
    showToast: value => toasts.push(value), showModal: value => modals.push(value),
    showLoading() {}, hideLoading() {}, stopPullDownRefresh() {},
    navigateTo: value => navigations.push(value),
    cloud: { callFunction() { throw new Error('team pages and manager must use teamGateway'); } }
  };
  const module = { exports: {} };
  vm.runInNewContext(source, { module, wx, console: quiet, require(name) {
    if (name === './practicePreferences.js') return require('../miniprogram/utils/practicePreferences.js');
    assert.equal(name, './teamGateway.js');
    return gateway;
  } });
  let definition;
  vm.runInNewContext(pageSource, {
    wx, console: quiet, require: name => name.endsWith('/teamGateway.js') ? gateway : name.endsWith('/dateUtil.js') ? require('../miniprogram/utils/dateUtil.js') :
      name.endsWith('/practicePreferences.js') ? require('../miniprogram/utils/practicePreferences.js') : module.exports, Page: page => { definition = page; }
  });
  const page = { ...definition, data: clone(definition.data), setData(data) {
    for (const [key, value] of Object.entries(data)) {
      const index = key.match(/^(allTeams|mergedJoinedTeams)\[(\d+)\]$/);
      if (index) this.data[index[1]][Number(index[2])] = value;
      else this.data[key] = value;
    }
  } };
  return { manager: module.exports, page, storage, calls, uploads, toasts, navigations, modals, failedWrites, storageReads };
}

test('member practice records use the cloud wrapper without modifying personal or team caches', async () => {
  const data = { member: { openid: 'member', nickname: '成员' }, startDate: '2026-09-16', businessDate: '2026-09-17',
    records: [{ _id: 'session', date: '2026-09-16', timestamp: null, duration: 10 }] };
  const app = harness({ stored: { userTeams_owner: [team('team')], userData_owner: { personal: true } },
    cloud: async () => ({ success: true, data }) });
  const before = clone(app.storage);
  assert.deepEqual(clone(await app.manager.getTeamMemberPracticeRecords('team', 'member')), { success: true, data });
  assert.deepEqual(app.calls, [{ type: 'getTeamMemberPracticeRecords', data: { teamId: 'team', memberOpenid: 'member' }, openid: 'owner' }]);
  assert.deepEqual(app.storage, before);
});

test('member record requests validate identity and IDs before making a cloud call', async () => {
  for (const [stored, teamId, memberOpenid] of [
    [{ userOpenId: '' }, 'team', 'member'], [{}, '', 'member'], [{}, 'team', ''], [{}, 'team', { id: 'member' }]
  ]) {
    const app = harness({ stored });
    assert.equal((await app.manager.getTeamMemberPracticeRecords(teamId, memberOpenid)).success, false);
    assert.equal(app.calls.length, 0);
  }
});

test('member record failures and malformed responses never become successful empty history', async () => {
  for (const cloud of [
    async () => ({ success: false, error: '该用户已不在团队中' }),
    async () => { throw new Error('offline'); },
    async () => ({ success: true, data: null }),
    async () => ({ success: true, data: { member: { openid: 'other' }, records: [] } }),
    async () => ({ success: true, data: { member: { openid: 'member' } } })
  ]) {
    const app = harness({ cloud });
    const result = await app.manager.getTeamMemberPracticeRecords('team', 'member');
    assert.equal(result.success, false);
    assert.ok(result.error);
  }
});

test('late member record responses are rejected after switching accounts or logging out', async () => {
  for (const nextUser of ['second', '']) {
    const pending = deferred();
    const app = harness({ cloud: () => pending.promise });
    const request = app.manager.getTeamMemberPracticeRecords('team', 'member');
    app.storage.userOpenId = nextUser;
    pending.resolve({ success: true, data: { member: { openid: 'member' }, records: [] } });
    const result = await request;
    assert.equal(result.success, false);
    assert.match(result.error, /登录状态已变更/);
  }
});

test('creation waits for cloud confirmation, shares duplicate submits and returns the canonical ID', async () => {
  const pending = deferred();
  const app = harness({ cloud: () => pending.promise });
  const first = app.manager.createTeam({ name: '  静心  ' });
  const second = app.manager.createTeam({ name: '  静心  ' });
  assert.equal(app.calls.length, 1);
  assert.equal(app.manager.getMyTeams().length, 0);
  assert.equal(app.storage.userTeams_owner, undefined);
  pending.resolve(created(1, app.calls[0].data));
  const result = await first;
  assert.equal(result.success, true);
  assert.equal(result.team._id, 'bijing_1');
  assert.equal(result.team.cloudId, 'bijing_1');
  assert.equal(result.team.name, '静心');
  assert.deepEqual(clone(result.team.members), ['owner']);
  assert.equal((await second).team._id, 'bijing_1');
  assert.equal(app.storage.userTeams_owner.length, 1);
  assert.equal(app.manager.getJoinedTeams().length, 1);
});

test('joined and inactive cached teams never block creation of another team', async () => {
  const joined = { ...team('joined', 'someone'), members: ['someone', 'owner'] };
  const app = harness({ stored: { userTeams_owner: [joined, { ...team('deleted'), isActive: false }] },
    cloud: async request => created(1, request.data) });
  assert.equal((await app.manager.createTeam({ name: 'own' })).success, true);
  assert.equal(app.manager.getMyTeams().length, 1);
});

test('creation rejection and network failure never create a local phantom team', async () => {
  for (const cloud of [async () => ({ success: false, error: '名称已存在' }), async () => { throw new Error('offline'); }]) {
    const app = harness({ cloud });
    assert.equal((await app.manager.createTeam({ name: 'demo' })).success, false);
    assert.equal(app.manager.getMyTeams().length, 0);
    assert.equal(app.storage.userTeams_owner, undefined);
  }
});

test('creation rejects legacy IDs, missing server teams and unconfirmed practice types without caching a phantom', async () => {
  const valid = created(10, { name: '即刻组', practiceType: 'instant' }).data;
  for (const data of [
    { teamId: 'team_old', team: { ...team('team_old'), practiceType: 'instant', source: 'bijing' } },
    { teamId: 'bijing_10' },
    { ...valid, team: { ...valid.team, source: 'wechat' } },
    { ...valid, team: { ...valid.team, source: undefined } },
    { ...valid, team: { ...valid.team, practiceType: 'sitting' } },
    { ...valid, team: { ...valid.team, practiceType: undefined } },
    { ...valid, teamId: 'bijing_0' }
  ]) {
    const app = harness({ cloud: async () => ({ success: true, data }) });
    const result = await app.manager.createTeam({ name: '即刻组', practiceType: 'instant' });
    assert.equal(result.success, false);
    assert.match(result.error, /未确认所选功课类型/);
    assert.equal(app.storage.userTeams_owner, undefined);
    assert.equal(app.storage.joinedTeams_owner, undefined);
    assert.equal(app.manager.getMyTeams().length, 0);
    assert.equal(app.storage.teamCreateOperations_v1_owner.length, 1);
  }
});

test('confirmed creation stores only the canonical server team instead of merging the submitted draft', async () => {
  const server = created(10, { name: '服务端名称', practiceType: 'instant' },
    { icon: dataIcon, creatorName: '服务端团长', dailyGoalMinutes: 3, description: '服务端介绍' });
  const app = harness({ cloud: async () => server });
  const result = await app.manager.createTeam({ name: '草稿名称', practiceType: 'instant', description: '草稿介绍', dailyGoalMinutes: 10 });
  assert.equal(result.success, true);
  assert.deepEqual(clone(result.team), server.data.team);
  assert.deepEqual(app.storage.userTeams_owner, [{ ...server.data.team, _dataOwner: JSON.stringify(['owner', 'BJ007', 'v1']) }]);
  assert.equal(result.team._dataOwner, undefined);
  assert.equal(result.team.createdAt, undefined, 'the local draft timestamp must not replace server data');
});

test('only approved cloud audit files can be uploaded to data before team creation', async () => {
  const app = harness({ cloud: async request => created(1, request.data) });
  const result = await app.manager.createTeam({ name: 'demo', icon: 'cloud://approved-icon' });
  assert.equal(result.success, true);
  assert.equal(result.team.icon, dataIcon);
  assert.deepEqual(app.uploads, ['cloud://approved-icon']);
  assert.equal(app.calls[0].data.icon, dataIcon);
  for (const icon of ['wxfile://tmp_avatar.png', 'https://tmp/avatar.png', 'http://tmp/avatar.png']) {
    const invalid = harness();
    assert.equal((await invalid.manager.createTeam({ name: 'demo', icon })).success, false);
    assert.equal(invalid.calls.length, 0);
  }
  const failed = harness({ uploadFail: true });
  assert.equal((await failed.manager.createTeam({ name: 'demo', icon: 'cloud://approved-icon' })).success, false);
  assert.equal(failed.calls.length, 0);
});

test('failed deletion preserves membership and a successful retry clears both caches using cloud ID', async () => {
  let failure = true;
  const saved = { ...team('legacy-id'), cloudId: 'real-id' };
  const app = harness({ stored: { userTeams_owner: [saved], joinedTeams_owner: [saved], allTeams_cache: [saved] },
    cloud: async () => failure ? { success: false, error: '删除失败' } : { success: true } });
  assert.equal((await app.manager.deleteTeam('legacy-id')).success, false);
  assert.deepEqual(app.storage.userTeams_owner, [saved]);
  assert.equal(app.manager.getJoinedTeams().length, 1);
  failure = false;
  assert.equal((await app.manager.deleteTeam('legacy-id')).success, true);
  assert.equal(app.calls.at(-1).data.teamId, 'real-id');
  assert.deepEqual(app.storage.userTeams_owner, []);
  assert.deepEqual(app.storage.joinedTeams_owner, []);
  assert.equal(app.storage.allTeams_cache, undefined);
});

test('empty cloud snapshot removes legacy phantom teams and stale joined cache', async () => {
  const saved = team('local-phantom');
  const app = harness({ stored: { userTeams_owner: [saved], joinedTeams_owner: [saved] } });
  assert.equal((await app.manager.loadTeamsFromCloud()).success, true);
  assert.deepEqual(app.storage.userTeams_owner, []);
  assert.deepEqual(app.storage.joinedTeams_owner, []);
});

test('cloud failure retains cache and changed cloud icons replace stale local icons', async () => {
  let failed = true;
  const saved = { ...team('one'), icon: 'cloud://old' };
  const app = harness({ stored: { userTeams_owner: [saved] }, cloud: async () => failed
    ? { success: false, error: 'offline' }
    : { success: true, data: [{ ...saved, icon: 'cloud://new' }] } });
  assert.equal((await app.manager.loadTeamsFromCloud()).success, false);
  assert.deepEqual(app.storage.userTeams_owner, [saved]);
  failed = false;
  await app.manager.loadTeamsFromCloud();
  assert.equal(app.manager.getMyTeams()[0].icon, 'cloud://new');
});

test('late refresh from another account cannot contaminate the new account cache or memory', async () => {
  const pending = deferred();
  const second = team('second-team', 'second');
  const app = harness({ stored: { userTeams_owner: [team('first')], userTeams_second: [second] }, cloud: () => pending.promise });
  const refresh = app.manager.loadTeamsFromCloud();
  app.storage.userOpenId = 'second';
  assert.equal(app.manager.getMyTeams()[0]._id, 'second-team');
  pending.resolve({ success: true, data: [team('first-refreshed')] });
  assert.equal((await refresh).success, false);
  assert.deepEqual(app.storage.userTeams_second, [second]);
  assert.equal(app.manager.getJoinedTeams()[0]._id, 'second-team');
});

test('late refresh cannot resurrect a deleted team or erase a newly created team', async () => {
  for (const mutation of ['delete', 'create']) {
    const pending = deferred();
    const saved = team('one');
    const app = harness({ stored: { userTeams_owner: mutation === 'delete' ? [saved] : [] },
      cloud: request => request.type === 'getUserTeams' ? pending.promise : Promise.resolve(created(1, request.data)) });
    const refresh = app.manager.loadTeamsFromCloud();
    if (mutation === 'delete') await app.manager.deleteTeam('one');
    else await app.manager.createTeam({ name: 'new' });
    pending.resolve({ success: true, data: mutation === 'delete' ? [saved] : [] });
    await refresh;
    assert.deepEqual(app.storage.userTeams_owner.map(item => item._id), mutation === 'delete' ? [] : ['bijing_1']);
  }
});

test('newer refresh wins when cloud snapshots finish out of order', async () => {
  const first = deferred(), second = deferred();
  let calls = 0;
  const app = harness({ cloud: () => (++calls === 1 ? first.promise : second.promise) });
  const older = app.manager.loadTeamsFromCloud(), newer = app.manager.loadTeamsFromCloud();
  second.resolve({ success: true, data: [team('new')] });
  await newer;
  first.resolve({ success: true, data: [team('old')] });
  await older;
  assert.equal(app.storage.userTeams_owner[0]._id, 'new');
});

test('healthy team refresh skips reading stale cache and preserves first-seen order for duplicate ids', async () => {
  const teams = Array.from({ length: 1000 }, (_, i) => team(`team_${i}`));
  const duplicates = teams.map(item => ({ ...item, name: 'duplicate' }));
  const app = harness({ cloud: async () => ({ success: true, data: [...teams, ...duplicates] }) });
  app.storageReads.length = 0;
  const result = await app.manager.loadTeamsFromCloud();
  assert.equal(result.success, true);
  assert.deepEqual(Array.from(result.data, item => item.name), teams.map(item => item.name));
  assert.equal(app.storageReads.includes('userTeams_owner'), false);
});

test('opening My Teams avoids public reads and large rosters, then discovery appends cards in batches', async () => {
  const members = Array.from({ length: 10000 }, (_, i) => `member_${i}`);
  const own = { ...team('own'), members, memberCount: members.length };
  const teams = Array.from({ length: 1003 }, (_, i) => team(`public_${i}`, 'other'));
  const app = harness({ stored: { userTeams_owner: [own], allTeams_cache: teams },
    cloud: async request => ({ success: true, data: request.type === 'getUserTeams' ? [own] : { teams } }) });
  await Promise.all([app.page.onShow(), app.page.onShow()]);
  assert.deepEqual(app.calls.map(call => call.type), ['getUserTeams']);
  assert.equal(app.storageReads.includes('allTeams_cache'), false);
  assert.equal(app.page.data.mergedJoinedTeams[0].memberCount, members.length);
  assert.ok(Buffer.byteLength(JSON.stringify(app.page.data)) < 4096);
  assert.equal(app.page.data.isLoading, false);
  await switchTab(app.page, 'joined');
  assert.equal(app.page.data.allTeams.length, 20);
  for (let i = 0; i < 50; i++) app.page.onReachBottom();
  assert.deepEqual(Array.from(app.page.data.allTeams, item => item._id), teams.map(item => item._id));
  await switchTab(app.page, 'created');
  await switchTab(app.page, 'joined');
  assert.equal(app.page.data.allTeams.length, teams.length);
  assert.deepEqual(app.calls.map(call => call.type), ['getUserTeams', 'getAllTeams']);
});

test('My Teams counts all unique teams, shows owned teams first and opens a second-page team after tab switches', async () => {
  const own = Array.from({ length: 22 }, (_, i) => team(`own_${i}`));
  const joined = Array.from({ length: 23 }, (_, i) => ({
    ...team(`other_${i}`, 'other'), members: ['other', 'owner']
  }));
  const teams = [...joined, ...own, own[0]];
  const pending = deferred();
  const app = harness({ stored: { userTeams_owner: teams },
    cloud: request => request.type === 'getUserTeams' ? pending.promise
      : Promise.resolve({ success: true, data: { teams } }) });
  const personal = app.page.onShow();
  assert.equal(app.page.data.totalCreatedTeams, own.length);
  assert.equal(app.page.data.totalJoinedTeams, own.length + joined.length);
  assert.equal(app.page.data.myTeams, undefined);
  assert.equal(app.page.data.joinedTeams, undefined);
  assert.equal(app.page.data.mergedJoinedTeams.length, 20);
  assert.ok(app.page.data.mergedJoinedTeams.every(card => card.isSelfCreated));
  app.page.onReachBottom();
  assert.equal(app.page.data.mergedJoinedTeams.length, 40);
  await switchTab(app.page, 'joined');
  assert.equal(app.page.data.allTeams.length, 20);
  const view = () => app.page.viewTeamDetail({ currentTarget: { dataset: { teamId: 'other_0' } } });
  view();
  assert.equal(app.navigations.length, 0);
  pending.resolve({ success: true, data: teams });
  await personal;
  await switchTab(app.page, 'created');
  assert.equal(app.page.data.mergedJoinedTeams.length, 40);
  assert.equal(app.page.data.mergedJoinedTeams[22]._id, 'other_0');
  view();
  assert.equal(app.navigations[0].url, '/subpackages/team/pages/teamDetails/teamDetails?teamId=other_0');
  app.page.onReachBottom();
  app.page.onReachBottom();
  assert.deepEqual(Array.from(app.page.data.mergedJoinedTeams, card => card._id),
    [...own, ...joined].map(item => item._id));
  assert.equal(app.page.data.allTeams.length, 20);
  assert.equal(app.calls.length, 2);
});

test('discovery can finish first and picks up role badges as soon as personal teams arrive', async () => {
  const pending = deferred();
  const managed = { ...team('managed', 'other'), members: ['other', 'owner'], deputyLeaders: ['owner'] };
  const app = harness({ cloud: request => request.type === 'getUserTeams' ? pending.promise
    : Promise.resolve({ success: true, data: { teams: [team('managed', 'other')] } }) });
  const personal = app.page.onShow();
  await switchTab(app.page, 'joined');
  assert.equal(app.page.data.isLoading, false);
  assert.equal(app.page.data.allTeams[0].isSelfManaged, false);
  pending.resolve({ success: true, data: [managed] });
  await personal;
  assert.equal(app.page.data.allTeams[0].isSelfManaged, true);
  assert.equal(app.page.data.mergedJoinedTeams[0].isSelfManaged, true);
});

test('returning to My Teams does not wait for a pending discovery request', async () => {
  const pending = deferred();
  const app = harness({ cloud: request => request.type === 'getAllTeams' ? pending.promise
    : Promise.resolve({ success: true, data: [team('own')] }) });
  const personal = app.page.onShow();
  const discovery = switchTab(app.page, 'joined');
  await switchTab(app.page, 'created');
  await personal;
  assert.equal(app.page.data.isLoading, false);
  assert.equal(app.page.data.totalJoinedTeams, 1);
  pending.resolve({ success: true, data: { teams: [team('public', 'other')] } });
  await discovery;
  assert.equal(app.page.data.allTeams.length, 0);
  await switchTab(app.page, 'joined');
  assert.equal(app.page.data.allTeams[0]._id, 'public');
  assert.equal(app.calls.length, 2);
});

test('a changed binding invalidates pending discovery and clears the former student’s badges', async () => {
  const pending = deferred();
  const oldTeam = team('bijing_1');
  let oldBinding = true;
  const app = harness({ stored: { userTeams_owner: [oldTeam], allTeams_cache: [oldTeam] },
    cloud: async request => {
      if (oldBinding) {
        await pending.promise;
        return { success: true, data: request.type === 'getUserTeams' ? [oldTeam] : { teams: [team('stale')] } };
      }
      return { success: true, data: request.type === 'getUserTeams' ? [] : { teams: [oldTeam] } };
    } });
  const old = switchTab(app.page, 'joined');
  assert.equal(app.page.data.allTeams[0].isSelfCreated, true);
  app.storage.bijingStudentNumber = 'BJ008';
  oldBinding = false;
  await app.page.onShow();
  pending.resolve();
  await old;
  assert.equal(app.page.data.totalJoinedTeams, 0);
  assert.equal(app.page.data.allTeams[0].isSelfCreated, false);
  assert.equal(app.storage.allTeams_cache[0]._id, oldTeam._id);
});

test('list refreshes personal and discovered teams independently and retains the failed list cache', async () => {
  const saved = team('own');
  const cachedPublic = team('public', 'other');
  for (const failedType of ['getUserTeams', 'getAllTeams', 'both']) {
    const app = harness({ stored: { userTeams_owner: [saved], allTeams_cache: [cachedPublic] },
      cloud: async request => failedType === 'both' || request.type === failedType
        ? { success: false, error: 'unavailable' }
        : { success: true, data: request.type === 'getUserTeams' ? [team('new-own')] : { teams: [team('new-public', 'other')] } } });
    await switchTab(app.page, 'joined');
    const personalId = failedType === 'getAllTeams' ? 'new-own' : 'own';
    const publicId = failedType === 'getUserTeams' ? 'new-public' : 'public';
    assert.deepEqual(clone(app.page.data.mergedJoinedTeams.map(team => team._id)), [personalId]);
    assert.equal(app.page.data.mergedJoinedTeams[0].isSelfCreated, true);
    assert.deepEqual(clone(app.page.data.allTeams.map(team => team._id)), [publicId]);
    assert.deepEqual(app.storage.userTeams_owner.map(team => team._id), [personalId]);
    assert.deepEqual(app.storage.allTeams_cache.map(team => team._id), [publicId]);
    assert.deepEqual(app.calls.map(call => call.type).sort(), ['getAllTeams', 'getUserTeams']);
    assert.equal(app.page.data.isLoading, false);
    assert.equal(app.toasts.length, 1);
  }
});

test('list displays public cache immediately and deduplicates concurrent personal and public refreshes', async () => {
  const pending = deferred();
  const app = harness({ stored: { allTeams_cache: [team('public', 'other')] },
    cloud: request => pending.promise.then(() => ({ success: true, data: request.type === 'getAllTeams' ? { teams: [] } : [] })) });
  app.page.data.currentTab = 'joined';
  const first = app.page.onShow(), second = app.page.onShow();
  assert.deepEqual(app.calls.map(call => call.type).sort(), ['getAllTeams', 'getUserTeams']);
  assert.equal(app.page.data.totalJoinedTeams, 0);
  assert.deepEqual(clone(app.page.data.allTeams.map(team => team._id)), ['public']);
  pending.resolve();
  await Promise.all([first, second]);
  assert.equal(app.page.data.totalJoinedTeams, 0);
  assert.deepEqual(clone(app.page.data.allTeams), []);
  assert.deepEqual(app.storage.allTeams_cache, []);
  assert.equal(app.page.data.isLoading, false);
});

test('personal and public lists preserve only a failed source cache and clear it after a healthy empty snapshot', async () => {
  for (const failedSource of ['wechat', 'bijing']) {
    // Source routing follows the ID, including stale cache objects with incorrect source tags.
    const legacy = { ...team('team_old'), source: 'bijing' };
    const remote = { ...team('bijing_1'), source: 'wechat', practiceType: 'instant' };
    const freshPersonal = team(failedSource === 'bijing' ? 'team_new' : 'bijing_2');
    const freshPublic = team(failedSource === 'bijing' ? 'team_public_new' : 'bijing_3', 'other');
    let partial = true;
    const warning = '部分团队暂未更新，已保留上次结果';
    const app = harness({ stored: { userTeams_owner: [legacy, remote], joinedTeams_owner: [legacy, remote], allTeams_cache: [legacy, remote] },
      cloud: async request => ({ success: true, failedSources: partial ? [failedSource] : [], warning: partial ? warning : '',
        data: request.type === 'getAllTeams' ? { teams: partial ? [freshPublic] : [] } : partial ? [freshPersonal] : [] }) });
    await switchTab(app.page, 'joined');
    const retainedId = failedSource === 'bijing' ? 'bijing_1' : 'team_old';
    assert.deepEqual(app.storage.userTeams_owner.map(item => item._id).sort(), [retainedId, freshPersonal._id].sort());
    assert.deepEqual(app.storage.joinedTeams_owner.map(item => item._id).sort(), [retainedId, freshPersonal._id].sort());
    assert.deepEqual(app.storage.allTeams_cache.map(item => item._id).sort(), [retainedId, freshPublic._id].sort());
    assert.equal(app.page.data.refreshWarning, warning);
    assert.equal(app.toasts.length, 0);
    partial = false;
    await app.page.loadTeamData();
    assert.deepEqual(app.storage.userTeams_owner, []);
    assert.deepEqual(app.storage.joinedTeams_owner, []);
    assert.deepEqual(app.storage.allTeams_cache, []);
    assert.equal(app.page.data.refreshWarning, '');
  }
});

test('data cache is visible only with a per-record annotation matching the current bound account, student and binding version', () => {
  const legacy = team('team_legacy');
  const data = { ...team('bijing_1'), source: 'bijing', practiceType: 'instant' };
  for (const annotation of [undefined, JSON.stringify(['other', 'BJ007', 'v1']),
    JSON.stringify(['owner', 'BJ008', 'v1']), JSON.stringify(['owner', 'BJ007', 'v0'])]) {
    const annotatedData = { ...data, _dataOwner: annotation };
    const app = harness({ seedOwnerAnnotation: false, stored: {
      userTeams_owner: [legacy, annotatedData], joinedTeams_owner: [legacy, annotatedData],
      teamDataOwner_owner: JSON.stringify(['owner', 'BJ007', 'v1'])
    } });
    assert.deepEqual(clone(app.manager.getJoinedTeams()), [legacy]);
    assert.deepEqual(clone(app.manager.loadTeamsFromStorage()), [legacy]);
    assert.deepEqual(clone(app.manager.loadJoinedTeamsFromStorage()), [legacy]);
  }
  const bound = harness({ stored: { userTeams_owner: [legacy, data], joinedTeams_owner: [legacy, data] } });
  assert.deepEqual(clone(bound.manager.getJoinedTeams()), [legacy, data]);
  assert.equal(bound.storage.userTeams_owner[1]._dataOwner, JSON.stringify(['owner', 'BJ007', 'v1']));
  assert.equal(bound.storage.joinedTeams_owner[1]._dataOwner, JSON.stringify(['owner', 'BJ007', 'v1']));
  assert.equal(bound.storage.teamDataOwner_owner, undefined);
});

test('changing student, binding version or unbinding clears only data membership before any refresh', () => {
  const legacy = team('team_legacy');
  const data = { ...team('bijing_1'), source: 'bijing', practiceType: 'instant' };
  for (const change of [{ bijingStudentNumber: 'BJ008' }, { bijingBindingVersion: 'v2' },
    { bijingBound: false }, { bijingStudentNumber: '' }]) {
    const app = harness({ stored: { userTeams_owner: [legacy, data], joinedTeams_owner: [legacy, data] } });
    assert.equal(app.manager.getJoinedTeams().length, 2);
    Object.assign(app.storage, change);
    assert.deepEqual(clone(app.manager.getJoinedTeams()), [legacy]);
    assert.deepEqual(clone(app.manager.getMyTeams()), [legacy]);
    assert.deepEqual(clone(app.manager.loadTeamsFromStorage()), [legacy]);
    assert.deepEqual(clone(app.manager.loadJoinedTeamsFromStorage()), [legacy]);
    assert.deepEqual(app.storage.joinedTeams_owner, [legacy]);
    assert.equal(app.calls.length, 0);
  }
});

test('failed data refresh after a binding change cannot retain or relabel teams belonging to the former student', async () => {
  const legacy = team('team_legacy');
  const staleData = { ...team('bijing_1'), source: 'bijing', practiceType: 'instant' };
  const newLegacy = team('team_updated');
  for (const change of [{ bijingStudentNumber: 'BJ008' }, { bijingBindingVersion: 'v2' }, { bijingBound: false }]) {
    const app = harness({ stored: { userTeams_owner: [legacy, staleData], joinedTeams_owner: [legacy, staleData] },
      cloud: async () => ({ success: true, data: [newLegacy], failedSources: ['bijing'], warning: '新团队暂时无法加载' }) });
    Object.assign(app.storage, change);
    const result = await app.manager.loadTeamsFromCloud();
    assert.equal(result.success, true);
    assert.deepEqual(clone(result.data).map(item => item._id), ['team_updated']);
    assert.deepEqual(app.storage.userTeams_owner.map(item => item._id), ['team_updated']);
    assert.deepEqual(app.storage.joinedTeams_owner.map(item => item._id), ['team_updated']);
    assert.equal(app.manager.getJoinedTeams().some(item => item._id === 'bijing_1'), false);
    assert.equal(app.storage.teamDataOwner_owner, undefined);
  }
});

test('total refresh failure after a binding change never exposes the former data team from disk', async () => {
  const legacy = team('team_legacy');
  const data = { ...team('bijing_1'), source: 'bijing', practiceType: 'instant' };
  for (const change of [{ bijingStudentNumber: 'BJ008' }, { bijingBindingVersion: 'v2' }, { bijingBound: false }]) {
    const app = harness({ stored: { userTeams_owner: [legacy, data], joinedTeams_owner: [legacy, data] },
      cloud: async () => { throw new Error('offline'); } });
    Object.assign(app.storage, change);
    assert.equal((await app.manager.loadTeamsFromCloud()).success, false);
    assert.deepEqual(clone(app.manager.getJoinedTeams()), [legacy]);
    assert.deepEqual(clone(app.manager.loadTeamsFromStorage()), [legacy]);
    assert.deepEqual(clone(app.manager.loadJoinedTeamsFromStorage()), [legacy]);
  }
});

test('a list response started for the old binding cannot be saved or tagged as belonging to its replacement', async () => {
  const legacy = team('team_legacy');
  const oldData = { ...team('bijing_1'), source: 'bijing', practiceType: 'instant' };
  const response = deferred();
  const app = harness({ stored: { userTeams_owner: [legacy, oldData], joinedTeams_owner: [legacy, oldData] },
    cloud: () => response.promise });
  const pending = app.manager.loadTeamsFromCloud();
  app.storage.bijingStudentNumber = 'BJ008';
  response.resolve({ success: true, data: [legacy, oldData] });
  const result = await pending;
  assert.equal(result.success, false);
  assert.match(result.error, /绑定已变化/);
  assert.equal(app.storage.userTeams_owner[1]._dataOwner, JSON.stringify(['owner', 'BJ007', 'v1']));
  assert.deepEqual(clone(app.manager.getJoinedTeams()), [legacy]);
  assert.deepEqual(clone(app.manager.loadTeamsFromStorage()), [legacy]);
  assert.deepEqual(clone(app.manager.loadJoinedTeamsFromStorage()), [legacy]);
});

test('a failed cache-array write cannot relabel older records left in either personal or joined storage', async () => {
  const legacy = team('team_legacy');
  const oldData = { ...team('bijing_1'), source: 'bijing', practiceType: 'instant' };
  const newData = { ...team('bijing_2'), source: 'bijing', practiceType: 'walking' };
  const oldFingerprint = JSON.stringify(['owner', 'BJ007', 'v1']);
  const newFingerprint = JSON.stringify(['owner', 'BJ008', 'v1']);
  for (const failedKey of ['userTeams_owner', 'joinedTeams_owner']) {
    const app = harness({ failSetKeys: [failedKey],
      stored: { userTeams_owner: [legacy, oldData], joinedTeams_owner: [legacy, oldData] },
      cloud: async () => ({ success: true, data: [legacy, newData] }) });
    app.storage.bijingStudentNumber = 'BJ008';
    assert.equal((await app.manager.loadTeamsFromCloud()).success, true);
    assert.equal(app.storage[failedKey].find(item => item._id === 'bijing_1')._dataOwner, oldFingerprint);
    const successfulKey = failedKey === 'userTeams_owner' ? 'joinedTeams_owner' : 'userTeams_owner';
    assert.equal(app.storage[successfulKey].find(item => item._id === 'bijing_2')._dataOwner, newFingerprint);
    assert.equal(app.manager.loadTeamsFromStorage().some(item => item._id === 'bijing_1'), false);
    assert.equal(app.manager.loadJoinedTeamsFromStorage().some(item => item._id === 'bijing_1'), false);
    assert.equal(app.manager.getJoinedTeams().some(item => item._id === 'bijing_1'), false);
    assert.equal(app.storage.teamDataOwner_owner, undefined);
    const restarted = harness({ stored: app.storage });
    assert.equal(restarted.manager.getJoinedTeams().some(item => item._id === 'bijing_1'), false);
    assert.equal(restarted.manager.loadJoinedTeamsFromStorage().some(item => item._id === 'bijing_1'), false);
  }
});

test('discovered teams cannot open details even when already joined, while personal teams can', () => {
  const own = team('own');
  const joined = { ...team('joined', 'other'), members: ['other', 'owner'] };
  const app = harness({ stored: { userTeams_owner: [own, joined] } });
  app.page.renderTeams([own, joined, team('public', 'other')]);
  assert.equal(app.page.data.currentTab, 'created');
  const view = teamId => app.page.viewTeamDetail({ currentTarget: { dataset: { teamId } } });
  view('public');
  assert.equal(app.navigations.length, 0);
  view('own');
  view('joined');
  assert.deepEqual(app.navigations.map(item => item.url), [
    '/subpackages/team/pages/teamDetails/teamDetails?teamId=own',
    '/subpackages/team/pages/teamDetails/teamDetails?teamId=joined'
  ]);
  app.page.switchTab({ currentTarget: { dataset: { tab: 'joined' } } });
  assert.equal(app.page.data.currentTab, 'joined');
  view('public');
  view('own');
  view('joined');
  assert.equal(app.navigations.length, 2);
});

test('list blocks creation for profile-only login and clears personal state on logout', async () => {
  const app = harness({ stored: { userInfo: { nickName: 'old' }, userTeams_owner: [team('own')] },
    cloud: async () => ({ success: true, data: { teams: [] } }) });
  app.page.renderTeams([]);
  app.storage.userOpenId = '';
  app.page.createNewTeam();
  assert.equal(app.navigations.length, 0);
  assert.equal(app.modals.length, 1);
  await app.page.onShow();
  assert.equal(app.page.data.totalCreatedTeams, 0);
  assert.equal(app.page.data.totalJoinedTeams, 0);
  assert.equal(app.page.data.hasUserInfo, false);
});

test('expanded member profiles in legacy detail cache still count as joined teams', () => {
  const saved = { ...team('joined', 'other'), members: [{ openid: 'other' }, { openid: 'owner' }] };
  const app = harness({ stored: { userTeams_owner: [saved] } });
  assert.equal(app.manager.getJoinedTeams().length, 1);
  app.manager.addJoinedTeam(saved);
  assert.deepEqual(app.storage.userTeams_owner[0].members, ['other', 'owner']);
  assert.equal(app.storage.userTeams_owner[0].memberCount, 2);
});

test('late personal and public list responses cannot restore stale teams after a newer refresh', async () => {
  const oldPersonal = deferred(), oldPublic = deferred();
  const reads = { getUserTeams: 0, getAllTeams: 0 };
  const app = harness({ cloud: request => {
    if (++reads[request.type] === 1) return request.type === 'getUserTeams' ? oldPersonal.promise : oldPublic.promise;
    return Promise.resolve({ success: true, data: request.type === 'getAllTeams' ? { teams: [] } : [] });
  } });
  const oldRefresh = switchTab(app.page, 'joined');
  await app.page.refreshTeamData();
  oldPersonal.resolve({ success: true, data: [team('deleted')] });
  oldPublic.resolve({ success: true, data: { teams: [team('deleted-public', 'other')] } });
  await oldRefresh;
  assert.deepEqual(app.storage.userTeams_owner, []);
  assert.deepEqual(app.storage.allTeams_cache, []);
  assert.deepEqual(clone(app.page.data.mergedJoinedTeams), []);
  assert.deepEqual(clone(app.page.data.allTeams), []);
});

test('a user can create multiple teams and each retains its own practice rules', async () => {
  let count = 0;
  const app = harness({ cloud: async request => created(++count, request.data) });
  const first = await app.manager.createTeam({ name: '晨间组', practiceStartDate: '2026-09-01', dailyGoalMinutes: 20 });
  const second = await app.manager.createTeam({ name: '进阶组', practiceStartDate: '2026-09-10', dailyGoalMinutes: 45 });
  assert.equal(first.success, true);
  assert.equal(second.success, true);
  assert.equal(app.manager.getMyTeams().length, 2);
  assert.equal(app.calls[0].data.practiceStartDate, '2026-09-01');
  assert.equal(app.calls[1].data.dailyGoalMinutes, 45);
  assert.deepEqual(app.storage.userTeams_owner.map(team => [team.practiceStartDate, team.dailyGoalMinutes]),
    [['2026-09-01', 20], ['2026-09-10', 45]]);
  app.page.renderTeams([]);
  assert.equal(app.page.data.mergedJoinedTeams.length, 2);
  assert.equal(app.page.data.mergedJoinedTeams[1].dailyGoalMinutes, 45);
});

test('dissolving one owned team preserves the user’s other teams and rules', async () => {
  const first = { ...team('first'), practiceStartDate: '2026-09-01', dailyGoalMinutes: 20 };
  const second = { ...team('second'), practiceStartDate: '2026-09-10', dailyGoalMinutes: 60 };
  const app = harness({ stored: { userTeams_owner: [first, second], joinedTeams_owner: [first, second] },
    cloud: async () => ({ success: true }) });
  assert.equal((await app.manager.deleteTeam('first')).success, true);
  assert.deepEqual(app.storage.userTeams_owner, [second]);
  assert.deepEqual(app.storage.joinedTeams_owner, [second]);
  assert.equal(app.manager.getMyTeams().length, 1);
});

test('legacy team list rule start uses the Beijing 02:00 practice-day boundary', () => {
  const app = harness();
  assert.equal(app.page.getPracticeDate('2026-09-19T01:59:59+08:00'), '2026-09-18');
  assert.equal(app.page.getPracticeDate('2026-09-19T02:00:00+08:00'), '2026-09-19');
  assert.equal(app.page.getPracticeDate('2026-01-01T01:00:00+08:00'), '2025-12-31');
});

test('team lists preserve explicitly unset rules independently and keep legacy missing-field defaults', () => {
  const saved = [
    { ...team('unset'), practiceStartDate: null, dailyGoalMinutes: null },
    { ...team('date-only'), practiceStartDate: '2026-09-01', dailyGoalMinutes: null },
    { ...team('goal-only'), practiceStartDate: null, dailyGoalMinutes: 45 },
    { ...team('legacy'), createdAt: '2026-09-19T01:59:59+08:00' }
  ];
  const app = harness({ stored: { userTeams_owner: saved } });
  app.page.renderTeams(saved);
  const expected = [[null, null], ['2026-09-01', null], [null, 45], ['2026-09-18', 20]];
  assert.equal(app.page.data.totalJoinedTeams, saved.length);
  assert.equal(app.page.data.totalCreatedTeams, saved.length);
  for (const list of ['mergedJoinedTeams', 'allTeams']) {
    assert.deepEqual(clone(app.page.data[list].map(item => [item.practiceStartDate, item.dailyGoalMinutes])), expected, list);
  }
});

test('a different team submitted during a pending creation is not reported as that team’s success', async () => {
  const pending = deferred();
  const app = harness({ cloud: () => pending.promise });
  const first = app.manager.createTeam({ name: '团队甲', practiceStartDate: '2026-09-01', dailyGoalMinutes: 20 });
  const other = await app.manager.createTeam({ name: '团队乙', practiceStartDate: '2026-09-10', dailyGoalMinutes: 60 });
  assert.equal(other.success, false);
  assert.match(other.error, /正在创建/);
  assert.equal(app.calls.length, 1);
  pending.resolve(created(1, app.calls[0].data));
  assert.equal((await first).team.name, '团队甲');
  assert.equal(app.storage.userTeams_owner.length, 1);
});

test('remove-member client rejects non-creators, self and missing members before cloud access', async () => {
  const teamInfo = { ...team('team'), members: ['owner', 'member'], memberCount: 2 };
  for (const [viewer, target] of [['member', 'owner'], ['owner', 'owner'], ['owner', 'missing']]) {
    const app = harness({ stored: { userOpenId: viewer, [`userTeams_${viewer}`]: [teamInfo] } });
    assert.equal((await app.manager.removeTeamMember('team', target)).success, false);
    assert.equal(app.calls.length, 0);
  }
});

test('remove-member client updates both caches only after server confirmation', async () => {
  const teamInfo = { ...team('team'), members: ['owner', 'member'], memberCount: 2 };
  const stored = { userTeams_owner: [teamInfo], joinedTeams_owner: [teamInfo], allTeams_cache: [teamInfo] };
  const pending = deferred();
  const app = harness({ stored, cloud: () => pending.promise });
  const request = app.manager.removeTeamMember('team', 'member');
  assert.equal(app.storage.userTeams_owner[0].memberCount, 2);
  pending.resolve({ success: true, data: { teamId: 'team', members: ['owner'], memberCount: 1 } });
  assert.equal((await request).success, true);
  assert.equal(app.storage.userTeams_owner[0].memberCount, 1);
  assert.equal(app.storage.joinedTeams_owner[0].memberCount, 1);
  assert.equal(app.storage.allTeams_cache, undefined);
  const failure = harness({ stored, cloud: async () => ({ success: false, error: 'offline' }) });
  assert.equal((await failure.manager.removeTeamMember('team', 'member')).success, false);
  assert.equal(failure.storage.userTeams_owner[0].memberCount, 2);
});

test('remove-member responses cannot overwrite another account cache', async () => {
  const teamInfo = { ...team('team'), members: ['owner', 'member'], memberCount: 2 };
  const pending = deferred();
  const app = harness({ stored: { userTeams_owner: [teamInfo], userTeams_second: [] }, cloud: () => pending.promise });
  const request = app.manager.removeTeamMember('team', 'member');
  app.storage.userOpenId = 'second';
  pending.resolve({ success: true, data: { teamId: 'team', members: ['owner'], memberCount: 1 } });
  assert.equal((await request).success, false);
  assert.deepEqual(app.storage.userTeams_second, []);
});

const roleTeam = () => ({ ...team('team'), creatorName: '原团长', members: ['owner', 'member', 'deputy'],
  memberCount: 3, deputyLeaders: ['deputy'] });
const roleResult = overrides => ({ teamId: 'team', creator: 'owner', creatorName: '原团长',
  members: ['owner', 'member', 'deputy'], memberCount: 3, deputyLeaders: ['deputy', 'member'], ...overrides });

test('deputy appointment and revocation update both caches only after cloud confirmation', async () => {
  const saved = roleTeam();
  const pending = deferred();
  const app = harness({ stored: { userTeams_owner: [saved], joinedTeams_owner: [saved], allTeams_cache: [saved] },
    cloud: () => pending.promise });
  const request = app.manager.setTeamDeputy('team', 'member', true);
  assert.deepEqual(app.storage.userTeams_owner[0].deputyLeaders, ['deputy']);
  assert.deepEqual(app.calls[0], { type: 'setTeamDeputy', data: { teamId: 'team', memberOpenid: 'member', isDeputy: true }, openid: 'owner' });
  pending.resolve({ success: true, data: roleResult() });
  assert.equal((await request).success, true);
  assert.deepEqual(app.storage.userTeams_owner[0].deputyLeaders, ['deputy', 'member']);
  assert.deepEqual(app.storage.joinedTeams_owner[0].deputyLeaders, ['deputy', 'member']);
  assert.equal(app.storage.allTeams_cache, undefined);
  const revoke = harness({ stored: { userTeams_owner: [saved] },
    cloud: async () => ({ success: true, data: roleResult({ deputyLeaders: [] }) }) });
  assert.equal((await revoke.manager.setTeamDeputy('team', 'deputy', false)).success, true);
  assert.deepEqual(revoke.storage.joinedTeams_owner[0].deputyLeaders, []);
});

test('leader transfers to members or deputies preserve membership and immediately drop old leader privileges', async () => {
  for (const newLeader of ['member', 'deputy']) {
    const saved = roleTeam();
    const app = harness({ stored: { userTeams_owner: [saved], joinedTeams_owner: [saved] }, cloud: async () => ({
      success: true, data: roleResult({ creator: newLeader, creatorName: '新团长', deputyLeaders: newLeader === 'deputy' ? [] : ['deputy'] })
    }) });
    assert.equal((await app.manager.transferTeamLeader('team', newLeader)).success, true);
    assert.deepEqual(app.calls[0].data, { teamId: 'team', newLeaderOpenid: newLeader, expectedLeaderOpenid: 'owner' });
    assert.equal(app.manager.getMyTeams().length, 0);
    assert.equal(app.manager.getJoinedTeams().length, 1);
    assert.equal(app.storage.joinedTeams_owner[0].creator, newLeader);
    assert.equal((await app.manager.deleteTeam('team')).success, false);
    assert.equal((await app.manager.setTeamDeputy('team', 'member', true)).success, false);
    assert.equal(app.calls.length, 1);
  }
});

test('deputies and members cannot modify roles, transfer, remove members or dissolve a team', async () => {
  for (const viewer of ['member', 'deputy']) {
    const app = harness({ stored: { userOpenId: viewer, [`userTeams_${viewer}`]: [roleTeam()] } });
    assert.equal((await app.manager.setTeamDeputy('team', 'member', true)).success, false);
    assert.equal((await app.manager.setTeamDeputy('team', 'deputy', false)).success, false);
    assert.equal((await app.manager.transferTeamLeader('team', 'member')).success, false);
    assert.equal((await app.manager.removeTeamMember('team', 'member')).success, false);
    assert.equal((await app.manager.deleteTeam('team')).success, false);
    assert.equal(app.calls.length, 0);
  }
});

test('role changes reject invalid targets, inactive teams, invalid roles and an eighth deputy', async () => {
  const deputies = Array.from({ length: 7 }, (_, i) => `deputy-${i}`);
  const full = { ...roleTeam(), members: ['owner', 'member', ...deputies], deputyLeaders: deputies };
  const app = harness({ stored: { userTeams_owner: [full, { ...roleTeam(), _id: 'inactive', isActive: false }] } });
  for (const args of [['team', 'owner', true], ['team', 'missing', true], ['team', 'member', 'true'],
    ['team', 'member', true], ['inactive', 'member', true], ['', 'member', true], ['team', null, true]]) {
    assert.equal((await app.manager.setTeamDeputy(...args)).success, false);
  }
  assert.equal((await app.manager.transferTeamLeader('team', 'owner')).success, false);
  assert.equal((await app.manager.transferTeamLeader('team', 'missing')).success, false);
  assert.equal(app.calls.length, 0);
});

test('failed or malformed role results cannot change cached privileges', async () => {
  for (const result of [{ success: false, error: '权限已变更' }, ...[
    null, roleResult({ creator: 'other' }), roleResult({ teamId: 'other' }), roleResult({ members: ['member'] }),
    roleResult({ deputyLeaders: ['owner'] }), roleResult({ deputyLeaders: ['missing'] }),
    roleResult({ deputyLeaders: ['deputy'] }), roleResult({ deputyLeaders: ['member', 'member'] })
  ].map(data => ({ success: true, data }))]) {
    const saved = roleTeam();
    const app = harness({ stored: { userTeams_owner: [saved], joinedTeams_owner: [saved] }, cloud: async () => result });
    assert.equal((await app.manager.setTeamDeputy('team', 'member', true)).success, false);
    assert.deepEqual(app.storage.userTeams_owner, [saved]);
    assert.deepEqual(app.storage.joinedTeams_owner, [saved]);
  }
});

test('role mutation response cannot contaminate another account after a switch', async () => {
  for (const transfer of [false, true]) {
    const pending = deferred();
    const saved = roleTeam();
    const app = harness({ stored: { userTeams_owner: [saved], userTeams_second: [] }, cloud: () => pending.promise });
    const request = transfer ? app.manager.transferTeamLeader('team', 'member') : app.manager.setTeamDeputy('team', 'member', true);
    app.storage.userOpenId = 'second';
    pending.resolve({ success: true, data: roleResult({ creator: transfer ? 'member' : 'owner' }) });
    assert.equal((await request).success, false);
    assert.deepEqual(app.storage.userTeams_owner, [saved]);
    assert.deepEqual(app.storage.userTeams_second, []);
  }
});

test('an older team refresh cannot restore leader privileges after a transfer', async () => {
  const refresh = deferred();
  const saved = roleTeam();
  const app = harness({ stored: { userTeams_owner: [saved] }, cloud: async request => request.type === 'getUserTeams'
    ? refresh.promise : { success: true, data: roleResult({ creator: 'member', deputyLeaders: ['deputy'] }) } });
  const refreshing = app.manager.loadTeamsFromCloud();
  assert.equal((await app.manager.transferTeamLeader('team', 'member')).success, true);
  refresh.resolve({ success: true, data: [saved] });
  await refreshing;
  assert.equal(app.manager.getMyTeams().length, 0);
  assert.equal(app.storage.userTeams_owner[0].creator, 'member');
});

test('removing a deputy releases the cached deputy slot', async () => {
  const app = harness({ stored: { userTeams_owner: [roleTeam()] }, cloud: async () => ({ success: true,
    data: { teamId: 'team', members: ['owner', 'member'], memberCount: 2, deputyLeaders: [] } }) });
  assert.equal((await app.manager.removeTeamMember('team', 'deputy')).success, true);
  assert.deepEqual(app.storage.userTeams_owner[0].deputyLeaders, []);
  assert.deepEqual(app.storage.joinedTeams_owner[0].deputyLeaders, []);
});

test('creation keeps practice type and server source in user caches but excludes the operation key', async () => {
  const app = harness({ cloud: async request => created(10, request.data) });
  const result = await app.manager.createTeam({ name: '行走组', practiceType: 'walking' });
  assert.equal(result.success, true);
  assert.equal(app.calls[0].data.practiceType, 'walking');
  assert.match(app.calls[0].data.operationKey, /^[\x21-\x7e]{8,128}$/);
  assert.equal(app.storage.userTeams_owner[0].source, 'bijing');
  assert.equal(app.storage.userTeams_owner[0].practiceType, 'walking');
  assert.equal(app.storage.userTeams_owner[0].operationKey, undefined);
  assert.equal(app.storage.teamCreateOperations_v1_owner.length, 0);
});

test('failed creation retries after a new manager instance with the same operation key and uploaded icon', async () => {
  const draft = { name: '行走组', icon: 'cloud://approved-team', practiceType: 'walking' };
  const first = harness({ cloud: async () => { throw new Error('response lost'); } });
  assert.equal((await first.manager.createTeam(draft)).success, false);
  const retry = harness({ stored: first.storage, cloud: async request => created(10, request.data) });
  assert.equal((await retry.manager.createTeam(draft)).success, true);
  assert.equal(retry.calls[0].data.operationKey, first.calls[0].data.operationKey);
  assert.equal(retry.calls[0].data.icon, first.calls[0].data.icon);
  assert.equal(retry.uploads.length, 0);
  assert.equal(retry.storage.teamCreateOperations_v1_owner.length, 0);
  await retry.manager.createTeam(draft);
  assert.notEqual(retry.calls[1].data.operationKey, retry.calls[0].data.operationKey);
});

test('creation operations remain isolated by account, practice type and rules', async () => {
  const first = harness({ cloud: async () => ({ success: false, error: 'retry later' }) });
  for (const draft of [{ name: '组', practiceType: 'sitting' }, { name: '组', practiceType: 'walking' },
    { name: '组', practiceType: 'walking', dailyGoalMinutes: 30 }]) await first.manager.createTeam(draft);
  assert.equal(new Set(first.calls.map(call => call.data.operationKey)).size, 3);
  const second = harness({ stored: { ...first.storage, userOpenId: 'second' },
    cloud: async () => ({ success: false, error: 'retry later' }) });
  await second.manager.createTeam({ name: '组', practiceType: 'sitting' });
  assert.notEqual(second.calls[0].data.operationKey, first.calls[0].data.operationKey);
  assert.equal(second.storage.teamCreateOperations_v1_owner.length, 3);
  assert.equal(second.storage.teamCreateOperations_v1_second.length, 1);
});

test('pending creation cannot merge a different practice type and invalid types never reach cloud', async () => {
  const pending = deferred();
  const app = harness({ cloud: () => pending.promise });
  const first = app.manager.createTeam({ name: '组', practiceType: 'walking' });
  assert.equal((await app.manager.createTeam({ name: '组', practiceType: 'instant' })).success, false);
  pending.resolve(created(10, app.calls[0].data));
  await first;
  assert.equal(app.calls.length, 1);
  assert.equal((await app.manager.createTeam({ name: '组', practiceType: 'unknown' })).success, false);
  assert.equal(app.calls.length, 1);
});

test('team lists show practice labels while existing teams keep the sitting label', () => {
  const teams = [{ ...team('old') }, { ...team('walking'), practiceType: 'walking', source: 'bijing' },
    { ...team('kindness'), practiceType: 'kindness', source: 'bijing' }];
  const app = harness({ stored: { userTeams_owner: teams } });
  app.page.renderTeams(teams);
  for (const list of ['mergedJoinedTeams', 'allTeams']) {
    assert.deepEqual(Array.from(app.page.data[list], item => item.practiceTypeName), ['静坐觉察', '走路觉察', '日行一善']);
    assert.equal(app.page.data[list][1].source, 'bijing');
  }
});

test('an upgraded single-practice client reuses the existing six-field creation fingerprint', async () => {
  const draft = { name: '旧版待确认', description: '同一表单', icon: dataIcon, practiceType: 'walking', practiceStartDate: '2026-09-01', dailyGoalMinutes: 30 };
  const fingerprint = JSON.stringify([draft.name, draft.description, draft.icon, draft.practiceType, draft.practiceStartDate, draft.dailyGoalMinutes]);
  const app = harness({ stored: { teamCreateOperations_v1_owner: [{ fingerprint, operationKey: 'old-version-create-key' }] },
    cloud: async request => created(20, request.data) });
  assert.equal((await app.manager.createTeam(draft)).success, true);
  assert.equal(app.calls[0].data.operationKey, 'old-version-create-key');
});

test('adding or editing secondary homework changes the creation operation while identical retries reuse it', async () => {
  const draft = { name: '多项待确认', practiceType: 'sitting', practices: [
    { practiceType: 'sitting', practiceStartDate: null, dailyGoalMinutes: null },
    { practiceType: 'kindness', practiceStartDate: null, dailyGoalMinutes: 1 }
  ] };
  const app = harness({ cloud: async () => ({ success: false, error: '响应丢失' }) });
  await app.manager.createTeam(draft);
  await app.manager.createTeam(clone(draft));
  assert.equal(app.calls[0].data.operationKey, app.calls[1].data.operationKey);
  draft.practices[1].dailyGoalMinutes = 3;
  await app.manager.createTeam(draft);
  assert.notEqual(app.calls[1].data.operationKey, app.calls[2].data.operationKey);
  assert.equal(app.calls[2].data.practices[1].dailyGoalMinutes, 3);
});

test('team page always shows create team button and empty-state prompts without hidden taps', () => {
  const wxml = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/team/team.wxml'), 'utf8');
  assert.doesNotMatch(pageSource, /showCreateTeam|onHeroTap|_heroTapCount/);
  assert.doesNotMatch(wxml, /showCreateTeam|onHeroTap/);
  assert.match(wxml, /<button class="create-button" size="mini" bindtap="createNewTeam" aria-label="创建团队">创建团队<\/button>/);
  assert.match(wxml, /<button class="primary-button" bindtap="createNewTeam">创建第一个团队<\/button>/);
  assert.match(wxml, /创建一个团队，邀请伙伴加入。/);
});
