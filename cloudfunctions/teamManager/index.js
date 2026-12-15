const cloud = require('wx-server-sdk');
const crypto = require('crypto');
const { authorizeControlPanel } = require('./maintenanceAuth');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const MAX_MEMBERS = 500;
const MAX_DEPUTIES = 7;
const PAGE_SIZE = 100;
const DEFAULT_ICON = '/images/icons/team.png';
const DAY_MS = 24 * 60 * 60 * 1000;
const PRACTICE_BOUNDARY_HOUR = 2;
const DEFAULT_DAILY_GOAL_MINUTES = 20;
const MEMBER_BATCH_SIZE = 20;
const REPORT_BATCH_CONCURRENCY = 5;
const ADMIN_PAGE_SIZE = 50;
const ADMIN_ACTIONS = new Set(['adminListTeams', 'adminTeamMembers', 'adminTransferLeader', 'adminAuditLogs']);

// 身份只信任微信云函数上下文，不能接受客户端传入的 openid。
exports.main = async (event = {}) => {
  try {
    const { type, data = {} } = event;
    const wxContext = cloud.getWXContext();
    const openid = wxContext.OPENID;
    if (ADMIN_ACTIONS.has(type)) {
      const authorization = await authorizeControlPanel(cloud, wxContext);
      if (!authorization.success) return authorization;
    }
    if (type !== 'getAllTeams' && type !== 'getTeamInfo') requireLogin(openid);
    switch (type) {
      case 'adminListTeams': return await adminListTeams(data);
      case 'adminTeamMembers': return await adminTeamMembers(data);
      case 'adminTransferLeader': return await adminTransferLeader(data, openid);
      case 'adminAuditLogs': return await adminAuditLogs(data);
      case 'createTeam': return await createTeam(data, openid);
      case 'getUserTeams': return { success: true, data: await userTeams(openid) };
      case 'deleteTeam': return await deleteTeam(data.teamId, openid);
      case 'joinTeam': return await joinTeam(data, openid);
      case 'leaveTeam': return await leaveTeam(data.teamId, openid);
      case 'removeTeamMember': return await removeTeamMember(data, openid);
      case 'setTeamDeputy': return await setTeamDeputy(data, openid);
      case 'transferTeamLeader': return await transferTeamLeader(data, openid);
      case 'updateTeam': return await updateTeam(data.teamId, data.teamData, openid);
      case 'getTeamInfo': return await getTeamInfo(data.teamId, openid);
      case 'checkTeamMember': {
        const team = await activeTeam(db, data.teamId);
        return { success: true, isMember: isMember(team, openid) };
      }
      case 'getTeamMembersCheckinData': return await getTeamMembersCheckinData(data, openid);
      case 'getMemberWeekCheckin': return await getMemberWeekCheckin(data, openid);
      case 'getTeamPracticeReport': return await getTeamPracticeReport(data, openid);
      case 'getTeamHistoryDetails': return await getTeamHistoryDetails(data, openid);
      case 'getTeamMemberPracticeRecords': return await getTeamMemberPracticeRecords(data, openid);
      case 'generateInvite': return await generateInvite(data, openid);
      case 'recordInviteAction': return await recordInviteAction(data, openid);
      case 'recordInviteRelation': return await recordInviteRelation(data, openid);
      case 'getAllTeams': return await getAllTeams();
      default: throw new Error('未知的操作类型');
    }
  } catch (error) {
    console.error('团队云函数执行错误:', error);
    return { success: false, error: error.message };
  }
};

function requireLogin(openid) {
  if (!openid) throw new Error('用户未登录');
}

function adminCursor(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > 512) throw new Error('分页游标无效');
  return value;
}

async function adminListTeams(data) {
  const cursor = adminCursor(data.cursor);
  const result = await db.collection('teams').where({ isActive: true,
    ...(cursor ? { _id: db.command.gt(cursor) } : {}) })
    .field({ _id: true, name: true, creator: true, creatorName: true, members: true })
    .orderBy('_id', 'asc').limit(ADMIN_PAGE_SIZE + 1).get();
  const rows = result.data.slice(0, ADMIN_PAGE_SIZE);
  return { success: true, data: {
    teams: rows.map(team => ({ _id: team._id, name: team.name, creator: team.creator,
      creatorName: team.creatorName || '匿名用户', memberCount: memberIds(team).length })),
    nextCursor: result.data.length > ADMIN_PAGE_SIZE ? rows[rows.length - 1]._id : null
  } };
}

async function adminTeamMembers(data) {
  const team = await activeTeam(db, data.teamId);
  const ids = memberIds(team);
  const profiles = new Map();
  for (let offset = 0; offset < ids.length; offset += MEMBER_BATCH_SIZE) {
    const users = await readAll(db.collection('users').where({ _openid: db.command.in(ids.slice(offset, offset + MEMBER_BATCH_SIZE)) })
      .field({ _id: true, _openid: true, nickName: true }).orderBy('_id', 'asc'));
    users.forEach(user => { if (!profiles.has(user._openid)) profiles.set(user._openid, user); });
  }
  return { success: true, data: { teamId: team._id, members: ids.map(id => ({
    openid: id, nickname: profiles.get(id)?.nickName || (id === team.creator ? team.creatorName : '') || '匿名用户',
    ...memberRole(team, id)
  })) } };
}

function validateLeaderTransfer(team, newLeaderOpenid, expectedLeaderOpenid) {
  if (team.creator !== expectedLeaderOpenid) throw new Error('团长已变更，请刷新团队后重试');
  if (newLeaderOpenid === team.creator) throw new Error('该成员已经是团长');
  if (!isMember(team, newLeaderOpenid)) throw new Error('新团长必须是当前团队成员');
}

async function adminTransferLeader(data, operator) {
  return transferLeadership(data, operator, true);
}

async function transferTeamLeader(data, openid) {
  return transferLeadership(data, openid, false);
}

async function transferLeadership(data, operator, administrative) {
  const teamId = requireId(data.teamId);
  const newLeaderOpenid = requireId(data.newLeaderOpenid, '新团长');
  const expectedLeaderOpenid = requireId(data.expectedLeaderOpenid, '当前团长');
  const initialTeam = await activeTeam(db, teamId);
  if (!administrative && initialTeam.creator !== operator) throw new Error('只有团长可以交接团长身份');
  validateLeaderTransfer(initialTeam, newLeaderOpenid, expectedLeaderOpenid);
  // 事务只支持 doc 操作，先定位资料 ID，再于事务内重读资料和团队状态。
  const users = await db.collection('users').where({ _openid: newLeaderOpenid })
    .field({ _id: true }).orderBy('_id', 'asc').limit(1).get();
  const profileId = users.data[0]?._id;
  const auditId = administrative ? `audit_${String(Date.now()).padStart(13, '0')}_${crypto.randomBytes(16).toString('hex')}` : null;
  const result = await db.runTransaction(async transaction => {
    const team = await activeTeam(transaction, teamId);
    if (!administrative && team.creator !== operator) throw new Error('只有团长可以交接团长身份');
    validateLeaderTransfer(team, newLeaderOpenid, expectedLeaderOpenid);
    const members = memberIds(team);
    const deputyLeaders = deputyIds(team).filter(id => id !== newLeaderOpenid);
    const user = profileId ? await optionalDocument(transaction, 'users', profileId) : null;
    const oldRelationId = `${teamId}_${team.creator}`;
    const newRelationId = `${teamId}_${newLeaderOpenid}`;
    const oldRelation = await optionalDocument(transaction, 'team_members', oldRelationId);
    const newRelation = await optionalDocument(transaction, 'team_members', newRelationId);
    const creatorName = (user?._openid === newLeaderOpenid && user.nickName) || newRelation?.nickname || '匿名用户';
    const previousLeader = { openid: team.creator, nickname: team.creatorName || oldRelation?.nickname || '匿名用户' };
    const newLeader = { openid: newLeaderOpenid, nickname: creatorName };
    await transaction.collection('teams').doc(teamId).update({ data: {
      creator: newLeaderOpenid, creatorName, members, memberCount: members.length, deputyLeaders, updatedAt: db.serverDate()
    } });
    for (const [id, relation, leader, role] of [
      [oldRelationId, oldRelation, previousLeader, 'member'], [newRelationId, newRelation, newLeader, 'creator']
    ]) {
      const { _id, ...existing } = relation || {};
      await transaction.collection('team_members').doc(id).set({ data: {
        joinedAt: team.createdAt || db.serverDate(), createdAt: db.serverDate(), checkInCount: 0,
        ...existing, teamId, openid: leader.openid, nickname: leader.nickname, role, status: 'active', updatedAt: db.serverDate()
      } });
    }
    // 审计失败会回滚整次转移，避免无法追溯的团长变更。
    if (administrative) {
      await transaction.collection('admin_audit_logs').doc(auditId).set({ data: {
        action: 'transfer_team_leader', teamId, teamName: team.name, operator,
        previousLeader, newLeader, createdAt: db.serverDate()
      } });
    }
    return { teamId, creator: newLeaderOpenid, creatorName, members, memberCount: members.length,
      deputyLeaders, ...(administrative ? { auditId } : {}) };
  });
  return { success: true, data: result };
}

async function adminAuditLogs(data) {
  const cursor = adminCursor(data.cursor);
  // ID 中包含毫秒时间戳，用内建 _id 索引按最近操作优先分页。
  const result = await db.collection('admin_audit_logs').where(cursor ? { _id: db.command.lt(cursor) } : {})
    .field({ _id: true, action: true, teamId: true, teamName: true, operator: true,
      previousLeader: true, newLeader: true, createdAt: true })
    .orderBy('_id', 'desc').limit(ADMIN_PAGE_SIZE + 1).get();
  const logs = result.data.slice(0, ADMIN_PAGE_SIZE);
  return { success: true, data: { logs,
    nextCursor: result.data.length > ADMIN_PAGE_SIZE ? logs[logs.length - 1]._id : null } };
}

function requireId(id, label = '团队') {
  if (typeof id !== 'string' || !id.trim()) throw new Error(`${label}ID无效`);
  return id;
}

function memberIds(team) {
  return [...new Set([team.creator, ...(Array.isArray(team.members) ? team.members : [])]
    .filter(id => typeof id === 'string' && id))];
}

function isMember(team, openid) {
  return Boolean(openid && memberIds(team).includes(openid));
}

function deputyIds(team) {
  const members = new Set(memberIds(team));
  return [...new Set(Array.isArray(team.deputyLeaders) ? team.deputyLeaders : [])]
    .filter(id => id !== team.creator && members.has(id));
}

function memberRole(team, openid) {
  const isCreator = openid === team.creator;
  // 仅为已核实的当前成员生成卡片，无需为每人重新构造完整成员集合。
  const isDeputy = !isCreator && Array.isArray(team.deputyLeaders) && team.deputyLeaders.includes(openid);
  return { isCreator, isDeputy, role: isCreator ? 'creator' : isDeputy ? 'deputy' : 'member' };
}

function canInvite(team, openid) {
  return Boolean(openid && (team.creator === openid || deputyIds(team).includes(openid)));
}

function rosterResult(team) {
  const members = memberIds(team);
  return { teamId: team._id, creator: team.creator, creatorName: team.creatorName || '匿名用户',
    members, memberCount: members.length, deputyLeaders: deputyIds(team) };
}

async function activeTeam(database, teamId) {
  requireId(teamId);
  const team = await optionalDocument(database, 'teams', teamId);
  if (!team || !team.isActive) throw new Error('团队不存在或已删除');
  return team;
}

async function optionalDocument(database, collection, id) {
  try { return (await database.collection(collection).doc(id).get()).data; }
  catch (error) {
    if (error.code === 'DATABASE_DOCUMENT_NOT_EXIST' ||
        /document.*(?:not exist|not found)|文档不存在/i.test(error.message || error.errMsg || '')) return null;
    throw error;
  }
}

async function readAll(query) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const result = await query.skip(offset).limit(PAGE_SIZE).get();
    rows.push(...result.data);
    if (result.data.length < PAGE_SIZE) return rows;
  }
}

async function userTeams(openid) {
  const teams = await readAll(db.collection('teams').where({
    isActive: true,
    $or: [{ creator: openid }, { members: openid }]
  }).orderBy('createdAt', 'desc').orderBy('_id', 'asc'));
  const now = Date.now();
  return teams.map(team => ({ ...team, deputyLeaders: deputyIds(team), ...practiceSettings(team, now) }));
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function timestampValue(value) {
  let timestamp = NaN;
  if (typeof value === 'number') timestamp = value;
  else if (typeof value === 'string' && /^\d+$/.test(value)) timestamp = Number(value);
  else if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) timestamp = Date.parse(value);
  else if (value && typeof value.getTime === 'function') timestamp = value.getTime();
  return Number.isSafeInteger(timestamp) && timestamp > 0 &&
    Number.isFinite(new Date(timestamp).getTime()) ? timestamp : NaN;
}

// 北京时间02:00切日等价于时间戳加6小时后读取UTC日期。
function practiceDate(timestamp) {
  return new Date(timestamp + (8 - PRACTICE_BOUNDARY_HOUR) * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function shiftDate(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function practiceSettings(team, now = Date.now()) {
  const today = practiceDate(now);
  const createdAt = timestampValue(team.createdAt);
  const defaultStart = Number.isFinite(createdAt) && createdAt <= now ? practiceDate(createdAt) : today;
  const hasPracticeStartDate = validDate(team.practiceStartDate) && team.practiceStartDate <= today;
  const effectivePracticeStartDate = hasPracticeStartDate ? team.practiceStartDate : defaultStart;
  return {
    // null明确表示未设置；旧团队缺字段时沿用创建日和20分钟，保留原统计规则。
    practiceStartDate: team.practiceStartDate === null ? null : effectivePracticeStartDate,
    effectivePracticeStartDate, hasPracticeStartDate,
    dailyGoalMinutes: team.dailyGoalMinutes === null ? null :
      Number.isInteger(team.dailyGoalMinutes) && team.dailyGoalMinutes >= 1 && team.dailyGoalMinutes <= 1440
        ? team.dailyGoalMinutes : DEFAULT_DAILY_GOAL_MINUTES,
    dayBoundaryHour: PRACTICE_BOUNDARY_HOUR
  };
}

function teamFields(data, creating = false) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('团队信息无效');
  const fields = {};
  if (creating || Object.prototype.hasOwnProperty.call(data, 'name')) {
    if (typeof data.name !== 'string' || !data.name.trim() || data.name.trim().length > 20) {
      throw new Error('团队名称须为1至20个字符');
    }
    fields.name = data.name.trim();
  }
  if (Object.prototype.hasOwnProperty.call(data, 'description')) {
    if (typeof data.description !== 'string' || data.description.length > 100) throw new Error('团队介绍不能超过100个字符');
    fields.description = data.description;
  } else if (creating) fields.description = '';
  if (Object.prototype.hasOwnProperty.call(data, 'icon')) {
    if (data.icon != null && typeof data.icon !== 'string') throw new Error('团队头像无效');
    fields.icon = !data.icon || /^(?:http:\/\/tmp\/|wxfile:\/\/tmp)/.test(data.icon) ? DEFAULT_ICON : data.icon;
  } else if (creating) fields.icon = DEFAULT_ICON;
  if (Object.prototype.hasOwnProperty.call(data, 'practiceStartDate')) {
    if (data.practiceStartDate !== null && (!validDate(data.practiceStartDate) || data.practiceStartDate > practiceDate(Date.now()))) {
      throw new Error('共修开始日期须为不晚于当前共修日的有效日期');
    }
    fields.practiceStartDate = data.practiceStartDate;
  } else if (creating) fields.practiceStartDate = null;
  if (Object.prototype.hasOwnProperty.call(data, 'dailyGoalMinutes')) {
    if (data.dailyGoalMinutes !== null && (!Number.isInteger(data.dailyGoalMinutes) || data.dailyGoalMinutes < 1 || data.dailyGoalMinutes > 1440)) {
      throw new Error('每日目标须为1至1440之间的整数分钟');
    }
    fields.dailyGoalMinutes = data.dailyGoalMinutes;
  } else if (creating) fields.dailyGoalMinutes = null;
  // creator、members、memberCount、isActive 等字段只能由专门的服务端操作修改。
  return fields;
}

async function reserveUniqueField(transaction, field, value, teamId) {
  // 云数据库事务只使用 doc 操作。确定 ID 的预留文档在读后写时产生版本冲突，
  // 防止两个请求同时通过事务外的旧数据查询。预留文档不属于活跃团队。
  const id = `_team_lock_${field}_${crypto.createHash('sha256').update(value).digest('hex')}`;
  const reservation = await optionalDocument(transaction, 'teams', id);
  if (reservation && reservation.targetTeamId && reservation.targetTeamId !== teamId) {
    const reservedTeam = await optionalDocument(transaction, 'teams', reservation.targetTeamId);
    if (reservedTeam && reservedTeam.isActive && reservedTeam[field] === value) {
      throw new Error('团队名称已存在');
    }
  }
  await transaction.collection('teams').doc(id).set({ data: {
    isActive: false, _type: 'team_uniqueness_reservation',
    targetTeamId: teamId, lockField: field, updatedAt: db.serverDate()
  } });
}

async function createTeam(data, openid) {
  const fields = teamFields(data, true);
  const team = {
    ...fields, creator: openid,
    creatorName: typeof data.creatorName === 'string' ? data.creatorName : '匿名用户',
    members: [openid], memberCount: 1, deputyLeaders: [],
    createdAt: db.serverDate(), updatedAt: db.serverDate(), isActive: true
  };
  // 兼容尚未拥有预留文档的历史团队；事务内部不能使用 where/add。
  const named = await db.collection('teams').where({ name: fields.name, isActive: true }).limit(1).get();
  if (named.data.length) throw new Error('团队名称已存在');
  const teamId = `team_${crypto.randomBytes(16).toString('hex')}`;
  await db.runTransaction(async transaction => {
    await reserveUniqueField(transaction, 'name', fields.name, teamId);
    await transaction.collection('teams').doc(teamId).set({ data: team });
  });
  return { success: true, data: { teamId, team: {
    ...team, _id: teamId, createdAt: new Date(), updatedAt: new Date()
  } } };
}

async function updateTeam(teamId, data, openid) {
  const fields = teamFields(data);
  if (fields.name) {
    const existing = await db.collection('teams').where({ name: fields.name, isActive: true }).limit(2).get();
    if (existing.data.some(team => team._id !== teamId)) throw new Error('团队名称已存在');
  }
  await db.runTransaction(async transaction => {
    const team = await activeTeam(transaction, teamId);
    if (team.creator !== openid) throw new Error('只有团队创建者可以更新团队信息');
    if (fields.name && fields.name !== team.name) {
      await reserveUniqueField(transaction, 'name', fields.name, teamId);
    }
    await transaction.collection('teams').doc(teamId).update({ data: { ...fields, updatedAt: db.serverDate() } });
  });
  return { success: true, data: { teamId } };
}

async function deleteTeam(teamId, openid) {
  await db.runTransaction(async transaction => {
    const team = await activeTeam(transaction, teamId);
    if (team.creator !== openid) throw new Error('只有团队创建者可以删除团队');
    await transaction.collection('teams').doc(teamId).remove();
  });
  // 团队文档是权限和成员身份的唯一依据；清理旧索引失败不能恢复已删除的团队。
  for (const name of ['team_members', 'invites']) {
    try { await db.collection(name).where({ teamId }).remove(); }
    catch (error) { console.warn('清理团队附属记录失败:', name, error); }
  }
  return { success: true, data: { teamId } };
}

async function joinTeam(data, openid) {
  const { teamId, inviteId } = data;
  await db.runTransaction(async transaction => {
    const team = await activeTeam(transaction, teamId);
    const members = memberIds(team);
    // 重试同一请求时返回成功，避免重复成员和人数增长。
    if (members.includes(openid)) return;
    if (typeof inviteId !== 'string' || !inviteId.trim()) throw new Error('请通过团长或副团长的邀请加入团队');
    const invite = await optionalDocument(transaction, 'invites', inviteId);
    // 签发人须仍为当前团长或副团长，忽略客户端 inviterId。
    // 分享到群聊的邀请仍可被多人使用，但不能跨团队、撤销后或过期后使用。
    if (!invite || invite.teamId !== teamId || !canInvite(team, invite.inviterId) ||
        !['pending', 'accepted'].includes(invite.status) ||
        !Number.isFinite(timestampValue(invite.expireTime)) || timestampValue(invite.expireTime) <= Date.now()) {
      throw new Error('邀请链接已失效，请联系团长或副团长重新邀请');
    }
    if (members.length >= MAX_MEMBERS) throw new Error('团队人数已达上限');
    const deputyLeaders = deputyIds(team);
    members.push(openid);
    await transaction.collection('teams').doc(teamId).update({
      data: { members, memberCount: members.length, deputyLeaders, updatedAt: db.serverDate() }
    });
    // set 可以覆盖旧版本退出后遗留的关系，团队及关系写入必须一起成功。
    await transaction.collection('team_members').doc(`${teamId}_${openid}`).set({ data: {
      teamId, openid, nickname: '新成员', role: 'member', joinedAt: db.serverDate(),
      invitedBy: invite.inviterId, inviteId, status: 'active',
      lastActive: db.serverDate(), checkInCount: 0,
      createdAt: db.serverDate(), updatedAt: db.serverDate()
    } });
  });
  return { success: true, data: { teamId } };
}

async function leaveTeam(teamId, openid) {
  await db.runTransaction(async transaction => {
    const team = await activeTeam(transaction, teamId);
    if (team.creator === openid) throw new Error('团长不能离开团队，请先交接团长身份或解散团队');
    const members = memberIds(team).filter(id => id !== openid);
    await transaction.collection('teams').doc(teamId).update({
      data: { members, memberCount: members.length, deputyLeaders: deputyIds(team).filter(id => id !== openid), updatedAt: db.serverDate() }
    });
    await transaction.collection('team_members').doc(`${teamId}_${openid}`).remove();
  });
  return { success: true, data: { teamId } };
}

async function removeTeamMember(data, openid) {
  const teamId = requireId(data.teamId);
  const memberOpenid = requireId(data.memberOpenid, '成员');
  const result = await db.runTransaction(async transaction => {
    const team = await activeTeam(transaction, teamId);
    if (team.creator !== openid) throw new Error('只有团长可以移除成员');
    if (memberOpenid === team.creator) throw new Error('不能移除团长本人');
    const currentMembers = memberIds(team);
    if (!currentMembers.includes(memberOpenid)) throw new Error('该成员已不在团队中');
    // 团队文档是成员权限的依据。事务重试时重新读取并按实际成员计算人数，
    // 并发移除、加入或退出都不会造成重复扣减或负人数。
    const remaining = currentMembers.filter(id => id !== memberOpenid);
    const deputyLeaders = deputyIds(team).filter(id => id !== memberOpenid);
    await transaction.collection('teams').doc(teamId).update({
      data: { members: remaining, memberCount: remaining.length, deputyLeaders, updatedAt: db.serverDate() }
    });
    await transaction.collection('team_members').doc(`${teamId}_${memberOpenid}`).remove();
    return rosterResult({ ...team, members: remaining, deputyLeaders });
  });
  return { success: true, data: { ...result, memberOpenid } };
}

async function setTeamDeputy(data, openid) {
  const teamId = requireId(data.teamId);
  const memberOpenid = requireId(data.memberOpenid, '成员');
  if (typeof data.isDeputy !== 'boolean') throw new Error('副团长设置无效');
  const result = await db.runTransaction(async transaction => {
    const team = await activeTeam(transaction, teamId);
    if (team.creator !== openid) throw new Error('只有团长可以设置副团长');
    if (memberOpenid === team.creator) throw new Error('团长不能兼任副团长');
    if (!isMember(team, memberOpenid)) throw new Error('该成员已不在团队中');
    let deputyLeaders = deputyIds(team);
    if (data.isDeputy) {
      if (!deputyLeaders.includes(memberOpenid)) {
        if (deputyLeaders.length >= MAX_DEPUTIES) throw new Error('副团长最多设置7人');
        deputyLeaders.push(memberOpenid);
      }
    } else deputyLeaders = deputyLeaders.filter(id => id !== memberOpenid);
    const relationId = `${teamId}_${memberOpenid}`;
    const relation = await optionalDocument(transaction, 'team_members', relationId);
    const { _id, ...existing } = relation || {};
    const canonical = rosterResult({ ...team, deputyLeaders });
    await transaction.collection('teams').doc(teamId).update({ data: {
      members: canonical.members, memberCount: canonical.memberCount, deputyLeaders, updatedAt: db.serverDate()
    } });
    await transaction.collection('team_members').doc(relationId).set({ data: {
      joinedAt: team.createdAt || db.serverDate(), createdAt: db.serverDate(), checkInCount: 0,
      ...existing, teamId, openid: memberOpenid, nickname: relation?.nickname || '匿名用户',
      role: data.isDeputy ? 'deputy' : 'member', status: 'active', updatedAt: db.serverDate()
    } });
    return canonical;
  });
  return { success: true, data: result };
}

function boundStudentNumber(user) {
  return user.bijingBound === true && typeof user.bijingStudentNumber === 'string'
    ? user.bijingStudentNumber.trim() : '';
}

function mergeMemberProfiles(profiles, users) {
  // 各入口按 _id 升序读取，历史重复资料统一优先采用有效绑定的资料。
  users.forEach(user => {
    const previous = profiles.get(user._openid);
    if (!previous || (boundStudentNumber(user) && !boundStudentNumber(previous))) profiles.set(user._openid, user);
  });
}

async function getTeamInfo(teamId, openid) {
  const team = await activeTeam(db, teamId);
  const allowed = isMember(team, openid);
  const ids = memberIds(team);
  const profiles = new Map();
  const batches = [];
  for (let offset = 0; offset < ids.length; offset += MEMBER_BATCH_SIZE) {
    batches.push(ids.slice(offset, offset + MEMBER_BATCH_SIZE));
  }
  // 首屏只批量读取卡片资料，不查询或汇总练习记录。
  await Promise.all(batches.map(async batch => {
    const users = await readAll(db.collection('users').where({ _openid: db.command.in(batch) })
      .field({ _id: true, _openid: true, nickName: true, avatarUrl: true,
        ...(allowed ? { bijingBound: true, bijingStudentNumber: true } : {}) }).orderBy('_id', 'asc'));
    mergeMemberProfiles(profiles, users);
  }));
  const members = ids.map(memberOpenid => {
    const user = profiles.get(memberOpenid) || {};
    return {
      ...(allowed ? { openid: memberOpenid } : {}),
      ...(allowed ? { bijingStudentNumber: boundStudentNumber(user) } : {}),
      nickname: user.nickName || (memberOpenid === team.creator ? team.creatorName : '') || '匿名用户',
      avatarUrl: user.avatarUrl || '/images/avatar.png', ...memberRole(team, memberOpenid)
    };
  });
  const info = allowed ? { ...team, deputyLeaders: deputyIds(team) } : publicTeam(team);
  return { success: true, data: { ...info, ...practiceSettings(team), members, memberCount: members.length, isMember: allowed } };
}

// 打卡数据只能被本人或同一活跃团队的成员读取，不能接受任意 OPENID 查询。
async function authorizeMembers(data, requested, openid) {
  if (!Array.isArray(requested) || requested.length > MAX_MEMBERS || requested.some(id => typeof id !== 'string' || !id)) {
    throw new Error('成员列表无效');
  }
  const permitted = new Set([openid]);
  if (data.teamId) {
    const team = await activeTeam(db, data.teamId);
    if (!isMember(team, openid)) throw new Error('只有团队成员可以查看打卡数据');
    memberIds(team).forEach(id => permitted.add(id));
  } else {
    const teams = await userTeams(openid);
    teams.forEach(team => memberIds(team).forEach(id => permitted.add(id)));
  }
  if (requested.some(id => !permitted.has(id))) throw new Error('只能查看同团队成员的打卡数据');
  return [...new Set(requested)];
}

async function getTeamMembersCheckinData(data, openid) {
  const members = await authorizeMembers(data, data.memberOpenids, openid);
  const month = practiceDate(Date.now()).slice(0, 7);
  const counts = await Promise.all(members.map(async memberOpenid => {
    const records = await readAll(db.collection('meditation_records').where({ _openid: memberOpenid })
      .field({ _id: true, timestamp: true, date: true, source: true, dateSource: true }).orderBy('_id', 'asc'));
    return [memberOpenid, { monthlyCount: records.filter(record => recordPracticeDate(record).slice(0, 7) === month).length,
      totalCount: records.length }];
  }));
  return { success: true, data: Object.fromEntries(counts) };
}

function recordTimestamp(record) {
  const timestamp = timestampValue(record.timestamp);
  return Number.isFinite(timestamp) ? timestamp : Date.parse(`${record.date}T02:00:00+08:00`);
}

function recordPracticeDate(record) {
  if ((record.source === 'manual' || record.dateSource === 'manual') && validDate(record.date)) return record.date;
  const timestamp = timestampValue(record.timestamp);
  return Number.isFinite(timestamp) ? practiceDate(timestamp) : validDate(record.date) ? record.date : '';
}

async function getMemberWeekCheckin(data, openid) {
  const { memberOpenid, weekStart, weekEnd } = data;
  await authorizeMembers(data, [memberOpenid], openid);
  if (![weekStart, weekEnd].every(validDate) || weekStart > weekEnd) {
    throw new Error('打卡查询日期无效');
  }
  const result = await readAll(db.collection('meditation_records').where({
    _openid: memberOpenid
  }).orderBy('date', 'desc').orderBy('_id', 'asc'));
  const records = result.filter(record => {
    const date = recordPracticeDate(record);
    return date >= weekStart && date <= weekEnd;
  }).map(record => ({
    date: recordPracticeDate(record), timestamp: recordTimestamp(record), duration: record.duration || 0,
    ...(typeof record.source === 'string' && record.source ? { source: record.source } : {}),
    ...(record.dateSource === 'manual' ? { dateSource: 'manual' } : {}),
    emotion: record.emotion || [], experience: record.experience || [],
    textCount: record.textCount || 0, textPreview: record.textPreview || ''
  })).sort((a, b) => b.timestamp - a.timestamp);
  return { success: true, data: { records, count: records.length } };
}

function positiveMinutes(value) {
  const minutes = typeof value === 'number' ? value :
    typeof value === 'string' && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim()) ? Number(value) : NaN;
  return Number.isFinite(minutes) && minutes > 0 ? minutes : 0;
}

function addMinutes(total, minutes) {
  // 补偿求和，避免多次短练习累加后20分钟变成19.99999999999996。
  const corrected = minutes - total.correction;
  const next = total.sum + corrected;
  total.correction = (next - total.sum) - corrected;
  total.sum = next;
}

function meetsGoal(minutes, goal) {
  // 只容忍机器浮点误差，不将19.99等真实不足时长四舍五入成达标。
  return minutes >= goal || goal - minutes <= Number.EPSILON * Math.max(1, goal) * 4;
}

function practiceSession(record, startDate, businessDate, now) {
  const timestamp = timestampValue(record.timestamp);
  const hasTimestamp = Number.isFinite(timestamp);
  if (hasTimestamp && timestamp > now) return null;
  // 缺少有效时间戳的旧记录沿用原始日期，不能先补成零点再回退一天。
  const date = recordPracticeDate(record);
  const duration = positiveMinutes(record.duration);
  if (!date || date < startDate || date > businessDate || !duration) return null;
  return { date, timestamp: hasTimestamp ? timestamp : null, duration };
}

async function getTeamMemberPracticeRecords(data, openid) {
  const now = Date.now();
  const team = await activeTeam(db, data.teamId);
  if (!isMember(team, openid)) throw new Error('只有团队成员可以查看练习记录');
  const memberOpenid = requireId(data.memberOpenid, '成员');
  if (!isMember(team, memberOpenid)) throw new Error('该用户已不在团队中');
  const startDate = practiceSettings(team, now).effectivePracticeStartDate;
  const businessDate = practiceDate(now);
  const users = await readAll(db.collection('users').where({ _openid: memberOpenid })
    .field({ _id: true, _openid: true, nickName: true, avatarUrl: true, bijingBound: true, bijingStudentNumber: true }).orderBy('_id', 'asc'));
  const profiles = new Map();
  mergeMemberProfiles(profiles, users);
  const member = memberPracticeProfile(team, memberOpenid, profiles);
  const records = [];
  let cursor = null;
  for (;;) {
    const filter = { _openid: memberOpenid, ...(cursor === null ? {} : { _id: db.command.gt(cursor) }) };
    const result = await db.collection('meditation_records').where(filter)
      .field({ _id: true, date: true, timestamp: true, duration: true, source: true, dateSource: true })
      .orderBy('_id', 'asc').limit(PAGE_SIZE).get();
    for (const record of result.data) {
      const session = practiceSession(record, startDate, businessDate, now);
      if (session) records.push({ _id: record._id, ...session,
        ...(typeof record.source === 'string' && record.source ? { source: record.source } : {}),
        ...(record.dateSource === 'manual' ? { dateSource: 'manual' } : {}) });
    }
    if (result.data.length < PAGE_SIZE) break;
    cursor = result.data[result.data.length - 1]._id;
  }
  records.sort((a, b) => b.date.localeCompare(a.date) || (b.timestamp || 0) - (a.timestamp || 0) || a._id.localeCompare(b._id));
  return { success: true, data: { member, startDate, businessDate, records } };
}

async function teamPracticeContext(teamId, openid, now) {
  const team = await activeTeam(db, teamId);
  if (!isMember(team, openid)) throw new Error('只有团队成员可以查看共修统计');
  const ids = memberIds(team);
  const settings = practiceSettings(team, now);
  const businessDate = practiceDate(now);
  const startDate = settings.effectivePracticeStartDate;
  const hasGoal = settings.dailyGoalMinutes !== null;
  const endDate = shiftDate(businessDate, -1);
  const totalDays = Math.max(0, Math.round((Date.parse(`${businessDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / DAY_MS));
  return { team, ids, settings, businessDate, startDate, hasGoal, endDate, totalDays, now };
}

function practiceHistoryWindow(context, requestedMonth) {
  const { startDate: practiceStartDate, businessDate } = context;
  if (requestedMonth === undefined) {
    return { startDate: practiceStartDate, endDate: context.endDate, totalDays: context.totalDays };
  }
  if (typeof requestedMonth !== 'string' || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(requestedMonth) ||
      !validDate(`${requestedMonth}-01`)) throw new Error('历史统计月份须为有效的YYYY-MM格式');
  const minMonth = practiceStartDate.slice(0, 7);
  const maxMonth = businessDate.slice(0, 7);
  // 规则修改或过期分享链接可使原月份超界，此时回到最近的有效月份。
  const month = requestedMonth < minMonth ? minMonth : requestedMonth > maxMonth ? maxMonth : requestedMonth;
  const monthStartDate = `${month}-01`;
  const monthEnd = new Date(Date.parse(`${monthStartDate}T00:00:00Z`));
  monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
  const monthEndDate = monthEnd.toISOString().slice(0, 10);
  const startDate = practiceStartDate > monthStartDate ? practiceStartDate : monthStartDate;
  const endDate = context.endDate < monthEndDate ? context.endDate : monthEndDate;
  const totalDays = Math.max(0, Math.round((Date.parse(`${endDate}T00:00:00Z`) -
    Date.parse(`${startDate}T00:00:00Z`)) / DAY_MS) + 1);
  return { startDate, endDate, totalDays, month, minMonth, maxMonth };
}

function practiceWindowFilter(filter, startDate, endDate) {
  // meditationManager 新增、编辑、迁移时写入的 v2 date 已按北京时间 02:00 归属。
  // 旧记录可能保存自然日甚至错日，保留带时间戳的旧记录，再由 practiceSession 精确判断。
  const date = startDate === endDate ? startDate : db.command.gte(startDate).and(db.command.lte(endDate));
  return db.command.and([filter, db.command.or([
    { date },
    { businessDayVersion: db.command.neq(2), timestamp: db.command.exists(true) }
  ])]);
}

// 汇总卡片与按日明细共用记录归属、时长累加及资料读取，避免统计口径漂移。
async function aggregateTeamPractice({ ids, businessDate, now }, { startDate, endDate }) {
  const totals = new Map(ids.map(id => [id, new Map()]));
  const activity = new Map(ids.map(id => [id, {
    totalPracticeCount: 0, todayPracticeCount: 0, minutes: { sum: 0, correction: 0 },
    lastPracticeAt: null, lastPracticeDate: null
  }]));
  const profiles = new Map();

  async function readBatch(batch) {
    const filter = { _openid: db.command.in(batch) };
    const users = await readAll(db.collection('users').where(filter)
      .field({ _id: true, _openid: true, nickName: true, avatarUrl: true, bijingBound: true, bijingStudentNumber: true }).orderBy('_id', 'asc'));
    mergeMemberProfiles(profiles, users);

    let cursor = null;
    for (;;) {
      // 读取期间新增/删除前面的记录会改变skip偏移；按最后一条_id继续，
      // 避免同一条打卡重复累计或漏掉后一页记录而误判是否达标。
      const pageFilter = cursor === null ? filter : { ...filter, _id: db.command.gt(cursor) };
      const result = await db.collection('meditation_records').where(practiceWindowFilter(pageFilter, startDate, endDate))
        .field({ _id: true, _openid: true, date: true, timestamp: true, duration: true, source: true, dateSource: true })
        .orderBy('_id', 'asc').limit(PAGE_SIZE).get();
      for (const record of result.data) {
        const session = practiceSession(record, startDate, endDate, now);
        if (!session) continue;
        const { date, timestamp, duration: minutes } = session;
        const hasTimestamp = timestamp !== null;
        const days = totals.get(record._openid);
        if (days) {
          if (!days.has(date)) days.set(date, { sum: 0, correction: 0 });
          addMinutes(days.get(date), minutes);
          const memberActivity = activity.get(record._openid);
          memberActivity.totalPracticeCount++;
          if (date === businessDate) memberActivity.todayPracticeCount++;
          addMinutes(memberActivity.minutes, minutes);
          if (!memberActivity.lastPracticeDate || date > memberActivity.lastPracticeDate) {
            memberActivity.lastPracticeDate = date;
            memberActivity.lastPracticeAt = hasTimestamp ? timestamp : null;
          } else if (date === memberActivity.lastPracticeDate && hasTimestamp &&
              (memberActivity.lastPracticeAt === null || timestamp > memberActivity.lastPracticeAt)) {
            memberActivity.lastPracticeAt = timestamp;
          }
        }
      }
      if (result.data.length < PAGE_SIZE) break;
      cursor = result.data[result.data.length - 1]._id;
    }
  }
  // 各批成员互不重叠，可限量并行；同一成员仍按 _id 逐页顺序累加。
  const stride = MEMBER_BATCH_SIZE * REPORT_BATCH_CONCURRENCY;
  for (let start = 0; start < ids.length; start += stride) {
    const pending = [];
    for (let offset = start; offset < Math.min(ids.length, start + stride); offset += MEMBER_BATCH_SIZE) {
      pending.push(readBatch(ids.slice(offset, offset + MEMBER_BATCH_SIZE)));
    }
    await Promise.all(pending);
  }
  return { totals, activity, profiles };
}

function memberPracticeProfile(team, id, profiles) {
  const user = profiles.get(id) || {};
  return {
    openid: id, nickname: user.nickName || (id === team.creator ? team.creatorName : '') || '匿名用户',
    avatarUrl: user.avatarUrl || '/images/avatar.png', ...memberRole(team, id)
  };
}

function practiceStatus(minutes, goal) {
  return minutes <= 0 ? 'not_practiced' : goal === null ? 'practiced' :
    meetsGoal(minutes, goal) ? 'qualified' : 'below_goal';
}

async function getTeamPracticeReport({ teamId, month, scope }, openid) {
  // 一次请求只读取一次当前时间，避免恰好跨02:00时今日与历史窗口不一致。
  const context = await teamPracticeContext(teamId, openid, Date.now());
  const { team, ids, settings, businessDate, hasGoal } = context;
  const history = practiceHistoryWindow(context, month);
  const { startDate, endDate, totalDays } = history;
  const todayOnly = scope === 'today';
  const { totals, activity, profiles } = await aggregateTeamPractice(context, {
    startDate: todayOnly ? businessDate : context.startDate, endDate: businessDate
  });

  const summary = { memberCount: ids.length, notPracticedCount: 0, practicedCount: 0, belowGoalCount: 0, qualifiedCount: 0 };
  const members = ids.map(id => {
    const days = totals.get(id);
    const todayMinutes = days.has(businessDate) ? days.get(businessDate).sum : 0;
    const todayStatus = practiceStatus(todayMinutes, settings.dailyGoalMinutes);
    if (todayMinutes > 0) summary.practicedCount++;
    if (todayStatus === 'not_practiced') summary.notPracticedCount++;
    else if (todayStatus === 'below_goal') summary.belowGoalCount++;
    else if (todayStatus === 'qualified') summary.qualifiedCount++;
    const memberActivity = activity.get(id);
    const today = { ...memberPracticeProfile(team, id, profiles),
      todayMinutes, todayStatus, todayPracticeCount: memberActivity.todayPracticeCount };
    if (todayOnly) return today;
    let practiceDays = 0;
    let qualifiedDays = 0;
    const historicalMinutes = { sum: 0, correction: 0 };
    for (const [date, total] of days) {
      if (date < startDate || date > endDate) continue;
      practiceDays++;
      if (hasGoal && meetsGoal(total.sum, settings.dailyGoalMinutes)) qualifiedDays++;
      addMinutes(historicalMinutes, total.sum);
    }
    const belowGoalDays = hasGoal ? practiceDays - qualifiedDays : 0;
    const missedDays = totalDays - practiceDays;
    return {
      ...today, practiceDays, qualifiedDays, belowGoalDays, missedDays,
      unmetDays: hasGoal ? belowGoalDays + missedDays : 0, totalMinutes: historicalMinutes.sum,
      totalPracticeCount: memberActivity.totalPracticeCount,
      cumulativeMinutes: memberActivity.minutes.sum,
      lastPracticeAt: memberActivity.lastPracticeAt, lastPracticeDate: memberActivity.lastPracticeDate
    };
  });
  return { success: true, data: {
    teamId, businessDate, creator: team.creator, deputyLeaders: deputyIds(team),
    nextResetAt: Date.parse(`${businessDate}T02:00:00+08:00`) + DAY_MS,
    settings, ...(todayOnly ? { scope: 'today' } : { history }), summary, members,
    overview: {
      memberCount: ids.length,
      ...(todayOnly ? {} : { totalPracticeCount: members.reduce((count, member) => count + member.totalPracticeCount, 0) }),
      activeMemberCount: summary.practicedCount,
      activityRate: ids.length ? Math.round(summary.practicedCount / ids.length * 100) : 0
    }
  } };
}

async function getTeamHistoryDetails(data, openid) {
  const requestedFilter = data.filter === undefined ? 'unmet' : data.filter;
  if (!['unmet', 'not_practiced', 'below_goal', 'all'].includes(requestedFilter)) {
    throw new Error('历史统计筛选条件无效');
  }
  const limit = data.limit === undefined ? 50 : data.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('每页条数须为1至100之间的整数');
  const context = await teamPracticeContext(data.teamId, openid, Date.now());
  const { team, settings, businessDate, hasGoal } = context;
  const history = practiceHistoryWindow(context, data.month);
  const { startDate, endDate, totalDays } = history;
  if (data.memberOpenid !== undefined) {
    requireId(data.memberOpenid, '成员');
    if (!isMember(team, data.memberOpenid)) throw new Error('该用户已不在团队中');
  }
  const ids = (data.memberOpenid === undefined ? context.ids : [data.memberOpenid]).slice().sort();
  const cursor = data.cursor == null ? null : data.cursor;
  if (cursor !== null && (typeof cursor !== 'object' || Array.isArray(cursor) ||
      !validDate(cursor.date) || cursor.date < startDate || cursor.date > endDate ||
      typeof cursor.memberOpenid !== 'string' || !ids.includes(cursor.memberOpenid))) {
    throw new Error('历史统计分页游标无效，请刷新后重试');
  }
  const filter = !hasGoal && ['unmet', 'below_goal'].includes(requestedFilter) ? 'not_practiced' : requestedFilter;
  const items = [];
  if (totalDays > 0) {
    const { totals, profiles } = await aggregateTeamPractice({ ...context, ids },
      { startDate, endDate: cursor ? cursor.date : endDate });
    // 时长不足只可能发生在已有练习的日期；稀疏日期集合避免多年空白记录的无效遍历。
    const practicedDates = filter === 'below_goal'
      ? [...new Set(ids.flatMap(id => [...totals.get(id).keys()]))]
        .filter(date => date >= startDate && date <= (cursor ? cursor.date : endDate)).sort().reverse()
      : null;
    let dateIndex = 0;
    let date = practicedDates ? practicedDates[0] : cursor ? cursor.date : endDate;
    // 逐日按成员稳定排序，仅构造本页加一条探测记录，不展开全部成员×历史天数。
    while (date && date >= startDate && items.length <= limit) {
      for (const id of ids) {
        if (cursor && date === cursor.date && id <= cursor.memberOpenid) continue;
        const total = totals.get(id).get(date);
        const minutes = total ? total.sum : 0;
        const status = practiceStatus(minutes, settings.dailyGoalMinutes);
        if (filter !== 'all' && (filter === 'unmet'
          ? status !== 'not_practiced' && status !== 'below_goal' : status !== filter)) continue;
        items.push({ date, ...memberPracticeProfile(team, id, profiles), minutes, status });
        if (items.length > limit) break;
      }
      if (items.length > limit || date === startDate) break;
      date = practicedDates ? practicedDates[++dateIndex] : shiftDate(date, -1);
    }
  }
  const hasMore = items.length > limit;
  if (hasMore) items.pop();
  const lastItem = items[items.length - 1];
  return { success: true, data: {
    teamId: data.teamId, businessDate, settings, history, filter, items,
    nextCursor: hasMore ? { date: lastItem.date, memberOpenid: lastItem.openid } : null
  } };
}

async function generateInvite(data, openid) {
  const invitation = await db.runTransaction(async transaction => {
    const team = await activeTeam(transaction, data.teamId);
    if (!canInvite(team, openid)) throw new Error('只有团长或副团长可以邀请新成员');
    // 每位签发人独立缓存，团长及副团长相互分享时不会覆盖缓存或无谓重建凭证。
    // 同一签发人的并发请求仍通过确定 ID 产生文档冲突并重试。
    const cacheId = `_invite_cache_${crypto.createHash('sha256').update(JSON.stringify([data.teamId, openid])).digest('hex')}`;
    const cache = await optionalDocument(transaction, 'invites', cacheId);
    const cachedInvite = cache && cache._type === 'team_invite_cache' && cache.teamId === data.teamId &&
      typeof cache.inviteId === 'string' && cache.inviteId.trim()
      ? await optionalDocument(transaction, 'invites', cache.inviteId) : null;
    const now = Date.now();
    const cachedExpiry = cachedInvite && timestampValue(cachedInvite.expireTime);
    const reusable = cachedInvite && cachedInvite.teamId === data.teamId && cachedInvite.inviterId === openid &&
      ['pending', 'accepted'].includes(cachedInvite.status) && Number.isFinite(cachedExpiry) && cachedExpiry > now;
    const inviteId = reusable ? cache.inviteId : 'invite_' + crypto.randomBytes(16).toString('hex');
    const expireTime = reusable ? cachedExpiry : now + 7 * DAY_MS;
    // 团队改名只更新本次分享信息，复用邀请时不续期，也不额外写数据库。
    const sharePath = '/subpackages/team/pages/joinTeam/joinTeam?' +
      `teamId=${encodeURIComponent(data.teamId)}&teamName=${encodeURIComponent(team.name)}` +
      `&inviterId=${encodeURIComponent(openid)}&inviteId=${encodeURIComponent(inviteId)}`;
    if (!reusable) {
      await transaction.collection('invites').doc(inviteId).set({ data: {
        teamId: data.teamId, teamName: team.name, inviterId: openid,
        inviterName: typeof data.inviterName === 'string' ? data.inviterName : '匿名用户',
        sharePath, status: 'pending', inviteTime: db.serverDate(),
        expireTime: new Date(expireTime),
        createdAt: db.serverDate(), updatedAt: db.serverDate()
      } });
      // 指针不具备 status/expireTime，不能用可预测的缓存 ID 作为邀请入群。
      await transaction.collection('invites').doc(cacheId).set({ data: {
        _type: 'team_invite_cache', teamId: data.teamId, inviteId, updatedAt: db.serverDate()
      } });
    }
    return { inviteId, sharePath, expireTime, title: `邀请您加入${team.name}团队` };
  });
  return { success: true, data: invitation };
}

async function recordInviteAction(data, openid) {
  const team = await activeTeam(db, data.teamId);
  if (!canInvite(team, openid)) throw new Error('只有团长或副团长可以记录邀请');
  requireId(data.inviteId, '邀请');
  const invite = (await db.collection('invites').doc(data.inviteId).get()).data;
  if (!invite || invite.teamId !== data.teamId || invite.inviterId !== openid) throw new Error('邀请信息无效');
  const result = await db.collection('invite_actions').add({ data: {
    teamId: data.teamId, inviterId: openid, inviteId: data.inviteId,
    actionType: 'generate', actionTime: db.serverDate(), createdAt: db.serverDate()
  } });
  return { success: true, data: { actionId: result._id } };
}

async function recordInviteRelation(data, openid) {
  const team = await activeTeam(db, data.teamId);
  if (!isMember(team, openid)) throw new Error('用户不是团队成员');
  const member = (await db.collection('team_members').doc(`${data.teamId}_${openid}`).get()).data;
  if (!member || !member.invitedBy) throw new Error('邀请关系不存在');
  const result = await db.collection('invite_actions').add({ data: {
    teamId: data.teamId, inviterId: member.invitedBy, inviteeId: openid,
    inviteId: member.inviteId, inviteTime: member.joinedAt,
    status: 'accepted', createdAt: db.serverDate()
  } });
  return { success: true, data: { relationId: result._id } };
}

function publicTeam(team) {
  return { _id: team._id, name: team.name, description: team.description || '',
    icon: team.icon || DEFAULT_ICON, memberCount: memberIds(team).length,
    isActive: true, createdAt: team.createdAt, creatorName: team.creatorName || '匿名创建者',
    ...practiceSettings(team) };
}

async function getAllTeams() {
  const rows = await readAll(db.collection('teams').where({ isActive: true })
    .orderBy('createdAt', 'desc').orderBy('_id', 'asc'));
  const teams = rows.map(publicTeam);
  return { success: true, data: { teams, count: teams.length } };
}
