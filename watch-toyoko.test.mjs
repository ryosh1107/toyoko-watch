// 実行: node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { parseSheet, toWatch, parseToyokoUrl, parseUrlSheet, toUrlWatch, jpName, typeMatches, findVacant, runOnce, newState, SheetError, bookingUrl, buildMail, sendMail, sendLine } from './watch-toyoko.mjs';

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

test('通知：空室時のみ送信し、重複なし・満室2回後に再通知・失敗は再送・状態はシートへ記録', async () => {
  const state = newState(), sent = [], written = [];
  let vacant = [], fail = false, sheet = HEAD + 'ON,A,,禁煙,1,1,2027/01/17,1,';
  const v = { id: 'SK', name: 'シングル', smoking: false, general: 2, member: 2 };
  const go = (today = '2027-01-01') => runOnce(state, {
    today, loadSheet: async () => sheet, check: async () => ({ hotel: { name: '東横INN A', hotelCode: '00001' }, vacant }),
    send: async t => { if (fail) throw new Error('送信失敗'); sent.push(t); },
    writeStatus: async u => { written.push(...u); },
  });
  await go(); assert.equal(sent.length, 0, '満室では通知を送らない');
  assert.match(written.at(-1).text, /✅ 監視中｜東横INN A/);
  const beforeLen = written.length;
  await go(); assert.equal(written.length, beforeLen, '状態が変わらなければシートへ再書き込みしない');
  vacant = [v]; fail = true;
  assert.ok((await go()).lastError); fail = false;
  await go(); await go(); assert.equal(sent.length, 1);
  assert.match(sent[0], /シングル（禁煙）最大2室/);
  vacant = []; await go(); vacant = [v]; await go(); assert.equal(sent.length, 1, '一瞬消えただけでは再通知しない');
  vacant = []; await go(); await go(); vacant = [v]; await go(); assert.equal(sent.length, 2);
  sheet = sheet.replace('ON', 'OFF'); await go();
  assert.equal(written.at(-1).text, '— 停止中');
  sheet = sheet.replace('OFF', 'ON'); await go(); assert.equal(sent.length, 3);
  await go('2027-01-18'); await go('2027-01-18'); assert.equal(sent.length, 3, '終了はシートのみ記載で通知しない');
  assert.match(written.at(-1).text, /🏁 監視終了｜A/);
});

test('1行の誤りはシート状態に記録し、他の行は監視を続ける', async () => {
  const state = newState(), sent = [], written = [];
  const opt = {
    today: '2027-01-01', send: async t => { sent.push(t); }, writeStatus: async u => { written.push(...u); },
    loadSheet: async () => HEAD + 'ON,A,,禁煙,1,1,あした,1,\r\nON,B,,禁煙,1,1,2027/01/17,1,',
    check: async () => ({ hotel: { name: 'B', hotelCode: '00002' }, vacant: [{ id: 'S', name: 'シングル', smoking: false, general: 1, member: 1 }] }),
  };
  await runOnce(state, opt);
  const { reports } = await runOnce(state, opt);
  assert.match(reports[1], /予約はこちら\nhttps:.*hotel=00002&start=2027-01-17/, 'テストのメールにも予約リンクを付ける');
  assert.equal(sent.length, 1);
  assert.match(sent[0], /残り1室/);
  assert.ok(written.some(u => u.line === 2 && /⚠ 要確認/.test(u.text)));
  assert.ok(written.some(u => u.line === 3 && /🏨 空室あり/.test(u.text)));
});

test('記録：店舗名・日付・部屋タイプ・エラー文が読めず、鍵が違えば別の文字列になる', async () => {
  const state = newState(), before = process.env.SHEET_ID;
  try {
    process.env.SHEET_ID = 'key-1';
    const line = 'ON,札幌駅南口,シングル,禁煙,1,1,2027/01/17,1,';
    await runOnce(state, {
      today: '2027-01-01', send: async () => {}, writeStatus: async () => {},
      loadSheet: async () => HEAD + line + '\r\nON,札幌駅北口,,禁煙,1,1,あした,1,\r\nON,なぞの店,,禁煙,1,1,2027/01/18,1,',
      check: async w => {
        if (w.hotel === 'なぞの店') throw new SheetError('店舗名「なぞの店」が見つかりません');
        return { hotel: { name: '東横INN札幌駅南口', hotelCode: '00059' }, vacant: [{ id: 'SK', name: 'シングル', smoking: false, general: 1, member: 1 }] };
      },
    });
    assert.deepEqual([state.active, state.notified, state.rowErrors, state.sheetStatus].map(o => Object.keys(o).length), [1, 1, 2, 3]);
    const keys = [
      ...Object.keys(state.active),
      ...Object.entries(state.notified).flatMap(([k, v]) => [k, ...Object.keys(v)]),
      ...Object.keys(state.rowErrors),
      ...Object.keys(state.sheetStatus),
      ...Object.values(state.sheetStatus),
    ];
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

test('URL監視タブ：runOnce で監視リストと併用し、状態がシートへ記録され空室のみ通知する', async () => {
  const state = newState(), sent = [], written = [];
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
    writeStatus: async u => { written.push(...u); },
  });
  await runOnce(state, opt());
  assert.equal(sent.length, 1);
  assert.match(sent[0], /東横INN札幌駅南口/);
  assert.ok(written.some(u => u.sheet === 'URL監視' && u.line === 3 && /⚠ 要確認/.test(u.text)));

  // 翌日に終了がシート状態へ記録され、余分な通知は送らない
  await runOnce(state, opt('2027-01-18'));
  assert.equal(sent.length, 1);
  assert.ok(written.some(u => u.sheet === 'URL監視' && u.line === 2 && /🏁 監視終了｜東横INN札幌駅南口/.test(u.text)));
});

test('LINE送信：push / multicast / broadcast 切替と認証エラー', async () => {
  const realFetch = globalThis.fetch;
  const saved = { tok: process.env.LINE_CHANNEL_ACCESS_TOKEN, uid: process.env.LINE_USER_ID };
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), auth: init.headers.Authorization, body: JSON.parse(init.body) });
    return new Response('{}', { status: init.headers.Authorization.includes('bad') ? 401 : 200 });
  };
  try {
    process.env.LINE_CHANNEL_ACCESS_TOKEN = 'tok-123';
    process.env.LINE_USER_ID = 'U111';
    await sendLine('テスト1');
    process.env.LINE_USER_ID = 'U111, U222';
    await sendLine('テスト2');
    delete process.env.LINE_USER_ID;
    await sendLine('テスト3');
    assert.equal(calls[0].url, 'https://api.line.me/v2/bot/message/push');
    assert.equal(calls[0].body.to, 'U111');
    assert.equal(calls[1].url, 'https://api.line.me/v2/bot/message/multicast');
    assert.deepEqual(calls[1].body.to, ['U111', 'U222']);
    assert.equal(calls[2].url, 'https://api.line.me/v2/bot/message/broadcast');
    process.env.LINE_CHANNEL_ACCESS_TOKEN = 'bad-tok';
    await assert.rejects(sendLine('x'), /LINE_CHANNEL_ACCESS_TOKEN/);
  } finally {
    globalThis.fetch = realFetch;
    if (saved.tok === undefined) delete process.env.LINE_CHANNEL_ACCESS_TOKEN; else process.env.LINE_CHANNEL_ACCESS_TOKEN = saved.tok;
    if (saved.uid === undefined) delete process.env.LINE_USER_ID; else process.env.LINE_USER_ID = saved.uid;
  }
});


