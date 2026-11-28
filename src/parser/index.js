// 予定読み取りパーサー
//
// 1行の一言入力（口頭・音声入力）も、貼り付けたメール・通知文・OCR結果も、
// 同じ parseSchedule() で処理し、予定の候補を配列で返す。
//
//   parseSchedule('明日15時 課内会議 第2会議室', { today: '2026-11-27' })
//   → [{ date: '2026-11-28', allDay: false, start: '15:00', end: '16:00',
//        title: '課内会議', location: '第2会議室', notes: '', ... }]
//
// 方針：ルールベース。正規化 → 日付の検出 → 時刻の検出 → 場所・件名・議題の検出。
// 検出した部分は空白で塗りつぶし（位置は保ったまま）、残りを件名の材料にする。

import {
  ymd, parseYmd, addDays, weekday, isValidDate, compareYmd, todayJst, addMinutes, hm, WEEKDAYS,
} from './dateutil.js';

export { todayJst };

/* ------------------------------------------------------------------ */
/* 正規化                                                              */
/* ------------------------------------------------------------------ */

const KANJI_DIGITS = { 〇: 0, 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

export function kanjiToNumber(str) {
  let total = 0;
  let cur = 0;
  for (const ch of str) {
    if (ch in KANJI_DIGITS) cur = cur * 10 + KANJI_DIGITS[ch];
    else if (ch === '十') { total += (cur || 1) * 10; cur = 0; }
    else if (ch === '百') { total += (cur || 1) * 100; cur = 0; }
  }
  return total + cur;
}

/** 全角→半角、波ダッシュ・ハイフンの統一、漢数字（十五時 など）の数字化 */
export function normalize(text) {
  let s = String(text ?? '').normalize('NFKC');
  s = s.replace(/\r\n?/g, '\n');
  s = s.replace(/[\t\u00A0\u3000]/g, ' ');
  s = s.replace(/[〜~～∼〰]/g, '〜');
  s = s.replace(/[‐‑‒–—―−]/g, '-');
  // 音声入力で出やすい漢数字を、単位（時・分・月・日・年）の直前だけ数字にする
  s = s.replace(/[〇零一二三四五六七八九十百]+(?=[時分月日年])/g, (m) => String(kanjiToNumber(m)));
  return s;
}

// OCRでよくある読み違い：「令和」→「念和」「今和」、「〜」→「へ」
function fixOcrMisreads(line) {
  return line
    .replace(/[念今合含冷令]\s*[和利私](?=\s*(?:\d{1,2}|元)\s*年)/g, '令和')
    .replace(/(?<=[\d時分])\s*[へヘ]\s*(?=(?:午前|午後)?\s*\d)/g, '〜');
}

/** OCR結果の整形：1文字ずつ空いた行を詰め、日本語の間の空白を取り除く */
export function cleanOcrText(text) {
  const lines = String(text ?? '').normalize('NFKC').replace(/\r\n?/g, '\n').split('\n');
  return lines.map((line) => {
    const chars = line.replace(/\s/g, '').length;
    const singles = (line.match(/(?<=\S) (?=\S)/g) || []).length;
    if (chars > 3 && singles / chars > 0.3) {
      // 「令 和 8 年 1 2 月」のような行。1個の空白は詰め、2個以上は1個にする
      return fixOcrMisreads(line.replace(/(?<=\S) (?=\S)/g, '').replace(/\s{2,}/g, ' ').trim());
    }
    const J = '[^\\x00-\\x7F]';
    return fixOcrMisreads(line)
      .replace(new RegExp(`(?<=${J}) +(?=${J})`, 'g'), '')
      .replace(new RegExp(`(?<=${J}) +(?=\\d)`, 'g'), '')
      .replace(new RegExp(`(?<=\\d) +(?=${J})`, 'g'), '')
      .replace(/ *([:/〜~-]) */g, '$1')
      .trim();
  }).join('\n');
}

/* ------------------------------------------------------------------ */
/* 共通ヘルパー                                                         */
/* ------------------------------------------------------------------ */

function maskSpan(s, start, end) {
  return s.slice(0, start) + s.slice(start, end).replace(/[^\n]/g, ' ') + s.slice(end);
}

function maskAll(s, re) {
  let out = s;
  for (const m of s.matchAll(re)) out = maskSpan(out, m.index, m.index + m[0].length);
  return out;
}

function lineIndexer(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const lineOf = (pos) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid; else hi = mid - 1;
    }
    return lo;
  };
  const lineStart = (n) => starts[Math.min(n, starts.length - 1)];
  const lineEnd = (n) => (n + 1 < starts.length ? starts[n + 1] - 1 : text.length);
  return { lineOf, lineStart, lineEnd, count: starts.length };
}

/* ------------------------------------------------------------------ */
/* 日付                                                                */
/* ------------------------------------------------------------------ */

const WD_INDEX = { 日: 0, 月: 1, 火: 2, 水: 3, 木: 4, 金: 5, 土: 6 };
// 日付の後ろの曜日表記：（木）（木曜日）（木・祝）木曜日
const WD_ANN = String.raw`(?:\s*\(\s*([月火水木金土日])(?:曜日?)?\s*(?:[・,]?\s*祝日?)?\s*\)|\s*([月火水木金土日])曜日?)?`;

function eraYear(era, n) {
  const num = n === '元' ? 1 : Number(n);
  return era === '令和' || era === 'R' ? 2018 + num : 1988 + num;
}

const DATE_PATTERNS = [
  // 令和8年12月3日（木）
  {
    re: new RegExp(String.raw`(令和|平成|R|H)\s*(\d{1,2}|元)\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日` + WD_ANN, 'g'),
    fn: (m) => ({ kind: 'abs', y: eraYear(m[1], m[2]), mo: +m[3], d: +m[4], wd: m[5] || m[6] }),
  },
  // R8.12.3
  {
    re: new RegExp(String.raw`(?<![A-Za-z])(R|H)(\d{1,2})\.(\d{1,2})\.(\d{1,2})(?!\d)` + WD_ANN, 'g'),
    fn: (m) => ({ kind: 'abs', y: eraYear(m[1], m[2]), mo: +m[3], d: +m[4], wd: m[5] || m[6] }),
  },
  // 2026年12月3日
  {
    re: new RegExp(String.raw`(?<!\d)(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日` + WD_ANN, 'g'),
    fn: (m) => ({ kind: 'abs', y: +m[1], mo: +m[2], d: +m[3], wd: m[4] || m[5] }),
  },
  // 2026/12/3, 2026-12-03, 2026.12.3
  {
    re: new RegExp(String.raw`(?<![\d/.])(20\d{2})([/.-])(\d{1,2})\2(\d{1,2})(?![\d/])` + WD_ANN, 'g'),
    fn: (m) => ({ kind: 'abs', y: +m[1], mo: +m[3], d: +m[4], wd: m[5] || m[6] }),
  },
  // 12月3日
  {
    re: new RegExp(String.raw`(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*日` + WD_ANN, 'g'),
    fn: (m) => ({ kind: 'md', mo: +m[1], d: +m[2], wd: m[3] || m[4] }),
  },
  // 12/3
  {
    re: new RegExp(String.raw`(?<![\d/.])(?<!\d:)(\d{1,2})/(\d{1,2})(?![\d/:])` + WD_ANN, 'g'),
    fn: (m) => ({ kind: 'md', mo: +m[1], d: +m[2], wd: m[3] || m[4] }),
  },
  // 今日・明日・明後日…
  {
    re: /(明々後日|明明後日|しあさって|明後日|あさって|明日|あした|あす|今日|本日|きょう)/g,
    fn: (m) => {
      const map = {
        明々後日: 3, 明明後日: 3, しあさって: 3, 明後日: 2, あさって: 2,
        明日: 1, あした: 1, あす: 1, 今日: 0, 本日: 0, きょう: 0,
      };
      return { kind: 'rel', offset: map[m[1]] };
    },
  },
  // 来月3日、今月15日
  {
    re: /(今月|来月|翌月|再来月)\s*の?\s*(\d{1,2})\s*日/g,
    fn: (m) => ({ kind: 'monthDay', monthOffset: { 今月: 0, 来月: 1, 翌月: 1, 再来月: 2 }[m[1]], d: +m[2] }),
  },
  // 3日後
  {
    re: /(?<!\d)(\d{1,2})\s*日\s*後/g,
    fn: (m) => ({ kind: 'rel', offset: +m[1] }),
  },
  // 10日（木）…月は文脈（直前の日付）から、曜日が合う月を探す
  {
    re: /(?<![\d月/])(\d{1,2})\s*日\s*\(\s*([月火水木金土日])(?:曜日?)?\s*(?:[・,]?\s*祝日?)?\s*\)/g,
    fn: (m) => ({ kind: 'dayWd', d: +m[1], wd: m[2] }),
  },
  // 来週火曜、金曜、今週の金曜日
  {
    re: /(?:(再来週|来週|今週|翌週|次週|次の|この)\s*の?\s*)?([月火水木金土日])曜(?:日)?/g,
    fn: (m) => ({ kind: 'weekday', week: m[1] || null, wd: m[2] }),
  },
];

function findDates(s) {
  const found = [];
  let work = s;
  for (const p of DATE_PATTERNS) {
    const hits = [];
    for (const m of work.matchAll(p.re)) {
      const info = p.fn(m);
      if (info) hits.push({ index: m.index, end: m.index + m[0].length, raw: m[0], ...info });
    }
    for (const h of hits) work = maskSpan(work, h.index, h.end);
    found.push(...hits);
  }
  found.sort((a, b) => a.index - b.index);
  return { dates: found, masked: work };
}

function resolveDates(raw, today) {
  const t = parseYmd(today);
  let lastYear = null;
  let lastMonth = null;
  const out = [];
  for (const r of raw) {
    let date = null;
    const warnings = [];
    if (r.kind === 'abs') {
      if (isValidDate(r.y, r.mo, r.d)) date = ymd(r.y, r.mo, r.d);
    } else if (r.kind === 'md') {
      let y = lastYear ?? t.y;
      if (isValidDate(y, r.mo, r.d)) {
        date = ymd(y, r.mo, r.d);
        // 年の書かれていない日付が今日より前なら翌年とみなす
        if (lastYear == null && compareYmd(date, today) < 0) {
          y += 1;
          date = isValidDate(y, r.mo, r.d) ? ymd(y, r.mo, r.d) : null;
        }
      }
    } else if (r.kind === 'rel') {
      date = addDays(today, r.offset);
    } else if (r.kind === 'monthDay') {
      let y = t.y;
      let mo = t.m + r.monthOffset;
      while (mo > 12) { mo -= 12; y += 1; }
      if (isValidDate(y, mo, r.d)) date = ymd(y, mo, r.d);
    } else if (r.kind === 'dayWd') {
      let y = lastYear ?? t.y;
      let mo = lastMonth ?? t.m;
      for (let i = 0; i < 12 && !date; i++) {
        if (isValidDate(y, mo, r.d) && weekday(ymd(y, mo, r.d)) === WD_INDEX[r.wd]) date = ymd(y, mo, r.d);
        mo += 1;
        if (mo > 12) { mo = 1; y += 1; }
      }
    } else if (r.kind === 'weekday') {
      const target = WD_INDEX[r.wd];
      const todayWd = weekday(today);
      if (!r.week || r.week === '次の') {
        // 次に来るその曜日（今日は含まない）
        let diff = (target - todayWd + 7) % 7;
        if (diff === 0) diff = 7;
        date = addDays(today, diff);
      } else {
        const monday = addDays(today, -((todayWd + 6) % 7));
        const weeks = { 今週: 0, この: 0, 来週: 1, 翌週: 1, 次週: 1, 再来週: 2 }[r.week];
        date = addDays(monday, weeks * 7 + ((target + 6) % 7));
      }
    }
    if (!date) continue;
    if (r.wd && (r.kind === 'abs' || r.kind === 'md') && weekday(date) !== WD_INDEX[r.wd]) {
      warnings.push(`${date.slice(5).replace('-', '/')}は${WEEKDAYS[weekday(date)]}曜日です（文中は${r.wd}曜）`);
    }
    if (r.kind === 'abs' || r.kind === 'md' || r.kind === 'dayWd') {
      const p = parseYmd(date);
      lastYear = p.y;
      lastMonth = p.m;
    }
    out.push({ ...r, date, warnings });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 時刻                                                                */
/* ------------------------------------------------------------------ */

const MER = '(?:午前|午後|朝|夕方|夜|AM|PM|am|pm|a\\.m\\.|p\\.m\\.)';
const T = `(?:${MER}\\s*)?(?:正午|\\d{1,2}\\s*(?::\\s*\\d{2}|時(?![間的期])(?:\\s*(?:半|\\d{1,2}\\s*分))?)(?:\\s*(?:AM|PM|am|pm))?)`;
const BARE = '\\d{1,2}(?::\\d{2})?';
const SEP = '\\s*(?:〜|-|から|より)\\s*';
const NOT_TIME_AFTER = '(?!\\s*(?:[月日回階名人号件枚部個円%年度/]|時[間的期])|\\d)';
// 「時間:9:30」のような見出しのコロンは許し、「12:30」の途中からは拾わない
const NOT_TIME_BEFORE = '(?<![\\d/.])(?<!\\d:)';
const RANGE_RE = new RegExp(`${NOT_TIME_BEFORE}(${T}|${BARE})${SEP}(${T}|${BARE})(?:\\s*まで)?${NOT_TIME_AFTER}`, 'g');
// 「16:30終了」は終了時刻。「14:00 終了 16:30」の「終了」は次の時刻の見出しなので取らない
const SINGLE_RE = new RegExp(`${NOT_TIME_BEFORE}(${T})(?:\\s*(から|より|〜|開始|スタート|まで)|(終了))?`, 'g');
const TIME_PARTS = /^(午前|午後|朝|夕方|夜|AM|PM|am|pm|a\.m\.|p\.m\.)?\s*(?:(正午)|(\d{1,2})\s*(?::\s*(\d{2})|時\s*(?:(半)|(\d{1,2})\s*分)?)?)\s*(AM|PM|am|pm)?$/;

function parseTime(str) {
  const m = TIME_PARTS.exec(str.trim());
  if (!m) return null;
  if (m[2]) return { h: 12, m: 0, mer: 'noon' };
  const h = Number(m[3]);
  const min = m[4] != null ? Number(m[4]) : m[5] ? 30 : m[6] != null ? Number(m[6]) : 0;
  const merRaw = m[1] || m[7] || '';
  let mer = null;
  if (/^(午後|夕方|夜|PM|pm|p\.m\.)$/.test(merRaw)) mer = 'pm';
  else if (/^(午前|朝|AM|am|a\.m\.)$/.test(merRaw)) mer = 'am';
  if (h > 24 || min > 59) return null;
  return { h, m: min, mer };
}

/** 午前・午後のない 1〜7時は午後とみなす（業務時間を想定） */
function to24(t) {
  if (t.mer === 'noon') return { h: 12, m: 0 };
  let h = t.h;
  if (t.mer === 'pm' && h < 12) h += 12;
  else if (t.mer === 'am' && h === 12) h = 0;
  else if (!t.mer && h >= 1 && h <= 7) h += 12;
  return { h, m: t.m };
}

function fmt(t) {
  if (t.h >= 24) return '23:59';
  return hm(t.h, t.m);
}

function resolveRange(a, b) {
  const s = to24(a);
  const e = to24(b);
  if (!b.mer && e.h < 12 && e.h * 60 + e.m <= s.h * 60 + s.m) e.h += 12;
  if (e.h * 60 + e.m <= s.h * 60 + s.m) return { start: fmt(s), end: null };
  return { start: fmt(s), end: fmt(e) };
}

function findTimes(s) {
  const times = [];
  let work = s;
  for (const m of s.matchAll(RANGE_RE)) {
    const a = parseTime(m[1]);
    const b = parseTime(m[2]);
    if (!a || !b) continue;
    // 両方とも単なる数字（10-12）のときは時刻らしさを確認
    const bare = !/[時:正]/.test(m[1]) && !/[時:正]/.test(m[2]);
    if (bare && (a.h > 24 || b.h > 24 || a.h === 0)) continue;
    const r = resolveRange(a, b);
    times.push({ index: m.index, end: m.index + m[0].length, start: r.start, endTime: r.end, role: 'range' });
    work = maskSpan(work, m.index, m.index + m[0].length);
  }
  for (const m of work.matchAll(SINGLE_RE)) {
    const a = parseTime(m[1]);
    if (!a) continue;
    const role = m[2] === 'まで' || m[3] ? 'end' : 'start';
    const start = fmt(to24(a));
    let end = m.index + m[0].length;
    let endTime = null;
    // 「10時から2時間」「14時から1時間半」
    const dur = /^\s*(?:から|より)?\s*(\d{1,2})\s*時間(半)?/.exec(work.slice(end));
    if (role === 'start' && dur) {
      endTime = addMinutes(start, Number(dur[1]) * 60 + (dur[2] ? 30 : 0));
      end += dur[0].length;
    }
    times.push({ index: m.index, end, start, endTime, role: endTime ? 'range' : role, raw: a });
    work = maskSpan(work, m.index, end);
  }
  times.sort((x, y) => x.index - y.index);
  return { times, masked: work };
}

/* ------------------------------------------------------------------ */
/* 見出し（件名・場所・議題）                                            */
/* ------------------------------------------------------------------ */

const LABELS = {
  title: ['件名', '題名', '会議名', '名称', '標題', '表題', '行事名', '研修名', '会議の名称', 'Subject', 'subject', '件'],
  location: ['開催場所', '開催会場', '場所', '会場', '於', 'Location', 'ところ', 'Where'],
  agenda: ['議題', '議事', '内容', '案件', '協議事項', '次第', '議事内容', 'テーマ', '研修内容'],
  date: ['開催日時', '実施日時', '開催期日', '開催日', '実施日', '日時', '日程', '期日', 'とき', '日にち', 'When'],
  other: [
    '持ち物', '持参物', '持参', 'その他', '備考', '問い合わせ先', '問い合わせ', '問合せ先', '問合せ', '連絡先',
    '担当', '出席者', '参加者', '対象者', '対象', '申込方法', '申込', '申し込み', '締切', '提出', '服装', '定員',
    '宛先', '講師', '目的', '趣旨', '添付', '資料', '主催', '費用', '参加費',
  ],
};
const NUM_PREFIX = '(?:\\(?\\d{1,2}[).、]?|[一二三四五六七八九十]{1,2}\\s*[、.]|[・●■◆○◎□◇▪▶※*-]|【|\\[|<)?';

function labelPattern(word) {
  return [...word].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*');
}

const LABEL_LIST = Object.entries(LABELS)
  .flatMap(([type, words]) => words.map((w) => ({ type, w })))
  .sort((a, b) => b.w.length - a.w.length);
const LABEL_RE = new RegExp(
  `^\\s*${NUM_PREFIX}\\s*(${LABEL_LIST.map((l) => labelPattern(l.w)).join('|')})\\s*[】\\]>]?\\s*(?:[:]\\s*|\\s+|$)(.*)$`,
);

// OCRで空白が消えた「2場所本庁舎3階」のような行：番号付きなら区切りなしでも見出しとみなす
const LABEL_GLUED_RE = new RegExp(
  `^\\s*\\(?\\d{1,2}[).、]?\\s*(${LABEL_LIST.filter((l) => l.w.length >= 2).map((l) => labelPattern(l.w)).join('|')})\\s*[】\\]>]?\\s*:?\\s*(.*)$`,
);

function matchLabel(line) {
  return LABEL_RE.exec(line) || LABEL_GLUED_RE.exec(line);
}

function labelType(word) {
  const w = word.replace(/\s/g, '');
  const hit = LABEL_LIST.find((l) => l.w === w);
  return hit ? hit.type : null;
}

function parseLabels(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = matchLabel(lines[i]);
    if (!m) continue;
    const type = labelType(m[1]);
    // 「件」だけは「件名」の略として「件:」の形のときだけ
    if (m[1] === '件' && !/件\s*:/.test(lines[i])) continue;
    out.push({ type, line: i, value: m[2].trim() });
  }
  return out;
}

function isLabelLine(line) {
  return !!matchLabel(line);
}

function collectAgenda(lines, label) {
  const parts = [];
  if (label.value) parts.push(label.value);
  for (let i = label.line + 1; i < lines.length && parts.length < 12; i++) {
    const l = lines[i].trim();
    if (!l) {
      if (!parts.length) continue;
      // 空行のあとも「(2)」「・」で始まる箇条書きが続くなら議題の続き（OCR結果は空行が多い）
      const next = lines.slice(i + 1).find((x) => x.trim());
      if (next && /^\s*(?:\(\d{1,2}\)|\d{1,2}\)|[・●○◦-])/.test(next)) continue;
      break;
    }
    if (isLabelLine(lines[i])) break;
    if (/^\d{1,2}\s*[.、]?\s*[^\d\s().、:]/.test(l) && !/^\d{1,2}\s*[).]/.test(l)) break; // 次の大項目「4 その他」
    if (/^(以上|記)$/.test(l)) break;
    parts.push(l);
  }
  return parts.join('\n');
}

const ROOM = '(?:会議室|応接室|研修室|講堂|ホール|会議場|ミーティングルーム|ルーム|談話室|相談室|打合せ室|打ち合わせ室|打合室|作業室|多目的室|号室|教室|ロビー|食堂|事務室|執務室|庁議室|委員会室|議場|会議スペース|ブース)';
const BUILDING_SUFFIX = '(?:センター|会館|公民館|体育館|庁舎|ビル|ホテル|ホール|プラザ|会議所|市役所|役場|図書館|学校|小学校|中学校|高校|病院)';
const LOC_RE = new RegExp(
  [
    `(?<=^|[\\s、,:■●・])[^\\s、。,:■●・]{1,12}?${BUILDING_SUFFIX}(?:[ ]*\\d{1,2}[ ]*(?:階|F))?(?:[ ]*(?:第[ ]*\\d+|[A-Z]\\d*|\\d+|大|中|小|特別|多目的|応接)?[ ]*${ROOM}(?:[ ]*[A-Z\\d]+(?![\\d:時]))?)?`,
    `(?:\\d{1,2}[ ]*(?:階|F)[ ]*)?(?:第[ ]*[\\d一二三四五六七八九十]+|[A-Z]\\d*|\\d+|大|中|小|特別|多目的|応接|共用)?[ ]*${ROOM}(?:[ ]*[A-Z\\d]+(?![\\d:時]))?`,
    'オンライン(?:会議)?',
    'Teams',
    'Zoom',
    'Webex',
    'WebEx',
    'Google[ ]*Meet',
  ].map((p) => `(?:${p})`).join('|') + '(?:[ ]*(?:にて|で))?',
  'g',
);

function cleanLocation(v) {
  return v.replace(/\s*(?:にて|で)$/, '').replace(/^[:\s]+/, '').trim();
}

const NOTICE_TITLE = /(について|に関するお知らせ|のお知らせ|お知らせ|のご案内|ご案内|開催通知|の通知)\s*(?:\((?:通知|依頼|照会|回答|ご案内|案内|お知らせ|連絡|依頼)\))?\s*$/;

function cleanTitle(t) {
  let s = t.trim();
  s = s.replace(/^(?:(?:RE|Re|re|FW|Fw|fw|FWD|Fwd|fwd|転送|返信)\s*:\s*)+/, '');
  s = s.replace(/^(?:【[^】]{1,8}】\s*|\[[^\]]{1,8}\]\s*)+/, '').replace(/(?:\s*【[^】]{1,8}】)+$/, '');
  s = s.replace(/\s*\((?:通知|依頼|照会|回答|ご案内|案内|お知らせ|連絡)\)\s*$/, '');
  s = s.replace(/(?:の開催|開催|の実施|実施)?(?:について|に関するお知らせ|のお知らせ|お知らせ|のご案内|ご案内|の通知|通知)$/, '');
  s = s.replace(/(?:の開催|開催)?(?:日程|日時)(?:のお知らせ|について)?$/, '');
  s = s.replace(/の$/, '');
  return s.trim();
}

const PARTICLE_HEAD = /^(?:の|に|は|で|から|まで|より|を|、|,|:|-|〜|\.|。)+/;
const PARTICLE_TAIL = /(?:から|まで|より|にて|に|で|を|は|の|が|、|,|:|-|〜|\.|。)+$/;

function remainderTitle(text) {
  return text
    .split(/[\s、,。]+/)
    .map((tok) => tok.replace(PARTICLE_HEAD, '').replace(PARTICLE_TAIL, ''))
    .filter((tok) => tok && !/^(予定|入力|登録)$/.test(tok))
    .join(' ')
    .trim();
}

const GREETING = /(お疲れ様|おつかれさま|お世話にな|各位|様\s*$|殿\s*$|です。?$|ます。?$|^記$|^以上$|^\d+$)/;

/* ------------------------------------------------------------------ */
/* 本体                                                                */
/* ------------------------------------------------------------------ */

/**
 * @param {string} input 入力テキスト（1行でも複数行でも）
 * @param {{today?: string}} [opts] today: 基準日 'YYYY-MM-DD'（省略時は端末の日付・日本時間）
 * @returns {Array<{date:string, allDay:boolean, start:string|null, end:string|null,
 *   title:string, location:string, notes:string, context:string, warnings:string[], dateGuessed:boolean}>}
 */
export function parseSchedule(input, opts = {}) {
  const today = opts.today || todayJst();
  const text = normalize(input);
  if (!text.trim()) return [];
  const lines = text.split('\n');
  const idx = lineIndexer(text);
  const nonEmptyLines = lines.filter((l) => l.trim());
  const isShort = nonEmptyLines.length <= 2 && text.trim().length <= 120;

  // 1. 日付・時刻と紛らわしい部分を塗りつぶす
  let s = text;
  s = maskAll(s, /\(UTC[+-]\d{1,2}:\d{2}\)[^\n]*/g);
  s = maskAll(s, /^[ ]*(?:送信日時|送信日|受信日時|日付|差出人|送信者|宛先|From|To|Cc|CC|Sent|Date)\s*:[^\n]*$/gm);
  s = maskAll(s, /https?:\/\/\S+/g);
  s = maskAll(s, /[\w.+-]+@[\w-]+\.[\w.-]+/g);
  s = maskAll(s, /(?:TEL|Tel|tel|FAX|Fax|fax|電話|内線)\s*[:]?\s*[\d\-()]+/g);
  s = maskAll(s, /\d{2,4}-\d{2,4}-\d{3,4}/g);
  s = maskAll(s, /^\s*\S*第\s*\d+\s*号\s*$/gm);

  // 2. 日付
  const found = findDates(s);
  s = found.masked;
  let dates = resolveDates(found.dates, today);

  // 3. 時刻・終日
  const tf = findTimes(s);
  s = tf.masked;
  const times = tf.times;
  const allDayMarks = [...s.matchAll(/終日/g)].map((m) => m.index);
  s = maskAll(s, /終日/g);

  // 4. 見出し
  const labels = parseLabels(lines);
  const labelOf = (type) => labels.find((l) => l.type === type);
  const valueOrNext = (l) => {
    if (!l) return '';
    if (l.value) return l.value;
    const next = lines.slice(l.line + 1).find((x) => x.trim());
    return next && !isLabelLine(next) ? next.trim() : '';
  };

  // 発信日だけの行（文書の右上の日付）は、他にも日付があれば候補から外す
  if (dates.length > 1) {
    const firstLines = new Set();
    let count = 0;
    for (let i = 0; i < lines.length && count < 6; i++) if (lines[i].trim()) { firstLines.add(i); count++; }
    const filtered = dates.filter((d) => {
      const ln = idx.lineOf(d.index);
      const rest = s.slice(idx.lineStart(ln), idx.lineEnd(ln)).trim();
      return !(firstLines.has(ln) && rest === '' && !times.some((t) => idx.lineOf(t.index) === ln));
    });
    if (filtered.length) dates = filtered;
  }

  // 5. 場所
  const labeledLocation = cleanLocation(valueOrNext(labelOf('location')));
  const locHits = [...s.matchAll(LOC_RE)].map((m) => ({ index: m.index, end: m.index + m[0].length, value: cleanLocation(m[0]) }))
    .filter((h) => h.value);
  for (const h of locHits) s = maskSpan(s, h.index, h.end);

  // 6. 件名（文書全体）
  let docTitle = '';
  const labeledTitle = labelOf('title');
  if (labeledTitle) docTitle = cleanTitle(valueOrNext(labeledTitle));
  if (!docTitle) {
    const notice = lines.find((l) => l.trim().length <= 60 && NOTICE_TITLE.test(l.trim()) && !isLabelLine(l));
    if (notice) docTitle = cleanTitle(notice);
  }
  if (!docTitle) {
    const m = /(?:^|[、。\s])(?:下記|以下)?(?:の)?(?:とおり|通り)?、?\s*([^\s、。「」]{2,30}?)を(?:下記のとおり|次のとおり|以下のとおり)?(?:開催|実施|行います|行い|開きます|執り行)/m.exec(text);
    if (m) docTitle = cleanTitle(m[1].replace(/^(?:下記|以下)の(?:とおり|通り)/, ''));
  }
  const agendaLabel = labelOf('agenda');
  const notes = agendaLabel ? collectAgenda(lines, agendaLabel) : '';

  const fallbackTitle = () => {
    if (isShort) {
      return cleanTitle(remainderTitle(lines.map((l, i) => (isLabelLine(l) ? '' : s.slice(idx.lineStart(i), idx.lineEnd(i)))).join(' ')));
    }
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i].trim();
      if (!raw || GREETING.test(raw) || isLabelLine(lines[i])) continue;
      const rest = remainderTitle(s.slice(idx.lineStart(i), idx.lineEnd(i)));
      if (rest.length >= 2) return cleanTitle(rest.slice(0, 40));
    }
    return '';
  };
  const baseTitle = docTitle || fallbackTitle();

  // 日付が見つからないとき：今日の予定として1件（要確認）
  if (!dates.length) {
    const t = times[0];
    const allDay = !t || allDayMarks.length > 0;
    return [finish({
      date: today, allDay, start: allDay ? null : t.start, end: allDay ? null : t.endTime,
      title: baseTitle, location: labeledLocation || locHits[0]?.value || '', notes,
      context: nonEmptyLines[0]?.trim().slice(0, 80) || '', warnings: ['日付が読み取れなかったので今日にしています'],
      dateGuessed: true,
    })];
  }

  // 7. 日付ごとに時刻・場所を割り当てる
  const candidates = dates.map((d, i) => {
    const next = dates[i + 1];
    const ln = idx.lineOf(d.index);
    const segEnd = Math.min(next ? next.index : text.length, idx.lineEnd(Math.min(ln + 2, idx.count - 1)));
    const inSeg = times.filter((t) => t.index >= d.end && t.index < segEnd);
    let chosen = null;
    let endTime = null;
    if (inSeg.length) {
      chosen = inSeg[0];
      endTime = chosen.endTime;
      if (chosen.role !== 'range' && inSeg[1] && inSeg[1].role !== 'range') {
        const between = text.slice(chosen.end, inSeg[1].index);
        if (inSeg[1].role === 'end' || /(終了|閉会|まで|〜)/.test(between)) {
          const r = resolveRange(chosen.raw, inSeg[1].raw);
          endTime = r.end;
        }
      }
    } else {
      const sameLine = times.filter((t) => idx.lineOf(t.index) === ln);
      // 同じ行の後ろの日付に付いた時刻（「12月3日(木)、10日(木) 10:00〜12:00」）か、日付の前の時刻
      const after = sameLine.find((t) => t.index > d.end);
      const before = [...sameLine].reverse().find((t) => t.index < d.index);
      chosen = after || before || (dates.length === 1 ? times[0] : null) || null;
      endTime = chosen?.endTime ?? null;
    }
    const segText = text.slice(idx.lineStart(ln), segEnd);
    const allDay = !chosen || /終日/.test(segText) || (dates.length === 1 && allDayMarks.length > 0);

    // 場所：その日付の近く → 見出し → （日付が1つなら）文中
    const nearLoc = locHits.find((h) => h.index >= idx.lineStart(ln) && h.index < segEnd);
    const sameLineLoc = nearLoc && idx.lineOf(nearLoc.index) === ln ? nearLoc.value : '';
    const location = sameLineLoc || labeledLocation || nearLoc?.value || (dates.length === 1 ? locHits[0]?.value || '' : '');

    // 件名：日付が複数あるときは、行頭の見出し（「第1回」「申込締切」など）を添える
    let title = baseTitle;
    if (dates.length > 1) {
      const prefix = s.slice(idx.lineStart(ln), d.index)
        .replace(new RegExp(`^\\s*${NUM_PREFIX}\\s*`), '')
        .replace(new RegExp(`^(?:${LABELS.date.map(labelPattern).join('|')})\\s*[】\\]>]?`), '')
        .replace(/^[\s:、,]+|[\s:、,]+$/g, '')
        .replace(/は$/, '');
      if (prefix && prefix.length <= 15) title = baseTitle ? `${baseTitle}（${prefix}）` : prefix;
    }

    return finish({
      date: d.date,
      allDay,
      start: allDay ? null : chosen.start,
      end: allDay ? null : endTime,
      title,
      location,
      notes,
      context: lines[ln].trim().slice(0, 80),
      warnings: d.warnings,
      dateGuessed: false,
    });
  });

  // 同じ日時の重複を除く
  const seen = new Set();
  return candidates.filter((c) => {
    const key = `${c.date}|${c.start}|${c.end}|${c.title}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function finish(c) {
  if (!c.allDay && c.start && !c.end) c.end = addMinutes(c.start, 60);
  if (c.allDay) { c.start = null; c.end = null; }
  return c;
}
