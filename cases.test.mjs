// Notion「5-1. テストケース」の自動テスト。番号はNotionのIDと同じ。
// 時計・シート・東横インのサイトはにせもの、メールは手元の模擬サーバーに送る。本番には影響しない。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseSheet, toWatch, typeMatches, todayJst, SheetError } from './watch-toyoko.mjs';

const HEAD = '監視,店舗名,部屋タイプ,禁煙・喫煙,人数,部屋数,チェックイン,泊数,メモ\n';
const START = Date.parse('2027-01-01T12:00:00+09:00');
const HOTELS = [['札幌駅南口', '00059'], ['函館駅前', '00063'], ['仙台東口', '00070']];
const PASSWORD = 'pass-word-secret';

// ---------- 模擬メールサーバー ----------
let mails = [], login = () => true, server;
before(async () => {
  server = net.createServer(c => {
    let data = false, buf = '', got = '', to = [];
    c.on('error', () => {});
    c.write('220 test\r\n');
    c.on('data', d => {
      buf += d;
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
        const l = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data) {
          if (l !== '.') { got += l + '\r\n'; continue; }
          data = false;
          const [head, body] = got.split('\r\n\r\n');
          mails.push({ to, text: Buffer.from(body, 'base64').toString(), subject: [...head.matchAll(/=\?UTF-8\?B\?(.*?)\?=/g)].map(m => Buffer.from(m[1], 'base64').toString()).join('') });
          c.write('250 ok\r\n');
        } else if (/^EHLO/i.test(l)) c.write('250-test\r\n250 AUTH PLAIN\r\n');
        else if (/^AUTH PLAIN$/i.test(l)) c.write('334 \r\n');
        else if (/^AUTH PLAIN /i.test(l) || /^[A-Za-z0-9+/=]{12,}$/.test(l)) c.write(login() ? '235 ok\r\n' : '535 no\r\n');
        else if (/^RCPT/i.test(l)) { to.push(l.match(/<(.*?)>/)[1]); c.write('250 ok\r\n'); }
        else if (/^DATA/i.test(l)) { data = true; c.write('354 go\r\n'); }
        else if (/^QUIT/i.test(l)) c.end('221 bye\r\n');
        else c.write('250 ok\r\n');
      }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
});
after(() => server.close());

// ---------- 本番と同じループを、にせの時計とサイトで動かす ----------
// csv(i) : i回目のシート（null なら共有切れ）  site(i, 日付, 店舗コード) : 部屋の一覧（例外を投げれば通信エラー）
let serial = 0;
async function run({ csv, site = () => [], cycles = 1, env = {}, start = START, loginOk = () => true }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toyoko-case-'));
  const real = { setTimeout: globalThis.setTimeout, now: Date.now, fetch: globalThis.fetch, log: console.log, error: console.error, env: { ...process.env } };
  let clock = start, i = -1;
  const times = [], logs = [];
  mails = [];
  login = () => loginOk(i);
  globalThis.setTimeout = (fn, ms = 0, ...a) => { clock += ms; return setImmediate(fn, ...a); };
  Date.now = () => clock;
  console.log = console.error = (...a) => logs.push(a.join(' '));
  globalThis.fetch = async url => {
    url = String(url);
    if (url.includes('docs.google.com')) {
      i++; times.push(clock);
      const text = csv(i);
      if (i === cycles - 1) clock += 1e12; // 最後の回が終わったらループを抜ける
      return text === null ? new Response('<html>', { status: 401, headers: { 'content-type': 'text/html' } })
        : new Response(HEAD + text, { headers: { 'content-type': 'text/csv' } });
    }
    const u = new URL(url), q = JSON.parse(u.searchParams.get('input'))[0].json;
    const reply = json => Response.json([{ result: { data: { json } } }]);
    if (u.pathname.endsWith('keywords.list')) {
      return reply({ hotels: HOTELS.filter(h => h[0].includes(q.word)).map(h => ({ name: '東横INN' + h[0], hotelCode: h[1] })) });
    }
    if (u.pathname.endsWith('prices')) return reply({ prices: { [q.hotelCodes[0]]: { existEnoughVacantRooms: true } } });
    const from = new Date(Date.parse(q.checkinDate) + 9 * 3600e3).toISOString().slice(0, 10);
    const r = site(i, from, q.hotelCode);
    return r instanceof Response ? r : reply({ rooms: r.map(x => x(from)) });
  };
  Object.assign(process.env, {
    MAIL_USER: 'from@example.com', MAIL_PASSWORD: PASSWORD, MAIL_TO: 'to@example.com', SHEET_ID: 'sheet-id-secret',
    SMTP_URL: `smtp://127.0.0.1:${server.address().port}`, STATE_FILE: path.join(dir, 'state.json'), LOOP_MINUTES: '100000', INTERVAL_SEC: '120', ...env,
  });
  let failed = null;
  try {
    const m = await import(`./watch-toyoko.mjs?case=${++serial}`);
    await m.main();
  } catch (e) { failed = e; } finally {
    globalThis.setTimeout = real.setTimeout; Date.now = real.now; globalThis.fetch = real.fetch; console.log = real.log; console.error = real.error;
    for (const k of Object.keys(process.env)) if (!(k in real.env)) delete process.env[k];
    Object.assign(process.env, real.env);
  }
  const state = fs.existsSync(path.join(dir, 'state.json')) ? fs.readFileSync(path.join(dir, 'state.json'), 'utf8') : '';
  fs.rmSync(dir, { recursive: true, force: true });
  return { mails, logs: logs.join('\n'), state, failed, gaps: times.slice(1).map((t, n) => (t - times[n]) / 1000) };
}
// 部屋：n は室数、または (日付) => 室数
const room = (id, name, n, { smoking = false, member = n, days = 7 } = {}) => from => ({
  roomTypeId: id, roomClassName: name, isSmoking: smoking,
  vacant: Array.from({ length: days }, (_, k) => {
    const date = new Date(Date.parse(from) + k * 86400e3).toISOString().slice(0, 10);
    const v = x => (typeof x === 'function' ? x(date) : x);
    return { date, generalVacantRoom: v(n), membershipVacantRoom: v(member) };
  }),
});
const single = n => [room('SK', 'Single', n)];
const ROW = 'ON,札幌駅南口,シングル,禁煙,1,1,2027/01/17,1,\n';
const seq = (...n) => i => single(n[Math.min(i, n.length - 1)]);
const vacancy = r => r.mails.filter(m => m.subject.startsWith('🏨'));
const watch = line => toWatch(parseSheet(HEAD + line)[0]);

// ---------- A. 監視リスト ----------
test('A-01 ONの行だけ調べる', async () => {
  const r = await run({ csv: () => ROW + ROW.replace('ON,札幌駅南口', 'OFF,函館駅前') + ROW.replace('ON,札幌駅南口', ',仙台東口'), site: () => single(1) });
  assert.match(r.logs, /監視1行/); assert.equal(r.mails.length, 1);
});
test('A-02 on・全角ＯＮ', () => assert.equal(parseSheet(HEAD + 'on,A\nＯＮ,B\n').length, 2));
test('A-03 空欄の初期値', () => {
  const w = watch('ON,A,,,,,2027/01/17,,');
  assert.deepEqual([w.types, w.smoking, w.people, w.rooms, w.nights], [[], 'all', 1, 1, 1]);
});
test('A-04 全角の数字、日付の書き方', () => {
  assert.equal(watch('ON,A,,,２,,2027/01/07,,').people, 2);
  for (const d of ['2027年1月7日', '2027-1-7', '２０２７/１/７']) assert.equal(watch(`ON,A,,,,,${d},,`).checkin, '2027-01-07', d);
});
test('A-05 日付の書き間違い', () => { for (const d of ['2027/02/30', '1/17', 'あした']) assert.throws(() => watch(`ON,A,,,,,${d},,`), SheetError, d); });
test('A-06 範囲外の人数・泊数', () => { for (const c of [',,0,1,2027/01/17,1', ',,10,1,2027/01/17,1', ',,1,1,2027/01/17,31']) assert.throws(() => watch(`ON,A${c},`), SheetError, c); });
test('A-07 ONだけ選んだ行ではメールを送らない', async () => {
  const r = await run({ csv: () => 'ON,,,,,,,,\n' + ROW, site: () => single(0), cycles: 10 });
  assert.deepEqual(r.mails.map(m => m.text), []);
});
test('A-07 店舗名かチェックインだけ空のままなら、5回続いたときに1回だけ知らせる', async () => {
  for (const row of [ROW.replace('札幌駅南口', ''), ROW.replace('2027/01/17', '')]) {
    assert.equal((await run({ csv: () => row, cycles: 4 })).mails.length, 0);
    const r = await run({ csv: () => row, cycles: 8 });
    assert.equal(r.mails.length, 1); assert.match(r.mails[0].text, /が空です/);
  }
});
test('A-08 メモのカンマ・改行・引用符', () => {
  const rows = parseSheet(HEAD + 'ON,A,,,,,2027/01/17,1,"あ,い\n""う"""\nON,B,,,,,2027/01/18,1,\n');
  assert.deepEqual(rows.map(r => r.get('店舗名')), ['A', 'B']); assert.deepEqual(rows.map(r => r.line), [2, 3]);
});
test('A-09 列の入れ替え・追加', () => {
  const w = toWatch(parseSheet('泊数,担当,チェックイン,部屋数,人数,禁煙・喫煙,部屋タイプ,店舗名,監視\n2,x,2027/01/17,3,2,喫煙,ツイン,A,ON\n')[0]);
  assert.deepEqual([w.hotel, w.types, w.smoking, w.people, w.rooms, w.checkin, w.nights], ['A', ['ツイン'], 'smoking', 2, 3, '2027-01-17', 2]);
});
test('A-10 見出しの名前が変わった', () => assert.throws(() => parseSheet(HEAD.replace('店舗名', 'ホテル')), /「店舗名」の列が見つかりません/));
test('A-11 ONの行がない', async () => {
  const r = await run({ csv: () => ROW.replace('ON', 'OFF'), cycles: 4 });
  assert.equal(r.mails.length, 0); assert.doesNotMatch(r.logs, /連続/);
});
test('A-12 同じ条件の行が2つ', async () => assert.equal((await run({ csv: () => ROW + ROW, site: () => single(1), cycles: 2 })).mails.length, 1));

// ---------- B. 部屋タイプ ----------
const types = (...t) => ['Single', 'Economy Twin Room', 'Twin', 'Heartful Twin', 'Dog Friendly Twin', 'Double'].filter(n => typeMatches({ roomClassName: n }, t));
test('B-04 ツインの範囲', () => assert.deepEqual(types('ツイン'), ['Economy Twin Room', 'Twin']));
test('B-05 ハートフル・愛犬は名指しだけ', () => {
  assert.deepEqual(types('ハートフル'), ['Heartful Twin']); assert.deepEqual(types('愛犬'), ['Dog Friendly Twin']);
});
test('B-06 複数指定で片方だけ空室', async () => {
  const r = await run({ csv: () => ROW.replace('シングル', '"ツイン, ダブル"'), site: () => [room('T', 'Twin', 0), room('D', 'Double', 2), room('S', 'Single', 5)] });
  assert.match(r.mails[0].text, /・ダブル（禁煙）/); assert.doesNotMatch(r.mails[0].text, /ツイン|シングル/);
});

// ---------- C. 空室の判定 ----------
const none = async o => assert.equal((await run({ csv: () => ROW, cycles: 2, ...o })).mails.length, 0);
test('C-01 すべて満室', () => none({ site: () => single(0) }));
test('C-02 喫煙だけ空室', () => none({ site: () => [room('SK', 'Single', 0), room('S', 'Single', 5, { smoking: true })] }));
test('C-03 連泊の途中だけ満室', () => none({ csv: () => ROW.replace('17,1,', '17,3,'), site: () => single(d => (d === '2027-01-18' ? 0 : 4)) }));
test('C-04 1日分のデータがない', () => none({ csv: () => ROW.replace('17,1,', '17,3,'), site: () => [room('SK', 'Single', 4, { days: 2 })] }));
test('C-05 会員だけの空室', async () => assert.match((await run({ csv: () => ROW, site: () => [room('SK', 'Single', 0, { member: 2 })] })).mails[0].text, /最大2室 ※クラブカード会員のみ/));
test('C-08 残り1室と最大2室', async () => {
  const r = await run({ csv: () => ROW.replace('シングル', ''), site: () => [room('SK', 'Single', 1), room('DK', 'Double', 2)] });
  assert.match(r.mails[0].text, /シングル（禁煙）残り1室/); assert.match(r.mails[0].text, /ダブル（禁煙）最大2室/);
});
test('C-09 年をまたぐ連泊', async () => {
  const r = await run({ start: Date.parse('2026-12-28T12:00:00+09:00'), csv: () => ROW.replace('2027/01/17,1', '2026/12/31,2'), site: () => single(1) });
  assert.match(r.mails[0].text, /start=2026-12-31&end=2027-01-02/);
  await none({ start: Date.parse('2026-12-28T12:00:00+09:00'), csv: () => ROW.replace('2027/01/17,1', '2026/12/31,2'), site: () => single(d => (d === '2027-01-01' ? 0 : 1)) });
});

// ---------- D. 通知 ----------
const count = async (n, o) => { const r = await run({ csv: () => ROW, ...o }); assert.equal(vacancy(r).length, n, r.mails.map(m => m.text).join('\n---\n')); return r; };
test('D-01 満室から空室', () => count(1, { cycles: 3, site: seq(0, 0, 3) }));
test('D-02 空室が10回続く', () => count(1, { cycles: 11, site: seq(0, 3) }));
test('D-03 1回だけ満室', () => count(1, { cycles: 4, site: seq(3, 0, 3) }));
test('D-04 満室が2回続いた後の空室', () => count(2, { cycles: 5, site: seq(3, 0, 0, 3) }));
test('D-05 別の部屋タイプも空く', async () => {
  const r = await count(2, { cycles: 3, csv: () => ROW.replace('シングル', ''), site: i => [room('SK', 'Single', 1), room('TK', 'Twin', i ? 1 : 0)] });
  assert.match(r.mails[1].text, /ツイン/); assert.doesNotMatch(r.mails[1].text, /シングル/);
});
test('D-06 室数の増減', () => count(1, { cycles: 4, site: seq(3, 1, 5) }));
test('D-07 OFFにしてONに戻す', () => count(2, { cycles: 3, csv: i => (i === 1 ? ROW.replace('ON', 'OFF') : ROW), site: () => single(1) }));
test('D-08 送信に失敗したら送り直す', () => count(1, { cycles: 4, site: () => single(1), loginOk: i => i >= 2 }));
test('D-09 通知の後に日付を変える', () => count(2, { cycles: 3, csv: i => (i ? ROW.replace('01/17', '01/18') : ROW), site: () => single(1) }));
test('D-10 通知の後に並べ替える', async () => {
  const b = ROW.replace('札幌駅南口', '函館駅前');
  await count(2, { cycles: 3, csv: i => (i ? '\n' + b + ROW : ROW + b), site: () => single(1) });
});
test('D-12 宛先が2つ', async () => assert.deepEqual((await run({ csv: () => ROW, site: () => single(1), env: { MAIL_TO: 'a@example.com, b@example.com' } })).mails[0].to, ['a@example.com', 'b@example.com']));

// ---------- E. エラー ----------
const BAD = ROW.replace('2027/01/17', 'あした');
const down = () => { throw new Error('つながりません'); };
test('E-01 書き間違いは1回、直してまた間違えたらもう1回', async () => {
  const r = await run({ cycles: 6, csv: i => (i === 3 ? ROW : BAD), site: () => single(0) });
  assert.deepEqual(r.mails.map(m => m.subject), Array(2).fill('⚠ 監視リストの2行目を確認してください'));
});
test('E-02 真ん中の行だけ書き間違い', async () => {
  const r = await run({ csv: () => ROW + BAD + ROW.replace('札幌駅南口', '函館駅前'), site: () => single(1) });
  assert.equal(vacancy(r).length, 2); assert.match(r.mails[1].subject, /3行目/);
});
test('E-03 通信エラーは3回目に1通だけ', async () => {
  const subjects = async n => (await run({ csv: () => ROW, cycles: n, site: down })).mails.map(m => m.subject);
  assert.deepEqual(await subjects(2), []);
  assert.deepEqual(await subjects(5), ['⚠ 東横インの空室監視でエラーが続いています']);
});
test('E-04 復旧は1通だけ', async () => {
  const r = await run({ csv: () => ROW, cycles: 6, site: i => (i < 3 ? down() : single(0)) });
  assert.deepEqual(r.mails.map(m => m.subject), ['⚠ 東横インの空室監視でエラーが続いています', '✅ 東横インの空室監視が復旧しました']);
});
test('E-05 エラー中の間隔', async () => {
  const r = await run({ csv: () => ROW, cycles: 8, site: i => (i < 5 ? down() : single(0)) });
  assert.deepEqual(r.gaps, [240, 480, 600, 600, 600, 120, 120]);
});
test('E-06 応答の形が変わる・空になる', async () => {
  const json = j => () => Response.json([{ result: { data: { json: j } } }]);
  for (const [name, site] of Object.entries({
    HTTP500: () => new Response('x', { status: 500 }), HTML: () => new Response('<html>'), 項目なし: json({}), 部屋0件: json({ rooms: [] }), 室数の一覧なし: json({ rooms: [{ roomTypeId: 'SK', roomClassName: 'Single', isSmoking: false }] }),
    室数の項目名が違う: json({ rooms: [{ roomTypeId: 'SK', roomClassName: 'Single', isSmoking: false, vacant: [{ date: '2027-01-17', rooms: 3 }] }] }),
  })) {
    const r = await run({ csv: () => ROW, cycles: 4, site });
    assert.equal(r.mails.length, 1, name); assert.match(r.mails[0].subject, /^⚠/, name);
  }
});
test('E-07 対象外の日付があっても、ほかの行は2分おきのまま', async () => {
  const far = ROW.replace('札幌駅南口', '函館駅前').replace('2027/01/17', '2028/12/01');
  const r = await run({ csv: () => far + ROW, cycles: 6, site: (i, from) => (from > '2028' ? [] : single(i >= 4 ? 1 : 0)) });
  assert.deepEqual(r.gaps, [120, 120, 120, 120, 120]);
  assert.equal(r.mails.length, 2); assert.match(r.mails[0].subject, /2行目/); assert.equal(vacancy(r).length, 1);
});
test('E-08 シートの共有が切れる', async () => {
  const r = await run({ csv: () => null, cycles: 3 });
  assert.equal(r.mails.length, 1); assert.match(r.mails[0].text, /リンクを知っている全員/);
});
test('E-09 アプリパスワードが違う', async () => {
  const r = await run({ csv: () => ROW, site: () => single(1), loginOk: () => false });
  assert.match(r.logs, /ログインできません/); assert.ok(!r.logs.includes(PASSWORD));
});

// ---------- F. 終了 ----------
const at = s => Date.parse(s + '+09:00');
test('F-01 チェックイン当日は続ける', () => count(1, { start: at('2027-01-17T20:00:00'), site: () => single(1) }));
test('F-02 翌日に終了を1通', async () => {
  const r = await run({ start: at('2027-01-17T23:55:00'), csv: () => ROW, cycles: 8, site: i => single(i >= 4 ? 5 : 0) });
  assert.deepEqual(r.mails.map(m => m.subject), ['🏁 チェックイン日を過ぎたので監視を終了しました']);
});
test('F-03 はじめから過ぎた日付', async () => {
  const r = await run({ csv: () => ROW.replace('2027/01/17', '2026/12/17'), cycles: 4 });
  assert.equal(r.mails.length, 1); assert.match(r.mails[0].text, /2行目[^]*過ぎ/);
});
test('F-04 日本時間の0時', () => {
  assert.equal(todayJst(at('2027-01-17T23:59:59')), '2027-01-17'); assert.equal(todayJst(at('2027-01-18T00:00:00')), '2027-01-18');
});

// ---------- G・H ----------
test('G-06 間隔は60秒より短くならない', async () => assert.deepEqual((await run({ csv: () => ROW, cycles: 3, site: () => single(0), env: { INTERVAL_SEC: '10' } })).gaps, [60, 60]));
const SECRET = /札幌|函館|シングル|2027|1\/17|あした|example\.com|pass-word|sheet-id/;
const messy = { cycles: 8, csv: i => (i === 6 ? null : ROW + BAD), site: i => (i > 2 ? down() : single(1)), loginOk: i => i !== 0 };
test('H-01 ログに店舗名・日付・アドレス・パスワードが出ない', async () => {
  const r = await run(messy);
  assert.match(r.logs, /エラー/); assert.match(r.logs, /メールを送れません/); assert.doesNotMatch(r.logs, SECRET);
});
test('H-02 記録から内容が読めない', async () => {
  const r = await run(messy);
  assert.ok(r.state.length > 100); assert.doesNotMatch(r.state, SECRET);
});
test('H-04 Secrets が足りない', async () => {
  for (const k of ['MAIL_USER', 'MAIL_PASSWORD', 'MAIL_TO', 'SHEET_ID']) {
    const r = await run({ csv: () => ROW, env: { [k]: '' } });
    assert.equal(r.failed?.message, `${k} が設定されていません`);
  }
});
