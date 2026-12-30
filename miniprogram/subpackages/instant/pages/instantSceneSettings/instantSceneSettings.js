const practiceAuth = require('../../../../utils/practiceAuth.js');
const practiceApi = require('../../../../utils/practiceApi.js');
const instantSceneApi = require('../../../../utils/instantSceneApi.js');
const catalog = require('../../../../utils/instantSceneCatalog.js');

const DEFAULT_PRESET_INDEX = new Map(catalog.PRESET_SCENES.map(item => [item.sceneKey, item.defaultOrder]));

function decorateScene(scene) {
  return {
    ...scene,
    iconSrc: catalog.iconPath(scene.iconKey),
    visible: !scene.isHidden,
    categoryLabel: catalog.CATEGORY_LABELS[scene.category] || '场景'
  };
}

function summarizeScenes(scenes) {
  const visibleCount = scenes.filter(item => !item.isHidden).length;
  return {
    visibleCount,
    totalCount: scenes.length,
    hiddenCount: scenes.length - visibleCount,
    customCount: scenes.filter(item => item.isCustom).length
  };
}

function iconList() {
  return catalog.ICON_OPTIONS.map(item => ({ ...item, src: catalog.iconPath(item.key) }));
}

Page({
  data: {
    bound: true,
    loading: false,
    busy: false,
    error: '',
    requiresBinding: false,
    scenes: [],
    hasCustomOrder: false,
    visibleCount: 0,
    totalCount: 0,
    hiddenCount: 0,
    customCount: 0,
    maxCustomScenes: catalog.MAX_CUSTOM_SCENES,
    maxAllowedCells: catalog.MAX_ALLOWED_CELLS,
    sorting: false,
    sortDraft: [],
    sortReset: false,
    editing: false,
    editMode: 'create',
    editKey: '',
    editIsCustom: true,
    editName: '',
    editIconKey: 'spark',
    editMaxCells: String(catalog.DEFAULT_MAX_CELLS),
    editError: '',
    iconOptions: iconList(),
    cellPresets: [1, 3, 5, 10, 15, 20]
  },

  onShow() {
    this.loadScenes();
  },

  async onPullDownRefresh() {
    try { await this.loadScenes({ force: true }); }
    finally { wx.stopPullDownRefresh(); }
  },

  goBind() {
    wx.switchTab({ url: '/pages/me/me' });
  },

  onBindingChange() {
    this.loadScenes({ force: true });
  },

  ownerCurrent(owner) {
    return practiceApi.sameOwner(owner, practiceAuth.getOwner());
  },

  applySceneList(data) {
    const raw = Array.isArray(data && data.scenes) ? data.scenes : [];
    const scenes = raw.map(decorateScene);
    this.setData({
      scenes,
      hasCustomOrder: !!(data && data.hasCustomOrder),
      maxCustomScenes: Number((data && data.maxCustomScenes) || catalog.MAX_CUSTOM_SCENES),
      maxAllowedCells: Number((data && data.maxAllowedCells) || catalog.MAX_ALLOWED_CELLS),
      ...summarizeScenes(scenes)
    });
  },

  async loadScenes({ force = false } = {}) {
    const owner = practiceAuth.getOwner();
    if (!owner) {
      this._owner = null;
      this.setData({ bound: false, loading: false, scenes: [], error: '', requiresBinding: true });
      return;
    }
    this._owner = owner;
    const req = this._loadReq = {};
    const cached = !force ? instantSceneApi.getCachedScenes(owner) : null;
    if (cached) this.applySceneList(cached);
    this.setData({ bound: true, requiresBinding: false, loading: !cached, error: '' });
    try {
      const data = await instantSceneApi.listScenes(owner);
      if (this._loadReq !== req || !this.ownerCurrent(owner)) return;
      this.applySceneList(data);
    } catch (err) {
      if (this._loadReq !== req || !this.ownerCurrent(owner)) return;
      const requiresBinding = ['AUTH_REQUIRED', 'ACCOUNT_CHANGED', 'BINDING_INVALID', 'IDENTITY_MISMATCH'].includes(err && err.code);
      this.setData({
        error: (err && err.message) || '场景配置读取失败，请稍后重试',
        requiresBinding,
        ...(requiresBinding ? { bound: false, scenes: [] } : {})
      });
    } finally {
      if (this._loadReq === req) this.setData({ loading: false });
    }
  },

  async onToggleVisible(event) {
    if (this.data.busy || this.data.sorting) return;
    const owner = this._owner;
    if (!this.ownerCurrent(owner)) return this.loadScenes({ force: true });
    const sceneKey = event.currentTarget.dataset.key;
    const nextVisible = event.detail.value === true;
    const previous = this.data.scenes;
    const target = previous.find(item => item.sceneKey === sceneKey);
    if (!target) return;
    const updated = previous.map(item => (
      item.sceneKey === sceneKey ? { ...item, isHidden: !nextVisible, visible: nextVisible } : item
    ));
    this.setData({ scenes: updated, busy: true, error: '', ...summarizeScenes(updated) });
    try {
      await instantSceneApi.updateScene(owner, sceneKey, { isHidden: !nextVisible });
      if (!this.ownerCurrent(owner)) return;
      instantSceneApi.cacheScenes(owner, {
        scenes: updated.map(({ iconSrc, visible, categoryLabel, ...raw }) => raw),
        hasCustomOrder: this.data.hasCustomOrder,
        maxCustomScenes: this.data.maxCustomScenes,
        maxAllowedCells: this.data.maxAllowedCells
      });
    } catch (err) {
      if (!this.ownerCurrent(owner)) return;
      this.setData({ scenes: previous, error: (err && err.message) || '保存失败，请重试', ...summarizeScenes(previous) });
      wx.showToast({ title: '保存失败，请重试', icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  async restoreAllVisible() {
    if (this.data.busy || this.data.sorting) return;
    const owner = this._owner;
    if (!this.ownerCurrent(owner)) return this.loadScenes({ force: true });
    const hidden = this.data.scenes.filter(item => item.isHidden);
    if (!hidden.length) return;
    this.setData({ busy: true, error: '' });
    try {
      for (const scene of hidden) {
        await instantSceneApi.updateScene(owner, scene.sceneKey, { isHidden: false });
      }
      if (!this.ownerCurrent(owner)) return;
      const fresh = await instantSceneApi.listScenes(owner);
      if (!this.ownerCurrent(owner)) return;
      this.applySceneList(fresh);
      wx.showToast({ title: '已显示全部场景', icon: 'success' });
    } catch (err) {
      if (!this.ownerCurrent(owner)) return;
      this.setData({ error: (err && err.message) || '操作失败，请重试' });
      await this.loadScenes({ force: true });
    } finally {
      this.setData({ busy: false });
    }
  },

  startSorting() {
    if (this.data.busy || this.data.editing || !this.data.scenes.length) return;
    this.setData({
      sorting: true,
      sortReset: false,
      sortDraft: this.data.scenes.map(item => ({ ...item }))
    });
  },

  cancelSorting() {
    if (this.data.busy) return;
    this.setData({ sorting: false, sortDraft: [], sortReset: false });
  },

  moveSortItem(event) {
    const { index, dir } = event.currentTarget.dataset;
    const idx = Number(index);
    const draft = this.data.sortDraft.slice();
    if (idx < 0 || idx >= draft.length) return;
    if (dir === 'top') {
      if (idx === 0) return;
      const [item] = draft.splice(idx, 1);
      draft.unshift(item);
    } else if (dir === 'up') {
      if (idx === 0) return;
      const temp = draft[idx - 1];
      draft[idx - 1] = draft[idx];
      draft[idx] = temp;
    } else if (dir === 'down') {
      if (idx >= draft.length - 1) return;
      const temp = draft[idx + 1];
      draft[idx + 1] = draft[idx];
      draft[idx] = temp;
    } else {
      return;
    }
    this.setData({ sortDraft: draft, sortReset: false });
  },

  previewResetOrder() {
    const draft = this.data.sortDraft.slice().sort((a, b) => {
      if (a.isCustom !== b.isCustom) return a.isCustom ? 1 : -1;
      if (!a.isCustom) {
        return (DEFAULT_PRESET_INDEX.get(a.sceneKey) ?? 999) - (DEFAULT_PRESET_INDEX.get(b.sceneKey) ?? 999);
      }
      return a.sceneKey.localeCompare(b.sceneKey);
    });
    this.setData({ sortDraft: draft, sortReset: true });
  },

  async saveSorting() {
    if (this.data.busy) return;
    const owner = this._owner;
    if (!this.ownerCurrent(owner)) return this.loadScenes({ force: true });
    this.setData({ busy: true, error: '' });
    try {
      const payload = this.data.sortReset
        ? { reset: true }
        : { sceneKeys: this.data.sortDraft.map(item => item.sceneKey) };
      const data = await instantSceneApi.reorderScenes(owner, payload);
      if (!this.ownerCurrent(owner)) return;
      this.applySceneList(data);
      this.setData({ sorting: false, sortDraft: [], sortReset: false });
      wx.showToast({ title: '顺序已保存', icon: 'success' });
    } catch (err) {
      if (!this.ownerCurrent(owner)) return;
      this.setData({ error: (err && err.message) || '排序保存失败，请重试' });
      if (err && err.status === 409) {
        this.setData({ sorting: false, sortDraft: [], sortReset: false });
        await this.loadScenes({ force: true });
      }
    } finally {
      this.setData({ busy: false });
    }
  },

  openCreate() {
    if (this.data.busy || this.data.sorting) return;
    if (this.data.customCount >= this.data.maxCustomScenes) {
      wx.showToast({ title: `最多可创建 ${this.data.maxCustomScenes} 个自定义场景`, icon: 'none' });
      return;
    }
    this.setData({
      editing: true,
      editMode: 'create',
      editKey: '',
      editIsCustom: true,
      editName: '',
      editIconKey: 'spark',
      editMaxCells: String(catalog.DEFAULT_MAX_CELLS),
      editError: ''
    });
  },

  openEdit(event) {
    if (this.data.busy || this.data.sorting) return;
    const key = event.currentTarget.dataset.key;
    const scene = this.data.scenes.find(item => item.sceneKey === key);
    if (!scene) return;
    this.setData({
      editing: true,
      editMode: 'edit',
      editKey: scene.sceneKey,
      editIsCustom: !!scene.isCustom,
      editName: scene.name,
      editIconKey: scene.iconKey || 'spark',
      editMaxCells: String(scene.maxCells),
      editError: ''
    });
  },

  closeEditor() {
    if (this.data.busy) return;
    this.setData({ editing: false, editError: '' });
  },

  onEditName(event) {
    this.setData({ editName: event.detail.value, editError: '' });
  },

  onSelectIcon(event) {
    this.setData({ editIconKey: event.currentTarget.dataset.key, editError: '' });
  },

  onEditMaxCells(event) {
    this.setData({ editMaxCells: event.detail.value, editError: '' });
  },

  stepMaxCells(event) {
    const delta = Number(event.currentTarget.dataset.delta);
    const current = Number(this.data.editMaxCells) || catalog.DEFAULT_MAX_CELLS;
    const next = Math.max(1, Math.min(this.data.maxAllowedCells, current + delta));
    this.setData({ editMaxCells: String(next), editError: '' });
  },

  pickCellPreset(event) {
    this.setData({ editMaxCells: String(event.currentTarget.dataset.value), editError: '' });
  },

  async saveEditor() {
    if (this.data.busy) return;
    const owner = this._owner;
    if (!this.ownerCurrent(owner)) return this.loadScenes({ force: true });
    const cellsText = String(this.data.editMaxCells || '').trim();
    const maxCells = Number(cellsText);
    if (!/^[1-9]\d*$/.test(cellsText) || !Number.isSafeInteger(maxCells) || maxCells < 1 || maxCells > this.data.maxAllowedCells) {
      this.setData({ editError: `电量格上限须为 1 至 ${this.data.maxAllowedCells} 的整数` });
      return;
    }
    const name = String(this.data.editName || '').trim();
    if (this.data.editIsCustom && (!name || name.length > 12)) {
      this.setData({ editError: '请输入 1 至 12 字的场景名称' });
      return;
    }

    this.setData({ busy: true, editError: '', error: '' });
    try {
      if (this.data.editMode === 'create') {
        await instantSceneApi.createScene(owner, { name, iconKey: this.data.editIconKey, maxCells });
      } else if (this.data.editIsCustom) {
        await instantSceneApi.updateScene(owner, this.data.editKey, { name, iconKey: this.data.editIconKey, maxCells });
      } else {
        await instantSceneApi.updateScene(owner, this.data.editKey, { maxCells });
      }
      if (!this.ownerCurrent(owner)) return;
      const fresh = await instantSceneApi.listScenes(owner);
      if (!this.ownerCurrent(owner)) return;
      this.applySceneList(fresh);
      this.setData({ editing: false });
      wx.showToast({ title: this.data.editMode === 'create' ? '已新建场景' : '已保存', icon: 'success' });
    } catch (err) {
      if (!this.ownerCurrent(owner)) return;
      this.setData({ editError: (err && err.message) || '保存失败，请重试' });
    } finally {
      this.setData({ busy: false });
    }
  },

  confirmDelete() {
    if (this.data.busy || !this.data.editIsCustom || this.data.editMode !== 'edit') return;
    const key = this.data.editKey;
    const name = this.data.editName;
    wx.showModal({
      title: '删除自定义场景',
      content: `确定删除「${name}」吗？若该场景已有历史打卡记录，删除后历史统计仍会保留原记录。`,
      confirmColor: '#b46f5e',
      confirmText: '删除',
      success: async (res) => {
        if (!res.confirm) return;
        const owner = this._owner;
        if (!this.ownerCurrent(owner)) return this.loadScenes({ force: true });
        this.setData({ busy: true, editError: '', error: '' });
        try {
          await instantSceneApi.deleteScene(owner, key);
          if (!this.ownerCurrent(owner)) return;
          const fresh = await instantSceneApi.listScenes(owner);
          if (!this.ownerCurrent(owner)) return;
          this.applySceneList(fresh);
          this.setData({ editing: false });
          wx.showToast({ title: '已删除', icon: 'success' });
        } catch (err) {
          if (!this.ownerCurrent(owner)) return;
          this.setData({ editError: (err && err.message) || '删除失败，请重试' });
        } finally {
          this.setData({ busy: false });
        }
      }
    });
  }
});
