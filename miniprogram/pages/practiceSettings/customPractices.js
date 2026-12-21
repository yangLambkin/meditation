const api = require('../../utils/customPracticeApi.js');

const actionNames = {
  createPractice: '创建功课', updatePractice: '更新功课', createEntry: '新增记录',
  updateEntry: '更正记录', deleteEntry: '删除记录'
};

// 学号绑定变化只清空自定义功课，系统功课和记录入口按微信账号单独管理。
const initialData = {
  bound: false, loading: false, busy: false, readError: '', writeError: '',
  pendingAction: '', pendingReadFailed: false, editing: false, managing: false, recordContext: null,
  practices: [], activeCount: 0, customVisibleCount: 0, listLoaded: false,
  editId: 0, name: '', mode: 'count', unit: '次', locked: false
};

function bindingRejected(error) {
  return ['BINDING_INVALID', 'AUTH_REQUIRED', 'ACCOUNT_CHANGED', 'IDENTITY_MISMATCH'].includes(error.code);
}

function listView(owner, definitions) {
  const hiddenIds = new Set(api.getHiddenIds(owner));
  const active = [], archived = [];
  for (const item of definitions) {
    const group = item.archivedAt ? archived : active;
    group.push({ ...api.managementDefinition(item), showInRecords: !hiddenIds.has(item.id) });
  }
  return { practices: active.concat(archived), activeCount: active.length,
    customVisibleCount: active.filter(item => item.showInRecords).length, listLoaded: true };
}

module.exports = {
  data: initialData,

  showCustomPractices() {
    this._visible = true;
    this.syncAccount();
    return this.reload();
  },
  onHide() {
    this._visible = false;
    this._read = null;
  },
  onUnload() {
    this.onHide();
    this._write = null;
  },
  syncAccount() {
    const owner = api.getOwner();
    if (api.sameOwner(this._owner, owner) || (!owner && !this._owner)) return;
    this._owner = owner;
    this._read = null;
    this._write = null;
    let cachedView = {};
    if (owner) {
      try {
        const cached = api.getCachedPractices(owner);
        if (cached) cachedView = listView(owner, cached);
      } catch (_) {
        // 本机缓存不可用时仍可从服务端加载。
      }
    }
    this.setData({ ...initialData, ...cachedView, bound: !!owner });
  },
  currentOwner() {
    if (!this._visible) return null;
    const owner = api.getOwner();
    if (api.sameOwner(this._owner, owner)) return this._owner;
    if (owner || this._owner) {
      this.loadPreferences();
      this.syncAccount();
      this.reload();
    }
    return null;
  },
  refreshPending() {
    try {
      const pending = api.pending(this._owner);
      this.setData({ pendingAction: pending ? actionNames[pending.action] || '保存功课' : '', pendingReadFailed: false });
    } catch (_) {
      this.setData({ pendingReadFailed: true });
    }
  },
  canWrite() {
    return !!this.currentOwner() && this.data.bound && !this.data.busy && !this.data.pendingAction && !this.data.pendingReadFailed;
  },
  clearRejectedBinding(error) {
    this._read = null;
    this._write = null;
    this.setData({ ...initialData, readError: error.message || '请重新确认学号绑定' });
  },
  async reload() {
    const owner = this.currentOwner();
    if (!owner) return;
    this.refreshPending();
    const request = this._read = {};
    this.setData({ loading: true, readError: '' });
    try {
      const definitions = await api.list(owner, 'all');
      if (this.currentOwner() !== owner || this._read !== request) return;
      const view = listView(owner, definitions);
      this.setData({ ...view, bound: true, managing: this.data.managing && !!view.practices.length });
      if (!this.data.editing || !this.data.editId) return;
      const item = view.practices.find(practice => practice.id === this.data.editId);
      if (item && item.hasRecords !== this.data.locked) {
        this.setData(item.hasRecords ? { locked: true, mode: item.mode, unit: item.unit || '次' } : { locked: false });
      }
    } catch (error) {
      if (this.currentOwner() !== owner || this._read !== request) return;
      if (bindingRejected(error)) this.clearRejectedBinding(error);
      else this.setData({ readError: error.message || '暂时无法读取，请重试' });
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
      if (operation) await api.save(owner, operation);
      else await api.retry(owner);
      if (this._write !== request || !api.sameOwner(owner, api.getOwner())) return;
      this.setData({ editing: false });
      if (this._visible) {
        wx.showToast({ title: submitted && submitted.action === 'deleteEntry' ? '已删除' : '已保存', icon: 'success' });
        await this.reload();
      }
    } catch (error) {
      if (this._write !== request || !api.sameOwner(owner, api.getOwner())) return;
      if (bindingRejected(error)) this.clearRejectedBinding(error);
      else this.setData({ writeError: error.message || '操作未完成，请重试' });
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
  goBind() { wx.switchTab({ url: '/pages/me/me' }); },
  toggleManagement() {
    if (this.currentOwner() && this.data.bound && !this.data.busy) {
      this.setData({ managing: !this.data.managing });
    }
  },
  selected(event) {
    return this.data.practices.find(item => item.id === Number(event.currentTarget.dataset.id));
  },
  onVisibilityChange(event) {
    const owner = this.currentOwner();
    const item = this.selected(event);
    if (!owner || !this.data.bound || this.data.busy || !item || item.archivedAt) return;
    const visible = event.detail.value === true;
    if (item.showInRecords === visible) return;
    const previous = this.data.practices;
    const practices = previous.map(practice => practice.id === item.id ? { ...practice, showInRecords: visible } : practice);
    this.setData({ practices, writeError: '' });
    try {
      api.setPracticeVisible(owner, item.id, visible);
      this.setData({ customVisibleCount: this.data.customVisibleCount + (visible ? 1 : -1) });
    } catch (_) {
      this.setData({ practices: previous, writeError: '显示设置未能保存，请重试。' });
    }
  },
  recordPractice(event) {
    if (!this.canWrite() || this.data.editing || this.data.recordContext) return;
    const item = this.selected(event);
    if (!item || item.archivedAt) return;
    const { id, name, mode, unit } = item;
    this.setData({ recordContext: { owner: this._owner, practice: { id, name, mode, unit }, entry: null, date: '' }, writeError: '' });
  },
  closeRecordForm() {
    this.setData({ recordContext: null });
    if (this.currentOwner()) this.refreshPending();
  },
  onRecordSaved() {
    const context = this.data.recordContext;
    if (!context) return;
    this.setData({ recordContext: null });
    if (!api.sameOwner(context.owner, this.currentOwner())) return;
    wx.showToast({ title: '已保存', icon: 'success' });
    return this.reload();
  },
  onRecordInvalidBinding(event) {
    if (!this.data.recordContext) return;
    this.clearRejectedBinding(event.detail);
    this.currentOwner();
  },
  closeEditor() {
    if (!this.data.busy && this.currentOwner()) this.setData({ editing: false, writeError: '' });
  },
  openEditor(event) {
    if (!this.canWrite()) return;
    const item = this.selected(event);
    if (event.currentTarget.dataset.id && !item) return;
    this.setData({ editing: true, editId: item ? item.id : 0, name: item ? item.name : '',
      mode: item ? item.mode : 'count', unit: item && item.unit || '次', locked: !!(item && item.hasRecords), writeError: '' });
  },
  setName(event) { if (this.canWrite()) this.setData({ name: event.detail.value }); },
  setUnit(event) { if (!this.data.locked && this.canWrite()) this.setData({ unit: event.detail.value }); },
  setMode(event) {
    if (!this.data.locked && this.canWrite()) this.setData({ mode: event.currentTarget.dataset.mode });
  },
  saveDefinition() {
    if (!this.canWrite() || !this.data.editing) return;
    const { editId, mode, locked } = this.data;
    const name = this.data.name.trim(), unit = mode === 'count' ? this.data.unit.trim() : null;
    if (!name || Array.from(name).length > 30) return this.setData({ writeError: '请填写 1 至 30 字的功课名称' });
    if (!locked && mode === 'count' && (!unit || Array.from(unit).length > 8)) {
      return this.setData({ writeError: '请填写 1 至 8 字的计数单位' });
    }
    const payload = locked ? { name } : { name, mode, unit };
    return this.write(editId ? { action: 'updatePractice', practiceId: editId, payload } : { action: 'createPractice', payload });
  },
  toggleArchive(event) {
    const item = this.selected(event);
    if (item && this.canWrite()) return this.write({ action: 'updatePractice', practiceId: item.id, payload: { archived: !item.archivedAt } });
  }
};
