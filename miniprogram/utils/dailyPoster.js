const { getAvatarInitial, getAvatarSource } = require('./avatar.js');

const WIDTH = 750;
const HEIGHT = 1334;
const SCALE = 2;
const DEFAULT_IMAGE = '/images/p1.png';
const QR_IMAGE = '/images/miniP.jpg';
const ASSET_TIMEOUT_MS = 4000;
const CANVAS_TIMEOUT_MS = 4000;
const EXPORT_TIMEOUT_MS = 10000;
const COLORS = {
  paper: '#f5f2ea', card: '#fffefa', ink: '#333d37',
  muted: '#76796e', gold: '#b29764', line: '#eae5da', tint: '#f8f6f0'
};
const DATE_FONT = 'Georgia, "Times New Roman", serif';
const QUOTE_FONT = '"Songti SC", "STSong", "SimSun", serif';

// SDK versions may return Promises as well as invoking supplied callbacks.
function invokeOnce(invoke, success, fail) {
  let received = false;
  const onSuccess = result => {
    if (received) return;
    received = true;
    try { success(result); } catch (error) { fail(error); }
  };
  const onFail = error => {
    if (received) return;
    received = true;
    fail(error);
  };
  try {
    const pending = invoke({ success: onSuccess, fail: onFail });
    if (pending && typeof pending.then === 'function') pending.then(onSuccess, onFail).catch(onFail);
  } catch (error) { onFail(error); }
}

function imageError(message, stage, cause) {
  const error = new Error(message);
  error.code = `DAILY_IMAGE_${stage.toUpperCase()}`;
  error.stage = stage;
  if (cause) {
    error.cause = cause;
    error.nativeMessage = cause.errMsg || cause.message || String(cause);
  }
  return error;
}

function normalizeImagePath(source) {
  // getImageInfo returns package paths without their leading slash on some
  // clients. Canvas Image.src otherwise resolves them relative to pages/daily.
  return /^images\//.test(source) ? `/${source}` : source;
}

function checkCurrent(page) {
  if (page && page._isUnloaded) throw imageError('页面已关闭，请重新打开后保存图片', 'cancelled');
}

function getCanvas(page, wxApi) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const deadline = Date.now() + CANVAS_TIMEOUT_MS;
    const timer = setTimeout(() => finish(imageError('图片画布准备超时，请重试', 'canvas_timeout')), CANVAS_TIMEOUT_MS);
    function finish(error, canvas) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!error && Date.now() >= deadline) error = imageError('图片画布准备超时，请重试', 'canvas_timeout');
      if (error) reject(error);
      else resolve(canvas);
    }
    const query = () => {
      if (settled) return;
      try {
        wxApi.createSelectorQuery().in(page).select('#dailyCanvas').fields({ node: true, size: true }).exec(results => {
          const field = results && results[0];
          const canvas = field && field.node;
          if (!canvas || typeof canvas.getContext !== 'function' || typeof canvas.createImage !== 'function' ||
              field.width === 0 || field.height === 0) {
            finish(imageError('图片画布尚未就绪，请重试', 'canvas_missing', { errMsg: 'dailyCanvas type=2d node missing or has zero layout size' }));
          } else finish(null, canvas);
        });
      } catch (error) { finish(imageError('图片画布准备失败，请重试', 'canvas_query', error)); }
    };
    try {
      if (typeof wxApi.nextTick === 'function') wxApi.nextTick(query);
      else query();
    } catch (error) { finish(imageError('图片画布准备失败，请重试', 'canvas_query', error)); }
  });
}

function loadImage(canvas, source, wxApi) {
  if (!source) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let settled = false;
    let image;
    const deadline = Date.now() + ASSET_TIMEOUT_MS;
    const timer = setTimeout(() => finish(imageError('图片加载超时，请重试', 'asset_timeout')), ASSET_TIMEOUT_MS);
    function finish(error, asset) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (image) { image.onload = null; image.onerror = null; }
      if (error) reject(error);
      else resolve(asset);
    }
    function active() {
      if (settled) return false;
      if (Date.now() >= deadline) { finish(imageError('图片加载超时，请重试', 'asset_timeout')); return false; }
      return true;
    }
    function decode(path) {
      if (!active()) return;
      if (typeof path !== 'string' || !path) { finish(imageError('图片地址不可用，请重试', 'asset_path')); return; }
      try {
        image = canvas.createImage();
        image.onload = () => {
          if (!active()) return;
          if (!(image.width > 0) || !(image.height > 0)) { finish(imageError('图片尺寸不可用，请重试', 'asset_dimensions')); return; }
          finish(null, { image, path: normalizeImagePath(path), width: image.width, height: image.height });
        };
        image.onerror = error => finish(imageError('图片读取失败，请重试', 'asset_decode', error));
        image.src = normalizeImagePath(path);
      } catch (error) { finish(imageError('图片读取失败，请重试', 'asset_decode', error)); }
    }
    function download(url) {
      if (!active()) return;
      if (!url || !wxApi || typeof wxApi.getImageInfo !== 'function') { finish(imageError('图片下载不可用，请重试', 'asset_download')); return; }
      invokeOnce(callbacks => wxApi.getImageInfo({ src: url, ...callbacks }), result => {
        if (active()) decode(result && result.path);
      }, error => finish(imageError('图片下载失败，请重试', 'asset_download', error)));
    }
    if (String(source).startsWith('cloud://')) {
      const cloud = wxApi && wxApi.cloud;
      if (cloud && typeof cloud.downloadFile === 'function') {
        invokeOnce(callbacks => cloud.downloadFile({ fileID: source, ...callbacks }),
          result => { if (active()) decode(result && result.tempFilePath); }, error => finish(imageError('图片下载失败，请重试', 'asset_download', error)));
      } else if (cloud && typeof cloud.getTempFileURL === 'function') {
        invokeOnce(callbacks => cloud.getTempFileURL({ fileList: [source], ...callbacks }), result => {
          if (!active()) return;
          const file = result && result.fileList && result.fileList[0];
          if (!file || (file.status !== undefined && file.status !== 0)) finish(imageError('图片地址不可用，请重试', 'asset_path', file));
          else download(file.tempFileURL);
        }, error => finish(imageError('图片下载失败，请重试', 'asset_download', error)));
      } else finish(imageError('图片下载不可用，请重试', 'asset_download'));
    } else if (/^https?:\/\//i.test(source)) download(source);
    else decode(source);
  });
}

function roundedPath(ctx, x, y, width, height, radius) {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + width - radius, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
  ctx.lineTo(x + width, y + height - radius);
  ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
  ctx.lineTo(x + radius, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function roundedRect(ctx, x, y, width, height, radius, color) {
  roundedPath(ctx, x, y, width, height, radius);
  ctx.fillStyle = color;
  ctx.fill();
}

function text(ctx, value, x, y, size, color = COLORS.ink, align = 'left', family = 'sans-serif') {
  ctx.font = `${size}px ${family}`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = 'top';
  ctx.fillText(String(value == null ? '' : value), x, y);
}

function measure(ctx, value) {
  return ctx.measureText(value).width;
}

function ellipsis(ctx, value, maxWidth) {
  const characters = Array.from(String(value || '').replace(/\s+/g, ' ').trim());
  if (measure(ctx, characters.join('')) <= maxWidth) return characters.join('');
  while (characters.length && measure(ctx, characters.join('') + '…') > maxWidth) characters.pop();
  return characters.join('') + '…';
}

function quoteLines(ctx, value, maxWidth, maxLines) {
  const characters = Array.from(String(value || '静心即是修心，心安即是归处。').replace(/\s+/g, ' ').trim());
  const lines = [];
  while (characters.length) {
    let end = 0, pause = 0;
    while (end < characters.length && measure(ctx, characters.slice(0, end + 1).join('')) <= maxWidth) {
      if (/[，。；：！？,;!?]/.test(characters[end])) pause = end + 1;
      end++;
    }
    if (end === characters.length || lines.length === maxLines - 1) {
      lines.push(ellipsis(ctx, characters.join(''), maxWidth));
      break;
    }
    // 句末只挤进一两个字时，从标点处换行。短句也尽量按完整的分句排成两行。
    if (pause && (end - pause <= 2 || measure(ctx, characters.slice(pause).join('')) <= maxWidth)) {
      end = pause;
    }
    while (end > 1 && /[，。；：！？、）》】」』”’.,;!?]/.test(characters[end])) end--;
    lines.push(characters.splice(0, Math.max(1, end)).join('').trim());
  }
  return lines;
}

function drawFittedImage(ctx, image, x, y, width, height) {
  if (!image || !image.path) return;
  const ratio = Math.min(width / image.width, height / image.height);
  const drawWidth = image.width * ratio;
  const drawHeight = image.height * ratio;
  ctx.drawImage(image.image || image.path, x + (width - drawWidth) / 2, y + (height - drawHeight) / 2, drawWidth, drawHeight);
}

// 与 daily1.wxss 一致。Canvas 阴影按物理像素计算，不跟随 ctx.scale。
function drawCardStack(ctx, main) {
  const centerX = WIDTH / 2, centerY = 501;
  function back(dx, dy, degrees, color) {
    ctx.save();
    ctx.translate(centerX + dx, centerY + dy);
    ctx.rotate(degrees * Math.PI / 180);
    ctx.shadowColor = 'rgba(72, 56, 28, 0.11)';
    ctx.shadowOffsetY = 6 * SCALE;
    ctx.shadowBlur = 20 * SCALE;
    roundedRect(ctx, -148, -215, 296, 430, 15, color);
    ctx.shadowColor = 'transparent';
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(146, 125, 86, 0.10)';
    ctx.stroke();
    ctx.restore();
  }
  back(56, 2, 10, '#f7f4ed');
  back(-40, -58, -9, '#faf8f3');

  const x = centerX - 165, y = centerY - 240;
  ctx.save();
  ctx.shadowColor = 'rgba(65, 49, 22, 0.13)';
  ctx.shadowOffsetY = 10 * SCALE;
  ctx.shadowBlur = 28 * SCALE;
  roundedRect(ctx, x, y, 330, 480, 15, '#ffffff');
  ctx.restore();

  ctx.save();
  roundedPath(ctx, x, y, 330, 480, 15);
  ctx.clip();
  drawFittedImage(ctx, main, x, y, 330, 480);
  ctx.restore();
}

function drawLotus(ctx, x, y) {
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.quadraticCurveTo(x - 11, y + 11, x, y + 22);
  ctx.quadraticCurveTo(x + 11, y + 11, x, y);
  for (const side of [-1, 1]) {
    ctx.moveTo(x + side * 22, y + 13);
    ctx.quadraticCurveTo(x + side * 6, y + 13, x + side * 3, y + 26);
    ctx.quadraticCurveTo(x + side * 19, y + 26, x + side * 22, y + 13);
  }
  ctx.fillStyle = COLORS.gold;
  ctx.fill();
}

function drawAvatar(ctx, image, nickname) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(112, 999, 32, 0, Math.PI * 2);
  ctx.clip();
  if (image) {
    const edge = Math.min(image.width, image.height);
    ctx.drawImage(image.image || image.path, (image.width - edge) / 2, (image.height - edge) / 2, edge, edge, 80, 967, 64, 64);
  } else {
    ctx.fillStyle = COLORS.gold;
    ctx.fillRect(80, 967, 64, 64);
    text(ctx, getAvatarInitial(nickname), 112, 984, 30, '#ffffff', 'center');
  }
  ctx.restore();
}

function safeCount(value) {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

function drawDailyPoster(ctx, snapshot, assets = {}) {
  const data = snapshot || {};
  const main = assets.main || { path: DEFAULT_IMAGE, width: 495, height: 720 };
  ctx.fillStyle = COLORS.paper;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  roundedRect(ctx, 32, 32, 686, 1180, 28, COLORS.card);
  ctx.fillStyle = '#daceb5';
  ctx.fillRect(252, 81, 54, 1);
  ctx.fillRect(444, 81, 54, 1);
  text(ctx, '静 心 卡', WIDTH / 2, 69, 23, '#947746', 'center');
  text(ctx, String(data.day || '').padStart(2, '0'), 76, 105, 88, COLORS.ink, 'left', DATE_FONT);
  text(ctx, data.month || '', 192, 115, 30, COLORS.ink, 'left', DATE_FONT);
  text(ctx, `${data.year || ''} 年`, 193, 158, 22, COLORS.muted);
  text(ctx, data.weekDay || '', 670, 117, 26, COLORS.ink, 'right');
  ctx.font = '22px sans-serif';
  text(ctx, ellipsis(ctx, data.lunarDate, 235), 670, 158, 22, COLORS.muted, 'right');

  drawCardStack(ctx, main);
  ctx.font = `28px ${QUOTE_FONT}`;
  const lines = quoteLines(ctx, data.wisdomQuote, 548, 4);
  const firstLine = lines.length === 4 ? 770 : 852 - (lines.length - 1) * 22;
  if (lines.length < 4) drawLotus(ctx, WIDTH / 2, firstLine - 47);
  lines.forEach((line, index) => text(ctx, line, WIDTH / 2, firstLine + index * 43, 28, '#3e493e', 'center', QUOTE_FONT));

  ctx.fillStyle = COLORS.line;
  ctx.fillRect(80, 950, 590, 1);
  if (data.isSharedView && data.session) {
    ctx.font = '30px sans-serif';
    text(ctx, ellipsis(ctx, data.session.name, 590), WIDTH / 2, 977, 30, COLORS.ink, 'center');
    text(ctx, `${data.session.dateLabel} ${data.session.timeLabel} 收坐`, WIDTH / 2, 1020, 22, COLORS.muted, 'center');
    text(ctx, `静坐 ${data.session.minutes} 分钟`, WIDTH / 2, 1073, 38, COLORS.ink, 'center');
    text(ctx, '把这一刻的安静，分享给你', WIDTH / 2, 1140, 22, '#947746', 'center');
  } else if (data.isSharedView) {
    text(ctx, '一张静心卡，一份安静', WIDTH / 2, 1022, 30, COLORS.ink, 'center');
    text(ctx, '愿你在忙碌里，也有片刻安住。', WIDTH / 2, 1080, 23, COLORS.muted, 'center');
  } else {
    drawAvatar(ctx, assets.avatar, data.userName);
    ctx.font = '21px sans-serif';
    const badge = ellipsis(ctx, data.highestLevelBadge && data.highestLevelBadge.name, 158);
    const badgeWidth = badge ? measure(ctx, badge) + 32 : 0;
    if (badge) {
      roundedRect(ctx, 670 - badgeWidth, 976, badgeWidth, 46, 23, '#f7f1e4');
      text(ctx, badge, 654, 988, 21, '#876c3b', 'right');
    }
    ctx.font = '27px sans-serif';
    text(ctx, ellipsis(ctx, data.userName || '静心者', 482 - badgeWidth), 164, 985, 27);

    roundedRect(ctx, 80, 1051, 590, 124, 16, COLORS.tint);
    ctx.fillStyle = '#e2ddcf';
    ctx.fillRect(375, 1085, 1, 56);
    text(ctx, `${safeCount(data.totalCount)} 次`, 228, 1071, 36, COLORS.ink, 'center');
    text(ctx, '今日静坐', 228, 1128, 22, COLORS.muted, 'center');
    text(ctx, `${safeCount(data.totalMinutes)} 分钟`, 522, 1071, 36, COLORS.ink, 'center');
    text(ctx, '本次静坐', 522, 1128, 22, COLORS.muted, 'center');
  }

  text(ctx, '觉察计时器', 64, 1242, 25, COLORS.ink);
  text(ctx, '每天，留一点时间给自己', 64, 1283, 21, COLORS.muted);
  const qr = assets.qr || { path: QR_IMAGE, width: 344, height: 344 };
  // Blend the QR's white paper into the footer without changing its dark marks.
  ctx.save();
  ctx.globalCompositeOperation = 'multiply';
  drawFittedImage(ctx, qr, 588, 1224, 100, 100);
  ctx.restore();
}

function exportImage(canvas, wxApi) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const deadline = Date.now() + EXPORT_TIMEOUT_MS;
    const timer = setTimeout(() => finish(imageError('图片导出超时，请重试', 'export_timeout')), EXPORT_TIMEOUT_MS);
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!error && Date.now() >= deadline) error = imageError('图片导出超时，请重试', 'export_timeout');
      if (error || !result || !result.tempFilePath) reject(error || imageError('图片导出失败，请重试', 'export_result', result));
      else resolve(result.tempFilePath);
    }
    // type=2d draws synchronously; legacy ctx.draw/canvasId cannot export it.
    // Omitting crop dimensions exports the entire physical backing store.
    invokeOnce(callbacks => wxApi.canvasToTempFilePath({
      canvas, destWidth: WIDTH * SCALE, destHeight: HEIGHT * SCALE, fileType: 'png', ...callbacks
    }), result => finish(null, result), error => finish(imageError('图片导出失败，请重试', 'export', error)));
  });
}

function releaseCanvas(canvas) {
  // The exported file owns its pixels after the native export callback. Release
  // this temporary surface so a native-layer visibility regression cannot leave
  // the full-size export painted over the page. Keep the WXML/CSS size intact.
  try {
    const ctx = canvas.getContext('2d');
    if (ctx && typeof ctx.clearRect === 'function') ctx.clearRect(0, 0, canvas.width, canvas.height);
  } catch (_) {}
  try { canvas.width = 1; } catch (_) {}
  try { canvas.height = 1; } catch (_) {}
}

async function generateDailyPoster(page, data, wxApi = wx) {
  checkCurrent(page);
  if (!wxApi || typeof wxApi.createSelectorQuery !== 'function' || typeof wxApi.canvasToTempFilePath !== 'function') {
    throw imageError('暂时无法保存图片，请更新微信后重试', 'unsupported');
  }
  // Callers can continue receiving image/wisdom updates while this frozen
  // snapshot is loading. Export always represents the requested daily card.
  const snapshot = { ...(data || {}), highestLevelBadge: data && data.highestLevelBadge ? { ...data.highestLevelBadge } : null };
  const canvas = await getCanvas(page, wxApi);
  try {
    checkCurrent(page);
    const [main, avatar, qr] = await Promise.all([
      loadImage(canvas, snapshot.displayImage || DEFAULT_IMAGE, wxApi).catch(error => {
        if (!snapshot.displayImage || normalizeImagePath(snapshot.displayImage) === DEFAULT_IMAGE) throw error;
        return loadImage(canvas, DEFAULT_IMAGE, wxApi).catch(fallbackError => {
          fallbackError.originalAssetError = error;
          throw fallbackError;
        });
      }),
      snapshot.isSharedView ? null : loadImage(canvas, getAvatarSource(snapshot.userAvatar), wxApi).catch(() => null),
      loadImage(canvas, QR_IMAGE, wxApi)
    ]);
    checkCurrent(page);
    try {
      canvas.width = WIDTH * SCALE;
      canvas.height = HEIGHT * SCALE;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('CanvasRenderingContext2D is unavailable');
      ctx.scale(SCALE, SCALE);
      drawDailyPoster(ctx, snapshot, { main, avatar, qr });
    } catch (error) { throw imageError('图片绘制失败，请重试', 'draw', error); }
    const path = await exportImage(canvas, wxApi);
    checkCurrent(page);
    return path;
  } finally {
    releaseCanvas(canvas);
  }
}

module.exports = { generateDailyPoster, drawDailyPoster, WIDTH, HEIGHT };
