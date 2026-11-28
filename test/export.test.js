import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIcs, jstToUtcStamp, outlookWebUrl, icsFileName } from '../src/export.js';

const timed = { id: 'a1', title: '課内会議, 定例', date: '2026-12-03', allDay: false, start: '09:30', end: '10:30', location: '第2会議室', notes: '議題1\n議題2' };
const allday = { id: 'b2', title: '出張', date: '2026-12-31', allDay: true };

test('日本時間をUTCに変換（日付またぎ）', () => {
  assert.equal(jstToUtcStamp('2026-12-03', '09:30'), '20261203T003000Z');
  assert.equal(jstToUtcStamp('2026-12-03', '08:00'), '20261202T230000Z');
});

test('.ics：時刻つき・終日・エスケープ・CRLF', () => {
  const ics = buildIcs([timed, allday], new Date('2026-11-27T00:00:00Z'));
  assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n'));
  assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
  assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, 2);
  assert.ok(ics.includes('DTSTART:20261203T003000Z'));
  assert.ok(ics.includes('DTEND:20261203T013000Z'));
  assert.ok(ics.includes('SUMMARY:課内会議\\, 定例'));
  assert.ok(ics.includes('DESCRIPTION:議題1\\n議題2'));
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20261231'));
  assert.ok(ics.includes('DTEND;VALUE=DATE:20270101'));
  assert.ok(!/[^\r]\n/.test(ics), '改行はすべてCRLF');
});

test('.ics：長い行は75バイトで折り返す', () => {
  const ics = buildIcs([{ ...timed, title: 'あ'.repeat(60) }]);
  for (const line of ics.split('\r\n')) assert.ok(new TextEncoder().encode(line).length <= 75, line);
  const unfolded = ics.replace(/\r\n /g, '');
  assert.ok(unfolded.includes(`SUMMARY:${'あ'.repeat(60)}`));
});

test('Outlook on the web のリンク', () => {
  const u = new URL(outlookWebUrl(timed));
  assert.equal(u.origin, 'https://outlook.office.com');
  assert.equal(u.searchParams.get('subject'), '課内会議, 定例');
  assert.equal(u.searchParams.get('startdt'), '2026-12-03T09:30:00+09:00');
  assert.equal(u.searchParams.get('enddt'), '2026-12-03T10:30:00+09:00');
  assert.equal(u.searchParams.get('location'), '第2会議室');
  const a = new URL(outlookWebUrl(allday));
  assert.equal(a.searchParams.get('allday'), 'true');
  assert.equal(a.searchParams.get('enddt'), '2027-01-01');
});

test('ファイル名', () => {
  assert.equal(icsFileName([allday]), 'yotei_2026-12-31.ics');
  assert.equal(icsFileName([timed, allday]), 'yotei_2ken.ics');
});
