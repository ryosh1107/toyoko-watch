// 東横インの空室監視 → メール通知
// 監視する店舗・部屋は Google スプレッドシートで管理し、毎回読み直す（ON/OFFや追加がすぐ反映される）。
// 公開リポジトリのログは誰でも見られるので、店舗名や日付はログに出さず件数だけにする。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const SITE = 'https://www.toyoko-inn.com';
const env = process.env;
const INTERVAL_SEC = Math.max(60, Number(env.INTERVAL_SEC || 120)); // チェック間隔（秒）。相手サイトのため60秒未満にはしない
const LOOP_MINUTES = Number(env.LOOP_MINUTES || 330);
const REQUEST_GAP_MS = 1000;   // サイトへの連続アクセスの間隔
const ERROR_NOTIFY_AFTER = 3;  // 通信エラーはこの回数続いたら知らせる
const CLEAR_AFTER = 2;         // この回数続けて満室なら「通知済み」を消す（出たり消えたりでの連投防止）
const TEST = env.TEST_MODE === 'true';
const DRY_RUN = env.DRY_RUN === 'true'; // メールを送らず画面に出す（手元での確認用）
const STATE = env.STATE_FILE || 'state/state.json';
const URL_SHEET_NAME = (env.URL_SHEET_NAME ?? 'URL監視').trim();

const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
export const todayJst = (t = Date.now()) => new Date(t + 9 * 3600e3).toISOString().slice(0, 10);
export const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400e3).toISOString().slice(0, 10);
// 記録（state.json）は公開リポジトリのキャッシュに入り、他人に読まれることがある。
// 店舗名や日付が分からないよう、SHEET_ID を鍵にして元に戻せない文字列に変えてから使う
export const hide = s => createHmac('sha256', env.SHEET_ID || 'local').update(s).digest('hex');
const nowText = () => new Date().toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo' });

// 書き間違いなど、シートを直せば解決するエラー（1回だけ知らせる）。
// after は知らせるまでの回数。入力の途中や、サイトの一時的な不調かもしれないものは、続いたときだけ知らせる
export class SheetError extends Error {
  constructor(message, after = 1) { super(message); this.after = after; }
}

// ---------- スプレッドシート ----------
export function parseCsv(text) {
  const rows = [[]];
  let cell = '', quoted = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { rows.at(-1).push(cell); cell = ''; }
    else if (c === '\n') { rows.at(-1).push(cell); cell = ''; rows.push([]); }
    else if (c !== '\r') cell += c;
  }
  rows.at(-1).push(cell);
  return rows;
}

const isOn = v => ['on', 'true', '1', '○', '◯', '✓'].includes(norm(v));

function parseDate(raw, label = 'チェックイン') {
  const m = norm(raw).match(/^(\d{4})[/\-.年](\d{1,2})[/\-.月](\d{1,2})日?$/);
  const d = m && `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  if (!d || Number.isNaN(Date.parse(d)) || addDays(d, 0) !== d) {
    throw new SheetError(`${label}「${raw}」は 2027/01/17 の形で入れてください`);
  }
  return d;
}

function parseIntRange(raw, label, max, fallback = 1) {
  const v = norm(raw);
  if (!v) return fallback;
  const n = Number(v.replace(/[人名室泊]$/, ''));
  if (!Number.isInteger(n) || n < 1 || n > max) throw new SheetError(`${label}「${raw}」は1〜${max}の数字で入れてください`);
  return n;
}

function parseSmoking(raw, label = '禁煙・喫煙') {
  const s = norm(raw);
  const smoking = { 禁煙: 'noSmoking', 喫煙: 'smoking', どちらでも: 'all', nosmoking: 'noSmoking', smoking: 'smoking', all: 'all', '': 'all' }[s];
  if (!smoking) throw new SheetError(`${label}「${raw}」は 禁煙／喫煙／どちらでも のどれかにしてください`);
  return smoking;
}

export function parseSheet(csv) {
  const [head, ...body] = parseCsv(csv);
  const names = head.map(norm);
  const col = {};
  for (const h of ['監視', '店舗名', '部屋タイプ', '禁煙・喫煙', '人数', '部屋数', 'チェックイン', '泊数']) {
    col[h] = names.indexOf(norm(h));
    if (col[h] < 0) throw new Error(`スプレッドシートに「${h}」の列が見つかりません（共有設定も確認してください）`);
  }
  return body
    .map((cells, i) => ({ sheet: '監視リスト', isUrl: false, line: i + 2, get: h => String(cells[col[h]] ?? '').trim() }))
    .filter(r => isOn(r.get('監視')))
    .filter(r => r.get('店舗名') || r.get('チェックイン')); // ONだけ選んだ行は、まだ書いていないとみなす
}

// 1行を監視条件に直す
export function toWatch(row) {
  const hotel = row.get('店舗名');
  if (!hotel) throw new SheetError('店舗名が空です', 5);
  if (!row.get('チェックイン')) throw new SheetError('チェックインが空です', 5);
  const checkin = parseDate(row.get('チェックイン'));
  const smoking = parseSmoking(row.get('禁煙・喫煙'));
  const w = {
    hotel, checkin, smoking,
    types: row.get('部屋タイプ').split(/[,、，\n]/).map(norm).filter(Boolean),
    people: parseIntRange(row.get('人数'), '人数', 9),
    rooms: parseIntRange(row.get('部屋数'), '部屋数', 9),
    nights: parseIntRange(row.get('泊数'), '泊数', 30),
  };
  w.key = hide(JSON.stringify([norm(hotel), w.types, smoking, w.people, w.rooms, checkin, w.nights]));
  return w;
}

// ---------- URL監視タブ ----------
export function parseToyokoUrl(raw) {
  let u;
  try { u = new URL(String(raw ?? '').trim()); } catch {
    throw new SheetError('URLの形が正しくありません（https://www.toyoko-inn.com/... の形で入れてください）');
  }
  if (!['http:', 'https:'].includes(u.protocol) || (u.hostname !== 'toyoko-inn.com' && !u.hostname.endsWith('.toyoko-inn.com'))) {
    throw new SheetError('東横イン公式サイト（toyoko-inn.com）のURLを入れてください');
  }
  const codeParam = u.searchParams.get('hotel') || u.searchParams.get('hotelCode') || '';
  const pathMatch = u.pathname.match(/\/(?:search\/detail|hotel)\/(\d{1,5})(?:\/|$)/i);
  const rawCode = codeParam.trim() || pathMatch?.[1] || '';
  if (!/^\d{1,5}$/.test(rawCode)) {
    throw new SheetError('URLから店舗コードを読み取れません（店舗を選んで開いたページのURLを貼ってください）');
  }
  const hotelCode = rawCode.padStart(5, '0');

  const startRaw = (u.searchParams.get('start') || u.searchParams.get('checkin') || '').trim();
  const endRaw = (u.searchParams.get('end') || u.searchParams.get('checkout') || '').trim();
  if (!startRaw && endRaw) throw new SheetError('URLにチェックイン日（start）がありません');
  const checkin = startRaw ? parseDate(startRaw, 'URLのチェックイン日') : null;
  let nights = null;
  if (checkin) {
    if (endRaw) {
      const checkout = parseDate(endRaw, 'URLのチェックアウト日');
      nights = Math.round((Date.parse(checkout + 'T00:00:00Z') - Date.parse(checkin + 'T00:00:00Z')) / 86400e3);
      if (nights < 1) throw new SheetError('URLのチェックアウト日がチェックイン日以前になっています');
      if (nights > 30) throw new SheetError('URLの泊数は1〜30泊にしてください');
    } else {
      nights = 1;
    }
  }

  const peopleRaw = (u.searchParams.get('people') || '').trim();
  const roomRaw = (u.searchParams.get('room') || '').trim();
  const smokingRaw = (u.searchParams.get('smoking') || u.searchParams.get('smokingType') || '').trim();
  const hasUrlRoomFilter = Boolean((u.searchParams.get('roomType') || u.searchParams.get('plan') || '').trim());
  return {
    hotelCode, checkin, nights,
    people: peopleRaw ? parseIntRange(peopleRaw, 'URLの人数', 9) : null,
    rooms: roomRaw ? parseIntRange(roomRaw, 'URLの部屋数', 9) : null,
    smoking: smokingRaw ? parseSmoking(smokingRaw, 'URLの禁煙・喫煙') : null,
    hasUrlRoomFilter,
  };
}

export function parseUrlSheet(csv, sheetName = URL_SHEET_NAME || 'URL監視') {
  const [head, ...body] = parseCsv(csv);
  const names = head.map(norm);
  const col = {};
  for (const h of ['監視', 'URL']) {
    col[h] = names.indexOf(norm(h));
    if (col[h] < 0) throw new Error(`「${sheetName}」タブに「${h}」の列が見つかりません`);
  }
  for (const h of ['部屋タイプ', '禁煙・喫煙', '人数', '部屋数', 'チェックイン', '泊数']) {
    col[h] = names.indexOf(norm(h));
  }
  return body
    .map((cells, i) => ({
      sheet: sheetName, isUrl: true, line: i + 2,
      has: h => col[h] >= 0,
      get: h => (col[h] >= 0 ? String(cells[col[h]] ?? '').trim() : ''),
    }))
    .filter(r => isOn(r.get('監視')))
    .filter(r => r.get('URL') || r.get('チェックイン')); // ONだけ選んだ行は、まだ書いていないとみなす
}

export function toUrlWatch(row) {
  const url = row.get('URL');
  if (!url) throw new SheetError('URLが空です', 5);
  const parsed = parseToyokoUrl(url);
  const sheetCheckin = row.get('チェックイン');
  const checkin = sheetCheckin ? parseDate(sheetCheckin) : parsed.checkin;
  if (!checkin) {
    throw new SheetError('チェックイン日がありません（日付入りのURLを貼るか、「チェックイン」列に入れてください）', row.has('チェックイン') ? 5 : 1);
  }
  const nights = row.get('泊数') ? parseIntRange(row.get('泊数'), '泊数', 30) : (parsed.nights ?? 1);
  const people = row.get('人数') ? parseIntRange(row.get('人数'), '人数', 9) : (parsed.people ?? 1);
  const rooms = row.get('部屋数') ? parseIntRange(row.get('部屋数'), '部屋数', 9) : (parsed.rooms ?? 1);
  const smoking = row.get('禁煙・喫煙') ? parseSmoking(row.get('禁煙・喫煙')) : (parsed.smoking ?? 'all');
  const types = row.get('部屋タイプ').split(/[,、，\n]/).map(norm).filter(Boolean);
  const w = {
    hotel: null, hotelCode: parsed.hotelCode, checkin, smoking, types, people, rooms, nights,
    hasUrlRoomFilter: parsed.hasUrlRoomFilter && !types.length,
  };
  w.key = hide(JSON.stringify(['url', parsed.hotelCode, w.types, smoking, w.people, w.rooms, checkin, w.nights]));
  return w;
}

// ---------- 部屋タイプ ----------
const JP = [
  [/electronic cigarette/g, '電子タバコ'], [/dog friendly/g, '愛犬'], [/accessible|heartful/g, 'ハートフル'],
  [/sleep(ing)? ?pj/g, 'すいみんPJ'], [/active relax/g, 'アクティブリラックス'], [/premium plus/g, 'プレミアムプラス'],
  [/wide space/g, 'ワイドスペース'], [/oc(ea|ae)n ?view|ocean/g, 'オーシャンビュー'], [/city ?view/g, 'シティビュー'],
  [/economy/g, 'エコノミー'], [/deluxe/g, 'デラックス'], [/hollywood/g, 'ハリウッド'], [/family/g, 'ファミリー'],
  [/connecting/g, 'コネクティング'], [/divided/g, 'セパレート'], [/gaming/g, 'ゲーミング'], [/king/g, 'キング'],
  [/single/g, 'シングル'], [/double/g, 'ダブル'], [/twin/g, 'ツイン'], [/triple/g, 'トリプル'],
  [/\(?no parking\)?/g, '(駐車場なし)'], [/-?parking( package)?/g, '(駐車場付き)'], [/\broom\b/g, ''],
];
export function jpName(en) {
  let s = String(en).toLowerCase().trim();
  // 「King Double」の king より先に「parking」を片付ける
  for (const [re, ja] of [...JP.slice(-3), ...JP]) s = s.replace(re, ja);
  return s.replace(/\s+/g, '').replace(/[a-z]$/, c => c.toUpperCase()) || String(en);
}

// 「ツイン」は「エコノミーツイン」なども含む。ハートフル・愛犬の部屋は名指しされたときだけ対象にする
export function typeMatches(room, types) {
  if (!types.length) return true;
  const ja = norm(jpName(room.roomClassName)), en = norm(room.roomClassName);
  return types.some(t => {
    if (!ja.includes(t) && !en.includes(t)) return false;
    return ['ハートフル', '愛犬'].every(sp => !ja.includes(norm(sp)) || t.includes(norm(sp)) || en.includes(t));
  });
}

// 連泊の全日で希望室数以上ある部屋を返す。
// サイトの数字は「予約できるプランごとの室数の合計」なので、実際の残室数以上の値になる（1なら確実に残り1室）
export function findVacant(rooms, w) {
  const nights = Array.from({ length: w.nights }, (_, i) => addDays(w.checkin, i));
  return rooms.filter(r => (w.smoking === 'all' || r.isSmoking === (w.smoking === 'smoking')) && typeMatches(r, w.types))
    .map(r => {
      const byDate = new Map(r.vacant.map(v => [v.date, v]));
      const min = k => Math.min(...nights.map(d => byDate.get(d)?.[k] ?? 0));
      return {
        id: r.roomTypeId, name: jpName(r.roomClassName), smoking: r.isSmoking,
        general: min('generalVacantRoom'), member: min('membershipVacantRoom'),
      };
    })
    .filter(r => Math.max(r.general, r.member) >= w.rooms);
}

// ---------- 東横インのサイト ----------
let lastRequest = 0;
async function api(proc, json, dateFields = []) {
  await sleep(Math.max(0, lastRequest + REQUEST_GAP_MS - Date.now()));
  lastRequest = Date.now();
  const input = { 0: { json, meta: { values: Object.fromEntries(dateFields.map(f => [f, ['Date']])) } } };
  const r = await fetch(`${SITE}/api/trpc/${proc}?batch=1&input=${encodeURIComponent(JSON.stringify(input))}`,
    { signal: AbortSignal.timeout(20000) });
  if (!r.ok) {
    const err = new Error(`東横インのサイトがエラーを返しました（HTTP ${r.status}）`);
    err.status = r.status;
    throw err;
  }
  const data = (await r.json())?.[0]?.result?.data?.json;
  if (!data) throw new Error('東横インのサイトの応答が読めません（作りが変わった可能性）');
  return data;
}
const jstMidnight = d => new Date(d + 'T00:00:00+09:00').toISOString();

const hotelCache = new Map();
const hotelCodeCache = new Map();
async function findHotel(name) {
  const word = norm(name).replace(/^東横(inn|イン)/, '');
  if (hotelCache.has(word)) return hotelCache.get(word);
  const { hotels } = await api('public.hotels.keywords.list', { word, isGroupReserve: false, locale: 'ja' });
  if (!Array.isArray(hotels)) throw new Error('店舗検索の応答が読めません（作りが変わった可能性）');
  const short = h => norm(h.name).replace(/^東横(inn|イン)/, '');
  const hit = hotels.find(h => short(h) === word) ?? (hotels.length === 1 ? hotels[0] : null);
  if (!hit) {
    throw new SheetError(hotels.length
      ? `店舗名「${name}」に当てはまる店が複数あります：${hotels.slice(0, 5).map(h => h.name).join('、')}`
      : `店舗名「${name}」が見つかりません`);
  }
  hotelCache.set(word, hit);
  if (hit.hotelCode) hotelCodeCache.set(hit.hotelCode, hit);
  return hit;
}

export async function findHotelByCode(code) {
  if (hotelCodeCache.has(code)) return hotelCodeCache.get(code);
  let data;
  try {
    data = await api('public.hotels.byId', { hotelCode: code, locale: 'ja' });
  } catch (e) {
    if (e.status === 404) throw new SheetError(`店舗コード「${code}」の店舗が見つかりません`);
    throw e;
  }
  if (!data?.name || typeof data.name !== 'string') {
    throw new Error('店舗情報の応答が読めません（作りが変わった可能性）');
  }
  const hit = { hotelCode: String(data.hotelCode || code), name: data.name };
  hotelCodeCache.set(code, hit);
  return hit;
}

// カレンダーは1回で7日分返るので、連泊が長いときは分けて取得してつなぐ
async function fetchRooms(code, w, cache) {
  const rooms = new Map();
  for (let i = 0; i < w.nights; i += 7) {
    const from = addDays(w.checkin, i);
    const k = `${code}|${from}|${w.people}`;
    if (!cache.has(k)) {
      const d = await api('hotels.availabilities.calendar',
        { hotelCode: code, checkinDate: jstMidnight(from), numberOfPeople: w.people, smokingType: 'all' }, ['checkinDate']);
      const readable = r => Array.isArray(r.vacant) && r.vacant.some(v => v.date === from)
        && r.vacant.every(v => Number.isInteger(v.generalVacantRoom) && Number.isInteger(v.membershipVacantRoom));
      if (!Array.isArray(d.rooms) || !d.rooms.every(readable)) {
        throw new Error('空室カレンダーが読めません（サイトの作りが変わった可能性）');
      }
      // 対象外の日や人数では部屋が0件になる。この行だけの問題なので、ほかの行の間隔はのばさない
      if (!d.rooms.length) throw new SheetError('この日付・人数の空室情報がサイトにありません（まだ予約できない日か、1室の人数が多すぎる可能性）', 3);
      cache.set(k, d.rooms);
    }
    for (const r of cache.get(k)) {
      if (rooms.has(r.roomTypeId)) rooms.get(r.roomTypeId).vacant.push(...r.vacant);
      else rooms.set(r.roomTypeId, { ...r, vacant: [...r.vacant] });
    }
  }
  return [...rooms.values()];
}

// 2室以上は合計値だけでは判断できないので、希望室数・全泊で予約できるかを別の問い合わせで確かめる
async function enoughRooms(code, w) {
  const d = await api('hotels.availabilities.prices', {
    hotelCodes: [code], checkinDate: jstMidnight(w.checkin), checkoutDate: jstMidnight(addDays(w.checkin, w.nights)),
    numberOfPeople: w.people, numberOfRoom: w.rooms, smokingType: w.smoking,
  }, ['checkinDate', 'checkoutDate']);
  if (typeof d.prices?.[code]?.existEnoughVacantRooms !== 'boolean') throw new Error('室数の確認の応答が読めません（作りが変わった可能性）');
  return d.prices[code].existEnoughVacantRooms;
}

export async function check(w, cache = new Map()) {
  const hotel = w.hotelCode ? await findHotelByCode(w.hotelCode) : await findHotel(w.hotel);
  const rooms = await fetchRooms(hotel.hotelCode, w, cache);
  if (!rooms.some(r => typeMatches(r, w.types))) {
    throw new SheetError(`部屋タイプ「${w.types.join('、')}」は${hotel.name}にありません（${[...new Set(rooms.map(r => jpName(r.roomClassName)))].join('、')}）`);
  }
  let vacant = findVacant(rooms, w);
  if (w.rooms > 1 && vacant.some(v => v.general >= w.rooms) && !(await enoughRooms(hotel.hotelCode, w))) {
    vacant = vacant.filter(v => v.general < w.rooms); // 会員だけの空きは、この確認では分からないので残す
  }
  return { hotel, vacant };
}

// ---------- 通知 ----------
const md = d => { const [, m, day] = d.split('-').map(Number); return `${m}/${day}(${'日月火水木金土'[new Date(d + 'T00:00:00Z').getUTCDay()]})`; };
const smokeText = { noSmoking: '禁煙', smoking: '喫煙', all: '禁煙・喫煙どちらでも' };
const condText = w => `${md(w.checkin)}から${w.nights}泊　${w.people}名×${w.rooms}室　${smokeText[w.smoking]}`;
const roomText = (v, w) => {
  const memberOnly = v.general < w.rooms;
  const n = memberOnly ? v.member : v.general;
  return `・${v.name}（${v.smoking ? '喫煙' : '禁煙'}）${n === 1 ? '残り1室' : `最大${n}室`}${memberOnly ? ' ※クラブカード会員のみ' : ''}`;
};
export function bookingUrl(code, w) {
  return `${SITE}/search/result/room_plan/?` + new URLSearchParams({
    hotel: code, start: w.checkin, end: addDays(w.checkin, w.nights), room: w.rooms, people: w.people, smoking: w.smoking,
  });
}
export const vacancyMessage = (hotel, w, vacant) => [
  `🏨 空室あり：${hotel.name} ${md(w.checkin)}`, '', condText(w), '', ...vacant.map(v => roomText(v, w)), '',
  ...(w.rooms > 1 ? ['※同じ部屋タイプで希望の室数がそろうかは予約画面で確認してください', ''] : []),
  '予約はこちら', bookingUrl(hotel.hotelCode, w),
].join('\n');

const nowStampJst = (t = Date.now()) => {
  const d = new Date(t + 9 * 3600e3);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
};
const typeSummary = w => (w.types.length ? w.types.join('・') : '全部屋');
const watchStatusText = (hotel, w, vacant) => {
  if (vacant.length) {
    const rooms = vacant.slice(0, 3).map(v => {
      const memberOnly = v.general < w.rooms;
      const n = memberOnly ? v.member : v.general;
      return `${v.name}${n === 1 ? '残1' : `最大${n}`}${memberOnly ? '会員' : ''}`;
    }).join('／') + (vacant.length > 3 ? ` 他${vacant.length - 3}件` : '');
    return `🏨 空室あり｜${hotel.name} ${condText(w)}（${rooms}）`;
  }
  const filterNote = w.hasUrlRoomFilter ? ' ※URL部屋指定は無効→部屋タイプ列へ' : '';
  return `✅ 監視中｜${hotel.name} ${condText(w)}（${typeSummary(w)}）${filterNote}`;
};

const b64 = t => Buffer.from(t, 'utf8').toString('base64');

// 件名は1行目。日本語の件名は短く区切って符号化する決まり（RFC 2047）
export function buildMail(text, from, to, date = new Date()) {
  const subject = text.split('\n')[0];
  const chunks = [...subject].reduce((acc, c) => {
    if (Buffer.byteLength(acc.at(-1) + c) > 42) acc.push('');
    acc[acc.length - 1] += c;
    return acc;
  }, ['']);
  return [
    `From: ${from}`, `To: ${to.join(', ')}`,
    `Subject: ${chunks.map(c => `=?UTF-8?B?${b64(c)}?=`).join('\r\n ')}`,
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`, `Message-ID: <${randomUUID()}@toyoko-watch>`,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '',
    b64(text).replace(/.{76}/g, '$&\r\n'), '',
  ].join('\r\n');
}

// curl でメールを送る。パスワードは他から見えないよう、引数ではなく標準入力で渡す。
// 送れなかったときはエラーにする（「通知済み」にせず、次の回でもう一度送るため）
export async function sendMail(text) {
  if (DRY_RUN) { console.log(`--- メール（送信しない確認モード）---\n${text}\n---`); return; }
  const from = env.MAIL_USER.trim();
  const to = env.MAIL_TO.split(/[,、\s]+/).filter(Boolean);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toyoko-mail-'));
  try {
    const file = path.join(dir, 'mail.txt');
    fs.writeFileSync(file, buildMail(text, from, to));
    const q = v => `"${v.replace(/[\\"]/g, '\\$&')}"`;
    const config = [
      `url = ${q(env.SMTP_URL || 'smtps://smtp.gmail.com:465')}`,
      `user = ${q(`${from}:${env.MAIL_PASSWORD.replace(/\s/g, '')}`)}`,
      `mail-from = ${q(from)}`, ...to.map(t => `mail-rcpt = ${q(t)}`),
      `upload-file = ${q(file)}`, 'max-time = 40', 'silent',
    ].join('\n');
    const code = await new Promise((resolve, reject) => {
      const p = spawn('curl', ['--disable', '--config', '-'], { stdio: ['pipe', 'ignore', 'ignore'] });
      p.on('error', reject).on('close', resolve);
      p.stdin.on('error', () => {}); // curl が先に終わったときは close の番号で分かる
      p.stdin.end(config);
    });
    // 詳しい応答にはアドレスが入ることがあるので、公開されるログには番号だけを出す
    if (code === 67) throw new Error('メールを送れません（ログインできません。MAIL_USER と MAIL_PASSWORD を確認してください）');
    if (code !== 0) throw new Error(`メールを送れません（curl のエラー番号 ${code}）`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// LINE Messaging API で送る。LINE_USER_ID があれば個別送信（push/multicast）、なければ broadcast
export async function sendLine(text) {
  if (DRY_RUN) { console.log(`--- LINE（送信しない確認モード）---\n${text}\n---`); return; }
  const token = env.LINE_CHANNEL_ACCESS_TOKEN.trim();
  const ids = (env.LINE_USER_ID || '').split(/[,、\s]+/).filter(Boolean);
  const message = { type: 'text', text: String(text).slice(0, 4900) };
  const [endpoint, body] = ids.length === 1
    ? ['push', { to: ids[0], messages: [message] }]
    : ids.length > 1
      ? ['multicast', { to: ids, messages: [message] }]
      : ['broadcast', { messages: [message] }];
  const r = await fetch(`https://api.line.me/v2/bot/message/${endpoint}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  if (r.status === 401) throw new Error('LINE通知を送れません（LINE_CHANNEL_ACCESS_TOKEN を確認してください）');
  if (!r.ok) throw new Error(`LINE通知を送れません（HTTP ${r.status}）`);
}

export async function sendNotify(text) {
  if (env.LINE_CHANNEL_ACCESS_TOKEN?.trim()) return sendLine(text);
  return sendMail(text);
}

// GAS Web アプリ経由でスプレッドシートの「状態」列を更新する（変化があった行だけ送る）
export async function writeSheetStatuses(updates) {
  if (!updates.length) return;
  if (DRY_RUN) {
    console.log(`--- シート状態更新（確認モード）---\n${updates.map(u => `${u.sheet} ${u.line}行目: ${u.text || '（空欄）'}`).join('\n')}\n---`);
    return;
  }
  const url = (env.STATUS_WEBHOOK_URL || '').trim();
  if (!url) return;
  const r = await fetch(url, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: (env.STATUS_WEBHOOK_TOKEN || '').trim(), updates }),
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`シートの状態を書き込めません（HTTP ${r.status}）`);
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    const res = await r.json();
    if (res && res.ok === false) throw new Error('シートの状態を書き込めません（トークンまたはGAS設定を確認してください）');
  }
}

// ---------- 1回分のチェック ----------
export const newState = () => ({ notified: {}, active: {}, ended: {}, rowErrors: {}, sheetStatus: {}, fails: 0, failNotified: false });

function collectInactiveStatuses(csv, sheetName, isUrl) {
  const [head = [], ...body] = parseCsv(csv);
  const names = head.map(norm);
  const colWatch = names.indexOf(norm('監視'));
  const colKey = names.indexOf(norm(isUrl ? 'URL' : '店舗名'));
  const colDate = names.indexOf(norm('チェックイン'));
  const out = [];
  body.forEach((cells, i) => {
    const line = i + 2;
    const w = colWatch >= 0 ? String(cells[colWatch] ?? '').trim() : '';
    const k = colKey >= 0 ? String(cells[colKey] ?? '').trim() : '';
    const d = colDate >= 0 ? String(cells[colDate] ?? '').trim() : '';
    if (isOn(w)) {
      if (!k && !d) out.push({ sheet: sheetName, line, base: '⚠ 未入力（URLまたは店舗名・チェックインを入れてください）' });
    } else if (k || d || norm(w) === 'off') {
      out.push({ sheet: sheetName, line, base: '— 停止中' });
    } else {
      out.push({ sheet: sheetName, line, base: '' });
    }
  });
  return out;
}

export async function runOnce(state, {
  loadSheet, loadUrlSheet, check, send, writeStatus, resolveHotelName,
  today = todayJst(), now = Date.now(), vacancyOnly = true,
}) {
  const cache = new Map();
  const count = { rows: 0, hits: 0, sent: 0, errors: 0 };
  const seen = new Set(), errorsNow = new Set();
  const reports = [];
  const statusMap = new Map(); // `${sheet}|${line}` -> { sheet, line, base }
  let lastError = null;

  const setStatus = (sheet, line, base) => statusMap.set(`${sheet}|${line}`, { sheet, line, base });

  const mainCsv = await loadSheet();
  const rows = [];
  if (mainCsv) {
    rows.push(...parseSheet(mainCsv));
    for (const s of collectInactiveStatuses(mainCsv, '監視リスト', false)) setStatus(s.sheet, s.line, s.base);
  }
  if (loadUrlSheet) {
    const urlCsv = await loadUrlSheet();
    if (urlCsv) {
      const urlName = URL_SHEET_NAME || 'URL監視';
      rows.push(...parseUrlSheet(urlCsv, urlName));
      for (const s of collectInactiveStatuses(urlCsv, urlName, true)) setStatus(s.sheet, s.line, s.base);
    }
  }

  for (const row of rows) {
    const sheetName = row.sheet || '監視リスト';
    let w;
    try {
      w = row.isUrl ? toUrlWatch(row) : toWatch(row);
      if (seen.has(w.key)) {
        setStatus(sheetName, row.line, '🔁 監視中（他行と同じ条件）');
        continue; // 同じ条件の行が2つあっても1回だけ
      }
      seen.add(w.key);
      if (w.checkin < today) {
        if (state.active[w.key]) {
          let label = w.hotel;
          if (!label && w.hotelCode) {
            try { label = await resolveHotelName?.(w.hotelCode); } catch { /* 終了表示は店舗コードでも可 */ }
            label ||= `店舗コード${w.hotelCode}`;
          }
          if (!vacancyOnly) await send(`🏁 チェックイン日を過ぎたので監視を終了しました\n${label}　${condText(w)}`);
          delete state.active[w.key];
          state.ended[w.key] = true;
          setStatus(sheetName, row.line, `🏁 監視終了｜${label} ${condText(w)}`);
        } else if (!state.ended[w.key]) {
          throw new SheetError(`チェックイン「${row.get('チェックイン') || w.checkin}」は過ぎています`);
        } else {
          setStatus(sheetName, row.line, `🏁 監視終了｜${w.hotel || `店舗コード${w.hotelCode}`} ${condText(w)}`);
        }
        delete state.notified[w.key];
        continue;
      }
      count.rows++;
      const { hotel, vacant } = await check(w, cache);
      count.hits += vacant.length;
      reports.push(`■ ${hotel.name}\n${condText(w)}\n${vacant.length ? `${vacant.map(v => roomText(v, w)).join('\n')}\n予約はこちら\n${bookingUrl(hotel.hotelCode, w)}` : '・空室なし'}`);
      setStatus(sheetName, row.line, watchStatusText(hotel, w, vacant));

      const done = (state.notified[w.key] ??= {}); // 部屋タイプ → 満室が続いた回数
      const roomKey = v => hide(`${w.key}|${v.id}`);
      for (const id of Object.keys(done)) {
        if (vacant.some(v => roomKey(v) === id)) done[id] = 0;
        else if (++done[id] >= CLEAR_AFTER) delete done[id];
      }
      const fresh = vacant.filter(v => !(roomKey(v) in done));
      if (fresh.length) {
        await send(vacancyMessage(hotel, w, fresh));
        for (const v of fresh) done[roomKey(v)] = 0;
        count.sent++;
      }
      state.active[w.key] = true;
    } catch (e) {
      count.errors++;
      const reportPrefix = row.isUrl ? `${sheetName} ` : '';
      if (e instanceof SheetError) {
        const k = hide(`${row.isUrl ? `${sheetName}|` : ''}${w?.key ?? row.line}|${e.message}`);
        errorsNow.add(k);
        reports.push(`■ ${reportPrefix}${row.line}行目\n・⚠ ${e.message}`);
        setStatus(sheetName, row.line, `⚠ 要確認：${e.message}`);
        const n = Number(state.rowErrors[k] ?? 0) + 1; // 続いた回数
        if (!vacancyOnly && n === e.after) await send(`⚠ ${sheetName}の${row.line}行目を確認してください\n${e.message}`);
        state.rowErrors[k] = n;
      } else {
        lastError = e;
        reports.push(`■ ${reportPrefix}${row.line}行目\n・⚠ ${e.message}`);
        setStatus(sheetName, row.line, `⚠ 一時エラー：${e.message}`);
      }
    }
  }

  // スプレッドシートの「状態」列を更新（前回から変化した行だけ送る）
  state.sheetStatus ??= {};
  const stamp = nowStampJst(now);
  const pending = [];
  for (const { sheet, line, base } of statusMap.values()) {
    const sk = hide(`${sheet}|${line}`);
    if (!base) {
      if (sk in state.sheetStatus) pending.push({ sheet, line, text: '', sk, sv: null });
      continue;
    }
    const sv = hide(base);
    if (state.sheetStatus[sk] !== sv) {
      const text = base === '— 停止中' ? base : `${base}（${stamp}確認）`;
      pending.push({ sheet, line, text, sk, sv });
    }
  }
  if (pending.length && writeStatus) {
    try {
      await writeStatus(pending.map(({ sheet, line, text }) => ({ sheet, line, text })));
      for (const p of pending) {
        if (p.sv === null) delete state.sheetStatus[p.sk];
        else state.sheetStatus[p.sk] = p.sv;
      }
    } catch (e) {
      console.error(`[${nowText()}] ${e.message}`);
    }
  }

  // OFFにした行・直した行の記録は消す（またONにしたら改めて通知する）
  for (const k of Object.keys(state.active)) if (!seen.has(k)) delete state.active[k];
  for (const k of Object.keys(state.ended)) if (!seen.has(k)) delete state.ended[k];
  for (const k of Object.keys(state.notified)) if (!seen.has(k)) delete state.notified[k];
  for (const k of Object.keys(state.rowErrors)) if (!errorsNow.has(k)) delete state.rowErrors[k];
  return { count, reports, lastError, statusUpdates: pending.map(({ sheet, line, text }) => ({ sheet, line, text })) };
}

async function loadSheet() {
  if (env.SHEET_CSV_FILE) return fs.readFileSync(env.SHEET_CSV_FILE, 'utf8');
  if (!env.SHEET_ID) return null;
  const r = await fetch(`https://docs.google.com/spreadsheets/d/${env.SHEET_ID}/export?format=csv`, { signal: AbortSignal.timeout(20000) });
  if (!r.ok || !(r.headers.get('content-type') || '').includes('text/csv')) {
    throw new Error('スプレッドシートを読めません（共有が「リンクを知っている全員・閲覧者」か、SHEET_ID が正しいか確認してください）');
  }
  return r.text();
}

export async function loadUrlSheet() {
  if (env.URL_SHEET_CSV_FILE) return fs.readFileSync(env.URL_SHEET_CSV_FILE, 'utf8');
  if (!env.SHEET_ID || !URL_SHEET_NAME) return null;
  const r = await fetch(
    `https://docs.google.com/spreadsheets/d/${env.SHEET_ID}/gviz/tq?tqx=out:csv&headers=1&sheet=${encodeURIComponent(URL_SHEET_NAME)}`,
    { signal: AbortSignal.timeout(20000) },
  );
  if (!r.ok || !(r.headers.get('content-type') || '').includes('text/csv')) {
    throw new Error(`スプレッドシートの「${URL_SHEET_NAME}」タブを読めません（共有設定を確認してください）`);
  }
  const text = await r.text();
  if (!text.trim()) return null;
  const [head = []] = parseCsv(text);
  const names = head.map(norm);
  // タブが未作成のとき Google Sheets は1枚目のタブを返すため、見出しが監視リストなら未作成とみなす
  if (!names.includes('url') && names.includes('店舗名') && names.includes('チェックイン')) return null;
  return text;
}

const resolveHotelName = async code => (await findHotelByCode(code)).name;

export async function main() {
  const hasLine = Boolean(env.LINE_CHANNEL_ACCESS_TOKEN?.trim());
  const vacancyOnly = env.VACANCY_ONLY_NOTIFY !== 'false';
  if (!DRY_RUN && !hasLine) {
    for (const k of ['MAIL_USER', 'MAIL_PASSWORD', 'MAIL_TO']) {
      if (!env[k]?.trim()) throw new Error(`${k} が設定されていません（LINE を使う場合は LINE_CHANNEL_ACCESS_TOKEN を設定してください）`);
    }
  }
  if (!env.SHEET_CSV_FILE && !env.URL_SHEET_CSV_FILE && !env.SHEET_ID) throw new Error('SHEET_ID が設定されていません');
  let state = newState();
  try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE, 'utf8')) }; } catch { /* 初回は記録なし */ }
  const save = () => { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(state)); };

  if (TEST) { // 1回だけ調べ、結果を必ず送って終わる。本番の記録は変えない
    const { reports } = await runOnce(newState(), { loadSheet, loadUrlSheet, check, send: async () => {}, writeStatus: writeSheetStatuses, resolveHotelName, vacancyOnly });
    await sendNotify(`🧪 東横イン空室監視 テスト\n\n${reports.join('\n\n') || '監視がONの行がありません'}`);
    return;
  }

  const endAt = Date.now() + LOOP_MINUTES * 60e3;
  do {
    const startedAt = Date.now();
    let error = null;
    try {
      const { count, lastError } = await runOnce(state, { loadSheet, loadUrlSheet, check, send: sendNotify, writeStatus: writeSheetStatuses, resolveHotelName, vacancyOnly });
      error = lastError;
      console.log(`[${nowText()}] 監視${count.rows}行 / 空室${count.hits}件 / 通知${count.sent}件 / エラー${count.errors}件`);
    } catch (e) { error = e; }
    try {
      if (error) {
        console.error(`[${nowText()}] エラー（${++state.fails}回連続）: ${error.message}`);
        if (!vacancyOnly && state.fails >= ERROR_NOTIFY_AFTER && !state.failNotified) {
          await sendNotify(`⚠ 東横インの空室監視でエラーが続いています\n${error.message}`);
          state.failNotified = true;
        }
      } else {
        if (!vacancyOnly && state.failNotified) await sendNotify('✅ 東横インの空室監視が復旧しました');
        state.fails = 0;
        state.failNotified = false;
      }
    } catch (e) { console.error(`[${nowText()}] ${e.message}`); }
    save();
    // エラーが続く間は間隔をのばす（最大10分）
    const wait = Math.min(INTERVAL_SEC * 2 ** Math.min(state.fails, 4), Math.max(600, INTERVAL_SEC)) * 1000;
    await sleep(Math.max(0, startedAt + wait - Date.now()));
  } while (Date.now() < endAt);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}
