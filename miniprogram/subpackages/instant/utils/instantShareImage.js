const COVER_WIDTH = 500;
const COVER_HEIGHT = 400;
const SCALE = 2;
const COVER_TIMEOUT_MS = 2000;

const COLORS = {
  paper: '#f5f2ea',
  card: '#fffefa',
  warmBg: '#faf7f0',
  warmBorder: '#e5d9c2',
  pillBg: '#f3ecdd',
  pillBorder: '#dfd2b8',
  pillText: '#8b6e3b',
  track: '#ece3d2',
  goldLight: '#cbb383',
  gold: '#9c8050',
  goldMuted: '#8b744d',
  ink: '#354152',
  muted: '#7a8493',
  subtle: '#99a1ae',
  line: '#ece3d2'
};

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

function shareImageError(message, stage, cause) {
  const error = new Error(message);
  error.code = `INSTANT_SHARE_${stage.toUpperCase()}`;
  error.stage = stage;
  if (cause) {
    error.cause = cause;
    error.nativeMessage = cause.errMsg || cause.message || String(cause);
  }
  return error;
}

function checkCurrent(page) {
  if (page && page._isUnloaded) throw shareImageError('页面已关闭', 'cancelled');
}

function roundedPath(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function roundedRect(ctx, x, y, width, height, radius, fill, stroke, lineWidth = 1) {
  roundedPath(ctx, x, y, width, height, radius);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function drawText(ctx, value, x, y, size, color = COLORS.ink, align = 'left', family = 'sans-serif', weight = 'normal') {
  ctx.font = weight && weight !== 'normal' ? `${weight} ${size}px ${family}` : `${size}px ${family}`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = 'top';
  ctx.fillText(String(value == null ? '' : value), x, y);
}

function measure(ctx, value) {
  return ctx.measureText(String(value == null ? '' : value)).width;
}

function ellipsis(ctx, value, maxWidth) {
  const characters = Array.from(String(value || '').replace(/\s+/g, ' ').trim());
  if (!characters.length) return '';
  if (measure(ctx, characters.join('')) <= maxWidth) return characters.join('');
  while (characters.length && measure(ctx, characters.join('') + '…') > maxWidth) characters.pop();
  return characters.join('') + '…';
}

function drawProgressBar(ctx, x, y, width, height, percent) {
  const r = height / 2;
  roundedRect(ctx, x, y, width, height, r, COLORS.track);
  const ratio = Math.max(0, Math.min(1, Number(percent || 0) / 100));
  if (ratio <= 0) return;
  const fillWidth = Math.max(height, Math.round(width * ratio));
  ctx.save();
  roundedPath(ctx, x, y, width, height, r);
  ctx.clip();
  let fill = COLORS.gold;
  if (typeof ctx.createLinearGradient === 'function') {
    const gradient = ctx.createLinearGradient(x, y, x + fillWidth, y);
    gradient.addColorStop(0, COLORS.goldLight);
    gradient.addColorStop(1, COLORS.gold);
    fill = gradient;
  }
  roundedRect(ctx, x, y, fillWidth, height, r, fill);
  ctx.restore();
}

function safeInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

function drawInstantShareCover(ctx, snapshot = {}) {
  const data = snapshot || {};
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = COLORS.paper;
  ctx.fillRect(0, 0, COVER_WIDTH, COVER_HEIGHT);
  roundedRect(ctx, 20, 20, 460, 360, 20, COLORS.card, COLORS.warmBorder, 1);

  const tagText = '即刻觉察';
  ctx.font = '15px sans-serif';
  const tagWidth = measure(ctx, tagText) + 22;
  roundedRect(ctx, 456 - tagWidth, 46, tagWidth, 30, 15, COLORS.pillBg, COLORS.pillBorder, 1);
  drawText(ctx, tagText, 456 - tagWidth / 2, 53, 15, COLORS.pillText, 'center');

  ctx.font = '600 24px sans-serif';
  drawText(ctx, ellipsis(ctx, data.userName || '觉察者', 376 - tagWidth), 44, 44, 24, COLORS.ink, 'left', 'sans-serif', '600');
  const dateInfo = [data.dateLabel, data.dateWeek, data.isPastDate ? '往期' : ''].filter(Boolean).join(' · ') || '日常觉察记录';
  ctx.font = '16px sans-serif';
  drawText(ctx, ellipsis(ctx, dateInfo, 376 - tagWidth), 44, 79, 16, COLORS.goldMuted);

  ctx.fillStyle = COLORS.line;
  ctx.fillRect(44, 114, 412, 1);

  const totalLit = safeInt(data.totalLitCells);
  const capacity = safeInt(data.visibleCapacity);
  const progress = Math.max(0, Math.min(100, Number(data.progressPercent || 0)));
  const activeCount = safeInt(data.activeSceneCount);
  const dayLabel = data.isPastDate ? '当日觉察' : '今日觉察';
  drawText(ctx, dayLabel, 44, 134, 17, COLORS.goldMuted);
  const totalText = String(totalLit);
  ctx.font = '600 42px sans-serif';
  const totalWidth = measure(ctx, totalText);
  drawText(ctx, totalText, 44, 160, 42, COLORS.gold, 'left', 'sans-serif', '600');
  const denom = capacity > 0 ? ` / ${capacity} 次` : ' 次';
  drawText(ctx, denom, 44 + totalWidth, 180, 17, COLORS.goldMuted);
  drawProgressBar(ctx, 44, 214, 188, 9, progress);

  ctx.fillStyle = COLORS.line;
  ctx.fillRect(250, 136, 1, 90);

  drawText(ctx, '覆盖场景', 272, 134, 17, COLORS.goldMuted);
  drawText(ctx, `${activeCount} 个`, 272, 164, 34, COLORS.ink, 'left', 'sans-serif', '600');
  drawText(ctx, capacity > 0 ? `完成度 ${progress}%` : '保持觉察', 272, 208, 16, COLORS.subtle);

  const topScenes = Array.isArray(data.topScenes) ? data.topScenes.slice(0, 3) : [];
  if (topScenes.length) {
    let cursorX = 44;
    const maxX = 456;
    for (const scene of topScenes) {
      const labelText = `${ellipsis(ctx, scene.name, 90)} ${safeInt(scene.litCells)}`;
      ctx.font = '16px sans-serif';
      const pillW = Math.min(maxX - cursorX, measure(ctx, labelText) + 26);
      if (pillW < 64) break;
      roundedRect(ctx, cursorX, 256, pillW, 38, 19, COLORS.warmBg, COLORS.warmBorder, 1);
      drawText(ctx, ellipsis(ctx, labelText, pillW - 20), cursorX + pillW / 2, 267, 16, COLORS.ink, 'center');
      cursorX += pillW + 10;
    }
  } else {
    ctx.font = '17px sans-serif';
    drawText(ctx, ellipsis(ctx, data.quote || '在日常场景里，一次次回到当下。', 412), 44, 265, 17, COLORS.subtle);
  }

  ctx.fillStyle = COLORS.line;
  ctx.fillRect(44, 318, 412, 1);
  drawText(ctx, '静坐觉察', 44, 338, 17, COLORS.muted);
  drawText(ctx, '查看觉察记录 →', 456, 338, 17, COLORS.gold, 'right');
}

function getCanvas(page, selector, wxApi, timeoutMs = COVER_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const deadline = Date.now() + timeoutMs;
    const timer = setTimeout(() => finish(shareImageError('画布准备超时', 'canvas_timeout')), timeoutMs);
    function finish(error, canvas) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!error && Date.now() >= deadline) error = shareImageError('画布准备超时', 'canvas_timeout');
      if (error) reject(error);
      else resolve(canvas);
    }
    const query = () => {
      if (settled) return;
      try {
        checkCurrent(page);
        wxApi.createSelectorQuery().in(page).select(selector).fields({ node: true, size: true }).exec(results => {
          const field = results && results[0];
          const canvas = field && field.node;
          if (!canvas || typeof canvas.getContext !== 'function' || field.width === 0 || field.height === 0) {
            finish(shareImageError('画布尚未就绪', 'canvas_missing'));
          } else {
            finish(null, canvas);
          }
        });
      } catch (error) {
        finish(error && error.stage ? error : shareImageError('画布准备失败', 'canvas_query', error));
      }
    };
    try {
      if (typeof wxApi.nextTick === 'function') wxApi.nextTick(query);
      else query();
    } catch (error) {
      finish(shareImageError('画布准备失败', 'canvas_query', error));
    }
  });
}

function exportCanvas(canvas, width, height, wxApi, timeoutMs = COVER_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const deadline = Date.now() + timeoutMs;
    const timer = setTimeout(() => finish(shareImageError('图片导出超时', 'export_timeout')), timeoutMs);
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!error && Date.now() >= deadline) error = shareImageError('图片导出超时', 'export_timeout');
      if (error || !result || !result.tempFilePath) {
        reject(error || shareImageError('图片导出失败', 'export_result', result));
      } else {
        resolve(result.tempFilePath);
      }
    }
    invokeOnce(callbacks => wxApi.canvasToTempFilePath({
      canvas, destWidth: width * SCALE, destHeight: height * SCALE, fileType: 'png', ...callbacks
    }), result => finish(null, result), error => finish(shareImageError('图片导出失败', 'export', error)));
  });
}

function releaseCanvas(canvas) {
  try {
    const ctx = canvas.getContext('2d');
    if (ctx && typeof ctx.clearRect === 'function') ctx.clearRect(0, 0, canvas.width, canvas.height);
  } catch (_) {}
  try { canvas.width = 1; } catch (_) {}
  try { canvas.height = 1; } catch (_) {}
}

async function generateInstantShareCover(page, snapshot = {}, wxApi = wx) {
  checkCurrent(page);
  if (!wxApi || typeof wxApi.createSelectorQuery !== 'function' || typeof wxApi.canvasToTempFilePath !== 'function') {
    throw shareImageError('暂时无法生成分享封面', 'unsupported');
  }
  const frozen = JSON.parse(JSON.stringify(snapshot || {}));
  const canvas = await getCanvas(page, '#instantShareCoverCanvas', wxApi, COVER_TIMEOUT_MS);
  try {
    checkCurrent(page);
    canvas.width = COVER_WIDTH * SCALE;
    canvas.height = COVER_HEIGHT * SCALE;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('CanvasRenderingContext2D is unavailable');
    ctx.scale(SCALE, SCALE);
    drawInstantShareCover(ctx, frozen);
    const path = await exportCanvas(canvas, COVER_WIDTH, COVER_HEIGHT, wxApi, COVER_TIMEOUT_MS);
    checkCurrent(page);
    return path;
  } finally {
    releaseCanvas(canvas);
  }
}

module.exports = {
  COVER_WIDTH,
  COVER_HEIGHT,
  drawInstantShareCover,
  generateInstantShareCover
};
