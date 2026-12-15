const api = require('../../../../utils/customPracticeApi.js');
const { customPage } = require('../../page.js');

function listView(owner, definitions) {
  const hiddenIds = new Set(api.getHiddenIds(owner));
  const active = [], archived = [];
  for (const item of definitions) {
    const group = item.archivedAt ? archived : active;
    group.push({ ...api.managementDefinition(item), showInRecords: !hiddenIds.has(item.id) });
  }
  return { practices: active.concat(archived), activeCount: active.length, listLoaded: true };
}

Page(customPage({
  data: { practices: [], activeCount: 0, listLoaded: false, editId: 0, name: '', mode: 'count', unit: '次', locked: false },

  initialView(owner) {
    if (!owner) return {};
    try {
      const cached = api.getCachedPractices(owner);
      return cached ? listView(owner, cached) : {};
    } catch (_) {
      return {};
    }
  },
  async readView(owner) {
    const definitions = await api.list(owner, 'all');
    return listView(owner, definitions);
  },
  afterRead() {
    if (this.data.managing && !this.data.practices.length) this.setData({ managing: false });
    if (!this.data.editing || !this.data.editId) return;
    const item = this.data.practices.find(practice => practice.id === this.data.editId);
    if (item && item.hasRecords !== this.data.locked) {
      this.setData(item.hasRecords ? { locked: true, mode: item.mode, unit: item.unit || '次' } : { locked: false });
    }
  },
  selected(event) {
    return this.data.practices.find(item => item.id === Number(event.currentTarget.dataset.id));
  },
  openPracticeSettings() {
    const route = 'pages/practiceSettings/practiceSettings';
    const pages = getCurrentPages();
    const previous = pages[pages.length - 2];
    if (previous && previous.route === route) return wx.navigateBack({ delta: 1 });
    wx.navigateTo({ url: '/' + route });
  },
  onVisibilityChange(event) {
    const owner = this.currentOwner();
    const item = this.selected(event);
    if (!owner || !this.data.bound || this.data.busy || !item || item.archivedAt) return;
    const visible = event.detail.value === true;
    const previous = this.data.practices;
    const practices = previous.map(practice => practice.id === item.id ? { ...practice, showInRecords: visible } : practice);
    this.setData({ practices, writeError: '' });
    try {
      api.setPracticeVisible(owner, item.id, visible);
    } catch (_) {
      this.setData({ practices: previous, writeError: '显示设置未能保存，请重试。' });
    }
  },
  openPractice(event) {
    const item = this.selected(event);
    if (this.currentOwner() && item && !this.data.busy) wx.navigateTo({ url: '/subpackages/custom/pages/entries/entries?id=' + item.id });
  },
  recordPractice(event) {
    this.openRecordForm(this.selected(event));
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
  },
  afterWrite(operation, saved) {
    if (operation && operation.action === 'createPractice' && saved && saved.id) {
      wx.navigateTo({ url: '/subpackages/custom/pages/entries/entries?id=' + saved.id + '&record=1' });
    }
  }
}));
