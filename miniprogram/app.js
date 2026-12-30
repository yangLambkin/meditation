// app.js
const checkinManager = require('./utils/checkin.js');

App({
  onLaunch: function ({ path = '', query, scene } = {}) {
    // 只在普通冷启动时应用偏好。保留带参数的入口和好友、群聊、朋友圈分享的目标页。
    this._launchTabPending = (!path || path.replace(/^\//, '') === 'pages/index/index') &&
      !Object.keys(query || {}).length && ![1007, 1008, 1044, 1154].includes(scene);
    this._timerForeground = true;
    if (!wx.cloud) {
      console.error("请使用 2.2.3 或以上的基础库以使用云能力");
      return;
    }
    
    // 初始化云开发
    wx.cloud.init({
      // 明确指定环境ID
      env: 'cloud1-2g2rbxbu2c126d4a',
      traceUser: true
    });
    
    console.log('云开发初始化完成');
    this.setupRecordRefresh();
    this.resumePracticeRecords();
    
    // 设置缓存状态标记
    this.setupCacheStatus();
    
    // 设置音频选项，解决iOS静音模式下无声音问题
    this.setAudioOptions();
  },

  takeLaunchTab() {
    if (!this._launchTabPending) return 'sitting';
    this._launchTabPending = false;
    try {
      return require('./utils/practicePreferences.js').getLaunchSettings().launchTab;
    } catch (_) {
      return 'sitting';
    }
  },

  onShow() {
    this._timerForeground = true;
    if (this._countdownSession) this._countdownSession.appShow();
    try { this.refreshTabBars(); }
    catch (error) { console.warn('底部导航刷新失败:', error && error.message); }
    // 页面负责铃声；应用生命周期只处理计时状态与记录同步。
    if (!wx.cloud) return;
    this.resumePracticeRecords();
    this.startSyncAlertRefresh();
    // 接续已入账历史记录的必经任务，独立运行，不阻塞云端记录的读取/上传。
    if (typeof checkinManager.resumeHistoricalBijingSync === 'function') {
      Promise.resolve().then(() => checkinManager.resumeHistoricalBijingSync()).catch(error => {
        console.warn('历史记录必经同步待重试:', error && error.message);
      });
    }
    // 打开/返回小程序补传当前账号所有日期的待上传记录，同时读取云端。
    const refresh = this.refreshRecordBackups();
    const upload = this.resumeRecordBackups();
    return Promise.all([refresh, upload]);
  },

  onHide() {
    this._timerForeground = false;
    if (this._countdownSession) this._countdownSession.appHide();
    this._syncAlertVisible = false;
    this.clearSyncAlert();
  },

  getCountdownSession() {
    if (!this._countdownSession) {
      const { createCountdownSessionController } = require('./modules/timer-v307/countdownSession');
      this._countdownSession = createCountdownSessionController({
        api: wx,
        recordCheckin: (...args) => checkinManager.recordCheckin(...args)
      });
      if (this._timerForeground === false) this._countdownSession.appHide();
    }
    return this._countdownSession;
  },

  syncAlertIdentity() {
    try { return typeof wx.getStorageSync === 'function' ? wx.getStorageSync('userOpenId') || '' : ''; }
    catch (error) { return ''; }
  },
  setSyncAlertDot(visible) {
    this.forEachTabBar(bar => {
      if (typeof bar.setMeAlert === 'function') bar.setMeAlert(visible);
    });
    const action = visible ? wx.showTabBarRedDot : wx.hideTabBarRedDot;
    if (typeof action === 'function') action.call(wx, { index: 4, fail() {} });
  },
  registerTabBar(bar) {
    if (!this._tabBars) this._tabBars = new Set();
    this._tabBars.add(bar);
  },
  unregisterTabBar(bar) {
    if (this._tabBars) this._tabBars.delete(bar);
  },
  forEachTabBar(callback) {
    // Cached tab pages can be absent from the navigation stack. Update their
    // own bars now so the next switch cannot reveal an older four/five layout.
    const bars = new Set(this._tabBars || []);
    const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
    pages.forEach(page => {
      const bar = typeof page.getTabBar === 'function' ? page.getTabBar() : null;
      if (bar) bars.add(bar);
    });
    bars.forEach(bar => callback(bar));
  },
  refreshTabBars() {
    this.forEachTabBar(bar => {
      if (typeof bar.refresh === 'function') bar.refresh();
    });
  },
  syncTabBar(page) {
    const bar = page && typeof page.getTabBar === 'function' ? page.getTabBar() : null;
    if (bar && typeof bar.refresh === 'function') bar.refresh(page);
  },
  getSyncAlertState({ includeBackfill = false } = {}) {
    const state = this._syncAlertState || {};
    const current = this._syncAlertVisible && this._syncAlertAccount === this.syncAlertIdentity();
    const result = { admin: !!(current && state.admin), user: !!(current && state.user) };
    // 保留旧调用方的默认返回值；订阅和红点合并使用完整的四个提醒来源。
    if (includeBackfill) {
      result.backfillUser = !!(current && state.backfillUser);
      result.backfillAdmin = !!(current && state.backfillAdmin);
    }
    return result;
  },
  watchSyncAlerts(listener) {
    if (!this._syncAlertListeners) this._syncAlertListeners = new Set();
    this._syncAlertListeners.add(listener);
    listener(this.getSyncAlertState({ includeBackfill: true }));
    return () => this._syncAlertListeners.delete(listener);
  },
  applySyncAlertDot() {
    const state = this.getSyncAlertState({ includeBackfill: true });
    this.setSyncAlertDot(state.admin || state.user || state.backfillUser || state.backfillAdmin);
    if (this._syncAlertListeners) this._syncAlertListeners.forEach(listener => {
      try { listener({ ...state }); }
      catch (error) { console.warn('更新提醒入口失败:', error); }
    });
  },
  clearAdminSyncAlert() {
    this._adminAlertGeneration = (this._adminAlertGeneration || 0) + 1;
    if (this._syncAlertState) {
      this._syncAlertState.admin = false;
      this._syncAlertState.backfillAdmin = false;
    }
    this.applySyncAlertDot();
  },
  clearSyncAlert({ preserveState = false } = {}) {
    const state = preserveState && this._syncAlertAccount === this.syncAlertIdentity() ? this._syncAlertState : null;
    this._syncAlertGeneration = (this._syncAlertGeneration || 0) + 1;
    this._syncAlertRequest = null;
    if (this._syncAlertCancel) this._syncAlertCancel();
    this._syncAlertCancel = null;
    this._syncAlertState = state || { admin: false, user: false, backfillUser: false, backfillAdmin: false };
    this.applySyncAlertDot();
  },
  startSyncAlertRefresh() {
    if (!wx.cloud || typeof wx.cloud.callFunction !== 'function' || typeof wx.showTabBarRedDot !== 'function') return;
    // 同一次前台期间只自动读取一轮，重复生命周期通知复用当前结果。
    if (this._syncAlertVisible) return this._syncAlertRequest || Promise.resolve();
    this._syncAlertVisible = true;
    this.clearSyncAlert();
    return this.refreshSyncAlert();
  },
  // 管理员待办、反馈结果、补录审批与补录结果独立核对，共用“我”的红点。
  // 仅打开/返回小程序时自动刷新；页面切换使用缓存，不轮询或自动重试。
  // 账号/权限变化、处理/删除/已读成功后可主动刷新，核对剩余提醒。
  refreshSyncAlert({ force = false } = {}) {
    if (!this._syncAlertVisible || !wx.cloud || typeof wx.cloud.callFunction !== 'function') return Promise.resolve();
    const identity = this.syncAlertIdentity();
    if (force || identity !== this._syncAlertAccount) this.clearSyncAlert({ preserveState: identity === this._syncAlertAccount });
    if (this._syncAlertRequest) return this._syncAlertRequest;
    this._syncAlertAccount = identity;
    const generation = this._syncAlertGeneration;
    const adminGeneration = this._adminAlertGeneration;
    const cancellations = [];
    const current = () => this._syncAlertVisible && generation === this._syncAlertGeneration && identity === this.syncAlertIdentity();
    const read = (source, name, type, hasAlert) => {
      let deadline;
      const adminSource = source === 'admin' || source === 'backfillAdmin';
      const valid = () => current() && (!adminSource || adminGeneration === this._adminAlertGeneration);
      return new Promise((resolve, reject) => {
        const cancel = () => { clearTimeout(deadline); reject(new Error('提醒已暂停')); };
        cancellations.push(cancel);
        deadline = setTimeout(() => reject(new Error('提醒请求超时')), 10000);
        wx.cloud.callFunction({ name, data: { type }, success: resolve, fail: reject });
      }).then(response => {
        if (!valid()) return;
        const result = response && response.result;
        if (source === 'backfillAdmin' && result && result.code === 'FORBIDDEN') {
          this._syncAlertState.backfillAdmin = false;
          this.applySyncAlertDot();
          return;
        }
        if (!result || result.success !== true || !result.data) throw new Error('提醒读取失败');
        this._syncAlertState[source] = hasAlert(result.data);
        this.applySyncAlertDot();
      }).catch(() => {
        if (!valid()) return;
        // 读取失败不能确认已无未读；保留同一账号上次已确认的提醒。
        this.applySyncAlertDot();
      }).finally(() => clearTimeout(deadline));
    };
    this._syncAlertCancel = () => cancellations.forEach(cancel => cancel());
    const request = Promise.all([
      read('admin', 'adminManager', 'getSyncAlert', data => {
        if (typeof data.isAdmin !== 'boolean') throw new Error('管理员提醒数据无效');
        return data.isAdmin && (data.hasErrors === true || data.hasFeedback === true);
      }),
      read('user', 'meditationManager', 'getFeedbackAlert', data => {
        if (typeof data.hasUnreadFeedback !== 'boolean') throw new Error('反馈提醒数据无效');
        return data.hasUnreadFeedback;
      }),
      read('backfillUser', 'meditationManager', 'getBackfillAlert', data => {
        if (typeof data.hasUnreadBackfill !== 'boolean') throw new Error('补录结果提醒数据无效');
        return data.hasUnreadBackfill;
      }),
      read('backfillAdmin', 'adminManager', 'adminGetBackfillAlert', data => {
        if (data.isAdmin === false) return false;
        if (typeof data.hasPendingBackfill !== 'boolean') throw new Error('补录审批提醒数据无效');
        return data.hasPendingBackfill;
      })
    ]).finally(() => {
      if (generation !== this._syncAlertGeneration) return;
      this._syncAlertRequest = null;
      this._syncAlertCancel = null;
      if (!this._syncAlertVisible) return;
      if (identity !== this.syncAlertIdentity()) {
        this.applySyncAlertDot();
      }
    });
    this._syncAlertRequest = request;
    return request;
  },

  setupRecordRefresh() {
    if (this._networkStatusHandler) return;
    this._networkStatusHandler = ({ isConnected }) => {
      if (isConnected) {
        this.refreshRecordBackups();
        this.resumeRecordBackups();
        this.resumePracticeRecords();
      }
    };
    wx.onNetworkStatusChange(this._networkStatusHandler);
  },

  resumeRecordBackups() {
    return Promise.resolve().then(() => checkinManager.retryAutomaticBackups()).catch(error => {
      console.warn('本机记录自动上传失败，保留本机记录:', error);
    });
  },

  resumePracticeRecords() {
    // 新 OpenAPI 分支独立续传，不阻塞静坐原记录、统计及旧必经同步。
    return Promise.all([
      Promise.resolve().then(() => require('./utils/practiceMirror.js').resume()).catch(error => {
        console.warn('功课记录待上传，已保留本机任务:', error && error.message);
      }),
      Promise.resolve().then(() => require('./utils/instantSceneApi.js').flushOutbox()).catch(error => {
        console.warn('即刻觉察场景待上传，已保留本机任务:', error && error.message);
      })
    ]);
  },

  refreshRecordBackups() {
    // 云端读取和本机补传独立运行，不弹全局加载框。
    return Promise.resolve().then(() => checkinManager.syncWithCloud({ uploadPending: false })).catch(error => {
      console.warn('读取云端静坐记录失败，保留本机记录:', error);
    });
  },
  
  // 设置缓存状态标记
  setupCacheStatus: function() {
    try {
      console.log('🔍 设置缓存状态标记...');
      
      // 检查是否首次启动或缓存已清除
      const cacheStatus = wx.getStorageSync('cacheStatus');
      if (!cacheStatus) {
        console.log('✅ 设置初始缓存状态标记');
        wx.setStorageSync('cacheStatus', 'initialized');
        wx.setStorageSync('needsRecovery', true);
      } else {
        console.log('✅ 缓存状态标记已存在:', cacheStatus);
      }
      
      // 检查应用版本，版本变更时可能需要数据恢复
      const CURRENT_VERSION = '1.0.0';
      const storedVersion = wx.getStorageSync('appVersion');
      
      if (storedVersion !== CURRENT_VERSION) {
        console.log('🔄 检测到版本变更，设置恢复标记');
        wx.setStorageSync('appVersion', CURRENT_VERSION);
        wx.setStorageSync('needsRecovery', true);
      }
      
    } catch (error) {
      console.warn('⚠️ 设置缓存状态标记失败:', error);
    }
  },
  
  // 设置音频选项
  setAudioOptions: function() {
    try {
      wx.setInnerAudioOption({
        obeyMuteSwitch: false,  // 不遵循静音开关，iOS静音模式下也能播放声音
        success: () => {
          console.log('✅ 音频选项已设置：忽略静音开关');
        },
        fail: (err) => {
          console.warn('⚠️ 音频选项设置失败:', err);
        }
      });
    } catch (error) {
      console.warn('⚠️ 设置音频选项时出错:', error);
    }
  }
});
