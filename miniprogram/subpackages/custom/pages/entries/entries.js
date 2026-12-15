const api = require('../../../../utils/customPracticeApi.js');
const { getCalendarDate, isDateLabel } = require('../../../../utils/dateUtil.js');
const { customPage } = require('../../page.js');

const PAGE_SIZE = 10;

function calendar(month, daily, today) {
  const start = new Date(month + '-01T00:00:00Z');
  const leading = (start.getUTCDay() + 6) % 7;
  const days = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
  const totals = new Map(daily.map(item => [item.date, item.value]));
  const cells = Array.from({ length: leading }, (_, index) => ({ key: 'blank-' + index }));
  for (let day = 1; day <= days; day++) {
    const date = month + '-' + String(day).padStart(2, '0');
    cells.push({ key: date, date, day, value: totals.get(date) || 0, future: date > today });
  }
  return cells;
}

Page(customPage({
  data: { practice: null, month: '', today: '', date: '', records: [], total: 0, page: 1, pages: 1, days: [],
    weekdays: ['一', '二', '三', '四', '五', '六', '日'], monthSummary: null, detail: null },

  onLoad(options) {
    this._practiceId = Number(options.id);
    this._recordForOwner = options.record === '1' ? api.getOwner() : null;
  },
  initialView() {
    const today = getCalendarDate();
    return { today, month: today.slice(0, 7) };
  },
  async readView(owner) {
    if (this.data.detail) this.closeDetail();
    if (!Number.isSafeInteger(this._practiceId) || this._practiceId < 1) throw new Error('功课编号无效，请返回重新选择');
    const { month, date, page } = this.data;
    const query = { month, ...(date ? { date } : {}), page, pageSize: PAGE_SIZE };
    const request = this._read;
    let result = await api.entries(owner, this._practiceId, query);
    let pages = Math.max(1, Math.ceil(result.total / result.pageSize));
    if (page > pages && request === this._read && this.currentOwner() === owner) {
      result = await api.entries(owner, this._practiceId, { ...query, page: pages });
      pages = Math.max(1, Math.ceil(result.total / result.pageSize));
    }
    const today = getCalendarDate();
    return { practice: result.practice, monthSummary: result.monthSummary, records: result.records,
      page: result.page, pages, total: result.total, days: calendar(month, result.daily, today), today };
  },
  afterRead(owner) {
    if (this.data.managing && !this.data.records.length) this.setData({ managing: false });
    const requested = this._recordForOwner;
    this._recordForOwner = null;
    if (requested && api.sameOwner(requested, owner)) this.openRecordForm(this.data.practice, null, this.data.date);
  },
  changeMonth(event) {
    if (!this.currentOwner() || this.data.busy) return;
    const value = event.detail.value;
    const month = isDateLabel(value) ? value.slice(0, 7) : value;
    if (month === this.data.month || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month) || month > getCalendarDate().slice(0, 7)) return;
    this.setData({ month, date: '', managing: false, days: [], monthSummary: null, records: [], total: 0, page: 1, pages: 1 });
    return this.reload();
  },
  selectDay(event) {
    if (!this.currentOwner() || this.data.busy) return;
    const date = event.currentTarget.dataset.date || '';
    if (date && (!isDateLabel(date) || !date.startsWith(this.data.month + '-') || date > getCalendarDate())) return;
    this.setData({ date: date === this.data.date ? '' : date, managing: false, page: 1, pages: 1, records: [], total: 0 });
    return this.reload();
  },
  changePage(event) {
    if (!this.currentOwner() || this.data.busy || this.data.loading) return;
    const next = this.data.page + Number(event.currentTarget.dataset.delta);
    if (!Number.isInteger(next) || next < 1 || next > this.data.pages) return;
    this.setData({ page: next, records: [] });
    return this.reload();
  },

  openDetail(event) {
    if (!this.currentOwner() || this.data.busy || this.data.loading || this.data.recordContext) return;
    const practice = this.data.practice;
    const entry = this.data.records.find(row => row.id === Number(event.currentTarget.dataset.id));
    if (!practice || !entry) return;
    const count = practice.mode === 'count';
    this.setData({ detail: { typeName: practice.name, quantity: count ? entry.amount : 1, unit: count ? practice.unit : '条',
      recordDate: entry.occurredAt.slice(0, 10), clockTimeLabel: entry.occurredAt.slice(11, 16),
      contentLabel: '正文', content: count ? '' : entry.body, showReflection: count, reflection: count ? entry.body : '' } });
  },
  closeDetail() { this.setData({ detail: null }); },
  noop() {},
  openEditor(event) {
    const id = Number(event.currentTarget.dataset.id) || 0;
    const entry = id ? this.data.records.find(row => row.id === id) : null;
    if (!id || entry) this.openRecordForm(this.data.practice, entry, this.data.date);
  },
  deleteEntry(event) {
    const id = Number(event.currentTarget.dataset.id);
    if (!this.canWrite() || !this.data.records.some(row => row.id === id)) return;
    const owner = this._owner, view = this._view;
    wx.showModal({ title: '删除这条记录？', content: '删除后会更新这项功课的统计，且无法恢复。', confirmText: '删除', confirmColor: '#994a3c',
      success: result => {
        if (result.confirm && this.canWrite() && this._owner === owner && this._view === view) {
          this.write({ action: 'deleteEntry', practiceId: this._practiceId, entryId: id });
        }
      } });
  },
  afterWrite(operation) {
    const occurredAt = operation && operation.practiceId === this._practiceId && operation.payload && operation.payload.occurredAt;
    this.setData({ detail: null, page: 1, records: [], ...(occurredAt ? { month: occurredAt.slice(0, 7),
      date: this.data.date ? occurredAt.slice(0, 10) : '' } : {}) });
  }
}));
