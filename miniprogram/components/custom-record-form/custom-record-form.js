const api = require('../../utils/customPracticeApi.js');
const { getCalendarDate, isDateLabel } = require('../../utils/dateUtil.js');

const otherPending = '还有其他待确认操作，请到「我的自定义功课」重试。';
const changedPending = '待确认操作已更新，请关闭弹窗后重新打开。';
const bindingErrors = ['BINDING_INVALID', 'AUTH_REQUIRED', 'ACCOUNT_CHANGED', 'IDENTITY_MISMATCH'];

function matchesEntry(operation, { practice, entry }) {
  return operation && operation.requestId && operation.payload && typeof operation.payload.occurredAt === 'string' &&
    operation.practiceId === practice.id &&
    (entry ? operation.action === 'updateEntry' && operation.entryId === entry.id : operation.action === 'createEntry');
}

function draftFields(occurredAt, amount, body, count) {
  return {
    formDate: occurredAt.slice(0, 10), formTime: occurredAt.slice(11, 16),
    formValue: amount == null ? '' : String(amount),
    formReflection: count ? body || '' : '', formContent: count ? '' : body || ''
  };
}

function entryOperation({ practice, entry }, data, originalTime) {
  const minutes = data.formDate + ' ' + data.formTime;
  const occurredAt = originalTime.slice(0, 16) === minutes ? originalTime : minutes + ':00';
  const timestamp = Date.parse(occurredAt.replace(' ', 'T') + '+08:00');
  if (!isDateLabel(data.formDate) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(data.formTime) ||
      !Number.isFinite(timestamp) || timestamp > Date.now()) {
    throw new Error('请选择有效且不晚于当前的北京时间');
  }
  const count = data.formType === 'custom-count';
  const body = (count ? data.formReflection : data.formContent).trim();
  if (!count && !body) throw new Error('请填写正文');
  if (Array.from(body).length > 5000) throw new Error('内容不能超过 5000 字');
  const payload = { occurredAt, expectedUnit: count ? data.formUnit : null, body };
  if (count) {
    const amount = data.formValue.trim();
    if (!/^[1-9]\d*$/.test(amount) || Number(amount) > 1000000) throw new Error('数量须为 1 至 1000000 的整数');
    payload.amount = Number(amount);
  }
  return { practiceId: practice.id, ...(entry ? { action: 'updateEntry', entryId: entry.id } : { action: 'createEntry' }), payload };
}

Component({
  properties: { context: { type: Object, value: null }, optimistic: { type: Boolean, value: false } },
  data: { showForm: false, formBusy: false, formBlocked: false, formPending: false, formError: '',
    formMinDate: '', formMaxReflection: 5000 },

  lifetimes: {
    attached() {
      const context = this._context = this.properties.context;
      if (!this.isCurrent(context)) return;
      const { practice, entry, date } = context;
      const now = new Date(Date.now() + 8 * 3600000).toISOString().replace('T', ' ').slice(0, 19);
      this._originalTime = entry ? entry.occurredAt : (date || now.slice(0, 10)) + now.slice(10);
      this.setData({ showForm: true, formTypeName: practice.name, formType: 'custom-' + practice.mode,
        formEditing: !!entry, formUnit: practice.unit, today: now.slice(0, 10),
        ...draftFields(this._originalTime, entry && entry.amount, entry && entry.body, practice.mode === 'count') });
      this.restorePending();
    },
    detached() { this._context = null; }
  },
  pageLifetimes: { show() { this.isCurrent(this._context); } },

  methods: {
    noop() {},
    isCurrent(context) {
      if (!context || this._context !== context) return false;
      if (api.sameOwner(context.owner, api.getOwner())) return true;
      this.invalidate('账号或绑定已变化，请重新选择功课');
      return false;
    },
    invalidate(message) {
      this._context = null;
      this.setData({ showForm: false });
      this.triggerEvent('invalidbinding', { message });
    },
    restorePending() {
      const context = this._context;
      let pending;
      try {
        pending = api.pending(context.owner);
      } catch (error) {
        if (bindingErrors.includes(error.code)) return this.invalidate(error.message || '请重新确认学号绑定');
        this.setData({ formBlocked: true, formError: error.message || '无法读取待确认操作，请关闭后重试。' });
        return;
      }
      if (!pending) {
        if (this._pendingId && (this.data.formType !== 'custom-' + context.practice.mode ||
            this.data.formUnit !== context.practice.unit)) {
          this.setData({ formBlocked: true, formError: '功课类型或单位已变更，请关闭弹窗后重新填写。' });
        }
        this._pendingId = null;
        this.setData({ formPending: false });
        return;
      }
      if (!matchesEntry(pending, context) || this._pendingId && pending.requestId !== this._pendingId) {
        this.setData({ formBlocked: true, formPending: false, formError: otherPending });
        return;
      }
      this._pendingId = pending.requestId;
      const { occurredAt, amount, expectedUnit, body } = pending.payload;
      const count = amount != null;
      this._originalTime = occurredAt;
      this.setData({ formPending: true, formType: count ? 'custom-count' : 'custom-journal', formUnit: expectedUnit,
        ...draftFields(occurredAt, amount, body, count) });
    },
    refreshFormDates() {
      if (this.isCurrent(this._context)) this.setData({ today: getCalendarDate() });
    },
    setField(name, event) {
      if (this.isCurrent(this._context) && !this.data.formBusy && !this.data.formPending && !this.data.formBlocked) {
        this.setData({ [name]: event.detail.value, formError: '' });
      }
    },
    onFormDate(event) { this.setField('formDate', event); },
    onFormTime(event) { this.setField('formTime', event); },
    onFormValue(event) { this.setField('formValue', event); },
    onFormContent(event) { this.setField('formContent', event); },
    onFormReflection(event) { this.setField('formReflection', event); },
    closeForm() {
      if (!this.isCurrent(this._context) || this.data.formBusy) return;
      this._context = null;
      this.triggerEvent('close');
    },
    async saveForm() {
      const context = this._context;
      if (!this.isCurrent(context) || this.data.formBusy || this.data.formBlocked) return;
      const owner = context.owner;
      let previewing = false;
      this.setData({ formBusy: true, formError: '' });
      try {
        const pending = api.pending(owner);
        if (this._pendingId && (!matchesEntry(pending, context) || this._pendingId !== pending.requestId)) {
          this.setData({ formPending: false, formBlocked: true, formError: changedPending });
          return;
        }
        if (pending && !this._pendingId) {
          this.restorePending();
          return;
        }
        const operation = pending || entryOperation(context, this.data, this._originalTime);
        const previewCreate = this.properties.optimistic && operation.action === 'createEntry';
        // A retry may already be in the feed. Only preview a new, locally
        // persisted submission, keeping the mounted form for error recovery.
        const onQueued = previewCreate ? queued => {
          previewing = true;
          this.setData({ showForm: false });
          this.triggerEvent('saving', queued);
        } : undefined;
        const saved = pending ? await api.retry(owner) : await api.save(owner, operation, onQueued);
        if (this.isCurrent(context)) {
          this._context = null;
          this.triggerEvent('saved', this.properties.optimistic ? { ...operation, entry: { ...operation.payload, ...saved } } : operation);
        }
      } catch (error) {
        if (!this.isCurrent(context)) return;
        if (bindingErrors.includes(error.code)) {
          this.invalidate(error.message || '请重新确认学号绑定');
          return;
        }
        if (previewing) this.triggerEvent('savefailed');
        this.setData({ showForm: true, formError: error.message || '操作未完成，请重试' });
        this.restorePending();
      } finally {
        if (this._context === context) this.setData({ formBusy: false });
      }
    }
  }
});
