const api = require('../../../../utils/customPracticeApi.js');
const { getCalendarDate, isDateLabel } = require('../../../../utils/dateUtil.js');
const { customPage } = require('../../page.js');

const PERIODS = [
  { id: 'month', label: '月统计' },
  { id: 'year', label: '年统计' },
  { id: 'all', label: '总计' }
];
const validMonth = value => /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(value);

Page(customPage({
  data: { practice: null, summary: null, rows: [], period: 'month', periods: PERIODS, month: '', year: '', today: '' },

  onLoad(options) {
    this._practiceId = Number(options.id);
    this._initialMonth = isDateLabel(options.date) ? options.date.slice(0, 7) : options.month;
  },
  initialView() {
    const today = getCalendarDate();
    const month = validMonth(this._initialMonth) && this._initialMonth <= today ? this._initialMonth : today.slice(0, 7);
    return { today, month, year: month.slice(0, 4) };
  },
  async readView(owner) {
    if (!Number.isSafeInteger(this._practiceId) || this._practiceId < 1) throw new Error('功课编号无效，请返回重新选择');
    const { period, month, year } = this.data;
    const today = getCalendarDate();
    const readMonth = month => api.entries(owner, this._practiceId, { month, pageSize: 1 });
    if (period !== 'year') {
      const { practice, monthSummary, daily } = await readMonth(month);
      return { practice, today, summary: period === 'all' ? practice : monthSummary,
        rows: period === 'all' ? [] : daily.map(day => ({ label: day.date, value: day.value })) };
    }

    const request = this._read;
    const monthCount = year === today.slice(0, 4) ? Number(today.slice(5, 7)) : 12;
    const months = Array.from({ length: monthCount }, (_, i) => year + '-' + String(i + 1).padStart(2, '0'));
    const summary = { totalValue: 0, recordCount: 0, activeDays: 0 };
    const rows = [];
    let practice;
    for (let i = 0; i < months.length; i += 3) {
      if (this._read !== request || !api.sameOwner(owner, api.getOwner())) return;
      const results = await Promise.all(months.slice(i, i + 3).map(readMonth));
      for (const result of results) {
        practice = result.practice;
        const totals = result.monthSummary;
        summary.totalValue += totals.totalValue;
        summary.recordCount += totals.recordCount;
        summary.activeDays += totals.activeDays;
        rows.push({ label: (rows.length + 1) + '月', value: totals.totalValue });
      }
    }
    return { practice, today, summary, rows };
  },
  changePeriod(event) {
    const period = event.currentTarget.dataset.period;
    if (!this.currentOwner() || period === this.data.period || !PERIODS.some(item => item.id === period)) return;
    this.setData({ period, summary: null, rows: [] });
    return this.reload();
  },
  changeDate(event) {
    if (!this.currentOwner()) return;
    const value = String(event.detail.value);
    const latest = getCalendarDate().slice(0, 7);
    let month = value;
    if (this.data.period === 'year') {
      const year = value.slice(0, 4);
      if (!/^[1-9]\d{3}$/.test(year) || year > latest.slice(0, 4)) return;
      month = year + this.data.month.slice(4);
      if (month > latest) month = latest;
    } else if (isDateLabel(value)) {
      month = value.slice(0, 7);
    }
    if (!validMonth(month) || month > latest || month === this.data.month) return;
    this.setData({ month, year: month.slice(0, 4), summary: null, rows: [] });
    return this.reload();
  }
}));
