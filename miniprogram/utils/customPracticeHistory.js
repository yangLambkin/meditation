const api = require('./customPracticeApi.js');
const { addBusinessDays, getCalendarDate, isDateLabel } = require('./dateUtil.js');
const { getRecordDisplayDate } = require('./practiceDay.js');

const READ_BATCH_SIZE = 4;
const PAGE_SIZE = 40; // A journal can contain 5,000 characters per row.

// The custom API filters on calendar dates. Include the following morning,
// but only request the first day of the next month for a completed period.
function calendarQueries(start, end) {
  const queries = [];
  const next = addBusinessDays(end, 1);
  if (next <= getCalendarDate() && (start === end || next.slice(0, 7) !== end.slice(0, 7))) {
    queries.push({ month: next.slice(0, 7), date: next });
  }
  if (start === end) return queries.concat({ month: start.slice(0, 7), date: start });
  for (let month = end.slice(0, 7); month >= start.slice(0, 7); month = addBusinessDays(month + '-01', -1).slice(0, 7)) {
    queries.push({ month });
  }
  return queries;
}

function seriesFor(owner, definitions, type) {
  const selected = type === 'all' ? definitions : definitions.filter(item => api.entryOption(item).type === type);
  return selected.map(definition => ({
    option: api.entryOption(definition),
    revision: api.getEntriesRevision(owner, definition.id),
    definition, rows: []
  }));
}

// The snapshot is short-lived and invalidated by any confirmed write. Keep
// history-only reads on this page, with text for just the selected month.
function createCache(snapshot) {
  return { snapshot, details: new Map(), stats: new Map() };
}

function compact({ id, occurredAt, amount }) {
  return { id, occurredAt, amount };
}

// The existing member-bound list request forwards the status selector to
// data. Versions before historyVersion 1 only implement calendar-month reads.
function supportsHistory(definitions) {
  return definitions.length && definitions.every(item => item.historyVersion === 1);
}

function checkSeries(owner, series) {
  if (series.some(item => api.getEntriesRevision(owner, item.definition.id) !== item.revision)) {
    throw new Error('记录已变化，请重新加载');
  }
}

function applyDaily(series, daily, start, end) {
  if (!Array.isArray(daily)) throw new Error('功课统计未读取完整，请重试');
  const groups = new Map();
  for (const item of series) {
    item.daily = [];
    groups.set(item.definition.id, item.daily);
  }
  for (const day of daily) {
    if (!isDateLabel(day.date) || !Number.isSafeInteger(day.practiceId) ||
        !Number.isSafeInteger(day.recordCount) || day.recordCount < 1 || !Number.isFinite(day.value)) {
      throw new Error('功课统计未读取完整，请重试');
    }
    if (day.date >= start && day.date <= end) groups.get(day.practiceId)?.push(day);
  }
  return series;
}

async function readYear(owner, definitions, type, start, end, current, cache) {
  if (!supportsHistory(definitions)) return readRange(owner, definitions, type, start, end, current, { cache });
  const series = seriesFor(owner, definitions, type);
  const year = start.slice(0, 4);
  if (series.every(item => item.definition.recordCount === 0)) return series;
  // One report covers all custom filters. An aggregate never fills the text cache.
  const report = cache.report?.year === year ? cache.report : await api.list(owner, 'history:' + year);
  if (!current()) return [];
  checkSeries(owner, series);
  applyDaily(series, report.daily, start, end);
  cache.report = { year, daily: report.daily };
  return series;
}

async function readPage(owner, period, type, page) {
  const filter = type === 'all' ? type : type.slice('custom-'.length);
  const result = await api.list(owner, ['history', period, filter, page].join(':'));
  if (!Array.isArray(result.records) || result.records.length > PAGE_SIZE ||
      (result.nextPage !== null && (result.nextPage !== page + 1 || result.records.length !== PAGE_SIZE)) ||
      result.records.some(row => !getRecordDisplayDate(row)?.startsWith(period))) {
    throw new Error('功课明细未读取完整，请重试');
  }
  return result;
}

function addRecords(owner, series, records) {
  checkSeries(owner, series);
  const groups = new Map(series.map(item => [item.definition.id, item.rows]));
  for (const entry of records) {
    const rows = groups.get(entry.practiceId);
    if (!rows || !Number.isSafeInteger(entry.id) || entry.id <= 0 || typeof entry.occurredAt !== 'string') {
      throw new Error('功课记录已变化，请重新加载');
    }
    rows.push({ ...entry, displayDate: getRecordDisplayDate(entry) });
  }
}

function snapshotCovers(cache, definitions, type, start, end) {
  const warm = cache?.snapshot?.months;
  // The records tab may already have read every calendar month required for
  // this business month (including the next month's 00:00–02:00 spillover).
  return warm && calendarQueries(start, end).every(query => definitions.every(item =>
    item.recordCount === 0 || (type !== 'all' && type !== 'custom-' + item.id) || warm.has(item.id + ':' + query.month)));
}

async function readMonth(owner, definitions, type, month, end, date, current, cache, onPreview) {
  const start = month + '-01';
  const period = date || month;
  if (!supportsHistory(definitions) || snapshotCovers(cache, definitions, type, start, end)) {
    return { series: await readRange(owner, definitions, type, start, end, current, { cache, keepText: true, onPreview }) };
  }
  const series = seriesFor(owner, definitions, type);
  const cached = cache.feed;
  const exact = cached && cached.type === type && cached.period === period;
  const complete = cached && !cached.data.nextPage && cached.period === month && (cached.type === type || cached.type === 'all');
  const data = exact || complete ? cached.data : await readPage(owner, period, type, 1);
  if (!current()) return { series: [] };
  applyDaily(series, data.daily, start, end);
  const records = complete && !exact ? data.records.filter(row =>
    (type === 'all' || type === 'custom-' + row.practiceId) && (!date || getRecordDisplayDate(row) === date)) : data.records;
  addRecords(owner, series, records);
  if (!exact && !complete) cache.feed = { period, type, data };
  return { series, nextPage: data.nextPage, oldest: data.records[data.records.length - 1]?.occurredAt };
}

async function readDay(owner, definitions, date, current, cache) {
  const feed = cache?.feed;
  const daily = feed?.type === 'all' && feed.period.startsWith(date.slice(0, 7)) ? feed.data.daily
    : cache?.report?.year === date.slice(0, 4) && cache.report.daily;
  if (daily) return applyDaily(seriesFor(owner, definitions, 'all'), daily, date, date);
  if (!supportsHistory(definitions) || snapshotCovers(cache, definitions, 'all', date, date)) {
    return readRange(owner, definitions, 'all', date, date, current, { cache });
  }
  const series = seriesFor(owner, definitions, 'all');
  const report = await api.list(owner, 'history:' + date);
  if (!current()) return [];
  checkSeries(owner, series);
  return applyDaily(series, report.daily, date, date);
}

async function readRange(owner, definitions, type, start, end, current, { keepText = false, cache, onPreview } = {}) {
  const series = seriesFor(owner, definitions, type);
  const queries = calendarQueries(start, end);
  const sources = series.filter(item => item.definition.recordCount !== 0).map(item => ({ ...item, seen: new Set() }));
  const pending = [];
  const details = cache?.details;
  const stats = cache?.stats;
  if (cache && keepText && cache.month !== start.slice(0, 7)) {
    cache.month = start.slice(0, 7);
    details.clear();
  }
  if (cache && !keepText && start !== end && cache.year !== start.slice(0, 4)) {
    cache.year = start.slice(0, 4);
    stats.clear();
  }

  function collect({ seen, rows }, records) {
    for (const row of records) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const displayDate = getRecordDisplayDate(row);
      if (displayDate < start || displayDate > end) continue;
      rows.push(keepText ? { ...row, displayDate } : { displayDate, amount: row.amount });
    }
  }

  // Consume known months first: a practice's entire lifetime count may
  // already be accounted for, even when the remaining dates span a year.
  for (const query of queries) {
    for (const source of sources) {
      const id = source.definition.id;
      const monthKey = id + ':' + query.month;
      const key = query.date ? id + ':' + query.date : monthKey;
      const full = details?.get(key) || details?.get(monthKey) || cache?.snapshot?.months.get(monthKey);
      const compactRows = stats?.get(key) || stats?.get(monthKey);
      // An empty month needs no further detail request. Nonempty statistics
      // cannot supply journal text for a detail view.
      const records = full || (keepText && compactRows?.length ? null : compactRows);
      if (records) {
        collect(source, records);
        if (!keepText && start !== end && full && !compactRows) stats.set(key, full.map(compact));
      } else pending.push({ source, query, key, page: 1, records: [] });
    }
  }

  const unchanged = () => sources.every(({ definition, revision }) => api.getEntriesRevision(owner, definition.id) === revision);
  let firstPages = pending.length;
  let boundary = '';
  // Only complete calendar queries enter the cache. Earlier pages can
  // already supply a stable prefix of the list while the rest are loading.
  function append(task, result) {
    const { page, records, source, key } = task;
    const hasMore = page * (result.pageSize || PAGE_SIZE) < result.total;
    if ((!result.records.length || !hasMore) && records.length + result.records.length < result.total) {
      throw new Error('功课记录未读取完整，请重试');
    }
    collect(source, result.records);
    records.push(...(keepText ? result.records : result.records.map(compact)));
    if (hasMore) {
      task.page++;
      pending.push(task);
      const last = records[records.length - 1].occurredAt;
      if (page === 1 && last > boundary) boundary = last;
    } else {
      if (keepText) details?.set(key, records);
      else stats?.set(key, records);
    }
    if (page === 1) firstPages--;
  }

  let next = 0;
  let failed = false;
  async function worker() {
    while (!failed && next < pending.length && current()) {
      const task = pending[next++];
      const { source, query, page } = task;
      if (page === 1 && source.seen.size === source.definition.recordCount) {
        firstPages--;
      } else {
        const result = await api.entries(owner, source.definition.id, { ...query, page, pageSize: PAGE_SIZE });
        if (failed || !current()) return;
        append(task, result);
      }
      if (onPreview && !firstPages && boundary && unchanged()) {
        onPreview(series, boundary);
        onPreview = null;
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: READ_BATCH_SIZE }, worker));
  } catch (error) {
    failed = true;
    throw error;
  }
  if (current() && !unchanged()) throw new Error('记录已变化，请重新加载');
  return series;
}

function amount(option, row) {
  return option.mode === 'journal' ? 1 : row.amount;
}

function cardsFor(series) {
  return series.map(({ option, rows, daily }) => ({ ...option,
    records: daily ? daily.reduce((sum, day) => sum + day.recordCount, 0) : rows.length,
    value: daily ? daily.reduce((sum, day) => sum + day.value, 0) : rows.reduce((sum, row) => sum + amount(option, row), 0) }));
}

function cumulativeCards(series) {
  return series.map(({ option, definition }) => ({ ...option, records: definition.recordCount || 0,
    value: (option.mode === 'journal' ? definition.recordCount : definition.totalValue) || 0 }));
}

// All-practice charts count records, while a custom-only chart uses the
// practice's own unit. Preserve the system summary's independent day count.
function mergeDaily(daily, series, practiceDays, type) {
  const days = new Map((daily || []).map(day => [day.date || day.recordDate, { ...day }]));
  for (const { rows, option, daily: aggregates } of series) {
    for (const row of aggregates || rows) {
      const date = aggregates ? row.date : row.displayDate;
      if (!days.has(date)) {
        days.set(date, { date, recordCount: 0 });
        practiceDays++;
      }
      const day = days.get(date);
      day.recordCount = (Number(day.recordCount) || 0) + (aggregates ? row.recordCount : 1);
      if (option.type === type) day.customValue = (day.customValue || 0) + (aggregates ? row.value : amount(option, row));
    }
  }
  return { daily: [...days.values()], practiceDays };
}

module.exports = { createCache, seriesFor, readYear, readMonth, readPage, addRecords, readDay, cardsFor, cumulativeCards, mergeDaily };
