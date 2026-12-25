const auth = require('../../utils/practiceAuth.js');
const preferences = require('../../utils/practicePreferences.js');
const { openBindingForm } = require('../../utils/studentBindingEntry.js');

const REMINDER_KEY = 'student_binding_reminder_hidden';
const STATUS_TTL = 5 * 60 * 1000;

function currentAccount() {
  return wx.getStorageSync('userOpenId') || '';
}

function recentlyUnbound(account) {
  const status = wx.getStorageSync(`bijingStatus_${account}`);
  const age = status && Date.now() - status.updatedAt;
  return status && status.account === account && age >= 0 && age < STATUS_TTL &&
    auth.hasCachedUnboundBinding(account);
}

Component({
  properties: {
    host: { type: String, value: '' },
    verify: { type: Boolean, value: false },
    deferred: { type: Boolean, value: false }
  },
  data: { visible: false, optOut: false },

  lifetimes: {
    ready() {
      // 首次显示时组件可能在页面 onShow 之后才挂载。
      if (!this._hidden) this.beginVisit();
    },
    detached() { this.endVisit(); }
  },
  pageLifetimes: {
    show() { this.beginVisit(); },
    hide() { this.endVisit(); }
  },
  observers: {
    verify(value) {
      if (value) this.checkBinding();
    }
  },
  methods: {
    beginVisit() {
      if (this._visit) return;
      this._hidden = false;
      this._visit = {};
      return this.checkBinding();
    },
    endVisit() {
      this._hidden = true;
      this._visit = null;
      if (this.data.visible) this.setData({ visible: false, optOut: false });
    },
    retryBinding() {
      if (this._visit && this._visit.retry) return this.checkBinding(true);
    },
    async checkBinding(retry = false) {
      const visit = this._visit;
      if (!visit || (visit.checked && !retry) || (!this.properties.verify && auth.getOwner())) return;
      visit.checked = true;
      visit.retry = false;
      try {
        visit.account = currentAccount();
        visit.guest = !visit.account || /^(local_|guest)/.test(visit.account);
        visit.key = visit.guest ? REMINDER_KEY + ':guest' : preferences.currentAccountKey(REMINDER_KEY);
        const current = () => this._visit === visit && currentAccount() === visit.account;
        if (visit.guest) {
          if (typeof auth.restoreSessionFromCloud === 'function') {
            let restored;
            try {
              restored = await auth.restoreSessionFromCloud({
                force: retry,
                commit: this.properties.host !== 'profile'
              });
            } catch (_) {
              if (!current()) {
                const latest = currentAccount();
                if (visit.account === '' && /^(local_|guest)/.test(latest)) visit.account = latest;
                else return;
              }
              visit.retry = true;
              return;
            }
            if (this._visit !== visit) return;
            if (restored && restored.status === 'restored' && restored.account &&
                currentAccount() === restored.account) {
              visit.account = restored.account;
              visit.guest = false;
              visit.key = preferences.currentAccountKey(REMINDER_KEY);
              this.triggerEvent('bindingchange', { retry, accountRestored: true });
              if (auth.getOwner()) return;
            } else if (restored && restored.status === 'deferred') {
              if (!current() || restored.bound) return;
            } else if (!current()) {
              const latest = currentAccount();
              if (visit.account === '' && /^(local_|guest)/.test(latest)) visit.account = latest;
              else return;
            }
          }
        } else {
          if (this.properties.host === 'me') {
            // 「我」已在展示组件前完成本次绑定状态查询。
            if (!auth.hasCachedUnboundBinding(visit.account)) return;
          } else if (this.properties.verify || !recentlyUnbound(visit.account)) {
            try {
              await auth.restoreDataBinding(visit.account, current);
            } catch (_) {
              if (!current()) return;
              if (!auth.hasCachedUnboundBinding(visit.account)) {
                visit.retry = true;
                return;
              }
            }
            if (!current()) return;
            this.triggerEvent('bindingchange', { retry });
          }
          if (auth.getOwner()) return;
        }
        if (current() && wx.getStorageSync(visit.key) !== true) this.setData({ visible: true });
      } catch (_) {
        // 账号或本机存储不可读时，无法判断该账号的绑定状态和提醒偏好。
      }
    },
    selectOptOut(event) {
      this.setData({ optOut: event.detail.value.includes('hide') });
    },
    dismiss(event) {
      const visit = this._visit;
      if (!visit || !this.data.visible) return;
      const optOut = this.data.optOut;
      this.setData({ visible: false, optOut: false });
      try {
        if (currentAccount() !== visit.account || auth.getOwner()) return;
        if (optOut) wx.setStorageSync(visit.key, true);
      } catch (_) {
        wx.showToast({ title: '提醒设置保存失败，请重试', icon: 'none' });
        return;
      }
      if (event.currentTarget.dataset.action !== 'bind') return;
      if (visit.guest) {
        if (this.properties.host === 'profile') return this.triggerEvent('requestlogin');
        return wx.navigateTo({ url: '/pages/profile/profile?from=studentBinding' });
      }
      if (this.properties.host === 'me') return this.triggerEvent('requestbind');
      openBindingForm();
    },
    noop() {}
  }
});
