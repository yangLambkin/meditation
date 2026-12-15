const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const crypto = require('node:crypto');

const NOW = Date.parse('2026-09-17T04:00:00Z');
const clone = value => value === undefined ? value : JSON.parse(JSON.stringify(value));
const team = (extra = {}) => ({ _id: 'team', name: '一起冥想', creator: 'owner', creatorName: '队长',
  members: ['owner'], memberCount: 1, isActive: true, createdAt: '2026-09-01T00:00:00Z', ...extra });
const invitation = (extra = {}) => ({ _id: 'invite', teamId: 'team', inviterId: 'owner',
  status: 'pending', expireTime: new Date(NOW + 1000).toISOString(), ...extra });

function harness(initial = {}, options = {}) {
  let stored = clone({ teams: [], team_members: [], invites: [], invite_actions: [], users: [], meditation_records: [], ...initial });
  const reads = [];
  const writes = [];
  let transactions = 0;
  const now = options.now || NOW;
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  function matches(row, filter) {
    return Object.entries(filter).every(([key, value]) => {
      if (key === '$or') return value.some(condition => matches(row, condition));
      if (value && value.inValues) return value.inValues.includes(row[key]);
      if (value && value.neq !== undefined) return row[key] !== value.neq;
      if (value && value.exists !== undefined) return Object.hasOwn(row, key) === value.exists;
      if (value && value.regex !== undefined) return new RegExp(value.regex, value.options).test(row[key]);
      if (value && value.bounds) return value.bounds.every(bound => bound.kind === 'gt' ? row[key] > bound.value :
        bound.kind === 'gte' ? row[key] >= bound.value : row[key] <= bound.value);
      return Array.isArray(row[key]) ? row[key].includes(value) : row[key] === value;
    });
  }
  const shouldFail = (name, action) => {
    if (options.fail === `${name}:${action}`) throw new Error(`${name} ${action} unavailable`);
  };
  function collection(rows, name, inTransaction, readSet) {
    function query(filter = {}) {
      assert.equal(inTransaction, false, 'CloudBase transactions support document operations only');
      let offset = 0;
      let limit = 20;
      let projection;
      const orders = [];
      return {
        orderBy(field, direction) { orders.push([field, direction]); return this; },
        skip(value) { offset = value; return this; },
        limit(value) { limit = value; return this; },
        field(value) { projection = value; return this; },
        async get() {
          shouldFail(name, 'get');
          reads.push({ name, filter: clone(filter), offset, limit, projection: clone(projection), inTransaction });
          const result = rows[name].filter(row => matches(row, filter)).sort((a, b) => {
            for (const [field, direction] of orders) {
              const order = a[field] < b[field] ? -1 : a[field] > b[field] ? 1 : 0;
              if (order) return direction === 'desc' ? -order : order;
            }
            return 0;
          });
          const data = clone(result.slice(offset, offset + limit).map(row => projection
            ? Object.fromEntries(Object.entries(row).filter(([key]) => projection[key])) : row));
          if (options.afterQuery) options.afterQuery({ name, filter: clone(filter), offset, limit, data: clone(data) }, rows);
          return { data };
        },
        async count() {
          shouldFail(name, 'count');
          reads.push({ name, filter: clone(filter), action: 'count' });
          return { total: rows[name].filter(row => matches(row, filter)).length };
        },
        async remove() {
          shouldFail(name, 'remove');
          writes.push({ name, action: 'removeWhere', inTransaction });
          const previous = rows[name].length;
          rows[name] = rows[name].filter(row => !matches(row, filter));
          return { stats: { removed: previous - rows[name].length } };
        }
      };
    }
    return {
      where: query,
      doc(id) {
        return {
          async get() {
            shouldFail(name, 'get');
            reads.push({ name, id, inTransaction });
            if (readSet) readSet.push([name, id]);
            return { data: clone(rows[name].find(row => row._id === id)) };
          },
          async update({ data }) {
            shouldFail(name, 'update');
            writes.push({ name, id, action: 'update', inTransaction });
            const target = rows[name].find(row => row._id === id);
            if (!target) throw new Error('document missing');
            Object.assign(target, clone(data));
            return { stats: { updated: 1 } };
          },
          async set({ data }) {
            shouldFail(name, 'set');
            writes.push({ name, id, action: 'set', inTransaction });
            rows[name] = rows[name].filter(row => row._id !== id);
            rows[name].push({ _id: id, ...clone(data) });
            return { _id: id };
          },
          async remove() {
            shouldFail(name, 'remove');
            writes.push({ name, id, action: 'remove', inTransaction });
            const previous = rows[name].length;
            rows[name] = rows[name].filter(row => row._id !== id);
            return { stats: { removed: previous - rows[name].length } };
          }
        };
      },
      async add({ data }) {
        assert.equal(inTransaction, false, 'transaction inserts must use a known document ID');
        shouldFail(name, 'add');
        writes.push({ name, action: 'add', inTransaction });
        const id = data._id || `${name}-${rows[name].length + 1}`;
        if (rows[name].some(row => row._id === id)) throw new Error('duplicate document');
        rows[name].push({ ...clone(data), _id: id });
        return { _id: id };
      }
    };
  }
  const bound = (kind, value) => ({ bounds: [{ kind, value }], and(other) { return { bounds: [...this.bounds, ...other.bounds] }; } });
  const database = {
    command: {
      gt: value => bound('gt', value), gte: value => bound('gte', value), lte: value => bound('lte', value),
      in: values => ({ inValues: values }), neq: value => ({ neq: value }), exists: value => ({ exists: value }),
      and: conditions => Object.assign({}, ...conditions), or: conditions => ({ $or: conditions })
    },
    serverDate: () => new FixedDate(),
    RegExp: value => ({ regex: value.regexp, options: value.options }),
    collection: name => collection(stored, name, false),
    async runTransaction(callback) {
      transactions++;
      // Model optimistic document conflicts, not predicate locks/full serialization.
      // This tests the transaction boundaries; a deployed CloudBase integration is still separate.
      for (let attempt = 0; attempt < 4; attempt++) {
        const before = clone(stored);
        const pending = clone(before);
        const readSet = [];
        const value = await callback({ collection: name => collection(pending, name, true, readSet) });
        if (options.fail === 'commit') throw new Error('commit unavailable');
        const changes = [];
        for (const name of Object.keys(pending)) {
          const ids = new Set([...before[name], ...pending[name]].map(row => row._id));
          for (const id of ids) {
            const original = before[name].find(row => row._id === id);
            const updated = pending[name].find(row => row._id === id);
            if (JSON.stringify(original) !== JSON.stringify(updated)) changes.push([name, id, updated]);
          }
        }
        const hasConflict = [...readSet, ...changes].some(([name, id]) =>
          JSON.stringify(before[name].find(row => row._id === id)) !== JSON.stringify(stored[name].find(row => row._id === id)));
        if (hasConflict) continue;
        for (const [name, id, updated] of changes) {
          stored[name] = stored[name].filter(row => row._id !== id);
          if (updated) stored[name].push(updated);
        }
        return value;
      }
      throw new Error('transaction conflict');
    }
  };
  function load(openid) {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../cloudfunctions/teamManager/index.js'), 'utf8'), {
      module, exports: module.exports, Date: FixedDate, console: { log() {}, warn() {}, error() {} },
      require(name) {
        if (name === 'crypto') return crypto;
        if (name === './maintenanceAuth') return require('../cloudfunctions/teamManager/maintenanceAuth');
        assert.equal(name, 'wx-server-sdk');
        return { init() {}, DYNAMIC_CURRENT_ENV: 'test', database: () => database, getWXContext: () => ({ OPENID: openid }) };
      }
    });
    return module.exports.main;
  }
  return {
    reads, writes,
    get stored() { return clone(stored); },
    get transactions() { return transactions; },
    async call(type, data, openid = 'owner', extra = {}) { return clone(await load(openid)({ type, data, ...extra })); }
  };
}

test('client supplied OPENIDs cannot impersonate creator or joined user; authentication is required', async () => {
  const app = harness({ teams: [team()], invites: [invitation()] });
  assert.equal((await app.call('deleteTeam', { teamId: 'team' }, 'attacker', { openid: 'owner' })).success, false);
  assert.equal((await app.call('updateTeam', { teamId: 'team', teamData: { name: '恶意改名' } }, 'attacker', { openid: 'owner' })).success, false);
  assert.equal((await app.call('createTeam', { name: '伪造' }, '', { openid: 'owner' })).success, false);
  assert.equal((await app.call('getUserTeams', {}, 'attacker', { openid: 'owner' })).data.length, 0);
  assert.equal((await app.call('joinTeam', { teamId: 'team', inviteId: 'invite', openid: 'victim' }, 'attacker')).success, true);
  assert.deepEqual(app.stored.teams[0].members, ['owner', 'attacker']);
  assert.equal(app.stored.team_members[0].openid, 'attacker');
});

test('creation validates input, persists creator membership, and returns a canonical cloud team', async () => {
  const app = harness();
  for (const data of [null, {}, { name: '  ' }, { name: 'a'.repeat(21) }, { name: '团队', description: 'a'.repeat(101) }]) {
    assert.equal((await app.call('createTeam', data)).success, false);
  }
  assert.equal(app.writes.length, 0);
  const result = await app.call('createTeam', { name: '  团队  ', icon: 'wxfile://tmp_avatar', creator: 'fake', members: ['fake'] });
  assert.equal(result.success, true);
  assert.equal(result.data.teamId, result.data.team._id);
  assert.equal(result.data.team.creator, 'owner');
  assert.deepEqual(result.data.team.members, ['owner']);
  assert.equal(result.data.team.icon, '/images/icons/team.png');
  assert.equal(result.data.team.name, '团队');
  assert.ok(Number.isFinite(Date.parse(result.data.team.createdAt)));
  assert.equal((await app.call('createTeam', { name: '第二个' })).success, true);
  assert.equal((await app.call('createTeam', { name: '团队' }, 'other')).success, false);
});

test('team updates whitelist presentation fields and cannot replace owner, members or active state', async () => {
  const app = harness({ teams: [team()] });
  const result = await app.call('updateTeam', { teamId: 'team', teamData: {
    name: '新名字', description: '一起练习', creator: 'attacker', members: [], memberCount: 0, isActive: false
  } });
  assert.equal(result.success, true);
  assert.equal(app.stored.teams[0].creator, 'owner');
  assert.deepEqual(app.stored.teams[0].members, ['owner']);
  assert.equal(app.stored.teams[0].memberCount, 1);
  assert.equal(app.stored.teams[0].isActive, true);
  assert.equal(app.stored.teams[0].name, '新名字');
});

test('a creator can create multiple teams concurrently while team names stay unique', async () => {
  for (const inputs of [
    [{ name: '团队甲', owner: 'owner' }, { name: '团队乙', owner: 'owner' }],
    [{ name: '同名团队', owner: 'first' }, { name: '同名团队', owner: 'second' }]
  ]) {
    const app = harness();
    const results = await Promise.all(inputs.map(input => app.call('createTeam', { name: input.name }, input.owner)));
    const expected = inputs[0].name === inputs[1].name ? 1 : 2;
    assert.equal(results.filter(result => result.success).length, expected);
    assert.equal(app.stored.teams.filter(item => item.isActive).length, expected);
    assert.equal((await app.call('getAllTeams', {}, '')).data.count, expected);
    assert.equal(app.stored.teams.filter(item => item.lockField === 'creator').length, 0);
    assert.ok(app.reads.filter(read => read.inTransaction).every(read => typeof read.id === 'string'));
  }
});

test('simultaneous renames cannot duplicate a name, and deleted or renamed reservations can be reused', async () => {
  const app = harness({ teams: [team(), team({ _id: 'second', name: '另一团队', creator: 'other', members: ['other'] })] });
  const results = await Promise.all([
    app.call('updateTeam', { teamId: 'team', teamData: { name: '共同名字' } }),
    app.call('updateTeam', { teamId: 'second', teamData: { name: '共同名字' } }, 'other')
  ]);
  assert.equal(results.filter(result => result.success).length, 1);
  assert.equal(app.stored.teams.filter(item => item.isActive && item.name === '共同名字').length, 1);

  const created = harness();
  const first = await created.call('createTeam', { name: '原名' });
  assert.equal((await created.call('updateTeam', { teamId: first.data.teamId, teamData: { name: '改名' } })).success, true);
  assert.equal((await created.call('createTeam', { name: '原名' }, 'another')).success, true);
  assert.equal((await created.call('deleteTeam', { teamId: first.data.teamId })).success, true);
  assert.equal((await created.call('createTeam', { name: '改名' })).success, true);
  assert.equal((await created.call('getAllTeams', {}, '')).data.count, 2);
});

test('join retries, leaving, and rejoining never duplicate members or retain stale member relations', async () => {
  const app = harness({ teams: [team()], invites: [invitation()] });
  const joinData = { teamId: 'team', inviteId: 'invite' };
  const results = await Promise.all([app.call('joinTeam', joinData, 'member'), app.call('joinTeam', joinData, 'member')]);
  assert.ok(results.every(result => result.success));
  assert.deepEqual(app.stored.teams[0].members, ['owner', 'member']);
  assert.equal(app.stored.teams[0].memberCount, 2);
  assert.equal(app.stored.team_members.length, 1);
  assert.equal((await app.call('joinTeam', { teamId: 'team' }, 'member')).success, true, 'already joined retries do not require an invite');
  assert.equal((await app.call('leaveTeam', { teamId: 'team' }, 'member')).success, true);
  assert.equal(app.stored.team_members.length, 0);
  assert.equal((await app.call('leaveTeam', { teamId: 'team' }, 'member')).success, true);
  assert.equal(app.stored.teams[0].memberCount, 1);
  assert.equal((await app.call('joinTeam', { teamId: 'team' }, 'member')).success, false, 'leaving requires a fresh admission check');
  assert.equal((await app.call('joinTeam', joinData, 'member')).success, true);
  assert.equal(app.stored.teams[0].memberCount, 2);
  assert.equal((await app.call('leaveTeam', { teamId: 'team' })).success, false);
  assert.ok(app.writes.every(write => write.inTransaction));
});

test('member relations left by old clients can be repaired when rejoining', async () => {
  const app = harness({ teams: [team()], invites: [invitation()], team_members: [{ _id: 'team_member', teamId: 'team', openid: 'member', status: 'active' }] });
  assert.equal((await app.call('joinTeam', { teamId: 'team', inviteId: 'invite' }, 'member')).success, true);
  assert.equal(app.stored.team_members.length, 1);
  assert.equal(app.stored.teams[0].memberCount, 2);
});

test('concurrent admission at the 500-member capacity uses canonical membership, not a stale stored counter', async () => {
  const members = ['owner', ...Array.from({ length: 498 }, (_, index) => `member-${index}`)];
  const app = harness({ teams: [team({ members, memberCount: 1 })], invites: [invitation()] });
  const results = await Promise.all([app.call('joinTeam', { teamId: 'team', inviteId: 'invite' }, 'last-slot'), app.call('joinTeam', { teamId: 'team', inviteId: 'invite' }, 'over-limit')]);
  assert.equal(results.filter(result => result.success).length, 1);
  assert.equal(app.stored.teams[0].members.length, 500);
  assert.equal(app.stored.teams[0].memberCount, 500);
  assert.equal(app.stored.team_members.length, 1);
  assert.equal(results.find(result => !result.success).error, '团队人数已达上限');
  assert.equal((await app.call('joinTeam', { teamId: 'team' })).success, true, 'existing members can retry at capacity');
  const fullTeam = app.stored;
  assert.equal((await app.call('joinTeam', { teamId: 'team', inviteId: 'invite' }, 'another-member')).success, false);
  assert.deepEqual(app.stored, fullTeam, 'rejected joins leave membership and relations unchanged');
});

test('teams at the former 50-member limit and below 500 can admit members despite stale counts and duplicates', async () => {
  for (const count of [50, 499]) {
    const members = ['owner', ...Array.from({ length: count - 1 }, (_, index) => `member-${index}`)];
    const app = harness({ teams: [team({ members: [...members, 'owner', members[1]], memberCount: 500 })], invites: [invitation()] });
    const result = await app.call('joinTeam', { teamId: 'team', inviteId: 'invite' }, 'new-member');
    assert.equal(result.success, true, `${count} canonical members should allow another member`);
    assert.deepEqual(app.stored.teams[0].members, [...members, 'new-member']);
    assert.equal(app.stored.teams[0].memberCount, count + 1);
    assert.equal(app.stored.team_members.length, 1);
    assert.equal(app.stored.team_members[0].openid, 'new-member');
    assert.equal((await app.call('joinTeam', { teamId: 'team' }, 'new-member')).success, true);
    assert.equal(app.stored.teams[0].memberCount, count + 1, 'retries do not consume another slot');
  }
});

test('membership and relation writes roll back together on join/leave/commit failure', async () => {
  for (const fail of ['team_members:set', 'teams:update', 'commit']) {
    const initial = { teams: [team()], invites: [invitation()] };
    const app = harness(initial, { fail });
    assert.equal((await app.call('joinTeam', { teamId: 'team', inviteId: 'invite' }, 'member')).success, false, fail);
    assert.deepEqual(app.stored.teams, initial.teams, fail);
    assert.deepEqual(app.stored.team_members, [], fail);
  }
  const initial = { teams: [team({ members: ['owner', 'member'], memberCount: 2 })],
    team_members: [{ _id: 'team_member', teamId: 'team', openid: 'member' }] };
  const app = harness(initial, { fail: 'team_members:remove' });
  assert.equal((await app.call('leaveTeam', { teamId: 'team' }, 'member')).success, false);
  assert.deepEqual(app.stored.teams, initial.teams);
  assert.deepEqual(app.stored.team_members, initial.team_members);
});

test('ordinary members cannot generate an invitation by impersonating a leader', async () => {
  const app = harness({ teams: [team({ members: ['owner', 'member'] })] });
  for (const openid of ['outsider', 'member', '']) {
    const denied = await app.call('generateInvite', { teamId: 'team', inviterId: 'owner', creator: 'owner' }, openid, { openid: 'owner' });
    assert.equal(denied.success, false, openid);
  }
  assert.equal(app.writes.length, 0);
  const result = await app.call('generateInvite', { teamId: 'team', teamName: '伪造名字', inviterId: 'member' });
  assert.equal(result.success, true);
  assert.ok(result.data.sharePath.startsWith('/subpackages/team/pages/joinTeam/joinTeam?'));
  assert.ok(result.data.sharePath.includes(`teamName=${encodeURIComponent('一起冥想')}`));
  assert.equal(app.stored.invites[0].inviterId, 'owner');
  assert.equal(app.stored.invites[0].teamName, '一起冥想');
  assert.equal(result.data.expireTime, NOW + 7 * 24 * 60 * 60 * 1000);
  assert.equal(Date.parse(app.stored.invites[0].expireTime), result.data.expireTime);
  const writesBeforeDeniedReuse = app.writes.length;
  assert.equal((await app.call('generateInvite', { teamId: 'team' }, 'member')).success, false);
  assert.equal(app.writes.length, writesBeforeDeniedReuse);
});

test('invitation generation reuses persisted credentials without writes or extending the seven-day expiry', async () => {
  const firstApp = harness({ teams: [team()] });
  const first = await firstApp.call('generateInvite', { teamId: 'team' });
  assert.equal(first.success, true);
  assert.match(first.data.inviteId, /^invite_[a-f0-9]{32}$/);
  const later = harness(firstApp.stored, { now: NOW + 6 * 24 * 60 * 60 * 1000 });
  const second = await later.call('generateInvite', { teamId: 'team' });
  const third = await later.call('generateInvite', { teamId: 'team', inviterName: '新昵称' });
  assert.deepEqual(second, first);
  assert.deepEqual(third, first);
  assert.equal(later.writes.length, 0);
  assert.equal(later.reads.length, 6);
  assert.ok(later.reads.every(read => read.inTransaction && typeof read.id === 'string'));
  assert.deepEqual(later.stored, firstApp.stored);
});

test('concurrent invitation requests share one random credential and cannot use the predictable cache ID to join', async () => {
  const app = harness({ teams: [team({ members: ['owner', 'member'] })] });
  const results = await Promise.all(Array.from({ length: 8 }, () => app.call('generateInvite', { teamId: 'team' })));
  assert.ok(results.every(result => result.success));
  assert.equal(new Set(results.map(result => result.data.inviteId)).size, 1);
  assert.equal(new Set(results.map(result => result.data.expireTime)).size, 1);
  assert.equal(app.stored.invites.length, 2);
  const cache = app.stored.invites.find(row => row._type === 'team_invite_cache');
  assert.equal(cache.inviteId, results[0].data.inviteId);
  assert.equal(cache.teamId, 'team');
  assert.equal(cache.status, undefined);
  assert.equal(cache.expireTime, undefined);
  assert.equal((await app.call('joinTeam', { teamId: 'team', inviteId: cache._id }, 'outsider')).success, false);
  assert.deepEqual(app.stored.teams[0], team({ members: ['owner', 'member'] }));
  for (const type of ['getUserTeams', 'getAllTeams', 'getTeamInfo']) {
    const read = await app.call(type, { teamId: 'team' }, 'member');
    assert.equal(read.success, true);
    assert.equal(JSON.stringify(read).includes(cache.inviteId), false, type);
  }
});

test('reused invitations include the current team name in the share path and title', async () => {
  const app = harness({ teams: [team()] });
  const first = await app.call('generateInvite', { teamId: 'team' });
  assert.equal((await app.call('updateTeam', { teamId: 'team', teamData: { name: '新的团队名' } })).success, true);
  const previousWrites = app.writes.length;
  const renamed = await app.call('generateInvite', { teamId: 'team', teamName: '客户端旧名称' });
  assert.equal(renamed.success, true);
  assert.equal(renamed.data.inviteId, first.data.inviteId);
  assert.equal(renamed.data.expireTime, first.data.expireTime);
  assert.equal(renamed.data.title, '邀请您加入新的团队名团队');
  assert.ok(renamed.data.sharePath.includes(`teamName=${encodeURIComponent('新的团队名')}`));
  assert.equal(app.writes.length, previousWrites);
});

test('expired, revoked, missing or mismatched cached invitations are replaced without changing historical invitations', async () => {
  const firstApp = harness({ teams: [team()] });
  const first = await firstApp.call('generateInvite', { teamId: 'team' });
  const replacements = [
    ['expiry boundary', { expireTime: new Date(NOW).toISOString() }],
    ['expired', { expireTime: new Date(NOW - 1).toISOString() }],
    ['invalid expiry', { expireTime: null }],
    ['revoked', { status: 'revoked' }],
    ['former creator', { inviterId: 'former-owner' }],
    ['other team', { teamId: 'other-team' }],
    ['missing', null]
  ];
  for (const [label, change] of replacements) {
    const initial = firstApp.stored;
    const oldInvite = initial.invites.find(row => row._id === first.data.inviteId);
    if (change) Object.assign(oldInvite, change);
    else initial.invites = initial.invites.filter(row => row._id !== first.data.inviteId);
    const app = harness(initial);
    const fresh = await app.call('generateInvite', { teamId: 'team' });
    assert.equal(fresh.success, true, label);
    assert.notEqual(fresh.data.inviteId, first.data.inviteId, label);
    assert.equal(fresh.data.expireTime, NOW + 7 * 24 * 60 * 60 * 1000, label);
    assert.equal(app.stored.invites.find(row => row._type === 'team_invite_cache').inviteId, fresh.data.inviteId, label);
    assert.deepEqual(app.stored.invites.find(row => row._id === first.data.inviteId), change ? oldInvite : undefined, label);
    assert.equal((await app.call('generateInvite', { teamId: 'team' })).data.inviteId, fresh.data.inviteId, label);
  }
});

test('new and reused group invitations admit multiple people while legacy invitations remain valid', async () => {
  const app = harness({ teams: [team()], invites: [invitation()] });
  const generated = await app.call('generateInvite', { teamId: 'team' });
  const reused = await app.call('generateInvite', { teamId: 'team' });
  assert.equal(generated.data.inviteId, reused.data.inviteId);
  const joined = await Promise.all(['first', 'second'].map(openid =>
    app.call('joinTeam', { teamId: 'team', inviteId: reused.data.inviteId }, openid)));
  assert.ok(joined.every(result => result.success));
  assert.equal((await app.call('joinTeam', { teamId: 'team', inviteId: 'invite' }, 'legacy-member')).success, true);
  assert.equal(app.stored.teams[0].memberCount, 4);
  assert.equal(app.stored.invites.find(row => row._id === generated.data.inviteId).status, 'pending');
  assert.equal((await app.call('generateInvite', { teamId: 'team' })).data.inviteId, generated.data.inviteId);
  assert.equal((await app.call('deleteTeam', { teamId: 'team' })).success, true);
  assert.equal(app.stored.invites.length, 0, 'team deletion removes cache and invitation documents');
});

test('accepted cached invitations are reused but inactive teams and storage failures cannot generate invitations', async () => {
  const firstApp = harness({ teams: [team()] });
  const first = await firstApp.call('generateInvite', { teamId: 'team' });
  const initial = firstApp.stored;
  initial.invites.find(row => row._id === first.data.inviteId).status = 'accepted';
  const accepted = harness(initial);
  assert.equal((await accepted.call('generateInvite', { teamId: 'team' })).data.inviteId, first.data.inviteId);
  assert.equal(accepted.writes.length, 0);
  for (const teams of [[], [team({ isActive: false })]]) {
    const inactive = harness({ teams, invites: initial.invites });
    assert.equal((await inactive.call('generateInvite', { teamId: 'team' })).success, false);
    assert.equal(inactive.writes.length, 0);
  }
  for (const fail of ['invites:get', 'invites:set', 'commit']) {
    const app = harness({ teams: [team()] }, { fail });
    assert.equal((await app.call('generateInvite', { teamId: 'team' })).success, false, fail);
    assert.equal(app.stored.invites.length, 0, fail);
  }
});

test('direct joins and forged creator parameters cannot admit a new member without a saved invitation', async () => {
  for (const data of [
    { teamId: 'team' },
    { teamId: 'team', inviterId: 'owner' },
    { teamId: 'team', inviteId: '', inviterId: 'owner' },
    { teamId: 'team', inviteId: '   ', inviterId: 'owner' },
    { teamId: 'team', inviteId: { inviterId: 'owner' } },
    { teamId: 'team', inviteId: 'missing', inviterId: 'owner', creator: 'owner' }
  ]) {
    const app = harness({ teams: [team()] });
    const result = await app.call('joinTeam', data, 'new-member');
    assert.equal(result.success, false, JSON.stringify(data));
    assert.deepEqual(app.stored.teams[0].members, ['owner']);
    assert.equal(app.stored.team_members.length, 0);
    assert.equal(app.writes.length, 0);
  }
});

test('group invitations remain usable by multiple people, bind inviter/team, and enforce expiry', async () => {
  const app = harness({ teams: [team()], invites: [invitation()] });
  const joined = await Promise.all(['first', 'second'].map(openid =>
    app.call('joinTeam', { teamId: 'team', inviteId: 'invite', inviterId: 'spoofed' }, openid)));
  assert.ok(joined.every(result => result.success));
  assert.equal(app.stored.teams[0].memberCount, 3);
  assert.ok(app.stored.team_members.every(member => member.invitedBy === 'owner'));
  assert.ok(app.stored.team_members.every(member => member.inviteId === 'invite'));
  assert.equal(app.stored.invites[0].status, 'pending');
  assert.ok(app.reads.filter(read => read.name === 'invites').every(read => read.inTransaction));
  for (const change of [{ teamId: 'other-team' }, { expireTime: new Date(NOW).toISOString() },
    { expireTime: new Date(NOW - 1).toISOString() }, { status: 'revoked' }, { status: 'unknown' },
    { expireTime: null }, { expireTime: 'invalid' }, { expireTime: {} }]) {
    const invalid = harness({ teams: [team()], invites: [invitation(change)] });
    assert.equal((await invalid.call('joinTeam', { teamId: 'team', inviteId: 'invite' }, 'member')).success, false);
    assert.equal(invalid.stored.teams[0].memberCount, 1);
    assert.equal(invalid.writes.length, 0);
  }
  const legacyAccepted = harness({ teams: [team()], invites: [invitation({ status: 'accepted' })] });
  assert.equal((await legacyAccepted.call('joinTeam', { teamId: 'team', inviteId: 'invite' }, 'new-member')).success, true);
});

test('historical invitations from ordinary members and former creators no longer admit new members', async () => {
  for (const inviterId of ['member', 'former-owner', 'outsider', '', null]) {
    const app = harness({ teams: [team({ members: ['owner', 'member', 'former-owner'] })], invites: [invitation({ inviterId })] });
    const denied = await app.call('joinTeam', { teamId: 'team', inviteId: 'invite', inviterId: 'owner' }, 'new-member');
    assert.equal(denied.success, false, String(inviterId));
    assert.equal(app.stored.team_members.length, 0);
    assert.equal(app.writes.length, 0);
  }
});

test('invitation storage failures cannot be mistaken for permission to join', async () => {
  const app = harness({ teams: [team()], invites: [invitation()] }, { fail: 'invites:get' });
  assert.equal((await app.call('joinTeam', { teamId: 'team', inviteId: 'invite' }, 'member')).success, false);
  assert.deepEqual(app.stored.teams[0].members, ['owner']);
  assert.equal(app.writes.length, 0);
});

test('ordinary members cannot record invitation generation, including historical member invitations', async () => {
  const app = harness({ teams: [team({ members: ['owner', 'member'] })], invites: [
    invitation(), invitation({ _id: 'member-invite', inviterId: 'member' })
  ] });
  for (const [openid, inviteId] of [['member', 'invite'], ['member', 'member-invite'], ['outsider', 'invite'], ['', 'invite']]) {
    const denied = await app.call('recordInviteAction', { teamId: 'team', inviteId, inviterId: 'owner' }, openid, { openid: 'owner' });
    assert.equal(denied.success, false, `${openid}:${inviteId}`);
  }
  assert.equal((await app.call('recordInviteAction', { teamId: 'team', inviteId: 'member-invite' })).success, false);
  assert.equal(app.writes.length, 0);
  assert.equal((await app.call('recordInviteAction', { teamId: 'team', inviteId: 'invite' })).success, true);
  assert.equal(app.stored.invite_actions[0].inviterId, 'owner');
});

test('invitation telemetry derives identities from saved invite/membership, not payload values', async () => {
  const app = harness({ teams: [team()], invites: [{ _id: 'invite', teamId: 'team', inviterId: 'owner', status: 'pending', expireTime: new Date(NOW + 1000).toISOString() }] });
  assert.equal((await app.call('recordInviteAction', { teamId: 'team', inviteId: 'invite', inviterId: 'fake' })).success, true);
  assert.equal(app.stored.invite_actions[0].inviterId, 'owner');
  await app.call('joinTeam', { teamId: 'team', inviteId: 'invite' }, 'member');
  assert.equal((await app.call('recordInviteRelation', { teamId: 'team', inviterId: 'fake', inviteeId: 'victim', inviteId: 'fake' }, 'member')).success, true);
  assert.equal(app.stored.invite_actions[1].inviterId, 'owner');
  assert.equal(app.stored.invite_actions[1].inviteeId, 'member');
  assert.equal(app.stored.invite_actions[1].inviteId, 'invite');
});

test('public team preview hides OPENIDs and reports membership from cloud identity', async () => {
  const app = harness({ teams: [team()], users: [{ _openid: 'owner', nickName: '真实昵称', avatarUrl: 'avatar' }] });
  const preview = await app.call('getTeamInfo', { teamId: 'team' }, '', { openid: 'owner' });
  assert.equal(preview.success, true);
  assert.equal(preview.data.isMember, false);
  assert.equal(preview.data.creator, undefined);
  assert.equal(preview.data.members[0].openid, undefined);
  assert.equal(preview.data.members[0].nickname, '真实昵称');
  const member = await app.call('getTeamInfo', { teamId: 'team' });
  assert.equal(member.data.isMember, true);
  assert.equal(member.data.members[0].openid, 'owner');
  assert.equal((await app.call('checkTeamMember', { teamId: 'team', openid: 'owner' }, 'outsider')).isMember, false);
});

test('member roster batches minimal profile fields and never reads practice history', async () => {
  const ids = Array.from({ length: 500 }, (_, index) => index === 0 ? 'owner' : `member-${index}`);
  const app = harness({ teams: [team({ members: ids })], users: ids.map((id, index) => ({
    _id: `profile-${String(index).padStart(3, '0')}`, _openid: id, nickName: id, avatarUrl: `cloud://${id}`,
    bijingBound: index === 1, bijingStudentNumber: index === 1 ? ' BJ123456 ' : 'BJ_STALE',
    bijingBindingVersion: 'private-token', secret: 'private-profile'
  })) });
  const result = await app.call('getTeamInfo', { teamId: 'team' });
  assert.equal(result.success, true);
  assert.equal(result.data.members.length, 500);
  assert.equal(result.data.members[1].bijingStudentNumber, 'BJ123456');
  assert.equal(result.data.members[0].bijingStudentNumber, '');
  assert.equal(app.reads.filter(read => read.name === 'meditation_records').length, 0);
  const profileReads = app.reads.filter(read => read.name === 'users');
  assert.equal(profileReads.length, 25);
  assert.ok(profileReads.every(read => read.filter._openid.inValues.length <= 20));
  assert.ok(profileReads.every(read => Object.keys(read.projection).sort().join(',') ===
    '_id,_openid,avatarUrl,bijingBound,bijingStudentNumber,nickName'));
  assert.doesNotMatch(JSON.stringify(result.data), /private-token|private-profile|BJ_STALE/);
});

test('roster uses the bound profile among legacy duplicates and public previews cannot read or expose student numbers', async () => {
  const initial = { teams: [team()], users: [
    { _id: 'a-old', _openid: 'owner', nickName: '旧昵称', bijingBound: false, bijingStudentNumber: 'BJ_OLD' },
    { _id: 'z-active', _openid: 'owner', nickName: '当前昵称', bijingBound: true, bijingStudentNumber: 'BJ123456' }
  ] };
  const app = harness(initial);
  const member = await app.call('getTeamInfo', { teamId: 'team' });
  assert.equal(member.data.members[0].nickname, '当前昵称');
  assert.equal(member.data.members[0].bijingStudentNumber, 'BJ123456');
  for (const viewer of ['', 'outsider']) {
    const preview = harness(initial);
    const result = await preview.call('getTeamInfo', { teamId: 'team' }, viewer, { openid: 'owner' });
    assert.equal(Object.hasOwn(result.data.members[0], 'bijingStudentNumber'), false);
    assert.ok(preview.reads.filter(read => read.name === 'users').every(read =>
      !read.projection.bijingBound && !read.projection.bijingStudentNumber));
    assert.doesNotMatch(JSON.stringify(result.data), /BJ123456|BJ_OLD/);
  }
  const failed = await harness(initial, { fail: 'users:get' }).call('getTeamInfo', { teamId: 'team' });
  assert.equal(failed.success, false);
});

test('practice views use the same bound legacy profile as the roster without exposing binding fields', async () => {
  for (const boundFirst of [true, false]) {
    const app = harness({ teams: [team()], users: [
      { _id: 'm-old', _openid: 'owner', nickName: '旧昵称', avatarUrl: 'cloud://old',
        bijingBound: false, bijingStudentNumber: 'BJ_OLD' },
      { _id: 'n-invalid', _openid: 'owner', nickName: '无效绑定', avatarUrl: 'cloud://invalid',
        bijingBound: true, bijingStudentNumber: '   ' },
      { _id: boundFirst ? 'a-active' : 'z-active', _openid: 'owner', nickName: '当前昵称', avatarUrl: 'cloud://current',
        bijingBound: true, bijingStudentNumber: ' BJ123456 ', bijingBindingVersion: 'private-version', secret: 'private-profile' }
    ] });
    const roster = await app.call('getTeamInfo', { teamId: 'team' });
    assert.equal(roster.success, true);
    const identity = ({ nickname, avatarUrl }) => ({ nickname, avatarUrl });
    const expected = identity(roster.data.members[0]);
    assert.deepEqual(expected, { nickname: '当前昵称', avatarUrl: 'cloud://current' });
    const report = await app.call('getTeamPracticeReport', { teamId: 'team' });
    assert.equal(report.success, true);
    assert.deepEqual(identity(report.data.members[0]), expected);
    const history = await app.call('getTeamHistoryDetails', { teamId: 'team', filter: 'all', limit: 1 });
    assert.equal(history.success, true);
    assert.deepEqual(identity(history.data.items[0]), expected);
    const records = await app.call('getTeamMemberPracticeRecords', { teamId: 'team', memberOpenid: 'owner' });
    assert.equal(records.success, true);
    assert.deepEqual(identity(records.data.member), expected);
    for (const result of [report, history, records]) {
      assert.doesNotMatch(JSON.stringify(result), /bijingBound|bijingStudentNumber|BJ123456|BJ_OLD|private-version|private-profile/);
    }
  }
});

test('checkin queries reject arbitrary users and outsiders before reading records', async () => {
  const app = harness({ teams: [team({ members: ['owner', 'member'] })] });
  for (const [type, data, openid] of [
    ['getTeamMembersCheckinData', { teamId: 'team', memberOpenids: ['member'] }, 'outsider'],
    ['getTeamMembersCheckinData', { memberOpenids: ['victim'] }, 'owner'],
    ['getMemberWeekCheckin', { teamId: 'team', memberOpenid: 'victim', weekStart: '2026-09-14', weekEnd: '2026-09-20' }, 'owner']
  ]) assert.equal((await app.call(type, data, openid)).success, false);
  assert.equal(app.reads.filter(read => read.name === 'meditation_records').length, 0);
  assert.equal((await app.call('getTeamMembersCheckinData', { memberOpenids: ['member'] })).success, true);
});

test('checkin queries accept all 500 team members while retaining size and membership validation', async () => {
  const members = ['owner', ...Array.from({ length: 499 }, (_, index) => `member-${index}`)];
  const app = harness({ teams: [team({ members, memberCount: members.length })], meditation_records: [
    { _id: 'first-record', _openid: members[0], date: '2026-09-17' },
    { _id: 'last-record', _openid: members[499], date: '2026-09-17' }
  ] });
  const result = await app.call('getTeamMembersCheckinData', { teamId: 'team', memberOpenids: members });
  assert.equal(result.success, true);
  assert.equal(Object.keys(result.data).length, 500);
  assert.deepEqual(result.data.owner, { monthlyCount: 1, totalCount: 1 });
  assert.deepEqual(result.data[members[499]], { monthlyCount: 1, totalCount: 1 });
  assert.deepEqual(result.data[members[1]], { monthlyCount: 0, totalCount: 0 });
  const recordReads = app.reads.filter(read => read.name === 'meditation_records').length;
  const oversized = await app.call('getTeamMembersCheckinData', { teamId: 'team', memberOpenids: [...members, 'outsider'] });
  assert.equal(oversized.success, false);
  assert.equal(oversized.error, '成员列表无效');
  const unauthorized = await app.call('getTeamMembersCheckinData', { teamId: 'team', memberOpenids: [...members.slice(0, 499), 'outsider'] });
  assert.equal(unauthorized.success, false);
  assert.equal(unauthorized.error, '只能查看同团队成员的打卡数据');
  assert.equal(app.reads.filter(read => read.name === 'meditation_records').length, recordReads);
});

test('monthly counts include every record and use the Beijing 02:00 business month', async () => {
  const records = Array.from({ length: 125 }, (_, index) => ({ _id: `record-${index}`, _openid: 'member', date: '2026-09-01' }));
  records.push({ _id: 'previous-month', _openid: 'member', date: '2026-08-31' });
  const app = harness({ teams: [team({ members: ['owner', 'member'] })], meditation_records: records }, { now: Date.parse('2026-08-31T17:00:00Z') });
  const result = await app.call('getTeamMembersCheckinData', { teamId: 'team', memberOpenids: ['member'] });
  assert.deepEqual(result.data.member, { monthlyCount: 1, totalCount: 126 });
  assert.equal(app.reads.filter(read => read.name === 'meditation_records').length, 2);
});

test('weekly records paginate and retain actual numeric/ISO timestamps and recorded dates', async () => {
  const records = Array.from({ length: 125 }, (_, index) => ({ _id: `record-${String(index).padStart(3, '0')}`, _openid: 'owner', date: '2026-09-17',
    timestamp: index % 2 ? new Date(NOW - index * 60000).toISOString() : String(NOW - index * 60000), duration: 10 }));
  records.push({ _id: 'legacy', _openid: 'owner', date: '2026-09-16', duration: 5 });
  const app = harness({ teams: [team()], meditation_records: records });
  const result = await app.call('getMemberWeekCheckin', { teamId: 'team', memberOpenid: 'owner', weekStart: '2026-09-14', weekEnd: '2026-09-20' });
  assert.equal(result.success, true);
  assert.equal(result.data.count, 126);
  assert.equal(result.data.records[0].timestamp, NOW);
  assert.equal(result.data.records[0].date, '2026-09-17');
  assert.equal(result.data.records[1].timestamp, NOW - 60000);
  assert.equal(result.data.records[125].timestamp, Date.parse('2026-09-16T02:00:00+08:00'));
  assert.deepEqual(app.reads.filter(read => read.name === 'meditation_records').map(read => read.offset), [0, 100]);
});

test('team lists paginate, expose public fields only, and database failures remain failures', async () => {
  const teams = Array.from({ length: 125 }, (_, index) => team({ _id: `team-${String(index).padStart(3, '0')}` }));
  const app = harness({ teams });
  assert.equal((await app.call('getUserTeams')).data.length, 125);
  const all = await app.call('getAllTeams', {}, '');
  assert.equal(all.data.count, 125);
  assert.ok(all.data.teams.every(item => item.creator === undefined && item.members === undefined));
  const broken = harness({ teams }, { fail: 'teams:get' });
  assert.equal((await broken.call('getAllTeams', {}, '')).success, false);
  const recordsFailure = harness({ teams: [team()] }, { fail: 'meditation_records:get' });
  assert.equal((await recordsFailure.call('getMemberWeekCheckin', { teamId: 'team', memberOpenid: 'owner', weekStart: '2026-09-14', weekEnd: '2026-09-20' })).success, false);
});

test('practice settings persist independently per team; only its creator can edit or dissolve it', async () => {
  const app = harness();
  const first = await app.call('createTeam', { name: '早课', practiceStartDate: '2026-09-01', dailyGoalMinutes: 30 });
  const second = await app.call('createTeam', { name: '晚课', practiceStartDate: '2026-09-10', dailyGoalMinutes: 10 });
  assert.equal(first.success, true);
  assert.equal(second.success, true);
  assert.equal(first.data.team.practiceStartDate, '2026-09-01');
  assert.equal(first.data.team.dailyGoalMinutes, 30);
  const secondId = second.data.teamId;
  const invite = await app.call('generateInvite', { teamId: secondId });
  assert.equal(invite.success, true);
  assert.equal((await app.call('joinTeam', { teamId: secondId, inviteId: invite.data.inviteId }, 'member')).success, true);
  assert.equal((await app.call('updateTeam', { teamId: secondId, teamData: { dailyGoalMinutes: 90 } }, 'member', { openid: 'owner' })).success, false);
  assert.equal((await app.call('deleteTeam', { teamId: secondId }, 'member', { openid: 'owner' })).success, false);
  assert.equal((await app.call('updateTeam', { teamId: secondId, teamData: {
    practiceStartDate: '2026-09-12', dailyGoalMinutes: 45, dayBoundaryHour: 0, creator: 'member'
  } })).success, true);
  for (const type of ['getUserTeams', 'getAllTeams']) {
    const result = await app.call(type);
    const teams = type === 'getAllTeams' ? result.data.teams : result.data;
    assert.equal(teams.find(row => row._id === first.data.teamId).dailyGoalMinutes, 30);
    assert.equal(teams.find(row => row._id === secondId).dailyGoalMinutes, 45);
    assert.equal(teams.find(row => row._id === secondId).practiceStartDate, '2026-09-12');
    assert.equal(teams.find(row => row._id === secondId).dayBoundaryHour, 2);
  }
  const info = await app.call('getTeamInfo', { teamId: secondId });
  assert.equal(info.data.creator, 'owner');
  assert.equal(info.data.dailyGoalMinutes, 45);
  assert.equal(info.data.practiceStartDate, '2026-09-12');
  const saved = app.stored.teams.find(row => row._id === secondId);
  assert.equal(saved.dailyGoalMinutes, 45);
  assert.equal(saved.practiceStartDate, '2026-09-12');
});

test('practice settings validate actual calendar dates and integer goals against the current 02:00 practice day', async () => {
  const beforeReset = Date.parse('2026-09-18T01:59:59+08:00');
  const app = harness({ teams: [team()] }, { now: beforeReset });
  for (const practiceStartDate of ['2026-09-18', '2026-02-29', '2026-04-31', '2026-00-01', '2026-13-01', '2026-9-1', '', 1]) {
    assert.equal((await app.call('createTeam', { name: '日期校验', practiceStartDate })).success, false, String(practiceStartDate));
    assert.equal((await app.call('updateTeam', { teamId: 'team', teamData: { practiceStartDate } })).success, false);
  }
  for (const dailyGoalMinutes of [0, -1, 1.5, 1441, '20', true]) {
    assert.equal((await app.call('createTeam', { name: '目标校验', dailyGoalMinutes })).success, false, String(dailyGoalMinutes));
    assert.equal((await app.call('updateTeam', { teamId: 'team', teamData: { dailyGoalMinutes } })).success, false);
  }
  assert.equal(app.writes.length, 0);
  assert.equal((await app.call('createTeam', { name: '历史闰日', practiceStartDate: '2024-02-29', dailyGoalMinutes: 1440 })).success, true);
  const defaults = await app.call('createTeam', { name: '默认设置' });
  assert.equal(defaults.data.team.practiceStartDate, null);
  assert.equal(defaults.data.team.dailyGoalMinutes, null);
  const afterReset = harness({}, { now: Date.parse('2026-09-18T02:00:00+08:00') });
  assert.equal((await afterReset.call('createTeam', { name: '边界当天', practiceStartDate: '2026-09-18', dailyGoalMinutes: 1 })).success, true);
});

test('new teams may omit practice settings and the creator may set or clear them independently', async () => {
  const app = harness();
  for (const input of [{ name: '未填设置' }, { name: '显式留空', practiceStartDate: null, dailyGoalMinutes: null }]) {
    const result = await app.call('createTeam', input);
    assert.equal(result.success, true);
    const teamId = result.data.teamId;
    const stored = app.stored.teams.find(row => row._id === teamId);
    assert.equal(stored.practiceStartDate, null);
    assert.equal(stored.dailyGoalMinutes, null);
    for (const type of ['getUserTeams', 'getAllTeams', 'getTeamInfo', 'getTeamPracticeReport']) {
      const read = await app.call(type, { teamId });
      const settings = type === 'getUserTeams' ? read.data.find(row => row._id === teamId) :
        type === 'getAllTeams' ? read.data.teams.find(row => row._id === teamId) :
          type === 'getTeamPracticeReport' ? read.data.settings : read.data;
      assert.equal(settings.practiceStartDate, null, type);
      assert.equal(settings.dailyGoalMinutes, null, type);
      assert.equal(settings.hasPracticeStartDate, false, type);
      assert.equal(settings.effectivePracticeStartDate, '2026-09-17', type);
    }
    assert.equal((await app.call('updateTeam', { teamId, teamData: {
      practiceStartDate: '2026-09-14', dailyGoalMinutes: 30
    } })).success, true);
    assert.equal((await app.call('updateTeam', { teamId, teamData: {
      practiceStartDate: null, dailyGoalMinutes: null
    } }, 'outsider')).success, false);
    assert.equal(app.stored.teams.find(row => row._id === teamId).dailyGoalMinutes, 30);
    assert.equal((await app.call('updateTeam', { teamId, teamData: { dailyGoalMinutes: null } })).success, true);
    let settings = (await app.call('getTeamInfo', { teamId })).data;
    assert.equal(settings.dailyGoalMinutes, null);
    assert.equal(settings.practiceStartDate, '2026-09-14');
    assert.equal(settings.hasPracticeStartDate, true);
    assert.equal((await app.call('updateTeam', { teamId, teamData: { practiceStartDate: null } })).success, true);
    settings = (await app.call('getTeamInfo', { teamId })).data;
    assert.equal(settings.practiceStartDate, null);
    assert.equal(settings.dailyGoalMinutes, null);
    assert.equal(settings.effectivePracticeStartDate, '2026-09-17');
  }
});

test('legacy teams derive defaults from their creation practice day without being limited by old creator reservations', async () => {
  const app = harness({ teams: [
    team({ createdAt: '2026-09-02T01:59:59+08:00' }),
    team({ _id: 'after-reset', name: '两点创建', createdAt: '2026-09-02T02:00:00+08:00' }),
    { _id: '_old_creator_reservation', isActive: false, lockField: 'creator', targetTeamId: 'team' }
  ] });
  const before = await app.call('getTeamInfo', { teamId: 'team' });
  const after = await app.call('getTeamInfo', { teamId: 'after-reset' });
  assert.equal(before.data.practiceStartDate, '2026-09-01');
  assert.equal(after.data.practiceStartDate, '2026-09-02');
  assert.equal(before.data.dailyGoalMinutes, 20);
  assert.equal(before.data.hasPracticeStartDate, false);
  assert.equal(before.data.effectivePracticeStartDate, '2026-09-01');
  assert.equal((await app.call('createTeam', { name: '第三个团队' })).success, true);
  assert.equal((await app.call('getAllTeams')).data.count, 3);
});

function practiceRecord(id, openid, date, duration, timestamp) {
  return { _id: id, _openid: openid, date, duration, ...(timestamp === undefined ? {} : { timestamp }),
    experience: ['private experience'], textPreview: 'private journal' };
}

test('today report for 500 members fetches only today across 10,000 normalized historical records', async () => {
  const members = ['owner', ...Array.from({ length: 499 }, (_, i) => `member-${i}`)];
  const records = members.flatMap(id => Array.from({ length: 21 }, (_, i) => {
    const timestamp = NOW - i * 86400000;
    return { _id: `${id}-${i}`, _openid: id, businessDayVersion: 2,
      date: new Date(timestamp).toISOString().slice(0, 10), timestamp, duration: 20 };
  }));
  const rows = [];
  const app = harness({ teams: [team({ members, practiceStartDate: '2026-08-01' })], meditation_records: records }, {
    afterQuery({ name, data }) {
      if (name === 'meditation_records') rows.push(...data);
    }
  });
  const result = await app.call('getTeamPracticeReport', { teamId: 'team', scope: 'today' });
  assert.equal(result.success, true);
  assert.equal(result.data.scope, 'today');
  assert.equal(result.data.summary.qualifiedCount, 500);
  assert.equal(result.data.members.length, 500);
  assert.ok(result.data.members.every(member => member.todayMinutes === 20 && member.todayPracticeCount === 1));
  assert.equal(app.reads.filter(read => read.name === 'meditation_records').length, 25);
  assert.equal(rows.length, 500);
  assert.ok(rows.every(record => record.date === '2026-09-17'));
  assert.equal(result.data.history, undefined);
  assert.equal(result.data.overview.totalPracticeCount, undefined);
  assert.equal(result.data.members[0].totalMinutes, undefined);
  assert.equal(result.data.members[0].totalPracticeCount, undefined);
});

test('today report agrees with full report across pages, legacy timestamps, manual dates and the 02:00 boundary', async () => {
  const records = Array.from({ length: 101 }, (_, i) => practiceRecord(`r-${i}`, 'member', '2026-09-17', 0.1, NOW));
  records.push(
    practiceRecord('previous', 'owner', '2026-09-17', 100, '2026-09-17T01:59:59+08:00'),
    practiceRecord('exact', 'owner', '2026-09-01', 8, '2026-09-17T02:00:00+08:00'),
    { ...practiceRecord('string', 'owner', 'wrong', 5, String(NOW)), businessDayVersion: 1 },
    practiceRecord('numeric', 'owner', '2026-08-01', 3, NOW),
    practiceRecord('date-only', 'owner', '2026-09-17', 4),
    { ...practiceRecord('manual', 'member', '2026-09-17', 1, NOW - 86400000), source: 'manual', businessDayVersion: 2 },
    { ...practiceRecord('manual-prior', 'absent', '2026-09-15', 40, NOW), dateSource: 'manual', businessDayVersion: 2 },
    practiceRecord('future', 'absent', '2026-09-17', 50, NOW + 1),
    practiceRecord('outsider', 'stranger', '2026-09-17', 60, NOW)
  );
  const app = harness({ teams: [team({ members: ['owner', 'member', 'absent'], deputyLeaders: ['member'] })],
    users: [{ _id: 'profile', _openid: 'member', nickName: '同修', avatarUrl: 'cloud://member' }], meditation_records: records });
  const args = { teamId: 'team', scope: 'today' };
  assert.equal((await app.call('getTeamPracticeReport', args, 'stranger')).success, false);
  assert.equal(app.reads.filter(read => ['users', 'meditation_records'].includes(read.name)).length, 0);
  const today = (await app.call('getTeamPracticeReport', args, 'member')).data;
  const reads = app.reads.filter(read => read.name === 'meditation_records');
  assert.equal(reads.length, 2);
  assert.ok(reads[1].filter._id && reads[1].filter.$or);
  const full = (await app.call('getTeamPracticeReport', { teamId: 'team' }, 'member')).data;
  for (const field of ['businessDate', 'nextResetAt', 'settings', 'creator', 'deputyLeaders', 'summary']) {
    assert.deepEqual(today[field], full[field], field);
  }
  assert.deepEqual(today.members, full.members.map(({ openid, nickname, avatarUrl, isCreator, isDeputy, role,
    todayMinutes, todayStatus, todayPracticeCount }) => ({ openid, nickname, avatarUrl, isCreator, isDeputy, role,
    todayMinutes, todayStatus, todayPracticeCount })));
  assert.equal(today.members[0].todayMinutes, 20);
  assert.equal(today.members[1].todayPracticeCount, 102);
  assert.deepEqual(today.overview, { memberCount: 3, activeMemberCount: 2, activityRate: 67 });
  assert.doesNotMatch(JSON.stringify(today), /private/);
});

test('practice report sums same-day sessions, keeps today separate, and counts qualified/below/missed historical days', async () => {
  const initialTeam = team({ members: ['owner', 'member', 'absent'], practiceStartDate: '2026-09-14', dailyGoalMinutes: 20 });
  const app = harness({ teams: [initialTeam], users: [
    { _id: 'u-owner', _openid: 'owner', nickName: '队长昵称', avatarUrl: 'cloud://avatar' },
    { _id: 'u-member', _openid: 'member', nickName: '新成员' }
  ], team_members: [{ _id: 'team_member', teamId: 'team', openid: 'member', joinedAt: '2026-09-17T00:00:00Z' }], meditation_records: [
    practiceRecord('one', 'owner', '2026-09-14', 12),
    practiceRecord('two', 'owner', '2026-09-14', 8),
    practiceRecord('below', 'owner', '2026-09-15', 19.99),
    practiceRecord('zero', 'owner', '2026-09-16', 0),
    practiceRecord('today-one', 'owner', '2026-09-17', 5),
    practiceRecord('today-two', 'owner', '2026-09-17', 15),
    practiceRecord('early-member-history', 'member', '2026-09-14', 40),
    practiceRecord('member-today', 'member', '2026-09-17', 19.99),
    practiceRecord('before-start', 'owner', '2026-09-13', 500),
    practiceRecord('future', 'owner', '2026-09-18', 100),
    practiceRecord('not-a-member', 'outsider', '2026-09-17', 500)
  ] });
  const result = await app.call('getTeamPracticeReport', { teamId: 'team' });
  assert.equal(result.success, true);
  const report = result.data;
  assert.equal(report.businessDate, '2026-09-17');
  assert.equal(report.nextResetAt, Date.parse('2026-09-18T02:00:00+08:00'));
  assert.deepEqual(report.settings, { practiceStartDate: '2026-09-14', effectivePracticeStartDate: '2026-09-14',
    hasPracticeStartDate: true, dailyGoalMinutes: 20, dayBoundaryHour: 2 });
  assert.deepEqual(report.history, { startDate: '2026-09-14', endDate: '2026-09-16', totalDays: 3 });
  assert.deepEqual(report.summary, { memberCount: 3, notPracticedCount: 1, practicedCount: 2, belowGoalCount: 1, qualifiedCount: 1 });
  assert.deepEqual(report.overview, { memberCount: 3, totalPracticeCount: 7, activeMemberCount: 2, activityRate: 67 });
  assert.ok(Math.abs(report.members[0].totalMinutes - 39.99) < 1e-10);
  assert.ok(Math.abs(report.members[0].cumulativeMinutes - 59.99) < 1e-10);
  assert.deepEqual({ ...report.members[0], totalMinutes: 39.99, cumulativeMinutes: 59.99 }, { openid: 'owner', nickname: '队长昵称', avatarUrl: 'cloud://avatar', isCreator: true, isDeputy: false, role: 'creator',
    todayMinutes: 20, todayStatus: 'qualified', practiceDays: 2, qualifiedDays: 1, belowGoalDays: 1, missedDays: 1, unmetDays: 2, totalMinutes: 39.99,
    totalPracticeCount: 5, todayPracticeCount: 2, cumulativeMinutes: 59.99, lastPracticeAt: null, lastPracticeDate: '2026-09-17' });
  const member = report.members.find(row => row.openid === 'member');
  assert.equal(member.todayMinutes, 19.99);
  assert.equal(member.todayStatus, 'below_goal');
  assert.equal(member.practiceDays, 1, 'history uses the uniform team start even for a newly joined member');
  assert.equal(member.qualifiedDays, 1);
  assert.equal(member.missedDays, 2);
  const absent = report.members.find(row => row.openid === 'absent');
  assert.equal(absent.practiceDays, 0);
  assert.equal(absent.missedDays, 3);
  assert.equal(absent.unmetDays, 3);
  assert.equal(JSON.stringify(report).includes('private journal'), false);
});

test('teams without a goal show actual activity since creation without inventing qualified or unmet days', async () => {
  const todayTimestamp = Date.parse('2026-09-17T05:30:00+08:00');
  const app = harness({ teams: [team({ members: ['owner', 'member', 'absent'],
    createdAt: '2026-09-15T01:59:59+08:00', practiceStartDate: null, dailyGoalMinutes: null })], meditation_records: [
    practiceRecord('start-day', 'owner', '2026-09-14', 3),
    practiceRecord('history-second', 'owner', '2026-09-14', 7),
    practiceRecord('older-known-time', 'owner', '2026-09-16', 4, '2026-09-16T22:30:00+08:00'),
    practiceRecord('today-later', 'owner', '2026-09-17', 6, todayTimestamp),
    practiceRecord('today-earlier', 'owner', '2026-09-17', 2, '2026-09-17T04:30:00+08:00'),
    practiceRecord('member-older-known', 'member', '2026-09-15', 8, '2026-09-15T13:00:00+08:00'),
    practiceRecord('member-newer-date-only', 'member', '2026-09-16', 12),
    practiceRecord('before-creation-day', 'owner', '2026-09-13', 100),
    practiceRecord('future-time', 'owner', '2026-09-17', 100, NOW + 1),
    practiceRecord('zero-duration', 'absent', '2026-09-17', 0),
    practiceRecord('outsider', 'outsider', '2026-09-17', 100)
  ] });
  const result = await app.call('getTeamPracticeReport', { teamId: 'team' });
  assert.equal(result.success, true);
  const report = result.data;
  assert.deepEqual(report.settings, { practiceStartDate: null, dailyGoalMinutes: null,
    effectivePracticeStartDate: '2026-09-14', hasPracticeStartDate: false, dayBoundaryHour: 2 });
  assert.deepEqual(report.history, { startDate: '2026-09-14', endDate: '2026-09-16', totalDays: 3 });
  assert.deepEqual(report.summary, { memberCount: 3, practicedCount: 1, notPracticedCount: 2, belowGoalCount: 0, qualifiedCount: 0 });
  assert.deepEqual(report.overview, { memberCount: 3, totalPracticeCount: 7, activeMemberCount: 1, activityRate: 33 });
  const [owner, member, absent] = report.members;
  assert.equal(owner.todayStatus, 'practiced');
  assert.equal(owner.todayMinutes, 8);
  assert.equal(owner.todayPracticeCount, 2);
  assert.equal(owner.totalPracticeCount, 5);
  assert.equal(owner.cumulativeMinutes, 22);
  assert.equal(owner.totalMinutes, 14);
  assert.equal(owner.practiceDays, 2);
  assert.equal(owner.missedDays, 1);
  assert.equal(owner.lastPracticeAt, todayTimestamp);
  assert.equal(owner.lastPracticeDate, '2026-09-17');
  assert.equal(member.todayStatus, 'not_practiced');
  assert.equal(member.lastPracticeDate, '2026-09-16');
  assert.equal(member.lastPracticeAt, null, 'date-only recent practice must not show an older precise time');
  assert.equal(absent.totalPracticeCount, 0);
  assert.equal(absent.cumulativeMinutes, 0);
  assert.equal(absent.lastPracticeAt, null);
  assert.equal(absent.lastPracticeDate, null);
  for (const row of report.members) {
    for (const field of ['qualifiedDays', 'belowGoalDays', 'unmetDays']) assert.equal(row[field], 0, field);
  }
  assert.equal((await app.call('updateTeam', { teamId: 'team', teamData: { dailyGoalMinutes: 5 } })).success, true);
  const withGoal = (await app.call('getTeamPracticeReport', { teamId: 'team' })).data;
  assert.equal(withGoal.members[0].todayStatus, 'qualified');
  assert.equal(withGoal.members[0].qualifiedDays, 1);
  assert.equal(withGoal.members[0].belowGoalDays, 1);
  assert.equal(withGoal.members[0].unmetDays, 2);
  assert.equal(withGoal.members[0].totalPracticeCount, owner.totalPracticeCount);
  assert.equal(withGoal.members[0].cumulativeMinutes, owner.cumulativeMinutes);
});

test('02:00 boundaries include next-calendar-day early records and prioritize numeric, ISO and numeric-string timestamps', async () => {
  const before = Date.parse('2026-09-18T01:59:59.999+08:00');
  const exact = Date.parse('2026-09-18T02:00:00+08:00');
  const records = [
    practiceRecord('previous-day', 'owner', '2026-09-17', 11, Date.parse('2026-09-17T01:59:59.999+08:00')),
    practiceRecord('day-start', 'owner', 'wrong-date', 7, '2026-09-17T02:00:00+08:00'),
    practiceRecord('next-calendar-early', 'owner', '2026-09-18', 13, String(before)),
    practiceRecord('at-reset', 'owner', '2026-09-18', 5, exact),
    practiceRecord('date-only', 'owner', '2026-09-16', 9),
    practiceRecord('invalid-time-legacy', 'owner', '2026-09-16', 1, 'invalid'),
    practiceRecord('date-only-today', 'owner', '2026-09-17', 2),
    practiceRecord('too-old-timestamp', 'owner', '2026-09-17', 999, Date.parse('2026-09-15T12:00:00+08:00'))
  ];
  const initial = { teams: [team({ practiceStartDate: '2026-09-16', dailyGoalMinutes: 20 })], meditation_records: records };
  const beforeApp = harness(initial, { now: before });
  const beforeReport = (await beforeApp.call('getTeamPracticeReport', { teamId: 'team' })).data;
  assert.equal(beforeReport.businessDate, '2026-09-17');
  assert.equal(beforeReport.members[0].todayMinutes, 22);
  assert.equal(beforeReport.members[0].totalMinutes, 21);
  assert.equal(beforeReport.members[0].qualifiedDays, 1);
  assert.equal(beforeReport.nextResetAt, exact);
  const atApp = harness(initial, { now: exact });
  const atReport = (await atApp.call('getTeamPracticeReport', { teamId: 'team' })).data;
  assert.equal(atReport.businessDate, '2026-09-18');
  assert.equal(atReport.members[0].todayMinutes, 5);
  assert.equal(atReport.members[0].todayStatus, 'below_goal');
  assert.equal(atReport.members[0].totalMinutes, 43);
  assert.equal(atReport.members[0].qualifiedDays, 2);
  assert.equal(atReport.members[0].practiceDays, 2);
  assert.equal(atReport.history.totalDays, 2);
  assert.equal(atReport.nextResetAt, Date.parse('2026-09-19T02:00:00+08:00'));
});

test('starting today has zero historical days, and malformed durations/dates or future timestamps cannot add practice', async () => {
  const app = harness({ teams: [team({ practiceStartDate: '2026-09-17' })], meditation_records: [
    practiceRecord('valid', 'owner', '2026-09-17', '19.99'),
    practiceRecord('negative', 'owner', '2026-09-17', -5),
    practiceRecord('boolean', 'owner', '2026-09-17', true),
    practiceRecord('invalid-duration', 'owner', '2026-09-17', '20 minutes'),
    practiceRecord('empty-duration', 'owner', '2026-09-17', ''),
    practiceRecord('missing-duration', 'owner', '2026-09-17', null),
    practiceRecord('invalid-date', 'owner', '2026-02-30', 100),
    practiceRecord('future-time', 'owner', '2026-09-17', 100, NOW + 1000),
    practiceRecord('yesterday', 'owner', '2026-09-16', 50)
  ] });
  const report = (await app.call('getTeamPracticeReport', { teamId: 'team' })).data;
  assert.deepEqual(report.history, { startDate: '2026-09-17', endDate: '2026-09-16', totalDays: 0 });
  const member = report.members[0];
  assert.equal(member.todayMinutes, 19.99);
  assert.equal(member.todayStatus, 'below_goal');
  for (const key of ['practiceDays', 'qualifiedDays', 'belowGoalDays', 'missedDays', 'unmetDays', 'totalMinutes']) assert.equal(member[key], 0, key);
});

test('practice reports require membership and scope reads to current members without returning private record contents', async () => {
  const initial = { teams: [team({ members: ['owner', 'current'], practiceStartDate: '2026-09-16' })], meditation_records: [
    practiceRecord('old-member', 'left-team', '2026-09-16', 100)
  ] };
  const denied = harness(initial);
  assert.equal((await denied.call('getTeamPracticeReport', { teamId: 'team' }, '', { openid: 'owner' })).success, false);
  assert.equal((await denied.call('getTeamPracticeReport', { teamId: 'team', openid: 'owner' }, 'outsider')).success, false);
  assert.equal(denied.reads.filter(read => ['users', 'meditation_records'].includes(read.name)).length, 0);
  const allowed = harness(initial);
  const report = await allowed.call('getTeamPracticeReport', { teamId: 'team', memberOpenids: ['left-team'] }, 'current');
  assert.equal(report.success, true);
  assert.deepEqual(report.data.members.map(member => member.openid), ['owner', 'current']);
  for (const read of allowed.reads.filter(read => read.name === 'meditation_records')) {
    assert.deepEqual(read.filter._openid.inValues, ['owner', 'current']);
    assert.deepEqual(Object.keys(read.projection).sort(), ['_id', '_openid', 'date', 'dateSource', 'duration', 'source', 'timestamp']);
  }
});

test('practice reports page beyond 100 rows and batch large rosters without losing days or minutes', async () => {
  const members = ['owner', ...Array.from({ length: 44 }, (_, index) => `member-${index}`)];
  const records = members.map((member, index) => practiceRecord(`member-record-${index}`, member, '2026-09-16', 1));
  for (let index = 0; index < 205; index++) records.push(practiceRecord(`extra-${String(index).padStart(3, '0')}`, 'owner', '2026-09-16', 1));
  records.push(practiceRecord('outsider', 'outsider', '2026-09-16', 9999));
  const app = harness({ teams: [team({ members, practiceStartDate: '2026-09-16' })], meditation_records: records });
  const report = (await app.call('getTeamPracticeReport', { teamId: 'team' })).data;
  assert.equal(report.members.length, 45);
  assert.equal(report.members[0].totalMinutes, 206);
  assert.equal(report.members[0].practiceDays, 1);
  assert.equal(report.members[0].qualifiedDays, 1);
  assert.equal(report.members[0].totalPracticeCount, 206);
  assert.equal(report.members[0].cumulativeMinutes, 206);
  assert.equal(report.overview.totalPracticeCount, 250);
  assert.equal(report.summary.notPracticedCount, 45);
  const reads = app.reads.filter(read => read.name === 'meditation_records');
  assert.equal(reads.length, 5);
  assert.ok(reads.every(read => read.filter._openid.inValues.length <= 20));
  assert.ok(reads.every(read => read.offset === 0));
  assert.equal(reads.filter(read => read.filter._id).length, 2);
  assert.equal(app.reads.filter(read => read.name === 'users').length, 3);
});

test('practice report storage failures surface rather than fabricating absence or resetting settings', async () => {
  const initial = { teams: [team({ practiceStartDate: '2026-09-14', dailyGoalMinutes: 30 })] };
  const app = harness(initial, { fail: 'meditation_records:get' });
  assert.equal((await app.call('getTeamPracticeReport', { teamId: 'team' })).success, false);
  assert.equal(app.writes.length, 0);
  assert.deepEqual(app.stored.teams, initial.teams);
  const failedUpdate = harness(initial, { fail: 'commit' });
  assert.equal((await failedUpdate.call('updateTeam', { teamId: 'team', teamData: { dailyGoalMinutes: 10 } })).success, false);
  assert.equal(failedUpdate.stored.teams[0].dailyGoalMinutes, 30);
});

test('fractional session sums meet an exact goal without rounding genuinely insufficient minutes up', async () => {
  const records = [];
  for (let index = 0; index < 100; index++) records.push(practiceRecord(`past-${index}`, 'owner', '2026-09-16', 0.2));
  for (let index = 0; index < 200; index++) records.push(practiceRecord(`today-${index}`, 'owner', '2026-09-17', 0.1));
  records.push(practiceRecord('below', 'member', '2026-09-17', 19.999999));
  const app = harness({ teams: [team({ members: ['owner', 'member'], practiceStartDate: '2026-09-16' })], meditation_records: records });
  const report = (await app.call('getTeamPracticeReport', { teamId: 'team' })).data;
  const owner = report.members[0];
  assert.equal(owner.todayMinutes, 20);
  assert.equal(owner.todayStatus, 'qualified');
  assert.equal(owner.totalMinutes, 20);
  assert.equal(owner.qualifiedDays, 1);
  assert.equal(report.members[1].todayStatus, 'below_goal');
  assert.equal(report.members[1].todayMinutes, 19.999999);
});

test('ISO timestamps without a timezone use the legacy date instead of the cloud runtime timezone', async () => {
  const app = harness({ teams: [team({ practiceStartDate: '2026-09-16' })], meditation_records: [
    practiceRecord('timezone-missing', 'owner', '2026-09-16', 20, '2026-09-17T01:00:00')
  ] });
  const report = (await app.call('getTeamPracticeReport', { teamId: 'team' })).data;
  assert.equal(report.members[0].todayMinutes, 0);
  assert.equal(report.members[0].totalMinutes, 20);
  assert.equal(report.members[0].qualifiedDays, 1);
});

test('practice report does not count a prior-page record twice when a new checkin sorts before the cursor', async () => {
  const records = Array.from({ length: 101 }, (_, index) => practiceRecord(
    `r${String(index).padStart(3, '0')}`, 'owner', '2026-09-17', index === 100 ? 0.9 : 0.19, NOW - 1000));
  let inserted = false;
  const app = harness({ teams: [team({ practiceStartDate: '2026-09-17', dailyGoalMinutes: 20 })], meditation_records: records }, {
    afterQuery({ name }, rows) {
      if (name !== 'meditation_records' || inserted) return;
      inserted = true;
      // A new checkin completed after this report started must not change its as-of time.
      rows.meditation_records.push(practiceRecord('a-new-checkin', 'owner', '2026-09-17', 50, NOW + 1000));
    }
  });
  const result = await app.call('getTeamPracticeReport', { teamId: 'team' });
  assert.equal(result.success, true);
  assert.equal(inserted, true);
  assert.ok(Math.abs(result.data.members[0].todayMinutes - 19.9) < 1e-10);
  assert.equal(result.data.members[0].todayStatus, 'below_goal');
  assert.equal(result.data.summary.qualifiedCount, 0);
  assert.equal(app.reads.filter(read => read.name === 'meditation_records').length, 2);
});

test('practice report retains the next-page record when an already-read document is deleted before the cursor', async () => {
  const records = Array.from({ length: 101 }, (_, index) => practiceRecord(
    `r${String(index).padStart(3, '0')}`, 'owner', '2026-09-17', index === 0 ? 0 : index === 100 ? 1.2 : 0.19, NOW - 1000));
  let removed = false;
  const app = harness({ teams: [team({ practiceStartDate: '2026-09-17', dailyGoalMinutes: 20 })], meditation_records: records }, {
    afterQuery({ name }, rows) {
      if (name !== 'meditation_records' || removed) return;
      removed = true;
      rows.meditation_records = rows.meditation_records.filter(record => record._id !== 'r000');
    }
  });
  const result = await app.call('getTeamPracticeReport', { teamId: 'team' });
  assert.equal(result.success, true);
  assert.equal(removed, true);
  assert.ok(Math.abs(result.data.members[0].todayMinutes - 20.01) < 1e-10);
  assert.equal(result.data.members[0].todayStatus, 'qualified');
  assert.equal(result.data.summary.qualifiedCount, 1);
  assert.equal(app.reads.filter(read => read.name === 'meditation_records').length, 2);
});

test('history details agree with report counts and identify each unpracticed or insufficient member-day', async () => {
  const app = harness({ teams: [team({ members: ['owner', 'member', 'absent', 'member'],
    practiceStartDate: '2026-09-14', dailyGoalMinutes: 20 })], users: [
    { _id: 'profile', _openid: 'member', nickName: '同修', avatarUrl: 'cloud://avatar', phone: 'private phone' }
  ], meditation_records: [
    practiceRecord('owner-qualified-one', 'owner', '2026-09-14', 12),
    practiceRecord('owner-qualified-two', 'owner', '2026-09-14', 8),
    practiceRecord('owner-below-one', 'owner', '2026-09-15', 10),
    practiceRecord('owner-below-two', 'owner', '2026-09-15', 9.99),
    practiceRecord('member-below', 'member', '2026-09-16', 19.99),
    practiceRecord('member-qualified', 'member', '2026-09-14', 40),
    practiceRecord('today', 'owner', '2026-09-17', 5),
    practiceRecord('old', 'owner', '2026-09-13', 5),
    practiceRecord('future', 'owner', '2026-09-18', 5),
    practiceRecord('zero', 'absent', '2026-09-16', 0),
    practiceRecord('invalid', 'absent', '2026-09-15', '20 minutes'),
    practiceRecord('departed', 'departed', '2026-09-16', 10)
  ] });
  const report = (await app.call('getTeamPracticeReport', { teamId: 'team' })).data;
  const result = await app.call('getTeamHistoryDetails', { teamId: 'team' });
  assert.equal(result.success, true);
  const details = result.data;
  assert.deepEqual(details.settings, report.settings);
  assert.deepEqual(details.history, report.history);
  assert.equal(details.teamId, 'team');
  assert.equal(details.businessDate, report.businessDate);
  assert.equal(details.filter, 'unmet');
  assert.equal(details.nextCursor, null);
  assert.deepEqual(details.items.map(({ date, openid, status }) => [date, openid, status]), [
    ['2026-09-16', 'absent', 'not_practiced'], ['2026-09-16', 'member', 'below_goal'], ['2026-09-16', 'owner', 'not_practiced'],
    ['2026-09-15', 'absent', 'not_practiced'], ['2026-09-15', 'member', 'not_practiced'], ['2026-09-15', 'owner', 'below_goal'],
    ['2026-09-14', 'absent', 'not_practiced']
  ]);
  assert.deepEqual(details.items[1], { date: '2026-09-16', openid: 'member', nickname: '同修', avatarUrl: 'cloud://avatar',
    isCreator: false, isDeputy: false, role: 'member', minutes: 19.99, status: 'below_goal' });
  assert.equal(details.items[2].nickname, '队长');
  assert.equal(details.items[2].isCreator, true);
  assert.equal(details.items[0].nickname, '匿名用户');
  assert.equal(details.items[0].minutes, 0);
  assert.equal(details.items.length, report.members.reduce((count, member) => count + member.unmetDays, 0));
  const all = (await app.call('getTeamHistoryDetails', { teamId: 'team', filter: 'all' })).data.items;
  assert.equal(all.length, report.history.totalDays * report.members.length);
  assert.equal(all.find(item => item.openid === 'owner' && item.date === '2026-09-14').minutes, 20);
  assert.equal(all.filter(item => item.status === 'qualified').length, 2);
  for (const [filter, field] of [['not_practiced', 'missedDays'], ['below_goal', 'belowGoalDays']]) {
    const filtered = (await app.call('getTeamHistoryDetails', { teamId: 'team', filter })).data;
    assert.equal(filtered.filter, filter);
    assert.ok(filtered.items.every(item => item.status === filter));
    assert.equal(filtered.items.length, report.members.reduce((count, member) => count + member[field], 0));
  }
  assert.equal(JSON.stringify(details).includes('private'), false);
  for (const read of app.reads.filter(read => read.name === 'meditation_records')) {
    assert.deepEqual(Object.keys(read.projection).sort(), ['_id', '_openid', 'date', 'dateSource', 'duration', 'source', 'timestamp']);
    assert.deepEqual(read.filter._openid.inValues.slice().sort(), ['absent', 'member', 'owner']);
  }
  for (const read of app.reads.filter(read => read.name === 'users')) {
    assert.deepEqual(Object.keys(read.projection).sort(), ['_id', '_openid', 'avatarUrl', 'bijingBound', 'bijingStudentNumber', 'nickName']);
  }
});

test('history details honor the 02:00 boundary, timestamp precedence and compensated sums without including today', async () => {
  const boundary = Date.parse('2026-09-18T02:00:00+08:00');
  const records = [
    practiceRecord('early', 'owner', '2026-09-18', 12, String(boundary - 1)),
    practiceRecord('same-practice-day', 'owner', 'wrong-date', 7.99, '2026-09-17T02:00:00+08:00'),
    practiceRecord('today', 'owner', '2026-09-17', 1, boundary),
    practiceRecord('future', 'member', '2026-09-17', 100, boundary + 1),
    practiceRecord('timezone-missing', 'owner', '2026-09-16', 19.99, '2026-09-17T01:00:00'),
    practiceRecord('tiny-shortfall', 'absent', '2026-09-17', 19.999999)
  ];
  for (let index = 0; index < 100; index++) records.push(practiceRecord(`fraction-${index}`, 'member', '2026-09-17', 0.2));
  const initial = { teams: [team({ members: ['owner', 'member', 'absent'], practiceStartDate: '2026-09-16' })], meditation_records: records };
  const before = (await harness(initial, { now: boundary - 1 }).call('getTeamHistoryDetails', { teamId: 'team', filter: 'all' })).data;
  assert.equal(before.businessDate, '2026-09-17');
  assert.equal(before.items.length, 3);
  assert.ok(before.items.every(item => item.date === '2026-09-16'));
  const at = (await harness(initial, { now: boundary }).call('getTeamHistoryDetails', { teamId: 'team', filter: 'all' })).data;
  assert.equal(at.businessDate, '2026-09-18');
  assert.equal(at.items.length, 6);
  assert.deepEqual(at.items.slice(0, 3).map(({ openid, minutes, status }) => [openid, Number(minutes.toFixed(6)), status]), [
    ['absent', 19.999999, 'below_goal'], ['member', 20, 'qualified'], ['owner', 19.99, 'below_goal']
  ]);
  assert.equal(at.items.find(item => item.date === '2026-09-16' && item.openid === 'owner').minutes, 19.99);
});

test('history detail pagination is stable across same-day members, sparse filters and single-member views', async () => {
  const app = harness({ teams: [team({ members: ['owner', 'z-member', 'a-member'], practiceStartDate: '2026-09-12' })], meditation_records: [
    practiceRecord('one', 'owner', '2026-09-16', 10),
    practiceRecord('two', 'a-member', '2026-09-16', 10),
    practiceRecord('three', 'z-member', '2026-09-14', 10),
    practiceRecord('four', 'owner', '2026-09-12', 10),
    practiceRecord('qualified', 'a-member', '2026-09-13', 20)
  ] });
  for (const filter of ['unmet', 'not_practiced', 'below_goal', 'all']) {
    for (const memberOpenid of [undefined, 'owner']) {
      const args = { teamId: 'team', filter, ...(memberOpenid ? { memberOpenid } : {}) };
      const expected = (await app.call('getTeamHistoryDetails', args)).data.items;
      for (const limit of [1, 2, 3, 4]) {
        const combined = [];
        let cursor = null;
        let pageCount = 0;
        do {
          const page = await app.call('getTeamHistoryDetails', { ...args, limit, cursor });
          assert.equal(page.success, true);
          assert.ok(page.data.items.length <= limit);
          combined.push(...page.data.items);
          cursor = page.data.nextCursor;
          if (cursor) {
            const last = page.data.items[page.data.items.length - 1];
            assert.deepEqual(cursor, { date: last.date, memberOpenid: last.openid });
          }
          assert.ok(++pageCount <= 15, 'pagination must make progress');
        } while (cursor);
        assert.deepEqual(combined, expected);
        assert.equal(new Set(combined.map(item => `${item.date}/${item.openid}`)).size, combined.length);
      }
    }
  }
  const single = harness({ teams: app.stored.teams, meditation_records: app.stored.meditation_records });
  const details = await single.call('getTeamHistoryDetails', { teamId: 'team', memberOpenid: 'owner' });
  assert.ok(details.data.items.every(item => item.openid === 'owner'));
  assert.ok(single.reads.filter(read => ['users', 'meditation_records'].includes(read.name))
    .every(read => JSON.stringify(read.filter._openid.inValues) === JSON.stringify(['owner'])));
});

test('history details normalize goal filters for goal-free teams and use the effective creation-day start', async () => {
  const app = harness({ teams: [team({ members: ['owner', 'member'], dailyGoalMinutes: null,
    practiceStartDate: null, createdAt: '2026-09-15T01:59:59+08:00' })], meditation_records: [
    practiceRecord('first', 'owner', '2026-09-14', 5),
    practiceRecord('last', 'member', '2026-09-16', 1),
    practiceRecord('too-early', 'owner', '2026-09-13', 5)
  ] });
  for (const filter of ['unmet', 'below_goal', 'not_practiced']) {
    const details = (await app.call('getTeamHistoryDetails', { teamId: 'team', filter })).data;
    assert.equal(details.filter, 'not_practiced');
    assert.deepEqual(details.history, { startDate: '2026-09-14', endDate: '2026-09-16', totalDays: 3 });
    assert.equal(details.items.length, 4);
    assert.ok(details.items.every(item => item.status === 'not_practiced'));
  }
  const all = (await app.call('getTeamHistoryDetails', { teamId: 'team', filter: 'all' })).data;
  assert.equal(all.items.length, 6);
  assert.equal(all.items.filter(item => item.status === 'practiced').length, 2);
  assert.equal(all.items.some(item => ['below_goal', 'qualified'].includes(item.status)), false);
});

test('history details default to 50 rows, support 100 rows and return empty completed histories', async () => {
  const app = harness({ teams: [team({ practiceStartDate: '2026-01-01' })] });
  const defaultPage = (await app.call('getTeamHistoryDetails', { teamId: 'team' })).data;
  assert.equal(defaultPage.items.length, 50);
  assert.ok(defaultPage.nextCursor);
  const largest = (await app.call('getTeamHistoryDetails', { teamId: 'team', limit: 100 })).data;
  assert.equal(largest.items.length, 100);
  assert.ok(largest.nextCursor);
  const emptyStart = harness({ teams: [team({ practiceStartDate: '2026-09-17' })] });
  const today = (await emptyStart.call('getTeamHistoryDetails', { teamId: 'team' })).data;
  assert.equal(today.history.totalDays, 0);
  assert.deepEqual(today.items, []);
  assert.equal(today.nextCursor, null);
  assert.equal(emptyStart.reads.filter(read => ['users', 'meditation_records'].includes(read.name)).length, 0);
  const done = harness({ teams: [team({ practiceStartDate: '2026-09-16' })], meditation_records: [
    practiceRecord('qualified', 'owner', '2026-09-16', 20)
  ] });
  const qualified = (await done.call('getTeamHistoryDetails', { teamId: 'team' })).data;
  assert.deepEqual(qualified.items, []);
  assert.equal(qualified.nextCursor, null);
});

test('history details reject unauthorized callers, former members and malformed paging before private collection reads', async () => {
  const app = harness({ teams: [team({ members: ['owner', 'member'], practiceStartDate: '2026-09-14' })] });
  for (const [data, requester, extra] of [
    [{ teamId: 'team' }, '', { openid: 'owner' }],
    [{ teamId: 'team', openid: 'owner' }, 'outsider', { openid: 'owner' }],
    [{ teamId: 'missing' }, 'owner'],
    [{ teamId: 'team', memberOpenid: 'former-member' }, 'owner'],
    [{ teamId: 'team', memberOpenid: '' }, 'owner'],
    [{ teamId: 'team', memberOpenid: null }, 'owner'],
    [{ teamId: 'team', memberOpenid: { $ne: '' } }, 'owner']
  ]) assert.equal((await app.call('getTeamHistoryDetails', data, requester, extra)).success, false);
  for (const filter of ['', 'qualified', 'practiced', null, {}, []]) {
    assert.equal((await app.call('getTeamHistoryDetails', { teamId: 'team', filter })).success, false);
  }
  for (const limit of [0, -1, 1.5, 101, '50', null, true, {}]) {
    assert.equal((await app.call('getTeamHistoryDetails', { teamId: 'team', limit })).success, false);
  }
  for (const cursor of [
    false, '2026-09-16', [], {}, { date: '2026-09-16' },
    { date: '2026-02-30', memberOpenid: 'owner' },
    { date: '2026-09-13', memberOpenid: 'owner' },
    { date: '2026-09-17', memberOpenid: 'owner' },
    { date: '9999-12-31', memberOpenid: 'owner' },
    { date: '2026-09-16', memberOpenid: 'former-member' },
    { date: '2026-09-16', memberOpenid: {} }
  ]) assert.equal((await app.call('getTeamHistoryDetails', { teamId: 'team', cursor })).success, false);
  assert.equal((await app.call('getTeamHistoryDetails', { teamId: 'team', memberOpenid: 'owner',
    cursor: { date: '2026-09-16', memberOpenid: 'member' } })).success, false);
  assert.equal(app.reads.filter(read => ['users', 'meditation_records'].includes(read.name)).length, 0);
  const allowed = await app.call('getTeamHistoryDetails', { teamId: 'team', memberOpenids: ['former-member'] }, 'member');
  assert.equal(allowed.success, true);
  assert.deepEqual([...new Set(allowed.data.items.map(item => item.openid))].sort(), ['member', 'owner']);
  const inactive = harness({ teams: [team({ isActive: false })] });
  assert.equal((await inactive.call('getTeamHistoryDetails', { teamId: 'team' })).success, false);
});

test('history details surface storage failures rather than treating unread records as missed days', async () => {
  for (const fail of ['users:get', 'meditation_records:get']) {
    const app = harness({ teams: [team({ practiceStartDate: '2026-09-14' })] }, { fail });
    const result = await app.call('getTeamHistoryDetails', { teamId: 'team' });
    assert.equal(result.success, false);
    assert.match(result.error, /unavailable/);
    assert.equal(app.writes.length, 0);
  }
});

test('monthly history narrows report and detail counts while retaining today and lifetime activity', async () => {
  const latest = Date.parse('2026-09-17T05:30:00+08:00');
  const app = harness({ teams: [team({ members: ['owner', 'member'], practiceStartDate: '2026-08-30' })], meditation_records: [
    practiceRecord('aug-owner-one', 'owner', '2026-08-30', 10),
    practiceRecord('aug-owner-two', 'owner', '2026-08-30', 10),
    practiceRecord('aug-owner-below', 'owner', '2026-08-31', 10),
    practiceRecord('aug-member-below', 'member', '2026-08-31', 1),
    practiceRecord('sep-owner-below', 'owner', '2026-09-01', 19.99),
    practiceRecord('sep-owner-qualified', 'owner', '2026-09-16', 20),
    practiceRecord('today', 'owner', '2026-09-17', 5, latest),
    practiceRecord('before-start', 'owner', '2026-08-29', 100)
  ] });
  const full = (await app.call('getTeamPracticeReport', { teamId: 'team' })).data;
  assert.deepEqual(full.history, { startDate: '2026-08-30', endDate: '2026-09-16', totalDays: 18 });
  for (const [month, expectedHistory, expectedOwner] of [
    ['2026-08', { startDate: '2026-08-30', endDate: '2026-08-31', totalDays: 2 },
      { practiceDays: 2, qualifiedDays: 1, belowGoalDays: 1, missedDays: 0, unmetDays: 1, totalMinutes: 30 }],
    ['2026-09', { startDate: '2026-09-01', endDate: '2026-09-16', totalDays: 16 },
      { practiceDays: 2, qualifiedDays: 1, belowGoalDays: 1, missedDays: 14, unmetDays: 15, totalMinutes: 39.99 }]
  ]) {
    const reportResult = await app.call('getTeamPracticeReport', { teamId: 'team', month });
    assert.equal(reportResult.success, true);
    const report = reportResult.data;
    assert.deepEqual(report.history, { ...expectedHistory, month, minMonth: '2026-08', maxMonth: '2026-09' });
    assert.deepEqual(report.summary, full.summary);
    assert.deepEqual(report.overview, full.overview);
    assert.equal(report.businessDate, full.businessDate);
    assert.equal(report.nextResetAt, full.nextResetAt);
    for (const [key, expected] of Object.entries(expectedOwner)) {
      assert.ok(Math.abs(report.members[0][key] - expected) < 1e-10, key);
    }
    for (const [index, member] of report.members.entries()) {
      for (const key of ['todayMinutes', 'todayStatus', 'totalPracticeCount', 'todayPracticeCount',
        'cumulativeMinutes', 'lastPracticeAt', 'lastPracticeDate']) {
        assert.equal(member[key], full.members[index][key], `${month} ${key}`);
      }
    }
    for (const [filter, countField] of [['unmet', 'unmetDays'], ['below_goal', 'belowGoalDays'], ['not_practiced', 'missedDays']]) {
      const detail = (await app.call('getTeamHistoryDetails', { teamId: 'team', month, filter, limit: 100 })).data;
      assert.deepEqual(detail.history, report.history);
      assert.ok(detail.items.every(item => item.date.startsWith(month)));
      for (const member of report.members) {
        assert.equal(detail.items.filter(item => item.openid === member.openid).length, member[countField]);
      }
    }
  }
  assert.equal(full.members[0].totalPracticeCount, 6);
  assert.ok(Math.abs(full.members[0].cumulativeMinutes - 74.99) < 1e-10);
  assert.equal(full.members[0].lastPracticeAt, latest);
});

test('monthly history clamps valid old or future months and preserves creation-date fallback for goal-free teams', async () => {
  const app = harness({ teams: [team({ practiceStartDate: null, dailyGoalMinutes: null,
    createdAt: '2026-08-31T01:59:59+08:00' })], meditation_records: [
    practiceRecord('aug', 'owner', '2026-08-30', 1),
    practiceRecord('sep', 'owner', '2026-09-02', 2)
  ] });
  for (const type of ['getTeamPracticeReport', 'getTeamHistoryDetails']) {
    const early = (await app.call(type, { teamId: 'team', month: '2025-01' })).data;
    assert.deepEqual(early.history, { startDate: '2026-08-30', endDate: '2026-08-31', totalDays: 2,
      month: '2026-08', minMonth: '2026-08', maxMonth: '2026-09' });
    const late = (await app.call(type, { teamId: 'team', month: '9999-12' })).data;
    assert.deepEqual(late.history, { startDate: '2026-09-01', endDate: '2026-09-16', totalDays: 16,
      month: '2026-09', minMonth: '2026-08', maxMonth: '2026-09' });
    if (type === 'getTeamHistoryDetails') {
      assert.equal(early.filter, 'not_practiced');
      assert.deepEqual(early.items.map(item => item.date), ['2026-08-31']);
      assert.ok(late.items.every(item => item.date.startsWith('2026-09')));
      assert.equal(late.items.length, 15);
    } else {
      assert.equal(early.members[0].totalMinutes, 1);
      assert.equal(late.members[0].totalMinutes, 2);
      assert.equal(early.members[0].cumulativeMinutes, 3);
      assert.equal(late.members[0].cumulativeMinutes, 3);
    }
  }
});

test('monthly windows include leap days and year-end and can have zero elapsed days in the current month', async () => {
  for (const [now, start, month, expected] of [
    ['2028-03-01T02:00:00+08:00', '2027-12-31', '2027-12', ['2027-12-31', '2027-12-31', 1]],
    ['2028-03-01T02:00:00+08:00', '2027-12-31', '2028-01', ['2028-01-01', '2028-01-31', 31]],
    ['2028-03-01T02:00:00+08:00', '2027-12-31', '2028-02', ['2028-02-01', '2028-02-29', 29]],
    ['2028-03-01T02:00:00+08:00', '2027-12-31', '2028-03', ['2028-03-01', '2028-02-29', 0]],
    ['2027-03-01T02:00:00+08:00', '2027-02-01', '2027-02', ['2027-02-01', '2027-02-28', 28]],
    ['2028-03-01T02:00:00+08:00', '2028-02-29', '2028-02', ['2028-02-29', '2028-02-29', 1]]
  ]) {
    const app = harness({ teams: [team({ practiceStartDate: start })], meditation_records: [
      practiceRecord('month-end', 'owner', expected[1], 5),
      practiceRecord('leap-day', 'owner', '2028-02-29', 20)
    ] }, { now: Date.parse(now) });
    const report = (await app.call('getTeamPracticeReport', { teamId: 'team', month })).data;
    const details = (await app.call('getTeamHistoryDetails', { teamId: 'team', month, filter: 'all' })).data;
    assert.deepEqual(report.history, { startDate: expected[0], endDate: expected[1], totalDays: expected[2],
      month, minMonth: start.slice(0, 7), maxMonth: now.slice(0, 7) });
    assert.deepEqual(details.history, report.history);
    assert.equal(details.items.length, expected[2]);
    assert.ok(details.items.every(item => item.date.startsWith(month)));
    assert.equal(details.nextCursor, null);
    assert.equal(report.members[0].practiceDays, expected[2] ? 1 : 0);
    if (expected[2]) assert.equal(details.items[0].date, expected[1]);
  }
});

test('month availability changes at 02:00 with prior-month early-morning sessions and today kept separate', async () => {
  const boundary = Date.parse('2026-09-01T02:00:00+08:00');
  const initial = { teams: [team({ practiceStartDate: '2026-08-30' })], meditation_records: [
    practiceRecord('aug-early', 'owner', '2026-09-01', 10, boundary - 1),
    practiceRecord('sep-start', 'owner', '2026-08-31', 5, boundary)
  ] };
  for (const type of ['getTeamPracticeReport', 'getTeamHistoryDetails']) {
    const before = (await harness(initial, { now: boundary - 1 }).call(type, { teamId: 'team', month: '2026-09', filter: 'all' })).data;
    assert.equal(before.businessDate, '2026-08-31');
    assert.deepEqual(before.history, { startDate: '2026-08-30', endDate: '2026-08-30', totalDays: 1,
      month: '2026-08', minMonth: '2026-08', maxMonth: '2026-08' });
    const atApp = harness(initial, { now: boundary });
    const at = (await atApp.call(type, { teamId: 'team', month: '2026-09', filter: 'all' })).data;
    assert.equal(at.businessDate, '2026-09-01');
    assert.deepEqual(at.history, { startDate: '2026-09-01', endDate: '2026-08-31', totalDays: 0,
      month: '2026-09', minMonth: '2026-08', maxMonth: '2026-09' });
    const previous = (await atApp.call(type, { teamId: 'team', month: '2026-08', filter: 'all' })).data;
    if (type === 'getTeamPracticeReport') {
      assert.equal(before.members[0].todayMinutes, 10);
      assert.equal(at.members[0].todayMinutes, 5);
      assert.equal(at.members[0].totalMinutes, 0);
      assert.equal(at.members[0].cumulativeMinutes, 15);
      assert.equal(previous.members[0].totalMinutes, 10);
    } else {
      assert.deepEqual(at.items, []);
      assert.equal(at.nextCursor, null);
      assert.equal(previous.items[0].date, '2026-08-31');
      assert.equal(previous.items[0].minutes, 10);
    }
  }
});

test('monthly detail cursors page only within the selected month including sparse insufficient-practice filters', async () => {
  const app = harness({ teams: [team({ members: ['owner', 'member'], practiceStartDate: '2026-07-31' })], meditation_records: [
    practiceRecord('jul', 'owner', '2026-07-31', 10),
    practiceRecord('aug-start', 'owner', '2026-08-01', 10),
    practiceRecord('aug-mid', 'owner', '2026-08-15', 20),
    practiceRecord('aug-end', 'owner', '2026-08-31', 10),
    practiceRecord('sep', 'owner', '2026-09-01', 10)
  ] });
  for (const filter of ['all', 'unmet', 'not_practiced', 'below_goal']) {
    const args = { teamId: 'team', month: '2026-08', filter };
    const expected = (await app.call('getTeamHistoryDetails', { ...args, limit: 100 })).data.items;
    let cursor = null;
    const combined = [];
    do {
      const result = await app.call('getTeamHistoryDetails', { ...args, limit: 7, cursor });
      assert.equal(result.success, true);
      assert.ok(result.data.items.every(item => item.date >= '2026-08-01' && item.date <= '2026-08-31'));
      combined.push(...result.data.items);
      assert.ok(combined.length <= 62);
      cursor = result.data.nextCursor;
      if (cursor) assert.ok(cursor.date.startsWith('2026-08'));
    } while (cursor);
    assert.deepEqual(combined, expected);
  }
  const badCursor = harness({ teams: app.stored.teams });
  for (const date of ['2026-07-31', '2026-09-01']) {
    assert.equal((await badCursor.call('getTeamHistoryDetails', { teamId: 'team', month: '2026-08',
      cursor: { date, memberOpenid: 'owner' } })).success, false);
  }
  assert.equal(badCursor.reads.filter(read => ['users', 'meditation_records'].includes(read.name)).length, 0);
});

test('monthly report and history requests reject malformed month values before reading private collections', async () => {
  const app = harness({ teams: [team({ practiceStartDate: '2026-08-01' })] });
  for (const type of ['getTeamPracticeReport', 'getTeamHistoryDetails']) {
    for (const month of ['', null, 202609, {}, [], true, '2026-00', '2026-13', '2026-9',
      '26-09', '2026-09-01', ' 2026-09', '2026-09 ', '10000-01', '-001-01']) {
      const result = await app.call(type, { teamId: 'team', month });
      assert.equal(result.success, false, `${type} ${JSON.stringify(month)}`);
      assert.match(result.error, /月份/);
    }
    assert.equal((await app.call(type, { teamId: 'team', month: '2026-08' }, 'outsider')).success, false);
  }
  assert.equal(app.reads.filter(read => ['users', 'meditation_records'].includes(read.name)).length, 0);
});

test('member practice records require active membership for both requester and target before reading private collections', async () => {
  const initial = { teams: [team({ members: ['owner', 'member'] })] };
  const app = harness(initial);
  for (const [data, requester, extra] of [
    [{ teamId: 'team', memberOpenid: 'member' }, '', { openid: 'owner' }],
    [{ teamId: 'team', memberOpenid: 'member', openid: 'owner' }, 'outsider', { openid: 'owner' }],
    [{ teamId: 'team', memberOpenid: 'former-member' }, 'owner'],
    [{ teamId: 'team', memberOpenid: '' }, 'owner'],
    [{ teamId: 'team', memberOpenid: { $ne: '' } }, 'owner'],
    [{ teamId: 'missing', memberOpenid: 'member' }, 'owner']
  ]) {
    assert.equal((await app.call('getTeamMemberPracticeRecords', data, requester, extra)).success, false);
  }
  assert.equal(app.reads.filter(read => ['users', 'meditation_records'].includes(read.name)).length, 0);
  const inactive = harness({ teams: [team({ isActive: false, members: ['owner', 'member'] })] });
  assert.equal((await inactive.call('getTeamMemberPracticeRecords', { teamId: 'team', memberOpenid: 'member' })).success, false);
  assert.equal(inactive.reads.filter(read => ['users', 'meditation_records'].includes(read.name)).length, 0);
  const allowed = await app.call('getTeamMemberPracticeRecords', { teamId: 'team', memberOpenid: 'owner' }, 'member');
  assert.equal(allowed.success, true);
  assert.deepEqual(allowed.data.member, { openid: 'owner', nickname: '队长', avatarUrl: '/images/avatar.png', isCreator: true, isDeputy: false, role: 'creator' });
});

test('member practice records match report business dates and accepted durations without exposing journal content', async () => {
  const numericTimestamp = Date.parse('2026-09-17T02:00:00+08:00');
  const app = harness({ teams: [team({ members: ['owner', 'member'], practiceStartDate: '2026-09-16' })], users: [
    { _id: 'user-member', _openid: 'member', nickName: '成员昵称', avatarUrl: 'cloud://member', secret: 'profile secret' }
  ], meditation_records: [
    practiceRecord('before-boundary', 'member', '2026-09-17', '12.5', '2026-09-17T01:59:59+08:00'),
    { ...practiceRecord('at-boundary', 'member', '2026-09-01', 3, String(numericTimestamp)), source: 'bijing' },
    practiceRecord('legacy', 'member', '2026-09-16', 5),
    practiceRecord('invalid-timezone', 'member', '2026-09-16', 7, '2026-09-17T01:00:00'),
    practiceRecord('today-now', 'member', 'wrong-date', 0.2, NOW),
    practiceRecord('before-start', 'member', '2026-09-16', 100, '2026-09-16T01:59:59+08:00'),
    practiceRecord('future-time', 'member', '2026-09-17', 100, NOW + 1),
    practiceRecord('future-date', 'member', '2026-09-18', 100),
    practiceRecord('bad-date', 'member', '2026-02-30', 100),
    practiceRecord('zero', 'member', '2026-09-16', 0),
    practiceRecord('negative', 'member', '2026-09-16', -2),
    practiceRecord('invalid-duration', 'member', '2026-09-16', '3minutes'),
    practiceRecord('owner-private', 'owner', '2026-09-16', 999),
    practiceRecord('outsider-private', 'outsider', '2026-09-16', 999)
  ] });
  const result = await app.call('getTeamMemberPracticeRecords', { teamId: 'team', memberOpenid: 'member' });
  assert.equal(result.success, true);
  assert.deepEqual(result.data.member, { openid: 'member', nickname: '成员昵称', avatarUrl: 'cloud://member', isCreator: false, isDeputy: false, role: 'member' });
  assert.equal(result.data.startDate, '2026-09-16');
  assert.equal(result.data.businessDate, '2026-09-17');
  assert.deepEqual(result.data.records, [
    { _id: 'today-now', date: '2026-09-17', timestamp: NOW, duration: 0.2 },
    { _id: 'at-boundary', date: '2026-09-17', timestamp: numericTimestamp, duration: 3, source: 'bijing' },
    { _id: 'before-boundary', date: '2026-09-16', timestamp: numericTimestamp - 1000, duration: 12.5 },
    { _id: 'invalid-timezone', date: '2026-09-16', timestamp: null, duration: 7 },
    { _id: 'legacy', date: '2026-09-16', timestamp: null, duration: 5 }
  ]);
  for (const read of app.reads.filter(read => read.name === 'meditation_records')) {
    assert.equal(read.filter._openid, 'member');
    assert.deepEqual(Object.keys(read.projection).sort(), ['_id', 'date', 'dateSource', 'duration', 'source', 'timestamp']);
  }
  assert.equal(JSON.stringify(result).includes('private'), false);
  const report = (await app.call('getTeamPracticeReport', { teamId: 'team' })).data;
  const memberReport = report.members.find(member => member.openid === 'member');
  assert.equal(memberReport.totalPracticeCount, result.data.records.length);
  assert.ok(Math.abs(memberReport.cumulativeMinutes - result.data.records.reduce((sum, record) => sum + record.duration, 0)) < 1e-10);
});

test('member records use the effective team creation date and keep empty records with profile fallback', async () => {
  const app = harness({ teams: [team({ members: ['member'], createdAt: '2026-09-17T01:59:59+08:00', practiceStartDate: null })], meditation_records: [
    practiceRecord('old', 'member', '2026-09-15', 10)
  ] });
  const result = await app.call('getTeamMemberPracticeRecords', { teamId: 'team', memberOpenid: 'member' });
  assert.equal(result.success, true, 'creator is a member even if missing from the stored roster');
  assert.deepEqual(result.data, { member: { openid: 'member', nickname: '匿名用户', avatarUrl: '/images/avatar.png', isCreator: false, isDeputy: false, role: 'member' },
    startDate: '2026-09-16', businessDate: '2026-09-17', records: [] });
});

test('member records page all sessions with stable cursors despite concurrent insertion and removal', async () => {
  const records = Array.from({ length: 205 }, (_, index) => practiceRecord(
    `r${String(index).padStart(3, '0')}`, 'member', '2026-09-17', 1, NOW - 1000));
  let changed = false;
  const app = harness({ teams: [team({ members: ['owner', 'member'], practiceStartDate: '2026-09-17' })], meditation_records: records }, {
    afterQuery({ name }, rows) {
      if (name !== 'meditation_records' || changed) return;
      changed = true;
      rows.meditation_records = rows.meditation_records.filter(record => record._id !== 'r000');
      rows.meditation_records.push(practiceRecord('a-new', 'member', '2026-09-17', 1, NOW + 1000));
      rows.meditation_records.push(practiceRecord('z-new', 'member', '2026-09-17', 1, NOW + 1000));
    }
  });
  const result = await app.call('getTeamMemberPracticeRecords', { teamId: 'team', memberOpenid: 'member' });
  assert.equal(result.success, true);
  assert.equal(result.data.records.length, 205);
  assert.deepEqual(result.data.records.map(record => record._id), records.map(record => record._id));
  const reads = app.reads.filter(read => read.name === 'meditation_records');
  assert.equal(reads.length, 3);
  assert.ok(reads.every(read => read.offset === 0 && read.limit === 100));
  assert.deepEqual(reads.slice(1).map(read => read.filter._id.bounds[0].value), ['r099', 'r199']);
});

test('member record database failures are returned as errors instead of an empty history', async () => {
  for (const name of ['users', 'meditation_records']) {
    const app = harness({ teams: [team()] }, { fail: `${name}:get` });
    const result = await app.call('getTeamMemberPracticeRecords', { teamId: 'team', memberOpenid: 'owner' });
    assert.equal(result.success, false);
    assert.match(result.error, /unavailable/);
    assert.equal(app.writes.length, 0);
  }
});

test('only the authenticated creator may remove a current non-creator member', async () => {
  for (const [viewer, target] of [['member', 'third'], ['outsider', 'member'], ['owner', 'owner'], ['owner', 'missing'], ['', 'member']]) {
    const app = harness({ teams: [team({ members: ['owner', 'member', 'third'], memberCount: 3 })] });
    const response = await app.call('removeTeamMember', { teamId: 'team', memberOpenid: target }, viewer, { openid: 'owner' });
    assert.equal(response.success, false, `${viewer} -> ${target}`);
    assert.equal(app.writes.length, 0);
    assert.equal(app.stored.teams[0].memberCount, 3);
  }
});

test('removing a member changes roster and relation atomically while retaining personal records', async () => {
  const app = harness({ teams: [team({ members: ['owner', 'member', 'member', 'third'], memberCount: 99 })],
    team_members: [{ _id: 'team_member', teamId: 'team', openid: 'member' }],
    meditation_records: [{ _id: 'private-record', _openid: 'member', date: '2026-09-17', duration: 20 }] });
  const result = await app.call('removeTeamMember', { teamId: 'team', memberOpenid: 'member' });
  assert.deepEqual(result.data, { teamId: 'team', creator: 'owner', creatorName: '队长', deputyLeaders: [], memberOpenid: 'member', members: ['owner', 'third'], memberCount: 2 });
  assert.deepEqual(app.stored.teams[0].members, ['owner', 'third']);
  assert.equal(app.stored.teams[0].memberCount, 2);
  assert.equal(app.stored.team_members.length, 0);
  assert.equal(app.stored.meditation_records.length, 1);
  assert.ok(app.writes.every(write => write.inTransaction));
  assert.equal((await app.call('getTeamPracticeReport', { teamId: 'team' }, 'member')).success, false);
  assert.equal((await app.call('removeTeamMember', { teamId: 'team', memberOpenid: 'member' })).success, false);
  assert.equal(app.stored.teams[0].memberCount, 2);
});

test('concurrent removals and leaves never double-decrement or lose another member update', async () => {
  for (const sameMember of [false, true]) {
    const app = harness({ teams: [team({ members: ['owner', 'member', 'third'], memberCount: 3 })] });
    const results = await Promise.all([
      app.call('removeTeamMember', { teamId: 'team', memberOpenid: 'member' }),
      app.call('removeTeamMember', { teamId: 'team', memberOpenid: sameMember ? 'member' : 'third' }),
      app.call('leaveTeam', { teamId: 'team' }, 'member')
    ]);
    assert.ok(results.some(result => result.success));
    assert.deepEqual(app.stored.teams[0].members, sameMember ? ['owner', 'third'] : ['owner']);
    assert.equal(app.stored.teams[0].memberCount, sameMember ? 2 : 1);
  }
});

test('a removal transaction rollback keeps both membership and relation intact', async () => {
  const initial = { teams: [team({ members: ['owner', 'member'], memberCount: 2 })],
    team_members: [{ _id: 'team_member', teamId: 'team', openid: 'member' }] };
  for (const fail of ['team_members:remove', 'commit']) {
    const app = harness(initial, { fail });
    assert.equal((await app.call('removeTeamMember', { teamId: 'team', memberOpenid: 'member' })).success, false);
    assert.deepEqual(app.stored.teams, initial.teams);
    assert.deepEqual(app.stored.team_members, initial.team_members);
  }
});

test('weekly and monthly member APIs use timestamp business dates across a week and month boundary', async () => {
  const app = harness({ teams: [team()], meditation_records: [
    { _id: 'early', _openid: 'owner', date: '2026-09-01', timestamp: '2026-09-01T01:59:59+08:00', duration: 5 },
    { _id: 'exact', _openid: 'owner', date: '2026-08-31', timestamp: '2026-09-01T02:00:00+08:00', duration: 6 },
    { _id: 'sunday-late', _openid: 'owner', date: '2026-09-21', timestamp: '2026-09-21T01:59:59+08:00', duration: 7 },
    { _id: 'monday-exact', _openid: 'owner', date: '2026-09-20', timestamp: '2026-09-21T02:00:00+08:00', duration: 8 }
  ] }, { now: Date.parse('2026-09-21T12:00:00+08:00') });
  const week = await app.call('getMemberWeekCheckin', { teamId: 'team', memberOpenid: 'owner', weekStart: '2026-09-14', weekEnd: '2026-09-20' });
  assert.equal(week.data.count, 1);
  assert.equal(week.data.records[0].date, '2026-09-20');
  assert.equal(week.data.records[0].duration, 7);
  const counts = await app.call('getTeamMembersCheckinData', { teamId: 'team', memberOpenids: ['owner'] });
  assert.deepEqual(counts.data.owner, { monthlyCount: 3, totalCount: 4 });
});

test('manual business dates survive upload timestamps in reports and member history', async () => {
  const records = [
    { _id: 'manual', _openid: 'owner', date: '2026-09-16', timestamp: NOW, source: 'manual', duration: 12 },
    { _id: 'manual-marker', _openid: 'owner', date: '2026-09-15', timestamp: NOW, dateSource: 'manual', duration: 8 }
  ];
  const app = harness({ teams: [team()], meditation_records: records });
  const report = (await app.call('getTeamPracticeReport', { teamId: 'team' })).data;
  assert.equal(report.members[0].todayMinutes, 0);
  assert.equal(report.members[0].totalMinutes, 20);
  const history = (await app.call('getTeamMemberPracticeRecords', { teamId: 'team', memberOpenid: 'owner' })).data;
  assert.deepEqual(history.records.map(record => record.date), ['2026-09-16', '2026-09-15']);
  assert.equal(history.records[0].source, 'manual');
  assert.equal(history.records[1].dateSource, 'manual');
});

test('the year changes at exactly 02:00 in team days, member records and month totals', async () => {
  const boundary = Date.parse('2027-01-01T02:00:00+08:00');
  const initial = { teams: [team({ practiceStartDate: '2026-12-31' })], meditation_records: [
    { _id: 'evening', _openid: 'owner', date: '2026-12-31', timestamp: '2026-12-31T23:00:00+08:00', duration: 10 },
    { _id: 'early', _openid: 'owner', date: '2027-01-01', timestamp: boundary - 1, duration: 10 },
    { _id: 'exact', _openid: 'owner', date: '2026-12-31', timestamp: boundary, duration: 5 }
  ] };
  const before = (await harness(initial, { now: boundary - 1 }).call('getTeamPracticeReport', { teamId: 'team' })).data;
  assert.equal(before.businessDate, '2026-12-31');
  assert.equal(before.history.totalDays, 0);
  assert.equal(before.members[0].todayMinutes, 20);
  assert.equal(before.members[0].todayPracticeCount, 2);
  assert.equal(before.nextResetAt, boundary);

  const app = harness(initial, { now: boundary });
  const report = (await app.call('getTeamPracticeReport', { teamId: 'team' })).data;
  assert.equal(report.businessDate, '2027-01-01');
  assert.equal(report.history.totalDays, 1);
  assert.equal(report.members[0].practiceDays, 1, 'two sessions on the same practice day count as one day');
  assert.equal(report.members[0].qualifiedDays, 1);
  assert.equal(report.members[0].todayMinutes, 5);
  assert.equal(report.members[0].totalMinutes, 20);
  assert.equal(report.nextResetAt, boundary + 86400000);
  const details = (await app.call('getTeamHistoryDetails', { teamId: 'team', month: '2026-12', filter: 'all' })).data;
  assert.deepEqual(details.items.map(item => [item.date, item.minutes]), [['2026-12-31', 20]]);
  const member = (await app.call('getTeamMemberPracticeRecords', { teamId: 'team', memberOpenid: 'owner' })).data;
  assert.deepEqual(member.records.map(record => [record._id, record.date]), [
    ['exact', '2027-01-01'], ['early', '2026-12-31'], ['evening', '2026-12-31']
  ]);
  const month = (await app.call('getTeamMembersCheckinData', { teamId: 'team', memberOpenids: ['owner'] })).data;
  assert.deepEqual(month.owner, { monthlyCount: 1, totalCount: 3 });
});

test('weekly member records retain manual date markers so clients preserve the selected business day', async () => {
  const records = [
    { _id: 'manual', _openid: 'owner', date: '2026-08-31', timestamp: NOW, source: 'manual', duration: 12 },
    { _id: 'manual-marker', _openid: 'owner', date: '2026-08-30', timestamp: NOW, dateSource: 'manual', duration: 8 }
  ];
  const app = harness({ teams: [team()], meditation_records: records });
  const week = (await app.call('getMemberWeekCheckin', {
    teamId: 'team', memberOpenid: 'owner', weekStart: '2026-08-30', weekEnd: '2026-08-31'
  })).data;
  const { getRecordBusinessDate } = require('../miniprogram/utils/dateUtil.js');
  assert.equal(week.count, 2);
  assert.deepEqual(week.records.map(getRecordBusinessDate), ['2026-08-31', '2026-08-30']);
  assert.equal(week.records[0].source, 'manual');
  assert.equal(week.records[1].dateSource, 'manual');
});

const deputyRoster = () => ({ teams: [team({ members: ['owner', 'deputy', 'member', 'third'], memberCount: 4,
  deputyLeaders: ['deputy'] })], team_members: [
  { _id: 'team_deputy', teamId: 'team', openid: 'deputy', nickname: '副团长', role: 'deputy',
    status: 'active', joinedAt: '2026-09-02T00:00:00Z', checkInCount: 9 },
  { _id: 'team_member', teamId: 'team', openid: 'member', nickname: '成员', role: 'member', status: 'active' }
] });
const selfTransfer = { teamId: 'team', newLeaderOpenid: 'member', expectedLeaderOpenid: 'owner' };

test('only the authenticated leader may appoint deputies or transfer leadership; deputies have no destructive privileges', async () => {
  const actions = [
    ['setTeamDeputy', { teamId: 'team', memberOpenid: 'member', isDeputy: true }],
    ['setTeamDeputy', { teamId: 'team', memberOpenid: 'deputy', isDeputy: false }],
    ['transferTeamLeader', selfTransfer],
    ['removeTeamMember', { teamId: 'team', memberOpenid: 'member' }],
    ['deleteTeam', { teamId: 'team' }],
    ['updateTeam', { teamId: 'team', teamData: { dailyGoalMinutes: 1 } }]
  ];
  for (const actor of ['deputy', 'member', 'outsider', '']) {
    const app = harness(deputyRoster());
    for (const [type, data] of actions) {
      assert.equal((await app.call(type, { ...data, openid: 'owner', creator: 'owner', role: 'creator' }, actor,
        { openid: 'owner' })).success, false, `${type}/${actor}`);
    }
    assert.deepEqual(app.writes, []);
  }
});

test('deputy changes validate membership and a strict boolean before writes', async () => {
  for (const data of [
    { memberOpenid: 'owner', isDeputy: true }, { memberOpenid: 'outsider', isDeputy: true },
    { memberOpenid: 'outsider', isDeputy: false }, { memberOpenid: 'member', isDeputy: 'true' },
    { memberOpenid: 'member', isDeputy: 1 }, { memberOpenid: 'member' },
    { memberOpenid: { $ne: '' }, isDeputy: true }
  ]) {
    const app = harness(deputyRoster());
    assert.equal((await app.call('setTeamDeputy', { teamId: 'team', ...data })).success, false);
    assert.deepEqual(app.writes, []);
  }
});

test('deputy appointments enforce seven slots under concurrency and are retry-safe at capacity', async () => {
  const members = ['owner', ...Array.from({ length: 8 }, (_, index) => `member-${index}`)];
  const app = harness({ teams: [team({ members, memberCount: 99, deputyLeaders: members.slice(1, 7) })] });
  const results = await Promise.all(members.slice(7).map(memberOpenid =>
    app.call('setTeamDeputy', { teamId: 'team', memberOpenid, isDeputy: true })));
  assert.equal(results.filter(result => result.success).length, 1);
  assert.match(results.find(result => !result.success).error, /7/);
  const roster = app.stored.teams[0];
  assert.equal(roster.deputyLeaders.length, 7);
  assert.equal(roster.memberCount, members.length);
  const retry = await app.call('setTeamDeputy', { teamId: 'team', memberOpenid: roster.deputyLeaders[0], isDeputy: true });
  assert.equal(retry.success, true);
  assert.deepEqual(retry.data, { teamId: 'team', creator: 'owner', creatorName: '队长',
    members, memberCount: members.length, deputyLeaders: roster.deputyLeaders });
  assert.equal(new Set(app.stored.teams[0].deputyLeaders).size, 7);
  assert.ok(app.writes.every(write => write.inTransaction));
});

test('appointing and removing a deputy normalize the roster while preserving member relation metadata', async () => {
  const initial = deputyRoster();
  initial.teams[0].members = ['member', 'deputy', 'member', 'third'];
  initial.teams[0].deputyLeaders = ['owner', 'deputy', 'deputy', 'outsider'];
  const app = harness(initial);
  const assigned = await app.call('setTeamDeputy', { teamId: 'team', memberOpenid: 'member', isDeputy: true });
  assert.equal(assigned.success, true);
  assert.deepEqual(assigned.data.members, ['owner', 'member', 'deputy', 'third']);
  assert.deepEqual(assigned.data.deputyLeaders, ['deputy', 'member']);
  assert.equal(app.stored.team_members.find(row => row.openid === 'member').role, 'deputy');
  const removed = await app.call('setTeamDeputy', { teamId: 'team', memberOpenid: 'deputy', isDeputy: false });
  assert.deepEqual(removed.data.deputyLeaders, ['member']);
  const relation = app.stored.team_members.find(row => row.openid === 'deputy');
  assert.equal(relation.role, 'member');
  assert.equal(relation.nickname, '副团长');
  assert.equal(relation.joinedAt, initial.team_members[0].joinedAt);
  assert.equal(relation.checkInCount, 9);
});

test('legacy teams return no deputies and member roles derive solely from the authoritative team roster', async () => {
  const legacy = harness({ teams: [team()] });
  assert.deepEqual((await legacy.call('getUserTeams', {})).data[0].deputyLeaders, []);
  assert.deepEqual((await legacy.call('getTeamInfo', { teamId: 'team' })).data.deputyLeaders, []);
  const initial = deputyRoster();
  initial.teams[0].deputyLeaders.push('outsider', 'owner', 'deputy');
  initial.team_members[1].role = 'deputy';
  const app = harness(initial);
  const info = (await app.call('getTeamInfo', { teamId: 'team' }, 'deputy')).data;
  assert.deepEqual(info.deputyLeaders, ['deputy']);
  assert.deepEqual(info.members.map(row => [row.openid, row.isCreator, row.isDeputy, row.role]), [
    ['owner', true, false, 'creator'], ['deputy', false, true, 'deputy'],
    ['member', false, false, 'member'], ['third', false, false, 'member']
  ]);
  const report = (await app.call('getTeamPracticeReport', { teamId: 'team' }, 'deputy')).data;
  assert.equal(report.creator, 'owner');
  assert.deepEqual(report.deputyLeaders, ['deputy']);
  assert.equal(report.members.find(row => row.openid === 'deputy').isDeputy, true);
  const publicInfo = (await app.call('getTeamInfo', { teamId: 'team' }, '')).data;
  assert.equal(publicInfo.deputyLeaders, undefined, 'public results must not leak deputy openids');
  assert.equal(publicInfo.members.some(row => row.openid), false);
  assert.equal((await app.call('generateInvite', { teamId: 'team' }, 'outsider')).success, false);
});

test('deputies can generate and record invitations; demotion immediately invalidates their old invitations', async () => {
  const app = harness(deputyRoster());
  const generated = await app.call('generateInvite', { teamId: 'team', inviterId: 'owner' }, 'deputy');
  assert.equal(generated.success, true);
  const inviteId = generated.data.inviteId;
  assert.equal(app.stored.invites.find(row => row._id === inviteId).inviterId, 'deputy');
  assert.equal((await app.call('generateInvite', { teamId: 'team' }, 'deputy')).data.inviteId, inviteId);
  assert.equal((await app.call('recordInviteAction', { teamId: 'team', inviteId }, 'deputy')).success, true);
  assert.equal((await app.call('joinTeam', { teamId: 'team', inviteId }, 'first')).success, true);
  assert.equal((await app.call('recordInviteRelation', { teamId: 'team' }, 'first')).success, true);
  assert.equal(app.stored.team_members.find(row => row.openid === 'first').invitedBy, 'deputy');
  assert.equal((await app.call('setTeamDeputy', { teamId: 'team', memberOpenid: 'deputy', isDeputy: false })).success, true);
  for (const type of ['generateInvite', 'recordInviteAction']) {
    assert.equal((await app.call(type, { teamId: 'team', inviteId }, 'deputy')).success, false);
  }
  assert.equal((await app.call('joinTeam', { teamId: 'team', inviteId }, 'second')).success, false);
});

test('all seven deputies and the leader keep independent reusable invitation credentials', async () => {
  const deputies = Array.from({ length: 7 }, (_, index) => `deputy-${index}`);
  const members = ['owner', ...deputies];
  const app = harness({ teams: [team({ members, deputyLeaders: deputies })] });
  const generated = await Promise.all(members.map(openid => app.call('generateInvite', { teamId: 'team' }, openid)));
  assert.ok(generated.every(result => result.success));
  assert.equal(new Set(generated.map(result => result.data.inviteId)).size, 8);
  const writes = app.writes.length;
  const reused = await Promise.all(members.map(openid => app.call('generateInvite', { teamId: 'team' }, openid)));
  assert.deepEqual(reused, generated);
  assert.equal(app.writes.length, writes);
  for (const [index, openid] of members.entries()) {
    const invite = app.stored.invites.find(row => row._id === generated[index].data.inviteId);
    assert.equal(invite.inviterId, openid);
  }
});

test('deputy departure or removal clears both authority sources and invalidates their invitations', async () => {
  for (const remove of [false, true]) {
    const initial = deputyRoster();
    initial.invites = [invitation({ inviterId: 'deputy' })];
    const app = harness(initial);
    const result = remove
      ? await app.call('removeTeamMember', { teamId: 'team', memberOpenid: 'deputy' })
      : await app.call('leaveTeam', { teamId: 'team' }, 'deputy');
    assert.equal(result.success, true);
    assert.deepEqual(app.stored.teams[0].deputyLeaders, []);
    assert.equal(app.stored.team_members.some(row => row.openid === 'deputy'), false);
    assert.equal((await app.call('joinTeam', { teamId: 'team', inviteId: 'invite' }, 'new')).success, false);
  }
  const app = harness(deputyRoster());
  const results = await Promise.all([
    app.call('setTeamDeputy', { teamId: 'team', memberOpenid: 'member', isDeputy: true }),
    app.call('leaveTeam', { teamId: 'team' }, 'member')
  ]);
  assert.equal(results[1].success, true);
  assert.equal(app.stored.teams[0].deputyLeaders.includes('member'), false);
  assert.equal(app.stored.team_members.some(row => row.openid === 'member'), false);
});

test('leaders can transfer to members or deputies without changing membership, preserving metadata and demoting themselves', async () => {
  for (const target of ['member', 'deputy']) {
    const initial = deputyRoster();
    initial.users = [{ _id: 'profile', _openid: target, nickName: '新团长' }];
    const app = harness(initial);
    const result = await app.call('transferTeamLeader', { ...selfTransfer, newLeaderOpenid: target,
      creatorName: 'forged', deputyLeaders: ['owner'] });
    assert.equal(result.success, true);
    assert.deepEqual(result.data, { teamId: 'team', creator: target, creatorName: '新团长',
      members: initial.teams[0].members, memberCount: 4, deputyLeaders: target === 'deputy' ? [] : ['deputy'] });
    assert.equal(app.stored.team_members.find(row => row.openid === 'owner').role, 'member');
    const promoted = app.stored.team_members.find(row => row.openid === target);
    assert.equal(promoted.role, 'creator');
    assert.equal(promoted.nickname, '新团长');
    if (target === 'deputy') {
      assert.equal(promoted.joinedAt, initial.team_members[0].joinedAt);
      assert.equal(promoted.checkInCount, 9);
    }
    assert.equal((await app.call('setTeamDeputy', { teamId: 'team', memberOpenid: 'third', isDeputy: true })).success, false);
    assert.equal((await app.call('setTeamDeputy', { teamId: 'team', memberOpenid: 'third', isDeputy: true }, target)).success, true);
    assert.equal((await app.call('leaveTeam', { teamId: 'team' }, target)).success, false);
    assert.equal((await app.call('leaveTeam', { teamId: 'team' }, 'owner')).success, true);
    assert.ok(app.writes.every(write => write.inTransaction));
  }
});

test('leader transfer rejects invalid or stale targets and rechecks authority and membership within the transaction', async () => {
  for (const data of [
    { ...selfTransfer, newLeaderOpenid: 'owner' }, { ...selfTransfer, newLeaderOpenid: 'outsider' },
    { ...selfTransfer, expectedLeaderOpenid: 'former' }, { ...selfTransfer, expectedLeaderOpenid: undefined }
  ]) {
    const app = harness(deputyRoster());
    assert.equal((await app.call('transferTeamLeader', data)).success, false);
    assert.deepEqual(app.writes, []);
    assert.equal(app.reads.some(read => read.name === 'users'), false);
  }
  for (const change of ['leader', 'member']) {
    const app = harness(deputyRoster(), { afterQuery({ name }, rows) {
      if (name !== 'users') return;
      if (change === 'leader') rows.teams[0].creator = 'third';
      else rows.teams[0].members = rows.teams[0].members.filter(id => id !== 'member');
    } });
    assert.equal((await app.call('transferTeamLeader', selfTransfer)).success, false);
    assert.deepEqual(app.writes, []);
  }
});

test('concurrent leadership transfers cannot overwrite the first successful transfer', async () => {
  const app = harness(deputyRoster());
  const results = await Promise.all(['member', 'deputy'].map(newLeaderOpenid =>
    app.call('transferTeamLeader', { ...selfTransfer, newLeaderOpenid })));
  assert.equal(results.filter(result => result.success).length, 1);
  const winner = results.find(result => result.success).data.creator;
  assert.equal(app.stored.teams[0].creator, winner);
  assert.equal(app.stored.team_members.filter(row => row.role === 'creator').length, 1);
  assert.equal(app.stored.team_members.find(row => row.openid === winner).role, 'creator');
});

test('deputy and leader changes roll back team and relation together on write or commit failure', async () => {
  for (const [type, data] of [
    ['setTeamDeputy', { teamId: 'team', memberOpenid: 'member', isDeputy: true }],
    ['setTeamDeputy', { teamId: 'team', memberOpenid: 'deputy', isDeputy: false }],
    ['transferTeamLeader', { ...selfTransfer, newLeaderOpenid: 'deputy' }]
  ]) {
    for (const fail of ['teams:update', 'team_members:set', 'commit']) {
      const initial = deputyRoster();
      const app = harness(initial, { fail });
      assert.equal((await app.call(type, data)).success, false, `${type}/${fail}`);
      assert.deepEqual(app.stored.teams, initial.teams);
      assert.deepEqual(app.stored.team_members, initial.team_members);
    }
  }
});

test('leadership handoff invalidates the old leader invite and preserves an incoming deputy invite', async () => {
  const app = harness({ ...deputyRoster(), invites: [invitation(), invitation({ _id: 'deputy-invite', inviterId: 'deputy' })] });
  assert.equal((await app.call('transferTeamLeader', { ...selfTransfer, newLeaderOpenid: 'deputy' })).success, true);
  assert.equal((await app.call('joinTeam', { teamId: 'team', inviteId: 'invite' }, 'new')).success, false);
  assert.equal((await app.call('joinTeam', { teamId: 'team', inviteId: 'deputy-invite' }, 'new')).success, true);
  assert.equal((await app.call('generateInvite', { teamId: 'team' }, 'owner')).success, false);
  assert.equal((await app.call('generateInvite', { teamId: 'team' }, 'deputy')).success, true);
});
