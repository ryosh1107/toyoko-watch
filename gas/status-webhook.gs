// スプレッドシートの「状態」列を自動更新するための Google Apps Script（Webアプリ）
//
// 【セットアップ手順（初回のみ・約2分）】
// 1. スプレッドシートの上部メニュー「拡張機能」→「Apps Script」を開く
// 2. このファイルの中身をすべて貼り付けて保存する
// 3. 左メニュー「プロジェクトの設定（歯車）」→「スクリプト プロパティ」→「スクリプト プロパティを追加」
//    - プロパティ名: STATUS_WEBHOOK_TOKEN
//    - 値: 任意の長いランダム文字列（GitHub Secrets の STATUS_WEBHOOK_TOKEN と同じ値にする）
// 4. 右上「デプロイ」→「新しいデプロイ」→ 種類の選択で「ウェブアプリ」を選ぶ
//    - 次のユーザーとして実行: 自分
//    - アクセスできるユーザー: 全員（※トークン一致時のみ書き込むため安全）
// 5. 表示された「ウェブアプリ URL」（https://script.google.com/macros/s/.../exec）を
//    GitHub Secrets の STATUS_WEBHOOK_URL に登録する

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const expected = PropertiesService.getScriptProperties().getProperty('STATUS_WEBHOOK_TOKEN') || '';
    if (!expected || body.token !== expected) {
      return jsonResponse({ ok: false, error: 'unauthorized' });
    }

    const updates = Array.isArray(body.updates) ? body.updates : [];
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const colCache = {};
    let updated = 0;

    for (let i = 0; i < updates.length; i++) {
      const u = updates[i];
      if (!u || typeof u.sheet !== 'string' || !Number.isInteger(u.line) || u.line < 2) continue;
      const sheet = ss.getSheetByName(u.sheet);
      if (!sheet) continue;

      if (!(u.sheet in colCache)) {
        const lastCol = Math.max(1, sheet.getLastColumn());
        const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(v => String(v || '').trim());
        let col = headers.indexOf('状態') + 1;
        if (col === 0) {
          col = lastCol + 1;
          sheet.getRange(1, col).setValue('状態');
        }
        colCache[u.sheet] = col;
      }

      sheet.getRange(u.line, colCache[u.sheet]).setValue(String(u.text || ''));
      updated++;
    }

    return jsonResponse({ ok: true, updated: updated });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err && err.message || err) });
  }
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
