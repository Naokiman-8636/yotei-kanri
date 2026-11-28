// 予定パーサーのテスト。基準日は 2026-11-27（金）に固定する。
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseSchedule, normalize, cleanOcrText, kanjiToNumber } from '../src/parser/index.js';
import { todayJst } from '../src/parser/dateutil.js';

const TODAY = '2026-11-27'; // 金曜日
const all = (text) => parseSchedule(text, { today: TODAY });
const one = (text) => {
  const r = all(text);
  assert.ok(r.length >= 1, `候補がありません: ${text}`);
  return r[0];
};
const when = (text) => {
  const c = one(text);
  return c.allDay ? `${c.date} 終日` : `${c.date} ${c.start}-${c.end}`;
};

describe('一言入力：依頼文の例', () => {
  test('明日15時 課内会議 第2会議室', () => {
    const c = one('明日15時 課内会議 第2会議室');
    assert.equal(c.date, '2026-11-28');
    assert.equal(c.start, '15:00');
    assert.equal(c.end, '16:00');
    assert.equal(c.title, '課内会議');
    assert.equal(c.location, '第2会議室');
    assert.equal(c.allDay, false);
  });

  test('12/3 10-12 資料作成', () => {
    const c = one('12/3 10-12 資料作成');
    assert.equal(c.date, '2026-12-03');
    assert.equal(c.start, '10:00');
    assert.equal(c.end, '12:00');
    assert.equal(c.title, '資料作成');
  });
});

describe('日付の表現', () => {
  test('今日 / 本日', () => {
    assert.equal(one('今日 打ち合わせ').date, '2026-11-27');
    assert.equal(one('本日 打ち合わせ').date, '2026-11-27');
  });
  test('明日 / あした / あす', () => {
    assert.equal(one('明日 会議').date, '2026-11-28');
    assert.equal(one('あした 会議').date, '2026-11-28');
    assert.equal(one('あす 会議').date, '2026-11-28');
  });
  test('明後日 / あさって / しあさって', () => {
    assert.equal(one('明後日 会議').date, '2026-11-29');
    assert.equal(one('あさって 会議').date, '2026-11-29');
    assert.equal(one('しあさって 会議').date, '2026-11-30');
  });
  test('来週火曜', () => {
    assert.equal(one('来週火曜 研修').date, '2026-12-01');
    assert.equal(one('来週の火曜日 研修').date, '2026-12-01');
  });
  test('再来週・今週', () => {
    assert.equal(one('再来週月曜 会議').date, '2026-12-07');
    assert.equal(one('今週金曜 締め').date, '2026-11-27');
    assert.equal(one('今週水曜 会議').date, '2026-11-25');
  });
  test('金曜（今日が金曜なら来週の金曜）', () => {
    assert.equal(one('金曜 来客').date, '2026-12-04');
    assert.equal(one('金曜日 来客').date, '2026-12-04');
  });
  test('曜日だけ（次に来るその曜日）', () => {
    assert.equal(one('月曜 会議').date, '2026-11-30');
    assert.equal(one('木曜 会議').date, '2026-12-03');
  });
  test('12/3', () => {
    assert.equal(one('12/3 会議').date, '2026-12-03');
    assert.equal(one('提出期日:12/3').date, '2026-12-03');
  });
  test('12月3日', () => {
    assert.equal(one('12月3日 会議').date, '2026-12-03');
  });
  test('年のない日付が過ぎていれば翌年', () => {
    assert.equal(one('1/10 新年会').date, '2027-01-10');
    assert.equal(one('11月26日 会議').date, '2027-11-26');
    assert.equal(one('11月27日 会議').date, '2026-11-27');
  });
  test('年つき', () => {
    assert.equal(one('2026年12月3日 会議').date, '2026-12-03');
    assert.equal(one('2026/12/3 会議').date, '2026-12-03');
    assert.equal(one('2027-01-05 会議').date, '2027-01-05');
  });
  test('和暦：令和8年12月3日', () => {
    assert.equal(one('令和8年12月3日 会議').date, '2026-12-03');
    assert.equal(one('令和9年1月5日 会議').date, '2027-01-05');
    assert.equal(one('R8.12.3 会議').date, '2026-12-03');
  });
  test('曜日つき表記：12月3日（木）', () => {
    const c = one('12月3日（木） 会議');
    assert.equal(c.date, '2026-12-03');
    assert.deepEqual(c.warnings, []);
    assert.equal(one('12月3日(木曜日) 会議').date, '2026-12-03');
    assert.equal(one('12月3日木曜日 会議').date, '2026-12-03');
  });
  test('曜日が日付と合わないときは警告', () => {
    const c = one('12月3日（金） 会議');
    assert.equal(c.date, '2026-12-03');
    assert.equal(c.warnings.length, 1);
  });
  test('来月・N日後', () => {
    assert.equal(one('来月5日 会議').date, '2026-12-05');
    assert.equal(one('3日後 会議').date, '2026-11-30');
  });
  test('日付がなければ今日（要確認の印つき）', () => {
    const c = one('15時 電話する');
    assert.equal(c.date, TODAY);
    assert.equal(c.dateGuessed, true);
    assert.equal(c.start, '15:00');
  });
});

describe('時刻の表現', () => {
  test('15時', () => assert.equal(when('明日 15時 会議'), '2026-11-28 15:00-16:00'));
  test('15:00', () => assert.equal(when('明日 15:00 会議'), '2026-11-28 15:00-16:00'));
  test('午後3時', () => assert.equal(when('明日 午後3時 会議'), '2026-11-28 15:00-16:00'));
  test('3時半（午前午後なしの1〜7時は午後）', () => assert.equal(when('明日 3時半 会議'), '2026-11-28 15:30-16:30'));
  test('午前の明示', () => assert.equal(when('明日 午前9時 会議'), '2026-11-28 09:00-10:00'));
  test('午前3時は午前のまま', () => assert.equal(when('明日 午前3時 会議'), '2026-11-28 03:00-04:00'));
  test('8時以降はそのまま午前', () => assert.equal(when('明日 9時 会議'), '2026-11-28 09:00-10:00'));
  test('10-12', () => assert.equal(when('12/3 10-12 資料作成'), '2026-12-03 10:00-12:00'));
  test('10時〜11時半', () => assert.equal(when('明日 10時〜11時半 研修'), '2026-11-28 10:00-11:30'));
  test('10時~11時半（半角チルダ・全角）', () => {
    assert.equal(when('明日 10時~11時半 研修'), '2026-11-28 10:00-11:30');
    assert.equal(when('明日　１０時～１１時半　研修'), '2026-11-28 10:00-11:30');
  });
  test('13:30〜15:00', () => assert.equal(when('12月3日 13:30〜15:00 会議'), '2026-12-03 13:30-15:00'));
  test('午後1時30分から', () => assert.equal(when('12月3日 午後1時30分から 会議'), '2026-12-03 13:30-14:30'));
  test('午後1時30分から3時まで', () => assert.equal(when('12月3日 午後1時30分から3時まで 会議'), '2026-12-03 13:30-15:00'));
  test('午後8時から9時（終了が開始より前なら午後）', () => assert.equal(when('明日 午後8時から9時 懇親会'), '2026-11-28 20:00-21:00'));
  test('11時〜1時', () => assert.equal(when('明日 11時〜1時 昼会'), '2026-11-28 11:00-13:00'));
  test('午前10時から正午まで', () => assert.equal(when('明日 午前10時から正午まで 研修'), '2026-11-28 10:00-12:00'));
  test('終日', () => {
    const c = one('12/10 終日 出張');
    assert.equal(c.allDay, true);
    assert.equal(c.start, null);
    assert.equal(c.end, null);
    assert.equal(c.title, '出張');
  });
  test('時刻がなければ終日', () => assert.equal(when('12/10 出張'), '2026-12-10 終日'));
  test('終了がなければ開始の1時間後', () => assert.equal(when('明日 16時半 来客'), '2026-11-28 16:30-17:30'));
  test('「2時間」は時刻ではなく長さとして読む', () => {
    assert.equal(when('明日 10時から2時間 研修'), '2026-11-28 10:00-12:00');
    assert.equal(when('明日 14時から1時間半 面談'), '2026-11-28 14:00-15:30');
    assert.equal(one('明日 10時から2時間 研修').title, '研修');
  });
  test('時刻が日付より前にあっても読む', () => assert.equal(when('15時に明日 打ち合わせ'), '2026-11-28 15:00-16:00'));
});

describe('音声入力の文章', () => {
  test('あしたの午後3時から課内会議を第2会議室で', () => {
    const c = one('あしたの午後3時から課内会議を第2会議室で');
    assert.equal(c.date, '2026-11-28');
    assert.equal(c.start, '15:00');
    assert.equal(c.title, '課内会議');
    assert.equal(c.location, '第2会議室');
  });
  test('漢数字：明日の十五時三十分から打ち合わせ', () => {
    const c = one('明日の十五時三十分から打ち合わせ');
    assert.equal(c.start, '15:30');
    assert.equal(c.title, '打ち合わせ');
  });
  test('漢数字の日付：十二月三日の十時から十二時まで研修', () => {
    assert.equal(when('十二月三日の十時から十二時まで研修'), '2026-12-03 10:00-12:00');
  });
  test('句点つき：来週火曜日の10時から部長と面談。', () => {
    const c = one('来週火曜日の10時から部長と面談。');
    assert.equal(c.date, '2026-12-01');
    assert.equal(c.title, '部長と面談');
  });
});

describe('メール・文書の貼り付け', () => {
  const NOTICE = `総務第123号
令和8年11月20日
各課長 様
総務課長
令和8年度第2回安全衛生委員会の開催について（通知）
このことについて、下記のとおり開催しますので、ご出席くださいますようお願いします。
記
1 日 時 令和8年12月3日（木）13:30〜15:00
2 場 所 本庁舎3階 第1会議室
3 議 題
(1) 職場巡視の結果について
(2) ストレスチェックの実施について
4 その他
資料は当日配布します。
以上`;

  test('通知文：発信日は除き、日時・場所・件名・議題を抽出', () => {
    const r = all(NOTICE);
    assert.equal(r.length, 1);
    const c = r[0];
    assert.equal(c.date, '2026-12-03');
    assert.equal(c.start, '13:30');
    assert.equal(c.end, '15:00');
    assert.equal(c.title, '令和8年度第2回安全衛生委員会');
    assert.equal(c.location, '本庁舎3階 第1会議室');
    assert.equal(c.notes, '(1) 職場巡視の結果について\n(2) ストレスチェックの実施について');
  });

  const MAIL = `件名: 【ご案内】システム操作研修の開催について
各位
お疲れ様です。情報政策課の山田です。
下記のとおりシステム操作研修を実施します。
■日時
第1回 12月8日（火） 午後1時30分から3時まで
第2回 12月15日（火） 午前10時から正午まで
■会場：本庁舎5階 研修室A
■申込締切 12月1日（火）
問い合わせ：内線1234 03-1234-5678`;

  test('案内メール：複数の日程をすべて候補にする', () => {
    const r = all(MAIL);
    assert.equal(r.length, 3);
    assert.deepEqual(r.map((c) => [c.date, c.start, c.end, c.title]), [
      ['2026-12-08', '13:30', '15:00', 'システム操作研修（第1回）'],
      ['2026-12-15', '10:00', '12:00', 'システム操作研修（第2回）'],
      ['2026-12-01', null, null, 'システム操作研修（申込締切）'],
    ]);
    for (const c of r) assert.equal(c.location, '本庁舎5階 研修室A');
  });

  test('1行に日付が2つ：12月3日（木）、10日（木） 10:00〜12:00', () => {
    const r = all('研修会の開催日程\n12月3日（木）、10日（木） 10:00〜12:00\n会場 市民会館 大ホール');
    assert.deepEqual(r.map((c) => `${c.date} ${c.start}-${c.end}`), ['2026-12-03 10:00-12:00', '2026-12-10 10:00-12:00']);
    assert.equal(r[0].location, '市民会館 大ホール');
    assert.equal(r[0].title, '研修会');
  });

  test('返信メール：送信日時のヘッダーは無視、文中の日時と場所を読む', () => {
    const r = all(`差出人: 鈴木 一郎
送信日時: 2026年11月25日 9:15
件名: RE: 打ち合わせ日程
お世話になっております。
打ち合わせは12月3日（木）の15時からでお願いします。場所は2階の応接室です。`);
    assert.equal(r.length, 1);
    assert.equal(r[0].date, '2026-12-03');
    assert.equal(r[0].start, '15:00');
    assert.equal(r[0].title, '打ち合わせ');
    assert.equal(r[0].location, '応接室');
  });

  test('Outlookの会議招集の日時行（UTC+09:00）', () => {
    const r = all('日時: 2026年12月4日金曜日 10:00-11:00 (UTC+09:00) 大阪、札幌、東京\n場所: Microsoft Teams 会議');
    assert.equal(r.length, 1);
    assert.equal(r[0].date, '2026-12-04');
    assert.equal(r[0].start, '10:00');
    assert.equal(r[0].end, '11:00');
    assert.equal(r[0].location, 'Microsoft Teams 会議');
  });

  test('終日の行事', () => {
    const r = all('防災訓練の実施について\n日時 令和8年12月10日(木) 終日\n場所 各庁舎');
    assert.equal(r[0].allDay, true);
    assert.equal(r[0].title, '防災訓練');
    assert.equal(r[0].location, '各庁舎');
  });

  test('「開始」「終了」が別々に書かれている', () => {
    const r = all('説明会\n日時 12月9日(水) 開始 14:00 終了 16:30');
    assert.equal(r[0].start, '14:00');
    assert.equal(r[0].end, '16:30');
  });

  test('日時と時間が別の行', () => {
    const r = all('件名：課長会議\n日にち：12月7日（月）\n時間：9:30〜10:30\n場所：庁議室');
    assert.equal(r.length, 1);
    assert.equal(r[0].date, '2026-12-07');
    assert.equal(r[0].start, '09:30');
    assert.equal(r[0].end, '10:30');
    assert.equal(r[0].title, '課長会議');
    assert.equal(r[0].location, '庁議室');
  });

  test('電話番号やURLを日付・時刻と間違えない', () => {
    const r = all('明日 10時 来客\n連絡先 03-1234-5678\nhttps://example.com/2026/12/3');
    assert.equal(r.length, 1);
    assert.equal(r[0].date, '2026-11-28');
    assert.equal(r[0].start, '10:00');
  });

  test('空文字は候補なし', () => {
    assert.deepEqual(all(''), []);
    assert.deepEqual(all('   \n '), []);
  });
});

describe('補助関数', () => {
  test('漢数字', () => {
    assert.equal(kanjiToNumber('十五'), 15);
    assert.equal(kanjiToNumber('二十五'), 25);
    assert.equal(kanjiToNumber('三十'), 30);
    assert.equal(kanjiToNumber('十'), 10);
  });
  test('正規化', () => {
    assert.equal(normalize('１２月３日　１５：００～'), '12月3日 15:00〜');
    assert.equal(normalize('十二月三日'), '12月3日');
  });
  test('OCRの1文字ごとの空白を詰める', () => {
    assert.equal(cleanOcrText('日 時 令 和 8 年 1 2 月 3 日 ( 木 ) 1 3 : 3 0 〜 1 5 : 0 0'), '日時令和8年12月3日(木)13:30〜15:00');
    assert.equal(cleanOcrText('場所  本庁舎 3階'), '場所本庁舎3階');
  });
  test('OCRの読み違い（念和→令和、へ→〜）を直す', () => {
    assert.equal(cleanOcrText('1日時念和8年12月3日(木)13:30へ15:00'), '1日時令和8年12月3日(木)13:30〜15:00');
    assert.equal(cleanOcrText('今和8年11月20日'), '令和8年11月20日');
  });
  test('OCRで空白が消えた通知文（実際の認識結果）', () => {
    const ocr = `念和8年11月20日

各課長様

総務課長

念和8年度第2回安全衛生委員会の開催について(通知)
このことについて、下記のとおり開催しますので、ご出席くださいますようお願いし:
記

1日時念和8年12月3日(木)13:30へ15:00

2場所本庁舎3階第1会議室

3議題

(1)職場巡視の結果について

(2)ストレスチェックの実施について

4その他`;
    const r = all(cleanOcrText(ocr));
    assert.equal(r.length, 1);
    assert.equal(r[0].date, '2026-12-03');
    assert.equal(r[0].start, '13:30');
    assert.equal(r[0].end, '15:00');
    assert.equal(r[0].title, '令和8年度第2回安全衛生委員会');
    assert.equal(r[0].location, '本庁舎3階第1会議室');
    assert.equal(r[0].notes, '(1)職場巡視の結果について\n(2)ストレスチェックの実施について');
  });
  test('OCR結果からも抽出できる', () => {
    const text = cleanOcrText('1 日 時 令 和 8 年 1 2 月 3 日 ( 木 ) 1 3 : 3 0 〜 1 5 : 0 0\n2 場 所 第 1 会 議 室');
    const c = one(text);
    assert.equal(c.date, '2026-12-03');
    assert.equal(c.start, '13:30');
    assert.equal(c.location, '第1会議室');
  });
  test('今日は日本時間で決まる', () => {
    // UTC 2026-11-27 15:30 は日本時間 2026-11-28 00:30
    assert.equal(todayJst(new Date('2026-11-27T15:30:00Z')), '2026-11-28');
    assert.equal(todayJst(new Date('2026-11-27T14:59:00Z')), '2026-11-27');
  });
});
