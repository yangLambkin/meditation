const dateUtil = require('../../../utils/dateUtil.js');
const lunarUtil = require('../../../utils/lunar.js');
const catalog = require('../../../utils/instantSceneCatalog.js');
const { getAvatarInitial, getAvatarSource } = require('../../../utils/avatar.js');

const DEFAULT_QUOTE = '在日常场景里，一次次回到当下。';
const MAX_TOP_SCENES = 6;
const MAX_NICKNAME_LENGTH = 20;
const MAX_BADGE_LENGTH = 16;
const MAX_SCENE_NAME_LENGTH = 12;
const MAX_QUOTE_LENGTH = 64;
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const VALID_ICON_KEYS = new Set(catalog.ICON_OPTIONS.map(item => item.key));
const PRESET_BY_KEY = new Map(catalog.PRESET_SCENES.map(item => [item.sceneKey, item]));

function cleanText(value, maxLength, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return Array.from(cleaned).slice(0, maxLength).join('');
}

function safeNonNegativeInt(value, max = 9999999) {
  if (value === undefined || value === null || value === '') return 0;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.min(max, Math.floor(num));
}

function parseOptionalInt(value, max = 9999999) {
  if (value === undefined || value === null || value === '') return null;
  if (!/^\d+$/.test(String(value).trim())) return null;
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 0 || num > max) return null;
  return num;
}

function decodePrefixedText(value, prefix, maxLength) {
  if (typeof value !== 'string' || !value) return '';
  const rawPrefix = `${prefix}:`;
  const encodedPrefixRe = new RegExp(`^${prefix}%3a`, 'i');
  if (value.startsWith(rawPrefix)) {
    return cleanText(value.slice(rawPrefix.length), maxLength);
  }
  if (encodedPrefixRe.test(value)) {
    try {
      return cleanText(decodeURIComponent(value).slice(rawPrefix.length), maxLength);
    } catch (_) {
      return '';
    }
  }
  try {
    return cleanText(decodeURIComponent(value), maxLength);
  } catch (_) {
    return cleanText(value, maxLength);
  }
}

function decodeRawOnce(value) {
  if (typeof value !== 'string' || !value) return '';
  if (/%[0-9a-fA-F]{2}/.test(value)) {
    try { return decodeURIComponent(value); } catch (_) { return value; }
  }
  return value;
}

function getDateParts(date) {
  if (!dateUtil.isDateLabel(date)) {
    return { date: '', year: '', monthNum: '', dayNum: '', dateLabel: '', dateWeek: '', lunarDate: '' };
  }
  const [year, month, day] = date.split('-').map(Number);
  const utc = new Date(Date.parse(`${date}T00:00:00Z`));
  const dateWeek = WEEKDAYS[utc.getUTCDay()] || '';
  let lunarDate = '';
  try {
    lunarDate = lunarUtil.getLunarDate(new Date(year, month - 1, day, 12)) || '';
  } catch (_) {
    lunarDate = '';
  }
  return {
    date,
    year: String(year),
    monthNum: String(month),
    dayNum: String(day),
    dayPadded: String(day).padStart(2, '0'),
    dateLabel: `${month}月${day}日`,
    dateWeek,
    lunarDate
  };
}

function buildMiniCells(litCells, effectiveMaxCells) {
  const max = Math.max(1, safeNonNegativeInt(effectiveMaxCells, 999) || 1);
  const lit = Math.min(max, safeNonNegativeInt(litCells, 999));
  if (max <= 10) {
    const cells = [];
    for (let i = 0; i < max; i++) cells.push(i < lit ? 1 : 0);
    return cells;
  }
  const totalPips = 10;
  let litPips = Math.round((lit / max) * totalPips);
  if (lit > 0 && litPips === 0) litPips = 1;
  litPips = Math.min(totalPips, litPips);
  const cells = [];
  for (let i = 0; i < totalPips; i++) cells.push(i < litPips ? 1 : 0);
  return cells;
}

function decorateTopScene(scene) {
  const lit = safeNonNegativeInt(scene.litCells, 999);
  const rawMax = safeNonNegativeInt(scene.maxCells || scene.effectiveMaxCells || lit || 1, 999) || 1;
  const effectiveMax = Math.max(rawMax, lit);
  const iconKey = VALID_ICON_KEYS.has(scene.iconKey) ? scene.iconKey : 'spark';
  return {
    sceneKey: typeof scene.sceneKey === 'string' ? scene.sceneKey : '',
    name: cleanText(scene.name, MAX_SCENE_NAME_LENGTH, '觉察场景'),
    iconKey,
    iconSrc: catalog.iconPath(iconKey),
    isPreset: PRESET_BY_KEY.has(scene.sceneKey) && !scene.isCustom && scene.name === PRESET_BY_KEY.get(scene.sceneKey).name,
    litCells: lit,
    maxCells: rawMax,
    effectiveMaxCells: effectiveMax,
    cells: buildMiniCells(lit, effectiveMax)
  };
}

function extractTopScenes(rawDay) {
  const combined = []
    .concat(Array.isArray(rawDay && rawDay.scenes) ? rawDay.scenes : [])
    .concat(Array.isArray(rawDay && rawDay.hiddenRecordedItems) ? rawDay.hiddenRecordedItems : [])
    .filter(item => item && safeNonNegativeInt(item.litCells, 999) > 0);
  combined.sort((a, b) => {
    const diff = safeNonNegativeInt(b.litCells, 999) - safeNonNegativeInt(a.litCells, 999);
    if (diff !== 0) return diff;
    const orderDiff = (Number(a.sortOrder) || 999) - (Number(b.sortOrder) || 999);
    if (orderDiff !== 0) return orderDiff;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
  const topScenes = combined.slice(0, MAX_TOP_SCENES).map(decorateTopScene);
  return {
    topScenes,
    extraActiveScenes: Math.max(0, combined.length - topScenes.length)
  };
}

function buildShareSnapshot({
  rawDay,
  date,
  today,
  userName,
  userAvatar,
  highestLevelBadge,
  quote = '',
  isSharedView = false
} = {}) {
  const targetDate = (rawDay && rawDay.date) || date || today || '';
  const parts = getDateParts(targetDate);
  const isPastDate = !!(parts.date && dateUtil.isDateLabel(today) && parts.date < today);
  const totalLitCells = safeNonNegativeInt(rawDay && rawDay.totalLitCells);
  const visibleCapacity = safeNonNegativeInt(rawDay && rawDay.visibleCapacity);
  const progressPercent = visibleCapacity > 0
    ? Math.min(100, Math.round((totalLitCells / visibleCapacity) * 100))
    : (totalLitCells > 0 ? 100 : 0);
  const activeSceneCount = safeNonNegativeInt(rawDay && rawDay.activeSceneCount);
  const legacyCount = safeNonNegativeInt(rawDay && rawDay.legacySummary && rawDay.legacySummary.totalCount);
  const { topScenes, extraActiveScenes } = extractTopScenes(rawDay);
  const cleanName = cleanText(userName, MAX_NICKNAME_LENGTH, '觉察者');
  const avatarSource = isSharedView ? '' : getAvatarSource(userAvatar);
  const badgeName = highestLevelBadge && typeof highestLevelBadge.name === 'string'
    ? cleanText(highestLevelBadge.name, MAX_BADGE_LENGTH)
    : '';
  const safeQuote = cleanText(quote, MAX_QUOTE_LENGTH, DEFAULT_QUOTE);

  return {
    isSharedView: !!isSharedView,
    date: parts.date,
    year: parts.year,
    monthNum: parts.monthNum,
    dayNum: parts.dayNum,
    dayPadded: parts.dayPadded || '',
    dateLabel: parts.dateLabel || parts.date,
    dateWeek: parts.dateWeek,
    lunarDate: parts.lunarDate,
    isPastDate,
    userName: cleanName,
    userInitial: getAvatarInitial(cleanName),
    userAvatar: avatarSource,
    badgeName,
    totalLitCells,
    visibleCapacity,
    progressPercent,
    activeSceneCount,
    legacyCount,
    topScenes,
    extraActiveScenes,
    quote: safeQuote
  };
}

function encodeTopScenes(topScenes) {
  if (!Array.isArray(topScenes) || !topScenes.length) return '';
  return topScenes.slice(0, MAX_TOP_SCENES).map(scene => {
    const lit = safeNonNegativeInt(scene.litCells, 999);
    const max = safeNonNegativeInt(scene.maxCells || scene.effectiveMaxCells, 999) || lit || 1;
    if (scene.isPreset && PRESET_BY_KEY.has(scene.sceneKey)) {
      return `p:${scene.sceneKey}:${lit}:${max}`;
    }
    const iconKey = VALID_ICON_KEYS.has(scene.iconKey) ? scene.iconKey : 'spark';
    const safeName = cleanText(scene.name, MAX_SCENE_NAME_LENGTH, '觉察').replace(/[~:|]/g, ' ');
    return `c:${iconKey}:${safeName}:${lit}:${max}`;
  }).join('~');
}

function decodeTopScenes(raw) {
  if (typeof raw !== 'string' || !raw) return [];
  const decoded = decodeRawOnce(raw);
  const tokens = decoded.split('~').slice(0, MAX_TOP_SCENES);
  const result = [];
  for (const token of tokens) {
    if (!token) continue;
    const parts = token.split(':');
    if (parts[0] === 'p' && parts.length === 4) {
      const preset = PRESET_BY_KEY.get(parts[1]);
      const lit = parseOptionalInt(parts[2], 999);
      const max = parseOptionalInt(parts[3], 999);
      if (preset && lit !== null && lit > 0 && max !== null && max > 0) {
        result.push(decorateTopScene({
          sceneKey: preset.sceneKey,
          name: preset.name,
          iconKey: preset.iconKey,
          isCustom: false,
          litCells: lit,
          maxCells: max,
          effectiveMaxCells: Math.max(max, lit)
        }));
      }
    } else if (parts[0] === 'c' && parts.length >= 5) {
      const iconKey = VALID_ICON_KEYS.has(parts[1]) ? parts[1] : 'spark';
      const max = parseOptionalInt(parts[parts.length - 1], 999);
      const lit = parseOptionalInt(parts[parts.length - 2], 999);
      const name = cleanText(parts.slice(2, -2).join(':'), MAX_SCENE_NAME_LENGTH);
      if (name && lit !== null && lit > 0 && max !== null && max > 0) {
        result.push(decorateTopScene({
          sceneKey: `shared_${result.length}_${iconKey}`,
          name,
          iconKey,
          isCustom: true,
          litCells: lit,
          maxCells: max,
          effectiveMaxCells: Math.max(max, lit)
        }));
      }
    }
  }
  return result;
}

/**
 * Only non-sensitive display stats travel in share URLs.
 * openid, studentNumber, avatar URLs, and personal reflections are never included.
 */
function buildShareQuery(snapshot = {}) {
  const params = ['shared=1'];
  if (dateUtil.isDateLabel(snapshot.date)) params.push(`d=${encodeURIComponent(snapshot.date)}`);
  if (snapshot.isPastDate) params.push('past=1');
  params.push(`n=${encodeURIComponent(`n1:${cleanText(snapshot.userName, MAX_NICKNAME_LENGTH, '觉察者')}`)}`);
  if (snapshot.badgeName) params.push(`b=${encodeURIComponent(`b1:${cleanText(snapshot.badgeName, MAX_BADGE_LENGTH)}`)}`);
  params.push(`tc=${safeNonNegativeInt(snapshot.totalLitCells)}`);
  params.push(`cap=${safeNonNegativeInt(snapshot.visibleCapacity)}`);
  params.push(`sc=${safeNonNegativeInt(snapshot.activeSceneCount)}`);
  if (snapshot.legacyCount > 0) params.push(`lg=${safeNonNegativeInt(snapshot.legacyCount)}`);
  const encodedTop = encodeTopScenes(snapshot.topScenes);
  if (encodedTop) params.push(`top=${encodeURIComponent(encodedTop)}`);
  if (snapshot.extraActiveScenes > 0) params.push(`ex=${safeNonNegativeInt(snapshot.extraActiveScenes, 999)}`);
  let query = params.join('&');
  if (snapshot.quote && snapshot.quote !== DEFAULT_QUOTE) {
    const qParam = `q=${encodeURIComponent(`q1:${cleanText(snapshot.quote, MAX_QUOTE_LENGTH)}`)}`;
    if (query.length + 1 + qParam.length <= 1200) {
      query = `${query}&${qParam}`;
    }
  }
  return query;
}

function readSharePayload(options = {}) {
  const rawDate = decodeRawOnce(options.d || '');
  const date = dateUtil.isDateLabel(rawDate) ? rawDate : '';
  const parts = getDateParts(date);
  const userName = decodePrefixedText(options.n, 'n1', MAX_NICKNAME_LENGTH) || '觉察者';
  const badgeName = decodePrefixedText(options.b, 'b1', MAX_BADGE_LENGTH);
  const totalLitCells = parseOptionalInt(options.tc) || 0;
  const visibleCapacity = parseOptionalInt(options.cap) || 0;
  const activeSceneCount = parseOptionalInt(options.sc, 999) || 0;
  const legacyCount = parseOptionalInt(options.lg) || 0;
  const progressPercent = visibleCapacity > 0
    ? Math.min(100, Math.round((totalLitCells / visibleCapacity) * 100))
    : (totalLitCells > 0 ? 100 : 0);

  const topScenes = decodeTopScenes(options.top);
  const extraActiveScenes = parseOptionalInt(options.ex, 999) || 0;
  const quote = decodePrefixedText(options.q, 'q1', MAX_QUOTE_LENGTH) || DEFAULT_QUOTE;

  return {
    isSharedView: true,
    date: parts.date,
    year: parts.year,
    monthNum: parts.monthNum,
    dayNum: parts.dayNum,
    dayPadded: parts.dayPadded || '',
    dateLabel: parts.dateLabel || '',
    dateWeek: parts.dateWeek,
    lunarDate: parts.lunarDate,
    isPastDate: options.past === '1',
    userName,
    userInitial: getAvatarInitial(userName),
    userAvatar: '',
    badgeName,
    totalLitCells,
    visibleCapacity,
    progressPercent,
    activeSceneCount,
    legacyCount,
    topScenes,
    extraActiveScenes,
    quote
  };
}

function buildShareTitle(snapshot = {}) {
  const name = cleanText(snapshot.userName, MAX_NICKNAME_LENGTH, '觉察者');
  const total = safeNonNegativeInt(snapshot.totalLitCells);
  if (total > 0) {
    const dayPrefix = snapshot.isPastDate && snapshot.dateLabel ? snapshot.dateLabel : '今日';
    return `${name} · ${dayPrefix}即刻觉察 ${total} 次`;
  }
  return `${name} 的即刻觉察`;
}

module.exports = {
  DEFAULT_QUOTE,
  MAX_TOP_SCENES,
  buildShareSnapshot,
  buildShareQuery,
  readSharePayload,
  buildShareTitle,
  buildMiniCells
};
