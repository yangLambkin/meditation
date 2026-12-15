const api = require('../../utils/customPracticeApi.js');

const actionNames = {
  createPractice: '创建功课', updatePractice: '更新功课', createEntry: '新增记录',
  updateEntry: '更正记录', deleteEntry: '删除记录'
};

function bindingRejected(error) {
  return ['BINDING_INVALID', 'AUTH_REQUIRED', 'ACCOUNT_CHANGED', 'IDENTITY_MISMATCH'].includes(error.code);
}

// Both pages discard another binding’s data and ignore reads from an earlier view.
function customPage(page) {
  const initialData = { bound: false, loading: false, busy: false, readError: '', writeError: '',
    pendingAction: '', pendingReadFailed: false, editing: false, managing: false, recordContext: null, ...page.data };
  return {
    ...page,
    data: { ...initialData },
    initialView: page.initialView || (() => ({})),

    onShow() {
      this._visible = true;
      this.syncAccount();
      return this.reload();
    },
    onHide() {
      this._visible = false;
      this._read = null;
      this._view = null;
    },
    onUnload() {
      this.onHide();
      this._write = null;
    },
    async onPullDownRefresh() {
      try { await this.reload(); } finally { wx.stopPullDownRefresh(); }
    },

    syncAccount() {
      const owner = api.getOwner();
      if (!this._initialized || (owner || this._owner) && !api.sameOwner(this._owner, owner)) {
        this._initialized = true;
        this._owner = owner;
        this._read = null;
        this._write = null;
        this._view = {};
        this.setData({ ...initialData, ...this.initialView(owner), bound: !!owner });
      }
      if (!this._view) this._view = {};
    },
    refreshPending() {
      if (!this._owner) return;
      try {
        const pending = api.pending(this._owner);
        this.setData({ pendingAction: pending ? actionNames[pending.action] || '保存功课' : '', pendingReadFailed: false });
      } catch (error) {
        this.setData({ pendingReadFailed: true, writeError: error.message || '待确认操作读取失败' });
      }
    },
    currentOwner() {
      if (!this._visible) return null;
      const owner = api.getOwner();
      if (api.sameOwner(this._owner, owner)) return this._owner;
      if (owner || this._owner) {
        this.syncAccount();
        this.reload();
      }
      return null;
    },
    canWrite() {
      return !!this.currentOwner() && this.data.bound && !this.data.busy && !this.data.pendingAction && !this.data.pendingReadFailed;
    },
    toggleManagement() {
      if (this.currentOwner() && this.data.bound && !this.data.busy) {
        this.setData({ managing: !this.data.managing });
      }
    },
    openRecordForm(practice, entry = null, date = '') {
      if (!this.canWrite() || this.data.editing || this.data.detail || this.data.recordContext || !practice ||
          (practice.archivedAt && !entry)) return;
      const { id, name, mode, unit } = practice;
      this.setData({ recordContext: { owner: this._owner, practice: { id, name, mode, unit }, entry, date }, writeError: '' });
    },
    closeRecordForm() {
      this.setData({ recordContext: null });
      if (this.currentOwner()) this.refreshPending();
    },
    onRecordSaved(event) {
      const context = this.data.recordContext;
      if (!context) return;
      this.setData({ recordContext: null });
      if (!api.sameOwner(context.owner, api.getOwner())) {
        this.currentOwner();
        return;
      }
      this.afterWrite(event.detail);
      if (!this._visible) return;
      wx.showToast({ title: '已保存', icon: 'success' });
      return this.reload();
    },
    onRecordInvalidBinding(event) {
      if (!this.data.recordContext) return;
      this.clearRejectedBinding(event.detail);
      this.currentOwner();
    },
    clearRejectedBinding(error) {
      this._read = null;
      this._write = null;
      this._view = {};
      this.setData({ ...initialData, ...this.initialView(), readError: error.message || '请重新确认学号绑定' });
    },
    async reload() {
      const owner = this.currentOwner();
      if (!owner) return;
      this.refreshPending();
      const request = this._read = {};
      this.setData({ loading: true, readError: '' });
      try {
        const values = await this.readView(owner);
        if (this.currentOwner() === owner && this._read === request) {
          this.setData({ ...values, bound: true });
          if (this.afterRead) this.afterRead(owner);
        }
      } catch (error) {
        if (this.currentOwner() === owner && this._read === request) {
          if (bindingRejected(error)) this.clearRejectedBinding(error);
          else this.setData({ readError: error.message || '暂时无法读取，请重试' });
        }
      } finally {
        if (this._read === request) this.setData({ loading: false });
      }
    },

    async write(operation) {
      const owner = this.currentOwner();
      if (!owner || !this.data.bound || this.data.busy || this.data.pendingReadFailed) return;
      if (operation && this.data.pendingAction || !operation && !this.data.pendingAction) return;
      const request = this._write = {};
      this.setData({ busy: true, writeError: '' });
      try {
        const submitted = operation || api.pending(owner);
        const saved = operation ? await api.save(owner, operation) : await api.retry(owner);
        if (this._write !== request || !api.sameOwner(owner, api.getOwner())) return;
        this.setData({ editing: false });
        if (this._visible) {
          this.afterWrite(submitted, saved);
          wx.showToast({ title: submitted && submitted.action === 'deleteEntry' ? '已删除' : '已保存', icon: 'success' });
          await this.reload();
        }
      } catch (error) {
        if (this._write === request && api.sameOwner(owner, api.getOwner())) {
          if (bindingRejected(error)) this.clearRejectedBinding(error);
          else this.setData({ writeError: error.message || '操作未完成，请重试' });
        }
      } finally {
        if (this._write === request) {
          this._write = null;
          if (this._visible) this.currentOwner();
          if (api.sameOwner(owner, this._owner)) {
            this.refreshPending();
            this.setData({ busy: false });
          }
        }
      }
    },
    retryPending() { return this.write(null); },
    closeEditor() {
      if (!this.data.busy && this.currentOwner()) this.setData({ editing: false, writeError: '' });
    },
    goBind() { wx.switchTab({ url: '/pages/me/me' }); }
  };
}

module.exports = { customPage };
