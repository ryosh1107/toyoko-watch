// 実行: node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { parseSheet, toWatch, parseToyokoUrl, parseUrlSheet, toUrlWatch, jpName, typeMatches, findVacant, runOnce, newState, SheetError, bookingUrl, buildMail, sendMail } from './watch-toyoko.mjs';

const HEAD = '監視,店舗名,部屋タイプ,禁煙・喫煙,人数,部屋数,チェックイン,泊数,メモ\r\n';
const watch = line => toWatch(parseSheet(HEAD + line)[0]);
const room = (id, name, smoking, counts, member = counts) => ({
  roomTypeId: id, roomClassName: name, isSmoking: smoking,
  vacant: counts.map((n, i) => ({ date: `2027-01-${17 + i}`, generalVacantRoom: n, membershipVacantRoom: member[i] })),
});

test('シート：ONの行だけ、カンマ入りセルも読む', () => {
  const rows = parseSheet(HEAD + 'OFF,A,,,,,,,\r\nON,札幌駅北口,"ツイン,ダブル",どちらでも,2,1,2027/01/17,2,"改行\nあり"');
  assert.equal(rows.length, 1);
  const w = toWatch(rows[0]);
  assert.deepEqual([w.types, w.smoking, w.people, w.rooms, w.checkin, w.nights], [['ツイン', 'ダブル'], 'all', 2, 1, '2027-01-17', 2]);
  assert.throws(() => parseSheet('<html>login</html>'), /列が見つかりません/);
});

test('シート：書き間違いは SheetError', () => {
  for (const l of ['ON,A,,禁煙,1,1,1/17,1,', 'ON,A,,禁煙,1,1,2027/02/30,1,', 'ON,A,,きんえん,1,1,2027/01/17,1,', 'ON,A,,禁煙,0,1,2027/01/17,1,', 'ON,,,禁煙,1,1,2027/01/17,1,']) {
    assert.throws(() => watch(l), SheetError, l);
  }
});

test('部屋タイプの日本語名と照合', () => {
  assert.equal(jpName('Economy Double Room'), 'エコノミーダブル');
  assert.equal(jpName('King Double'), 'キングダブル');
  assert.equal(jpName('Twin(No Parking)'), 'ツイン(駐車場なし)');
  assert.equal(jpName('Family Twin-Parking Package'), 'ファミリーツイン(駐車場付き)');
  assert.equal(jpName('DoubleA'), 'ダブルA');
  const r = n => ({ roomClassName: n });
  assert.ok(typeMatches(r('Economy Twin Room'), ['ツイン']));
  assert.ok(!typeMatches(r('Economy Twin Room'), ['シングル']));
  assert.ok(!typeMatches(r('heartful twin'), ['ツイン']));
  assert.ok(typeMatches(r('Accessible Twin Room'), ['ハートフルツイン']));
  assert.ok(typeMatches(r('Tube Single'), []));
});

test('空室判定：連泊は全日、禁煙・喫煙、会員のみ', () => {
  const rooms = [room('SK', 'Single', false, [3, 1]), room('S', 'Single', true, [5, 5]), room('TK', 'Twin', false, [4, 0]), room('WK', 'Double', false, [0, 0], [2, 2])];
  const v = findVacant(rooms, watch('ON,A,,禁煙,1,1,2027/01/17,2,'));
  assert.deepEqual(v.map(x => [x.id, x.general, x.member]), [['SK', 1, 1], ['WK', 0, 2]]);
  assert.equal(findVacant(rooms, watch('ON,A,シングル,禁煙,1,2,2027/01/17,2,')).length, 0);
  assert.equal(findVacant(rooms, watch('ON,A,シングル,禁煙,1,1,2027/01/17,3,')).length, 0, 'データのない日は空室扱いしない');
});

test('通知：開始確認、重複なし、満室が2回続いた後は再通知、送信失敗は再送', async () => {
  const state = newState(), sent = [];
  let vacant = [], fail = false, sheet = HEAD + 'ON,A,,禁煙,1,1,2027/01/17,1,';
  const v = { id: 'SK', name: 'シングル', smoking: false, general: 2, member: 2 };
  const go = (today = '2027-01-01') => runOnce(state, {
    today, loadSheet: async () => sheet, check: async () => ({ hotel: { name: '東横INN A', hotelCode: '00001' }, vacant }),
    send: async t => { if (fail) throw new Error('送信失敗'); sent.push(t); },
  });
  await go(); assert.equal(sent.length, 1); assert.match(sent[0], /✅ 監視を始めました：東横INN A/);
  await go(); assert.equal(sent.length, 1, '満室のままでは開始確認を重複送信しない');
  vacant = [v]; fail = true;
  assert.ok((await go()).lastError); fail = false;
  await go(); await go(); assert.equal(sent.length, 2);
  assert.match(sent[1], /シングル（禁煙）最大2室/);
  vacant = []; await go(); vacant = [v]; await go(); assert.equal(sent.length, 2, '一瞬消えただけでは再通知しない');
  vacant = []; await go(); await go(); vacant = [v]; await go(); assert.equal(sent.length, 3);
  sheet = sheet.replace('ON', 'OFF'); await go(); sheet = sheet.replace('OFF', 'ON'); await go(); assert.equal(sent.length, 4);
  await go('2027-01-18'); await go('2027-01-18'); assert.equal(sent.length, 5); assert.match(sent[4], /終了/);
});

test('1行の誤りは一度だけ知らせ、他の行は監視を続ける', async () => {
  const state = newState(), sent = [];
  const opt = {
    today: '2027-01-01', send: async t => { sent.push(t); },
    loadSheet: async () => HEAD + 'ON,A,,禁煙,1,1,あした,1,\r\nON,B,,禁煙,1,1,2027/01/17,1,',
    check: async () => ({ hotel: { name: 'B', hotelCode: '00002' }, vacant: [{ id: 'S', name: 'シングル', smoking: false, general: 1, member: 1 }] }),
  };
  await runOnce(state, opt);
  const { reports } = await runOnce(state, opt);
  assert.match(reports[1], /予約はこちら\nhttps:.*hotel=00002&start=2027-01-17/, 'テストのメールにも予約リンクを付ける');
  assert.match(sent[1], /予約はこちら\nhttps:.*hotel=00002&start=2027-01-17/);
  assert.equal(sent.length, 2);
  assert.match(sent[0], /2行目/); assert.match(sent[1], /残り1室/);
});

test('記録：店舗名・日付・部屋タイプ・エラー文が読めず、鍵が違えば別の文字列になる', async () => {
  const state = newState(), before = process.env.SHEET_ID;
  try {
    process.env.SHEET_ID = 'key-1';
    const line = 'ON,札幌駅南口,シングル,禁煙,1,1,2027/01/17,1,';
    await runOnce(state, {
      today: '2027-01-01', send: async () => {},
      loadSheet: async () => HEAD + line + '\r\nON,札幌駅北口,,禁煙,1,1,あした,1,\r\nON,なぞの店,,禁煙,1,1,2027/01/18,1,',
      check: async w => {
        if (w.hotel === 'なぞの店') throw new SheetError('店舗名「なぞの店」が見つかりません');
        return { hotel: { name: '東横INN札幌駅南口', hotelCode: '00059' }, vacant: [{ id: 'SK', name: 'シングル', smoking: false, general: 1, member: 1 }] };
      },
    });
    assert.deepEqual([state.active, state.notified, state.rowErrors].map(o => Object.keys(o).length), [1, 1, 2]);
    const keys = [...Object.keys(state.active), ...Object.entries(state.notified).flatMap(([k, v]) => [k, ...Object.keys(v)]), ...Object.keys(state.rowErrors)];
    assert.ok(keys.every(k => /^[0-9a-f]{64}$/.test(k)), JSON.stringify(state));
    const key = watch(line).key;
    process.env.SHEET_ID = 'key-2';
    assert.notEqual(watch(line).key, key);
  } finally { if (before === undefined) delete process.env.SHEET_ID; else process.env.SHEET_ID = before; }
});

test('予約リンク', () => {
  assert.match(bookingUrl('00059', watch('ON,A,,禁煙,2,1,2027/01/31,1,')), /hotel=00059&start=2027-01-31&end=2027-02-01&room=1&people=2&smoking=noSmoking/);
});

const decode = mail => {
  const [head, body] = mail.split('\r\n\r\n');
  return {
    head, text: Buffer.from(body, 'base64').toString(),
    subject: [...head.matchAll(/=\?UTF-8\?B\?(.*?)\?=/g)].map(m => Buffer.from(m[1], 'base64').toString()).join(''),
  };
};

test('メールの組み立て：長い日本語の件名と本文', () => {
  const text = '🏨 空室あり：東横INN新宿御苑前駅3番出口とても長い名前の店舗 1/17(日)\n\n' + 'シングル（禁煙）残り1室\n'.repeat(20);
  const mail = buildMail(text, 'from@example.com', ['a@example.com', 'b@example.com']);
  const d = decode(mail);
  assert.equal(d.subject, text.split('\n')[0]);
  assert.equal(d.text, text);
  assert.match(d.head, /^To: a@example\.com, b@example\.com\r$/m);
  assert.ok(mail.split('\r\n').every(l => l.length <= 78));
});

test('メール送信：模擬サーバーに届き、ログイン失敗はエラーになる', async () => {
  let accept = true, got = '', auth = '', rcpt = [];
  const server = net.createServer(c => {
    let data = false, buf = '';
    c.on('error', () => {});
    c.write('220 test\r\n');
    c.on('data', d => {
      buf += d;
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
        const l = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data) { if (l === '.') { data = false; c.write('250 ok\r\n'); } else got += l + '\r\n'; }
        else if (/^EHLO/i.test(l)) c.write('250-test\r\n250 AUTH PLAIN\r\n');
        else if (/^AUTH PLAIN$/i.test(l)) c.write('334 \r\n');
        else if (/^AUTH PLAIN /i.test(l) || /^[A-Za-z0-9+/=]{12,}$/.test(l)) { auth = Buffer.from(l.replace(/^AUTH PLAIN /i, ''), 'base64').toString(); c.write(accept ? '235 ok\r\n' : '535 no\r\n'); }
        else if (/^RCPT/i.test(l)) { rcpt.push(l); c.write('250 ok\r\n'); }
        else if (/^DATA/i.test(l)) { data = true; c.write('354 go\r\n'); }
        else if (/^QUIT/i.test(l)) c.end('221 bye\r\n');
        else c.write('250 ok\r\n');
      }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  Object.assign(process.env, {
    SMTP_URL: 'smtp://127.0.0.1:' + server.address().port,
    MAIL_USER: 'from@example.com', MAIL_PASSWORD: 'ab"c d\\ef gh', MAIL_TO: 'a@example.com, b@example.com',
  });
  try {
    await sendMail('🏨 空室あり\n本文です');
    assert.equal(auth, '\0from@example.com\0ab"cd\\efgh');
    assert.equal(rcpt.length, 2);
    assert.equal(decode(got).text, '🏨 空室あり\n本文です');
    accept = false;
    await assert.rejects(sendMail('x'), /ログインできません/);
  } finally { server.close(); }
});

test('URL解析：予約画面・検索結果・店舗ページから条件を取り出す', () => {
  assert.deepEqual(
    parseToyokoUrl('https://www.toyoko-inn.com/search/result/room_plan/?hotel=00059&start=2027-01-17&end=2027-01-19&room=2&people=2&smoking=noSmoking&tab=roomType'),
    { hotelCode: '00059', checkin: '2027-01-17', nights: 2, people: 2, rooms: 2, smoking: 'noSmoking', hasUrlRoomFilter: false },
  );
  assert.deepEqual(
    parseToyokoUrl('https://www.toyoko-inn.com/search/result/?hotel=59&start=2027-01-17&roomType=20'),
    { hotelCode: '00059', checkin: '2027-01-17', nights: 1, people: null, rooms: null, smoking: null, hasUrlRoomFilter: true },
  );
  assert.deepEqual(
    parseToyokoUrl('https://www.toyoko-inn.com/en/search/detail/00269/recommend/'),
    { hotelCode: '00269', checkin: null, nights: null, people: null, rooms: null, smoking: null, hasUrlRoomFilter: false },
  );
  for (const bad of [
    'not-a-url',
    'https://example.com/search/result/room_plan/?hotel=00059&start=2027-01-17',
    'https://www.toyoko-inn.com/search/result/?area=431&start=2027-01-17',
    'https://www.toyoko-inn.com/search/result/room_plan/?hotel=abc&start=2027-01-17',
    'https://www.toyoko-inn.com/search/result/room_plan/?hotel=00059&start=2027-01-17&end=2027-01-17',
    'https://www.toyoko-inn.com/search/result/room_plan/?hotel=00059&start=2027-01-01&end=2027-02-15',
    'https://www.toyoko-inn.com/search/result/room_plan/?hotel=00059&end=2027-01-18',
    'https://www.toyoko-inn.com/search/result/room_plan/?hotel=00059&start=2027-01-17&smoking=unknown',
  ]) {
    assert.throws(() => parseToyokoUrl(bad), SheetError, bad);
  }
});

test('URL監視タブ：最小列でも動き、他列で上書き・絞り込みできる', () => {
  const minRows = parseUrlSheet('監視,URL\nON,https://www.toyoko-inn.com/search/result/room_plan/?hotel=00059&start=2027-01-17&end=2027-01-18&room=1&people=2&smoking=noSmoking\nON,\n');
  assert.equal(minRows.length, 1);
  const w1 = toUrlWatch(minRows[0]);
  assert.deepEqual([w1.hotelCode, w1.checkin, w1.nights, w1.people, w1.rooms, w1.smoking, w1.types], ['00059', '2027-01-17', 1, 2, 1, 'noSmoking', []]);

  const fullHead = '監視,URL,部屋タイプ,チェックイン,泊数,禁煙・喫煙,人数,部屋数,メモ\n';
  const rows = parseUrlSheet(fullHead + 'ON,https://www.toyoko-inn.com/search/detail/00059/,"シングル, ツイン",2027/01/20,2,禁煙,2,1,メモ\n');
  const w2 = toUrlWatch(rows[0]);
  assert.deepEqual([w2.hotelCode, w2.checkin, w2.nights, w2.people, w2.rooms, w2.smoking, w2.types], ['00059', '2027-01-20', 2, 2, 1, 'noSmoking', ['シングル', 'ツイン']]);

  // 日付なしURLでチェックイン列がないときはすぐエラー(after=1)、列があるが空なら入力途中(after=5)
  const noDateMin = parseUrlSheet('監視,URL\nON,https://www.toyoko-inn.com/search/detail/00059/\n')[0];
  assert.throws(() => toUrlWatch(noDateMin), e => e instanceof SheetError && e.after === 1);
  const noDateFull = parseUrlSheet(fullHead + 'ON,https://www.toyoko-inn.com/search/detail/00059/,,,,,,,\n')[0];
  assert.throws(() => toUrlWatch(noDateFull), e => e instanceof SheetError && e.after === 5);
  assert.throws(() => parseUrlSheet('監視,リンク\nON,https://www.toyoko-inn.com/\n'), /「URL」の列が見つかりません/);
});

test('URL監視タブ：runOnce で監視リストと併用し、終了通知やエラー通知がタブ名付きで届く', async () => {
  const state = newState(), sent = [];
  const urlHead = '監視,URL,部屋タイプ,メモ\n';
  let urlCsv = urlHead
    + 'ON,https://www.toyoko-inn.com/search/result/room_plan/?hotel=00059&start=2027-01-17&end=2027-01-18&room=1&people=1&smoking=noSmoking,シングル,\n'
    + 'ON,https://example.com/bad,,\n';
  const opt = (today = '2027-01-01') => ({
    today,
    loadSheet: async () => HEAD + 'OFF,A,,,,,,,\n',
    loadUrlSheet: async () => urlCsv,
    resolveHotelName: async code => (code === '00059' ? '東横INN札幌駅南口' : null),
    check: async w => ({ hotel: { name: '東横INN札幌駅南口', hotelCode: w.hotelCode }, vacant: [{ id: 'SK', name: 'シングル', smoking: false, general: 1, member: 1 }] }),
    send: async t => { sent.push(t); },
  });
  await runOnce(state, opt());
  assert.equal(sent.length, 2);
  assert.match(sent[0], /東横INN札幌駅南口/);
  assert.match(sent[1], /⚠ URL監視の3行目を確認してください/);

  // 翌日に終了通知が店舗名付きで届く
  await runOnce(state, opt('2027-01-18'));
  assert.equal(sent.length, 3);
  assert.match(sent[2], /🏁 チェックイン日を過ぎたので監視を終了しました\n東横INN札幌駅南口/);
});

