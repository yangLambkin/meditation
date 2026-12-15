const api = require('./customPracticeApi.js');
const { addBusinessDays, getCalendarDate } = require('./dateUtil.js');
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
  return definitions.map(definition => ({
    option: api.entryOption(definition),
    revision: api.getEntriesRevision(owner, definition.id),
    definition, rows: []
  })).filter(series => type === 'all' || series.option.type === type);
}

async function readRange(owner, definitions, type, start, end, current, keepText = false) {
  const series = seriesFor(owner, definitions, type);
  const queries = calendarQueries(start, end);
  const sources = series.filter(item => item.definition.recordCount !== 0).map(item => ({ ...item, seen: new Set() }));
  async function readPageSet({ definition, rows, revision, seen }, query) {
    if (seen.size === definition.recordCount) return;
    for (let page = 1; current(); page++) {
      const result = await api.entries(owner, definition.id, { ...query, page, pageSize: PAGE_SIZE });
      if (!current()) return;
      if (api.getEntriesRevision(owner, definition.id) !== revision) throw new Error('记录已变化，请重新加载');
      for (const row of result.records) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        const displayDate = getRecordDisplayDate(row);
        if (displayDate < start || displayDate > end) continue;
        rows.push(keepText ? { ...row, displayDate } : { displayDate, amount: row.amount });
      }
      if (!result.records.length || page * (result.pageSize || PAGE_SIZE) >= (result.total ?? result.records.length)) break;
    }
  }
  // Prioritize the latest dates and bound concurrency across months and practices.
  const tasks = [];
  for (const query of queries) {
    for (const source of sources) tasks.push(() => readPageSet(source, query));
  }
  for (let i = 0; i < tasks.length && current(); i += READ_BATCH_SIZE) {
    await Promise.all(tasks.slice(i, i + READ_BATCH_SIZE).map(read => read()));
  }
  return series;
}

function amount(option, row) {
  return option.mode === 'journal' ? 1 : row.amount;
}

function cardsFor(series) {
  return series.map(({ option, rows }) => ({ ...option, records: rows.length,
    value: rows.reduce((sum, row) => sum + amount(option, row), 0) }));
}

function cumulativeCards(series) {
  return series.map(({ option, definition }) => ({ ...option, records: definition.recordCount || 0,
    value: (option.mode === 'journal' ? definition.recordCount : definition.totalValue) || 0 }));
}

// All-practice charts count records, while a custom-only chart uses the
// practice's own unit. Preserve the system summary's independent day count.
function mergeDaily(daily, series, practiceDays, type) {
  const days = new Map((daily || []).map(day => [day.date || day.recordDate, { ...day }]));
  for (const { rows, option } of series) {
    for (const row of rows) {
      const date = row.displayDate;
      if (!days.has(date)) {
        days.set(date, { date, recordCount: 0 });
        practiceDays++;
      }
      const day = days.get(date);
      day.recordCount = (Number(day.recordCount) || 0) + 1;
      if (option.type === type) day.customValue = (day.customValue || 0) + amount(option, row);
    }
  }
  return { daily: [...days.values()], practiceDays };
}

module.exports = { seriesFor, readRange, cardsFor, cumulativeCards, mergeDaily };
