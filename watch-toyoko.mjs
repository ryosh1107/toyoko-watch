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

export function parseSheet(csv) {
  const [head, ...body] = parseCsv(csv);
  const names = head.map(norm);
  const col = {};
  for (const h of ['監視', '店舗名', '部屋タイプ', '禁煙・喫煙', '人数', '部屋数', 'チェックイン', '泊数']) {
    col[h] = names.indexOf(norm(h));
    if (col[h] < 0) throw new Error(`スプレッドシートに「${h}」の列が見つかりません（共有設定も確認してください）`);
  }
  return body
    .map((cells, i) => ({ line: i + 2, get: h => String(cells[col[h]] ?? '').trim() }))
    .filter(r => ['on', 'true', '1', '○', '◯', '✓'].includes(norm(r.get('監視'))))
    .filter(r => r.get('店舗名') || r.get('チェックイン')); // ONだけ選んだ行は、まだ書いていないとみなす
}

// 1行を監視条件に直す
export function toWatch(row) {
  const int = (h, max) => {
    const v = norm(row.get(h)) || '1';
    const n = Number(v.replace(/[人名室泊]$/, ''));
    if (!Number.isInteger(n) || n < 1 || n > max) throw new SheetError(`${h}「${row.get(h)}」は1〜${max}の数字で入れてください`);
    return n;
  };
  const hotel = row.get('店舗名');
  if (!hotel) throw new SheetError('店舗名が空です', 5);
  if (!row.get('チェックイン')) throw new SheetError('チェックインが空です', 5);
  const m = norm(row.get('チェックイン')).match(/^(\d{4})[/\-.年](\d{1,2})[/\-.月](\d{1,2})日?$/);
  const checkin = m && `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  if (!checkin || Number.isNaN(Date.parse(checkin)) || addDays(checkin, 0) !== checkin) {
    throw new SheetError(`チェックイン「${row.get('チェックイン')}」は 2027/01/17 の形で入れてください`);
  }
  const s = norm(row.get('禁煙・喫煙'));
  const smoking = { 禁煙: 'noSmoking', 喫煙: 'smoking', どちらでも: 'all', '': 'all' }[s];
  if (!smoking) throw new SheetError(`禁煙・喫煙「${row.get('禁煙・喫煙')}」は 禁煙／喫煙／どちらでも のどれかにしてください`);
  const w = {
    hotel, checkin, smoking,
    types: row.get('部屋タイプ').split(/[,、，\n]/).map(norm).filter(Boolean),
    people: int('人数', 9), rooms: int('部屋数', 9), nights: int('泊数', 30),
  };
  w.key = hide(JSON.stringify([norm(hotel), w.types, smoking, w.people, w.rooms, checkin, w.nights]));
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
  if (!r.ok) throw new Error(`東横インのサイトがエラーを返しました（HTTP ${r.status}）`);
  const data = (await r.json())?.[0]?.result?.data?.json;
  if (!data) throw new Error('東横インのサイトの応答が読めません（作りが変わった可能性）');
  return data;
}
const jstMidnight = d => new Date(d + 'T00:00:00+09:00').toISOString();

const hotelCache = new Map();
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
  const hotel = await findHotel(w.hotel);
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

// ---------- 1回分のチェック ----------
export const newState = () => ({ notified: {}, active: {}, ended: {}, rowErrors: {}, fails: 0, failNotified: false });

export async function runOnce(state, { loadSheet, check, send, today = todayJst() }) {
  const cache = new Map();
  const count = { rows: 0, hits: 0, sent: 0, errors: 0 };
  const seen = new Set(), errorsNow = new Set();
  const reports = [];
  let lastError = null;

  for (const row of parseSheet(await loadSheet())) {
    let w;
    try {
      w = toWatch(row);
      if (seen.has(w.key)) continue; // 同じ条件の行が2つあっても1回だけ
      seen.add(w.key);
      if (w.checkin < today) {
        if (state.active[w.key]) {
          await send(`🏁 チェックイン日を過ぎたので監視を終了しました\n${w.hotel}　${condText(w)}`);
          delete state.active[w.key];
          state.ended[w.key] = true;
        } else if (!state.ended[w.key]) throw new SheetError(`チェックイン「${row.get('チェックイン')}」は過ぎています`);
        delete state.notified[w.key];
        continue;
      }
      count.rows++;
      state.active[w.key] = true;
      const { hotel, vacant } = await check(w, cache);
      count.hits += vacant.length;
      reports.push(`■ ${hotel.name}\n${condText(w)}\n${vacant.length ? `${vacant.map(v => roomText(v, w)).join('\n')}\n予約はこちら\n${bookingUrl(hotel.hotelCode, w)}` : '・空室なし'}`);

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
    } catch (e) {
      count.errors++;
      if (e instanceof SheetError) {
        const k = hide(`${w?.key ?? row.line}|${e.message}`);
        errorsNow.add(k);
        reports.push(`■ ${row.line}行目\n・⚠ ${e.message}`);
        const n = Number(state.rowErrors[k] ?? 0) + 1; // 続いた回数
        if (n === e.after) await send(`⚠ 監視リストの${row.line}行目を確認してください\n${e.message}`);
        state.rowErrors[k] = n;
      } else {
        lastError = e;
        reports.push(`■ ${row.line}行目\n・⚠ ${e.message}`);
      }
    }
  }
  // OFFにした行・直した行の記録は消す（またONにしたら改めて通知する）
  for (const k of Object.keys(state.active)) if (!seen.has(k)) delete state.active[k];
  for (const k of Object.keys(state.ended)) if (!seen.has(k)) delete state.ended[k];
  for (const k of Object.keys(state.notified)) if (!seen.has(k)) delete state.notified[k];
  for (const k of Object.keys(state.rowErrors)) if (!errorsNow.has(k)) delete state.rowErrors[k];
  return { count, reports, lastError };
}

async function loadSheet() {
  if (env.SHEET_CSV_FILE) return fs.readFileSync(env.SHEET_CSV_FILE, 'utf8');
  const r = await fetch(`https://docs.google.com/spreadsheets/d/${env.SHEET_ID}/export?format=csv`, { signal: AbortSignal.timeout(20000) });
  if (!r.ok || !(r.headers.get('content-type') || '').includes('text/csv')) {
    throw new Error('スプレッドシートを読めません（共有が「リンクを知っている全員・閲覧者」か、SHEET_ID が正しいか確認してください）');
  }
  return r.text();
}

export async function main() {
  for (const k of ['MAIL_USER', 'MAIL_PASSWORD', 'MAIL_TO']) {
    if (!DRY_RUN && !env[k]?.trim()) throw new Error(`${k} が設定されていません`);
  }
  if (!env.SHEET_CSV_FILE && !env.SHEET_ID) throw new Error('SHEET_ID が設定されていません');
  let state = newState();
  try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE, 'utf8')) }; } catch { /* 初回は記録なし */ }
  const save = () => { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(state)); };

  if (TEST) { // 1回だけ調べ、結果を必ず送って終わる。本番の記録は変えない
    const { reports } = await runOnce(newState(), { loadSheet, check, send: async () => {} });
    await sendMail(`🧪 東横イン空室監視 テスト\n\n${reports.join('\n\n') || '監視がONの行がありません'}`);
    return;
  }

  const endAt = Date.now() + LOOP_MINUTES * 60e3;
  do {
    const startedAt = Date.now();
    let error = null;
    try {
      const { count, lastError } = await runOnce(state, { loadSheet, check, send: sendMail });
      error = lastError;
      console.log(`[${nowText()}] 監視${count.rows}行 / 空室${count.hits}件 / 通知${count.sent}件 / エラー${count.errors}件`);
    } catch (e) { error = e; }
    try {
      if (error) {
        console.error(`[${nowText()}] エラー（${++state.fails}回連続）: ${error.message}`);
        if (state.fails >= ERROR_NOTIFY_AFTER && !state.failNotified) {
          await sendMail(`⚠ 東横インの空室監視でエラーが続いています\n${error.message}`);
          state.failNotified = true;
        }
      } else {
        if (state.failNotified) await sendMail('✅ 東横インの空室監視が復旧しました');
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
