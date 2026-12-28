// 実行: node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSheet, toWatch, jpName, typeMatches, findVacant, runOnce, newState, SheetError, bookingUrl } from './watch-toyoko.mjs';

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

test('通知：重複なし、満室が2回続いた後は再通知、送信失敗は再送', async () => {
  const state = newState(), sent = [];
  let vacant = [], fail = false, sheet = HEAD + 'ON,A,,禁煙,1,1,2027/01/17,1,';
  const v = { id: 'SK', name: 'シングル', smoking: false, general: 2, member: 2 };
  const go = (today = '2027-01-01') => runOnce(state, {
    today, loadSheet: async () => sheet, check: async () => ({ hotel: { name: '東横INN A', hotelCode: '00001' }, vacant }),
    send: async t => { if (fail) throw new Error('LINE'); sent.push(t); },
  });
  await go(); assert.equal(sent.length, 0);
  vacant = [v]; fail = true;
  assert.ok((await go()).lastError); fail = false;
  await go(); await go(); assert.equal(sent.length, 1);
  assert.match(sent[0], /シングル（禁煙）最大2室/);
  vacant = []; await go(); vacant = [v]; await go(); assert.equal(sent.length, 1, '一瞬消えただけでは再通知しない');
  vacant = []; await go(); await go(); vacant = [v]; await go(); assert.equal(sent.length, 2);
  sheet = sheet.replace('ON', 'OFF'); await go(); sheet = sheet.replace('OFF', 'ON'); await go(); assert.equal(sent.length, 3);
  await go('2027-01-18'); await go('2027-01-18'); assert.equal(sent.length, 4); assert.match(sent[3], /終了/);
});

test('1行の誤りは一度だけ知らせ、他の行は監視を続ける', async () => {
  const state = newState(), sent = [];
  const opt = {
    today: '2027-01-01', send: async t => { sent.push(t); },
    loadSheet: async () => HEAD + 'ON,A,,禁煙,1,1,あした,1,\r\nON,B,,禁煙,1,1,2027/01/17,1,',
    check: async () => ({ hotel: { name: 'B', hotelCode: '00002' }, vacant: [{ id: 'S', name: 'シングル', smoking: false, general: 1, member: 1 }] }),
  };
  await runOnce(state, opt); await runOnce(state, opt);
  assert.equal(sent.length, 2);
  assert.match(sent[0], /2行目/); assert.match(sent[1], /残り1室/);
});

test('予約リンク', () => {
  assert.match(bookingUrl('00059', watch('ON,A,,禁煙,2,1,2027/01/31,1,')), /hotel=00059&start=2027-01-31&end=2027-02-01&room=1&people=2&smoking=noSmoking/);
});
