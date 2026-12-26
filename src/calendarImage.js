import { createCanvas, loadImage } from '@napi-rs/canvas';

const WEEKDAY_HEADERS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const CELL_W = 160;
const CELL_H = 190;
const TITLE_H = 48;
const DAYHEAD_H = 32;
const PAD = 16;
const MONTH_GAP = 24;

const COLORS = {
  bg: '#0a0a0c',
  panel: '#141417',
  cell: '#1a1a1e',
  border: '#2a2a2e',
  text: '#f5f0e6',
  muted: '#8a8a90',
  gold: '#d9a548',
  goldLight: '#f0d98c',
  highlight: '#8b80f5',
  green: '#4caf6d',
  red: '#ff4d5e'
};

function formatUKTime(isoUtc) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(isoUtc));
}

export function todayISOInUK() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

// Draws text with a thin dark stroke behind it, so it stays legible over any thumbnail color.
function strokedText(ctx, text, x, y) {
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.75)';
  ctx.strokeText(text, x, y);
  ctx.fillText(text, x, y);
}

// Draws img into the (x,y,w,h) box, cropping to cover it without distorting aspect ratio -
// same behavior as CSS background-size: cover.
function drawCover(ctx, img, x, y, w, h) {
  const srcRatio = img.width / img.height;
  const dstRatio = w / h;
  let sx, sy, sw, sh;
  if (srcRatio > dstRatio) {
    sh = img.height;
    sw = sh * dstRatio;
    sx = (img.width - sw) / 2;
    sy = 0;
  } else {
    sw = img.width;
    sh = sw / dstRatio;
    sx = 0;
    sy = (img.height - sh) / 2;
  }
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
}

function rowsForMonth(dates) {
  const firstWeekday = (new Date(`${dates[0]}T00:00:00Z`).getUTCDay() + 6) % 7;
  return Math.ceil((firstWeekday + dates.length) / 7);
}

function monthBlockHeight(dates) {
  return TITLE_H + DAYHEAD_H + rowsForMonth(dates) * CELL_H;
}

// Thumbnails are kept in memory for as long as the bot runs. Without this, every
// 5-minute refresh re-downloaded every image from Supabase Storage (~300 MB/day),
// which blew through the free plan's 5 GB cached-egress quota. Re-uploading a
// thumbnail gives it a new ?v= URL (see uploadThumbnail), so changes still show up.
const imageCache = new Map();

async function loadThumbnailImages(allDates, dayInfo, thumbnails) {
  const images = new Map();
  for (const date of allDates) {
    const info = dayInfo.get(date);
    if (!info?.game) continue;
    const url = thumbnails[info.game.trim().toLowerCase()];
    if (!url || images.has(url)) continue;
    if (imageCache.has(url)) {
      images.set(url, imageCache.get(url));
      continue;
    }
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buffer = Buffer.from(await res.arrayBuffer());
      const img = await loadImage(buffer);
      imageCache.set(url, img);
      images.set(url, img);
    } catch (err) {
      console.error(`Failed to load thumbnail for "${info.game}":`, err);
    }
  }
  return images;
}

// Splits text into lines that fit maxWidth with the current font, at most maxLines
// (the last line gets an ellipsis if it had to be cut).
function wrapText(ctx, text, maxWidth, maxLines) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth || !line) {
      line = candidate;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    let last = lines[maxLines - 1];
    while (last.length > 1 && ctx.measureText(`${last}…`).width > maxWidth) last = last.slice(0, -1);
    lines[maxLines - 1] = `${last}…`;
  }
  return lines;
}

// Public version of a day: just the game (bigger, up to 3 lines) and the time, at the
// bottom of the cell over the darkened thumbnail.
function drawPublicCellText(ctx, info, x, y) {
  const maxWidth = CELL_W - 20;
  ctx.font = 'bold 13px sans-serif';
  ctx.fillStyle = COLORS.goldLight;
  const timeText = info.start_time_utc ? `${formatUKTime(info.start_time_utc)} UK` : 'TIME TBC';
  strokedText(ctx, timeText, x + 10, y + CELL_H - 12);

  ctx.font = 'bold 16px sans-serif';
  ctx.fillStyle = COLORS.text;
  const lines = wrapText(ctx, (info.game || 'Game tbc').toUpperCase(), maxWidth, 3);
  const lineHeight = 19;
  const firstLineY = y + CELL_H - 34 - (lines.length - 1) * lineHeight;
  lines.forEach((line, i) => strokedText(ctx, line, x + 10, firstLineY + i * lineHeight));
}

function drawMonthBlock(ctx, title, dates, dayInfo, thumbnails, images, top, publicView = false) {
  const firstWeekday = (new Date(`${dates[0]}T00:00:00Z`).getUTCDay() + 6) % 7;
  const rows = rowsForMonth(dates);
  const today = todayISOInUK();

  ctx.fillStyle = COLORS.goldLight;
  ctx.font = 'bold 26px sans-serif';
  ctx.fillText(title.toUpperCase(), PAD, top + 30);

  ctx.font = 'bold 13px sans-serif';
  ctx.fillStyle = COLORS.gold;
  WEEKDAY_HEADERS.forEach((day, i) => {
    ctx.fillText(day.toUpperCase(), PAD + i * CELL_W + 10, top + TITLE_H + 22);
  });

  for (let i = 0; i < rows * 7; i++) {
    const row = Math.floor(i / 7);
    const col = i % 7;
    const x = PAD + col * CELL_W;
    const y = top + TITLE_H + DAYHEAD_H + row * CELL_H;

    const dateIndex = i - firstWeekday;
    if (dateIndex < 0 || dateIndex >= dates.length) {
      ctx.strokeStyle = COLORS.border;
      ctx.lineWidth = 1;
      ctx.strokeRect(x, y, CELL_W, CELL_H);
      continue;
    }

    const date = dates[dateIndex];
    const dayNum = Number(date.slice(-2));
    const info = dayInfo.get(date);
    // The public (social media) version has no 'today' highlight: it's seen days later.
    const isToday = !publicView && date === today;
    const thumbUrl = info?.game ? thumbnails[info.game.trim().toLowerCase()] : undefined;
    const thumbImg = thumbUrl ? images.get(thumbUrl) : undefined;

    // Base cell fill / thumbnail
    ctx.save();
    ctx.beginPath();
    ctx.rect(x + 1, y + 1, CELL_W - 2, CELL_H - 2);
    ctx.clip();

    if (thumbImg) {
      drawCover(ctx, thumbImg, x + 1, y + 1, CELL_W - 2, CELL_H - 2);
      const gradient = ctx.createLinearGradient(0, y + CELL_H, 0, y);
      gradient.addColorStop(0, 'rgba(10,10,12,0.95)');
      gradient.addColorStop(0.55, 'rgba(10,10,12,0.55)');
      gradient.addColorStop(1, 'rgba(10,10,12,0.1)');
      ctx.fillStyle = gradient;
      ctx.fillRect(x + 1, y + 1, CELL_W - 2, CELL_H - 2);
    } else {
      ctx.fillStyle = isToday ? '#26243a' : COLORS.cell;
      ctx.fillRect(x + 1, y + 1, CELL_W - 2, CELL_H - 2);
    }
    ctx.restore();

    // Status outline: red for scheduled/open, green for full, purple glow for today
    let outlineColor = COLORS.border;
    let glow = null;
    if (info?.game) {
      // Public version: one neutral gold outline (slot status means nothing to outsiders).
      outlineColor = publicView ? COLORS.gold : info.full ? COLORS.green : COLORS.red;
      glow = outlineColor;
    }
    if (isToday) {
      outlineColor = COLORS.highlight;
      glow = COLORS.highlight;
    }

    if (glow) {
      ctx.save();
      ctx.shadowColor = glow;
      ctx.shadowBlur = 8;
      ctx.strokeStyle = outlineColor;
      ctx.lineWidth = 2;
      ctx.strokeRect(x + 1, y + 1, CELL_W - 2, CELL_H - 2);
      ctx.restore();
    } else {
      ctx.strokeStyle = outlineColor;
      ctx.lineWidth = 1;
      ctx.strokeRect(x, y, CELL_W, CELL_H);
    }

    // Text
    ctx.fillStyle = isToday ? COLORS.highlight : COLORS.goldLight;
    ctx.font = 'bold 16px sans-serif';
    strokedText(ctx, String(dayNum), x + 10, y + 22);

    if (info && publicView) {
      drawPublicCellText(ctx, info, x, y);
    } else if (info) {
      ctx.font = 'bold 12px sans-serif';
      ctx.fillStyle = info.game ? COLORS.text : COLORS.muted;
      const gameLabel = (info.game || 'game tbc').toUpperCase();
      const gameText = gameLabel.length > 16 ? `${gameLabel.slice(0, 15)}…` : gameLabel;
      strokedText(ctx, gameText, x + 10, y + 44);

      ctx.font = '11px sans-serif';
      ctx.fillStyle = COLORS.muted;
      const timeText = info.start_time_utc ? `${formatUKTime(info.start_time_utc)} UK` : 'time tbc';
      strokedText(ctx, timeText, x + 10, y + 60);

      const names = [
        ...(info.attendees ?? []),
        ...(info.guestNames ?? []).map((n) => `${n} (guest)`)
      ];

      if (names.length) {
        ctx.font = '11px sans-serif';
        const lineHeight = 14;
        const linesStart = y + 76;
        const linesEnd = y + CELL_H - 22; // leave room for the status badge below
        const maxLines = Math.max(1, Math.floor((linesEnd - linesStart) / lineHeight));

        const overflow = names.length > maxLines;
        const shown = overflow ? names.slice(0, maxLines - 1) : names;

        shown.forEach((name, i2) => {
          const isGuest = name.endsWith('(guest)');
          ctx.fillStyle = isGuest ? COLORS.gold : '#d8d4c8';
          const text = name.length > 22 ? `${name.slice(0, 21)}…` : name;
          strokedText(ctx, text, x + 10, linesStart + i2 * lineHeight);
        });

        if (overflow) {
          ctx.fillStyle = COLORS.muted;
          strokedText(ctx, `+${names.length - shown.length} more`, x + 10, linesStart + shown.length * lineHeight);
        }
      }

      ctx.font = 'bold 10px sans-serif';
      ctx.fillStyle = info.full ? COLORS.green : COLORS.gold;
      strokedText(ctx, info.full ? 'FULL' : `${info.open} OPEN`, x + 10, y + CELL_H - 10);
    }
  }
}

// months: [{ title, dates }, ...] - one block per month, drawn stacked top to bottom.
// dayInfo: Map keyed by ISO date -> { game, start_time_utc, attendees, guestNames, open, full }, covering all months.
// thumbnails: { "game name lowercase": "https://..." }
// options.scale: draw at N times the size (sharper, for social posts). options.format: 'png' or 'jpeg'.
// options.publicView: for social media, show only game, thumbnail and time (no names,
// open slots or status colours).
export async function renderCalendarImage(months, dayInfo, thumbnails = {}, { scale = 1, format = 'png', publicView = false } = {}) {
  const allDates = months.flatMap((m) => m.dates);
  const width = CELL_W * 7 + PAD * 2;
  const blockHeights = months.map((m) => monthBlockHeight(m.dates));
  const height = PAD * 2 + blockHeights.reduce((a, b) => a + b, 0) + MONTH_GAP * (months.length - 1);

  const images = await loadThumbnailImages(allDates, dayInfo, thumbnails);

  const canvas = createCanvas(width * scale, height * scale);
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  ctx.imageSmoothingQuality = 'high';

  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(0, 0, width, height);

  let top = PAD;
  months.forEach((month, i) => {
    drawMonthBlock(ctx, month.title, month.dates, dayInfo, thumbnails, images, top, publicView);
    top += blockHeights[i] + MONTH_GAP;
  });

  return format === 'jpeg' ? canvas.toBuffer('image/jpeg', 90) : canvas.toBuffer('image/png');
}

// A single stream announcement card for the morning post: the game's thumbnail filling
// the frame, darkened at the bottom, with "TONIGHT · 20:30 UK", the game name and the
// channel address. 1200x675 (16:9), which every platform shows uncropped.
// portrait: 1080x1350 (4:5) for Instagram instead, with all text kept clear of the
// sides that Instagram's 3:4 profile grid crops off.
// story: 1080x1920 (9:16) for Instagram Stories, with text kept out of the top and bottom
// bands that Instagram covers with the progress bar, profile name and reply box.
export async function renderDayCard(info, thumbnails = {}, { whenLabel, channel = 'twitch.tv/tntnerds', portrait = false, story = false } = {}) {
  const W = portrait || story ? 1080 : 1200;
  const H = story ? 1920 : portrait ? 1350 : 675;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';

  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(0, 0, W, H);

  const images = await loadThumbnailImages([info.date], new Map([[info.date, info]]), thumbnails);
  const url = info.game ? thumbnails[info.game.trim().toLowerCase()] : undefined;
  const img = url ? images.get(url) : undefined;
  if (img) {
    drawCover(ctx, img, 0, 0, W, H);
  } else {
    const g = ctx.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, '#1d1b2e');
    g.addColorStop(1, COLORS.bg);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
  }
  const shade = ctx.createLinearGradient(0, H, 0, 0);
  shade.addColorStop(0, 'rgba(10,10,12,0.95)');
  shade.addColorStop(0.5, 'rgba(10,10,12,0.6)');
  shade.addColorStop(1, 'rgba(10,10,12,0.15)');
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, W, H);

  ctx.strokeStyle = COLORS.gold;
  ctx.lineWidth = 6;
  ctx.strokeRect(3, 3, W - 6, H - 6);

  ctx.textBaseline = 'alphabetic';

  if (story) {
    const left = 90;
    ctx.font = 'bold 40px sans-serif';
    ctx.fillStyle = COLORS.goldLight;
    strokedText(ctx, 'TNT NERDS', left, 330);

    ctx.font = 'bold 110px sans-serif';
    ctx.fillStyle = COLORS.text;
    const lines = wrapText(ctx, (info.game || 'Stream').toUpperCase(), W - left * 2, 3);
    const lineHeight = 118;
    const firstY = H - 640 - (lines.length - 1) * lineHeight;
    lines.forEach((line, i) => strokedText(ctx, line, left, firstY + i * lineHeight));

    ctx.font = 'bold 64px sans-serif';
    ctx.fillStyle = COLORS.goldLight;
    strokedText(ctx, whenLabel || '', left, H - 520);

    // Stories posted through the API can't have link stickers, so the address is big.
    ctx.font = 'bold 50px sans-serif';
    ctx.fillStyle = COLORS.text;
    strokedText(ctx, channel, left, H - 430);
    return canvas.toBuffer('image/jpeg', 90);
  }

  if (portrait) {
    const left = 90;
    ctx.font = 'bold 34px sans-serif';
    ctx.fillStyle = COLORS.goldLight;
    strokedText(ctx, 'TNT NERDS', left, 120);

    ctx.font = 'bold 96px sans-serif';
    ctx.fillStyle = COLORS.text;
    const lines = wrapText(ctx, (info.game || 'Stream').toUpperCase(), W - left * 2, 3);
    const lineHeight = 104;
    const firstY = H - 250 - (lines.length - 1) * lineHeight;
    lines.forEach((line, i) => strokedText(ctx, line, left, firstY + i * lineHeight));

    ctx.font = 'bold 52px sans-serif';
    ctx.fillStyle = COLORS.goldLight;
    strokedText(ctx, whenLabel || '', left, H - 160);

    ctx.font = '34px sans-serif';
    ctx.fillStyle = '#d8d4c8';
    strokedText(ctx, channel, left, H - 95);
    return canvas.toBuffer('image/jpeg', 90);
  }

  const left = 60;
  ctx.font = 'bold 30px sans-serif';
  ctx.fillStyle = COLORS.goldLight;
  strokedText(ctx, 'TNT NERDS', left, 80);

  ctx.font = 'bold 84px sans-serif';
  ctx.fillStyle = COLORS.text;
  const lines = wrapText(ctx, (info.game || 'Stream').toUpperCase(), W - left * 2, 2);
  const lineHeight = 92;
  const firstY = H - 150 - (lines.length - 1) * lineHeight;
  ctx.lineWidth = 4;
  lines.forEach((line, i) => strokedText(ctx, line, left, firstY + i * lineHeight));

  ctx.font = 'bold 44px sans-serif';
  ctx.fillStyle = COLORS.goldLight;
  strokedText(ctx, whenLabel || '', left, H - 80);

  ctx.font = '30px sans-serif';
  ctx.fillStyle = '#d8d4c8';
  const cw = ctx.measureText(channel).width;
  strokedText(ctx, channel, W - left - cw, H - 80);

  return canvas.toBuffer('image/jpeg', 90);
}

// The week's schedule as a 1080x1350 (4:5) portrait for Instagram: one row per scheduled
// day (thumbnail behind, day, game and time on top), text clear of the sides that the
// 3:4 profile grid crops. The calendar strip is too wide for Instagram, which only takes
// images between 4:5 and 1.91:1.
// heading: e.g. "Week of 16 Dec". dayInfo: Map of ISO date -> { game, start_time_utc }.
export async function renderWeekPortrait(heading, dates, dayInfo, thumbnails = {}, { channel = 'twitch.tv/tntnerds' } = {}) {
  const W = 1080;
  const H = 1350;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.textBaseline = 'alphabetic';

  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = COLORS.gold;
  ctx.lineWidth = 6;
  ctx.strokeRect(3, 3, W - 6, H - 6);

  const left = 80;
  const right = W - 80;
  ctx.font = 'bold 34px sans-serif';
  ctx.fillStyle = COLORS.goldLight;
  strokedText(ctx, 'TNT NERDS', left, 110);
  ctx.font = 'bold 60px sans-serif';
  ctx.fillStyle = COLORS.text;
  strokedText(ctx, heading.toUpperCase(), left, 180);

  const days = dates.filter((d) => dayInfo.get(d));
  const images = await loadThumbnailImages(days, dayInfo, thumbnails);
  const areaTop = 225;
  const areaBottom = H - 130;
  const gap = 14;
  const rowH = Math.min(240, (areaBottom - areaTop - gap * Math.max(0, days.length - 1)) / Math.max(1, days.length));
  const total = days.length * rowH + gap * Math.max(0, days.length - 1);
  let y = areaTop + (areaBottom - areaTop - total) / 2;

  for (const date of days) {
    const info = dayInfo.get(date);
    const url = info.game ? thumbnails[info.game.trim().toLowerCase()] : undefined;
    const img = url ? images.get(url) : undefined;
    const w = right - left;
    if (img) {
      drawCover(ctx, img, left, y, w, rowH);
    } else {
      ctx.fillStyle = COLORS.cell;
      ctx.fillRect(left, y, w, rowH);
    }
    const shade = ctx.createLinearGradient(left, 0, right, 0);
    shade.addColorStop(0, 'rgba(10,10,12,0.92)');
    shade.addColorStop(0.65, 'rgba(10,10,12,0.55)');
    shade.addColorStop(1, 'rgba(10,10,12,0.25)');
    ctx.fillStyle = shade;
    ctx.fillRect(left, y, w, rowH);
    ctx.strokeStyle = COLORS.border;
    ctx.lineWidth = 2;
    ctx.strokeRect(left, y, w, rowH);

    const dayLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric' })
      .format(new Date(`${date}T12:00:00Z`)).toUpperCase();
    const time = info.start_time_utc ? `${formatUKTime(info.start_time_utc)} UK` : 'TIME TBC';
    const mid = y + rowH / 2;

    ctx.font = 'bold 30px sans-serif';
    ctx.fillStyle = COLORS.goldLight;
    strokedText(ctx, dayLabel, left + 24, mid - 14);

    ctx.font = 'bold 30px sans-serif';
    const tw = ctx.measureText(time).width;
    strokedText(ctx, time, right - 24 - tw, mid - 14);

    ctx.font = 'bold 44px sans-serif';
    ctx.fillStyle = COLORS.text;
    const [game] = wrapText(ctx, (info.game || 'Game tbc').toUpperCase(), w - 48, 1);
    strokedText(ctx, game, left + 24, mid + 40);

    y += rowH + gap;
  }

  ctx.font = '32px sans-serif';
  ctx.fillStyle = '#d8d4c8';
  strokedText(ctx, `All times UK · ${channel}`, left, H - 70);

  return canvas.toBuffer('image/jpeg', 90);
}
