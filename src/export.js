// Outlook への受け渡し：.ics ファイルの生成と Outlook on the web の予定作成リンク
import { addDays } from './parser/dateutil.js';

const pad = (n) => String(n).padStart(2, '0');

function escapeText(s) {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

// RFC 5545：1行75オクテットで折り返す（UTF-8の文字の途中では切らない）
function fold(line) {
  const enc = new TextEncoder();
  const out = [];
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    const limit = out.length === 0 ? 75 : 74;
    if (bytes + b > limit) {
      out.push(cur);
      cur = '';
      bytes = 0;
    }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join('\r\n ');
}

/** 日本時間の 'YYYY-MM-DD' + 'HH:mm' を UTC の 'YYYYMMDDTHHMMSSZ' に */
export function jstToUtcStamp(date, time) {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, hh - 9, mm));
  return `${dt.getUTCFullYear()}${pad(dt.getUTCMonth() + 1)}${pad(dt.getUTCDate())}T${pad(dt.getUTCHours())}${pad(dt.getUTCMinutes())}00Z`;
}

function utcNowStamp(now = new Date()) {
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
}

/**
 * @param {Array<{id:string,title:string,date:string,allDay:boolean,start?:string,end?:string,location?:string,notes?:string}>} events
 */
export function buildIcs(events, now = new Date()) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//yotei-kanri//JP',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
  ];
  for (const ev of events) {
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${ev.id}@yotei-kanri`);
    lines.push(`DTSTAMP:${utcNowStamp(now)}`);
    if (ev.allDay) {
      lines.push(`DTSTART;VALUE=DATE:${ev.date.replace(/-/g, '')}`);
      lines.push(`DTEND;VALUE=DATE:${addDays(ev.date, 1).replace(/-/g, '')}`);
      lines.push('X-MICROSOFT-CDO-ALLDAYEVENT:TRUE');
    } else {
      lines.push(`DTSTART:${jstToUtcStamp(ev.date, ev.start)}`);
      lines.push(`DTEND:${jstToUtcStamp(ev.date, ev.end || ev.start)}`);
    }
    lines.push(`SUMMARY:${escapeText(ev.title || '（件名なし）')}`);
    if (ev.location) lines.push(`LOCATION:${escapeText(ev.location)}`);
    if (ev.notes) lines.push(`DESCRIPTION:${escapeText(ev.notes)}`);
    lines.push('TRANSP:OPAQUE');
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

export function icsFileName(events) {
  if (events.length === 1) {
    const e = events[0];
    const safe = (e.title || '予定').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 30);
    return `${e.date}_${safe}.ics`;
  }
  return `予定_${events.length}件.ics`;
}

/** Outlook on the web（Microsoft 365）の予定作成画面を入力済みで開くURL */
export function outlookWebUrl(ev, base = 'https://outlook.office.com') {
  const p = new URLSearchParams();
  p.set('path', '/calendar/action/compose');
  p.set('rru', 'addevent');
  p.set('subject', ev.title || '');
  if (ev.allDay) {
    p.set('startdt', ev.date);
    p.set('enddt', addDays(ev.date, 1));
    p.set('allday', 'true');
  } else {
    p.set('startdt', `${ev.date}T${ev.start}:00+09:00`);
    p.set('enddt', `${ev.date}T${ev.end || ev.start}:00+09:00`);
    p.set('allday', 'false');
  }
  if (ev.location) p.set('location', ev.location);
  if (ev.notes) p.set('body', ev.notes);
  return `${base}/calendar/0/deeplink/compose?${p.toString()}`;
}
