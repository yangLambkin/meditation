const DEFAULT_MAX_CELLS = 10;
const MAX_ALLOWED_CELLS = 20;
const MAX_CUSTOM_SCENES = 50;

const CATEGORY_LABELS = Object.freeze({
  high: '高频日常',
  medium: '中频与特定',
  challenge: '进阶挑战',
  custom: '自定义场景'
});

const PRESET_SCENES = Object.freeze([
  { sceneKey: 'washing', name: '刷牙洗漱', iconKey: 'washing', category: 'high', defaultOrder: 0, maxCells: 10 },
  { sceneKey: 'eating', name: '吃饭', iconKey: 'eating', category: 'high', defaultOrder: 1, maxCells: 10 },
  { sceneKey: 'walking', name: '走路', iconKey: 'walking', category: 'high', defaultOrder: 2, maxCells: 10 },
  { sceneKey: 'work', name: '工作', iconKey: 'work', category: 'high', defaultOrder: 3, maxCells: 10 },
  { sceneKey: 'video', name: '看视频', iconKey: 'video', category: 'high', defaultOrder: 4, maxCells: 10 },
  { sceneKey: 'talk', name: '谈话', iconKey: 'talk', category: 'high', defaultOrder: 5, maxCells: 10 },
  { sceneKey: 'bedtime_scan', name: '睡前扫描', iconKey: 'bedtime_scan', category: 'high', defaultOrder: 6, maxCells: 10 },
  { sceneKey: 'chores', name: '做家务', iconKey: 'chores', category: 'high', defaultOrder: 7, maxCells: 10 },
  { sceneKey: 'focus', name: '专注', iconKey: 'focus', category: 'medium', defaultOrder: 8, maxCells: 10 },
  { sceneKey: 'busy', name: '忙碌场景', iconKey: 'busy', category: 'medium', defaultOrder: 9, maxCells: 10 },
  { sceneKey: 'outing', name: '外出活动', iconKey: 'outing', category: 'medium', defaultOrder: 10, maxCells: 10 },
  { sceneKey: 'exercise', name: '运动', iconKey: 'exercise', category: 'medium', defaultOrder: 11, maxCells: 10 },
  { sceneKey: 'parenting', name: '带娃', iconKey: 'parenting', category: 'medium', defaultOrder: 12, maxCells: 10 },
  { sceneKey: 'copying_sutra', name: '抄经', iconKey: 'copying_sutra', category: 'medium', defaultOrder: 13, maxCells: 10 },
  { sceneKey: 'streak_3h', name: '连续3小时', iconKey: 'streak_3h', category: 'challenge', defaultOrder: 14, maxCells: 10 },
  { sceneKey: 'streak_24h', name: '连续24小时', iconKey: 'streak_24h', category: 'challenge', defaultOrder: 15, maxCells: 10 }
].map(item => Object.freeze({ ...item, defaultName: item.name, isCustom: false, isHidden: false, isDeleted: false, sortOrder: item.defaultOrder })));

const ICON_OPTIONS = Object.freeze([
  { key: 'washing', label: '洗漱' },
  { key: 'eating', label: '吃饭' },
  { key: 'walking', label: '走路' },
  { key: 'work', label: '工作' },
  { key: 'video', label: '视频' },
  { key: 'talk', label: '谈话' },
  { key: 'bedtime_scan', label: '睡前' },
  { key: 'chores', label: '家务' },
  { key: 'focus', label: '专注' },
  { key: 'busy', label: '忙碌' },
  { key: 'outing', label: '外出' },
  { key: 'exercise', label: '运动' },
  { key: 'parenting', label: '带娃' },
  { key: 'copying_sutra', label: '抄经' },
  { key: 'streak_3h', label: '计时' },
  { key: 'streak_24h', label: '昼夜' },
  { key: 'spark', label: '觉察' },
  { key: 'tea', label: '饮茶' },
  { key: 'book', label: '阅读' },
  { key: 'phone', label: '手机' },
  { key: 'drive', label: '出行' },
  { key: 'heart', label: '情绪' },
  { key: 'music', label: '听觉' },
  { key: 'leaf', label: '自然' }
].map(item => Object.freeze(item)));

const VALID_ICON_KEYS = new Set(ICON_OPTIONS.map(item => item.key));

function iconPath(iconKey) {
  const safe = VALID_ICON_KEYS.has(iconKey) ? iconKey : 'spark';
  return `/images/instant/${safe}.svg`;
}

module.exports = {
  DEFAULT_MAX_CELLS,
  MAX_ALLOWED_CELLS,
  MAX_CUSTOM_SCENES,
  CATEGORY_LABELS,
  PRESET_SCENES,
  ICON_OPTIONS,
  iconPath
};
