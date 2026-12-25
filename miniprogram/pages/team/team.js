const { callTeam, isDataTeam } = require('../../utils/teamGateway.js');
const { getBusinessDate } = require('../../utils/dateUtil.js');
const teamManager = require('../../utils/teamManager.js');
const { PRACTICES } = require('../../utils/practicePreferences.js');

const CARD_BATCH_SIZE = 20;
const teamIdOf = team => team.cloudId || team._id;
function viewerKey() {
  const openid = wx.getStorageSync('userOpenId') || '';
  return JSON.stringify([openid, teamManager.dataOwnerFingerprint(openid)]);
}

function getPracticeLabels(team) {
  const types = Array.isArray(team.practices) && team.practices.length
    ? team.practices.map(practice => practice && practice.practiceType) : [team.practiceType];
  const labels = [...new Set(types)].map(type => PRACTICES.find(practice => practice.type === type))
    .filter(Boolean).map(practice => practice.name);
  return labels.length ? labels : [PRACTICES[0].name];
}

function syncTabBar(page) {
  const app = typeof getApp === 'function' ? getApp() : null;
  if (app && typeof app.syncTabBar === 'function') app.syncTabBar(page);
  if (app && typeof app.applySyncAlertDot === 'function') app.applySyncAlertDot();
}

Page({
  data: {
    totalCreatedTeams: 0, mergedJoinedTeams: [], allTeams: [],
    isLoading: false, currentTab: 'created', userNickname: '匿名用户',
    hasUserInfo: false, totalJoinedTeams: 0, showCreateTeam: false, refreshWarning: ''
  },

  onHeroTap() {
    if (this.data.showCreateTeam) return;
    this._heroTapCount = (this._heroTapCount || 0) + 1;
    if (this._heroTapCount === 7) this.setData({ showCreateTeam: true });
  },

  createNewTeam() {
    const openid = wx.getStorageSync('userOpenId');
    if (!openid || /^(local_|test_)/.test(openid)) {
      wx.showModal({ title: '提示', content: '请先登录后再创建团队', showCancel: false, confirmText: '确定' });
      return;
    }
    wx.navigateTo({ url: '/subpackages/team/pages/createTeam/createTeam' });
  },

  switchTab(e) {
    const tab = e.currentTarget.dataset.tab;
    if ((tab !== 'created' && tab !== 'joined') || tab === this.data.currentTab) return;
    this.setData({ currentTab: tab });
    const refresh = this._refresh;
    if (!refresh || refresh.viewer !== viewerKey()) return this.loadTeamData();
    if (tab === 'joined') return this.loadPublicTeams(refresh);
    this.setData(this.listStatus(refresh));
  },

  viewTeamDetail(e) {
    const { teamId } = e.currentTarget.dataset;
    if (this.data.currentTab !== 'created' || !this.data.mergedJoinedTeams.some(team => team._id === teamId)) return;
    wx.navigateTo({
      url: `/subpackages/team/pages/teamDetails/teamDetails?teamId=${encodeURIComponent(teamId)}`
    });
  },

  getPracticeDate(value) {
    const date = value ? new Date(value) : new Date();
    if (!Number.isFinite(date.getTime())) return '';
    return getBusinessDate(date);
  },

  onUnload() {
    this._refresh = null;
  },

  onReady() {
    syncTabBar(this);
  },

  onShow() {
    syncTabBar(this);
    this.getUserInfo();
    return this.loadTeamData();
  },

  onBindingChange(event) {
    if (event && event.detail && event.detail.accountRestored) {
      this.getUserInfo();
      return this.loadTeamData();
    }
  },

  getUserInfo() {
    const openid = wx.getStorageSync('userOpenId');
    const userInfo = wx.getStorageSync('userInfo');
    this.setData({
      userNickname: openid ? wx.getStorageSync('userNickname') || (userInfo && userInfo.nickName) || '匿名用户' : '匿名用户',
      hasUserInfo: !!openid
    });
  },

  async getAllTeamsFromCloud() {
    const response = await callTeam('getAllTeams');
    const result = response && response.result;
    if (!result || !result.success || !result.data || !Array.isArray(result.data.teams)) {
      throw new Error((result && result.error) || '获取公开团队失败');
    }
    return { success: true, data: result.data.teams, failedSources: result.failedSources || [], warning: result.warning || '' };
  },

  getCachedAllTeams() {
    const teams = wx.getStorageSync('allTeams_cache');
    return Array.isArray(teams) ? teams : [];
  },

  // 卡片只传展示字段，成员档案和原始记录留在逻辑层。
  teamCard(team) {
    const id = teamIdOf(team);
    const labels = getPracticeLabels(team);
    return {
      _id: id, name: team.name, description: team.description || '', source: team.source || '',
      creatorName: team.creatorName || '匿名用户', memberCount: team.memberCount || 0,
      practiceType: PRACTICES.some(practice => practice.type === team.practiceType) ? team.practiceType : 'sitting',
      practiceLabels: labels, practiceTypeName: labels.join(' · '),
      icon: !team.icon || /^(wxfile:\/\/|https?:\/\/tmp\/)/.test(team.icon) ? '/images/icons/team.png' : team.icon,
      practiceStartDate: team.practiceStartDate === null ? null : team.practiceStartDate || this.getPracticeDate(team.createdAt),
      dailyGoalMinutes: team.dailyGoalMinutes === null ? null :
        Number.isInteger(team.dailyGoalMinutes) && team.dailyGoalMinutes > 0 ? team.dailyGoalMinutes : 20,
      isSelfCreated: this._ownIds.has(id), isSelfManaged: this._managedIds.has(id)
    };
  },

  renderTeams(allTeams) {
    const openid = wx.getStorageSync('userOpenId') || '';
    // 已加入列表包含本人创建的团队。公开卡片的身份也只从当前账号的个人列表判断。
    const memberTeams = teamManager.getJoinedTeams();
    const ordered = new Map(memberTeams.filter(team => team.creator === openid).map(team => [teamIdOf(team), team]));
    this._ownIds = new Set(ordered.keys());
    this._managedIds = new Set(memberTeams.filter(team => openid && team.creator !== openid &&
      Array.isArray(team.deputyLeaders) && team.deputyLeaders.includes(openid)).map(teamIdOf));
    for (const team of memberTeams) {
      const id = teamIdOf(team);
      if (!ordered.has(id)) ordered.set(id, team);
    }
    this._personalTeams = Array.from(ordered.values());
    this.renderCards('mergedJoinedTeams', this._personalTeams, {
      totalCreatedTeams: this._ownIds.size, totalJoinedTeams: ordered.size
    });
    if (allTeams) this.renderCards('allTeams', allTeams);
    else if (this._refresh) this._refresh.publicRendered = false;
  },

  renderCards(field, teams, patch = {}) {
    // 云端返回时保留已展开的页数，每次只向视图层传一批卡片。
    const shown = Math.min(this.data[field].length, teams.length);
    this.setData({ ...patch, [field]: teams.slice(0, CARD_BATCH_SIZE).map(team => this.teamCard(team)) });
    for (let start = CARD_BATCH_SIZE; start < shown; start += CARD_BATCH_SIZE) {
      this.appendCards(field, teams, start);
    }
  },

  appendCards(field, teams, start) {
    if (start >= teams.length) return;
    const patch = {};
    teams.slice(start, start + CARD_BATCH_SIZE).forEach((team, index) => {
      patch[`${field}[${start + index}]`] = this.teamCard(team);
    });
    this.setData(patch);
  },

  onReachBottom() {
    const refresh = this._refresh;
    if (!refresh || refresh.viewer !== viewerKey()) return;
    const discover = this.data.currentTab === 'joined';
    const field = discover ? 'allTeams' : 'mergedJoinedTeams';
    const teams = discover ? refresh.publicTeams : this._personalTeams;
    if (teams) this.appendCards(field, teams, this.data[field].length);
  },

  listStatus(refresh) {
    const discover = this.data.currentTab === 'joined';
    return {
      isLoading: !!(discover ? refresh.publicRequest : refresh.personalRequest),
      refreshWarning: refresh.personalWarning || (discover && refresh.publicWarning) || ''
    };
  },

  loadTeamData(forceCloud = true) {
    const viewer = viewerKey();
    const discover = this.data.currentTab === 'joined';
    let refresh = this._refresh;
    if (!refresh || refresh.viewer !== viewer || (!refresh.personalRequest && !(discover && refresh.publicRequest))) {
      // 每轮刷新先显示当前账号缓存。只有进入「发现团队」才读取公开缓存并请求公开列表。
      refresh = this._refresh = { viewer };
      this.setData({ isLoading: true, refreshWarning: '', mergedJoinedTeams: [], allTeams: [] });
      this.renderTeams();
      refresh.personalRequest = this.refreshPersonalTeams(refresh, forceCloud);
    }
    if (discover) return Promise.all([refresh.personalRequest, this.loadPublicTeams(refresh)]);
    return refresh.personalRequest;
  },

  isCurrentRefresh(refresh) {
    if (refresh !== this._refresh) return false;
    if (refresh.viewer === viewerKey()) return true;
    // 同一微信账号换绑后旧请求不能恢复原学号的团队或角色。
    this.getUserInfo();
    this.loadTeamData();
    return false;
  },

  async refreshPersonalTeams(refresh, forceCloud) {
    const result = await (forceCloud ? teamManager.loadTeamsFromCloud() : { success: true });
    if (!this.isCurrentRefresh(refresh)) return;
    refresh.personalRequest = null;
    refresh.personalWarning = result.warning;
    if (forceCloud) this.renderTeams(this.data.currentTab === 'joined' && refresh.publicTeams);
    this.finishRefresh(refresh, result.success);
  },

  loadPublicTeams(refresh) {
    if (!refresh.publicTeams) refresh.publicTeams = this.getCachedAllTeams();
    if (!refresh.publicRequest && !refresh.publicLoaded) {
      refresh.publicRequest = this.refreshPublicTeams(refresh);
    }
    if (!refresh.publicRendered) {
      this.renderCards('allTeams', refresh.publicTeams);
      refresh.publicRendered = true;
    }
    this.setData(this.listStatus(refresh));
    return refresh.publicRequest;
  },

  async refreshPublicTeams(refresh) {
    const result = await this.getAllTeamsFromCloud().catch(() => ({ success: false }));
    if (!this.isCurrentRefresh(refresh)) return;
    refresh.publicRequest = null;
    refresh.publicWarning = result.warning;
    if (result.success) {
      const teams = new Map(result.data.map(team => [teamIdOf(team), team]));
      if (result.failedSources.length) {
        for (const team of refresh.publicTeams) {
          const id = teamIdOf(team);
          if (!teams.has(id) && result.failedSources.includes(isDataTeam(id) ? 'bijing' : 'wechat')) teams.set(id, team);
        }
      }
      refresh.publicTeams = Array.from(teams.values());
      refresh.publicLoaded = true;
      refresh.publicRendered = this.data.currentTab === 'joined';
      if (refresh.publicRendered) this.renderCards('allTeams', refresh.publicTeams);
      try { wx.setStorageSync('allTeams_cache', refresh.publicTeams); } catch (error) { console.warn('缓存公开团队失败', error); }
    }
    this.finishRefresh(refresh, result.success);
  },

  finishRefresh(refresh, success) {
    this.setData(this.listStatus(refresh));
    if (!success && !refresh.errorShown) {
      refresh.errorShown = true;
      wx.showToast({ title: '团队刷新失败，请稍后重试', icon: 'none' });
    }
  },

  deleteTeam(e) {
    const { teamId, teamName } = e.currentTarget.dataset;
    wx.showModal({
      title: '确认删除', content: `确定要删除团队"${teamName}"吗？删除后不可恢复。`,
      confirmText: '确认删除', confirmColor: '#ff4d4f', cancelText: '取消',
      success: async result => {
        if (!result.confirm || this._deletingTeam) return;
        this._deletingTeam = true;
        wx.showLoading({ title: '删除中...', mask: true });
        try {
          const deleted = await teamManager.deleteTeam(teamId);
          if (!deleted.success) throw new Error(deleted.error || '删除失败');
          // 已完成的删除优先于还在飞行中的列表快照。
          await this.refreshTeamData();
          wx.hideLoading();
          wx.showToast({ title: '团队删除成功', icon: 'success' });
        } catch (error) {
          wx.hideLoading();
          wx.showToast({ title: error.message || '删除失败', icon: 'none' });
        } finally {
          this._deletingTeam = false;
        }
      }
    });
  },

  refreshTeamData() {
    // 来自创建/加入/解散页面的变更通知必须触发新快照。
    this._refresh = null;
    return this.loadTeamData();
  },

  async onPullDownRefresh() {
    try { await this.loadTeamData(); } finally { wx.stopPullDownRefresh(); }
  }
});
