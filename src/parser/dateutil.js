// 日付計算の小さなユーティリティ。日付は 'YYYY-MM-DD' 文字列で扱い、
// 計算は UTC の Date で行う（端末のタイムゾーンに左右されないようにするため）。

const pad = (n) => String(n).padStart(2, '0');

export function ymd(y, m, d) {
  return `${y}-${pad(m)}-${pad(d)}`;
}

export function parseYmd(s) {
  const [y, m, d] = s.split('-').map(Number);
  return { y, m, d };
}

function toUtc(s) {
  const { y, m, d } = parseYmd(s);
  return new Date(Date.UTC(y, m - 1, d));
}

function fromUtc(dt) {
  return ymd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export function addDays(s, n) {
  const dt = toUtc(s);
  dt.setUTCDate(dt.getUTCDate() + n);
  return fromUtc(dt);
}

/** 0=日 … 6=土 */
export function weekday(s) {
  return toUtc(s).getUTCDay();
}

export function isValidDate(y, m, d) {
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function compareYmd(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 日本時間での「今日」。基準は端末の時計。 */
export function todayJst(now = new Date()) {
  const jst = new Date(now.getTime() + 9 * 3600 * 1000);
  return fromUtc(jst);
}

export function addMinutes(hhmm, minutes) {
  const [h, m] = hhmm.split(':').map(Number);
  let total = h * 60 + m + minutes;
  if (total > 23 * 60 + 59) total = 23 * 60 + 59;
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
}

export function hm(h, m) {
  return `${pad(h)}:${pad(m)}`;
}

export const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
