// ============================================================
// 請求書生成スクリプト
// 案件台帳から対象月の行を集めて請求書スプレッドシートを作成する
// 使い方：INVOICE_CONFIG.TARGET_MONTH を設定して createMonthlyInvoice() を実行
// ============================================================

var INVOICE_CONFIG = {
  TARGET_MONTH: '2026-06',            // 請求対象月（yyyy-MM）
  // 請求月の判定基準：'start'=配布開始日 / 'end'=配布終了日
  // 例）7/30～8/2 の案件は start なら7月分、end なら8月分
  // ※実際の請求書に合わせて配布終了日基準（月またぎ案件は完了月に計上）
  BILLING_BASIS: 'end',
  COMPANY_NAME: 'P.Post　並松幹太',
  COMPANY_ADDRESS: '大阪市西区南堀江4-4-20',
  BILL_TO: 'ポスティングプロ 御中',
  TAX_RATE: 0.10,
  BANK_INFO: [
    '【お振込先】',
    'PayPay銀行　店番号：005',
    '普通　5929440',
    'ピーポストナミマツカンタ'
  ],
  OUTPUT_FOLDER_ID: '13lq7apKY9vcYdzuzpoHeDT4DZRcg1du9',  // 出力先Driveフォルダ（請求書用）
  IMAGE_FOLDER_ID: '1lQiAIua9O1zaOiouGIRhxr2UauZ6Pc9b',   // ロゴ・印鑑画像の入ったフォルダ
  LOGO_NAME_KEYWORD: 'logo',
  STAMP_NAME_KEYWORD: 'stamp',
  COLOR_HEADER_BG: '#fce5cd',
  COLOR_CUMULATIVE: '#1155cc',
  // 先方から「請求書に特別単価と記入」等の指示があった行に付ける固定文言
  // （メールの※本文はそのまま載せず、必ずこの文言に置き換える）
  SPECIAL_PRICE_LABEL: '※重量特別単価',
  // 案件名と配布エリアを別の列に分ける（false にすると「案件名（エリア）」の1列表示）
  SPLIT_AREA_COLUMN: true,
  // 明細を配布開始日順に並べる（false なら台帳の並び順のまま）
  SORT_BY_DATE: false
};

function createMonthlyInvoice() {
  var month = INVOICE_CONFIG.TARGET_MONTH;
  var parts = month.split('-');
  var year = parseInt(parts[0], 10);
  var mon = parseInt(parts[1], 10);

  var ledger = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID)
                 .getSheetByName(CONFIG.LEDGER_SHEET_NAME);
  var data = ledger.getDataRange().getValues();

  var candidates = [];
  for (var i = 1; i < data.length; i++) {
    var receivedAt = data[i][0];
    var projectName = data[i][3];
    var deliveryDate = data[i][4];
    var method = data[i][5];
    var qty = data[i][6];
    var price = data[i][7];
    var confirmStatus = String(data[i][11] || '');   // L: 確認ステータス
    var billStatus = String(data[i][12] || '');       // M: 請求書反映ステータス
    var note = String(data[i][13] || '');             // N: 備考

    if (!projectName) continue;
    // 別請求の取引先、修正メールで差し替えられた旧行はスキップ
    if (billStatus.indexOf('除外') === 0) continue;

    // 配布日を基準に請求月を判定する（受信日ではない）
    var d = parseBillingDate(deliveryDate, receivedAt);
    if (!d) continue;
    if (d.getFullYear() !== year || d.getMonth() + 1 !== mon) continue;

    var na = invoiceNameArea(projectName, data[i][15]);   // D列＋P列（配布エリア）
    candidates.push({
      projectName: projectName,
      name: na.name,
      area: na.area,
      deliveryDate: deliveryDate,
      method: method,
      qty: qty,
      price: price,
      note: note,
      isCorrection: confirmStatus.indexOf('要確認') !== -1,
      cancelFlag: confirmStatus.indexOf('キャンセル') !== -1,
      receivedAt: (receivedAt instanceof Date) ? receivedAt.getTime() : new Date(receivedAt).getTime()
    });
  }

  // ① 同じ案件＋配布日が複数のメールにある場合：
  //    ・最新メールが修正メール（要確認）なら、最新メールの分だけを請求する
  //    ・そうでなければ両方とも請求する（手入力の行や追加地区を勝手に落とさないため）
  //      → 二重請求の可能性があるので「確認メモ」に書き出す
  var latestByProject = {};
  var mailsByProject = {};
  candidates.forEach(function(c) {
    var key = invoiceProjectKey(c.projectName) + '|' + c.deliveryDate;
    var cur = latestByProject[key];
    if (!cur || c.receivedAt > cur.receivedAt) {
      latestByProject[key] = { receivedAt: c.receivedAt, isCorrection: c.isCorrection };
    }
    if (!mailsByProject[key]) mailsByProject[key] = {};
    mailsByProject[key][c.receivedAt] = true;
  });

  // 請求書には載せず、別シート「確認メモ」に書き出す社内向けの確認事項
  var memos = [];
  Object.keys(mailsByProject).forEach(function(key) {
    var n = Object.keys(mailsByProject[key]).length;
    if (n < 2) return;
    var parts = key.split('|');
    var latest = latestByProject[key];
    memos.push(['複数メール', parts[0] + '（' + parts[1] + '）', latest.isCorrection
      ? n + '通のメールあり → 修正メール（' + formatJst(latest.receivedAt) + ' 受信）の分だけを請求。旧メール分は除外'
      : n + '通のメールあり → すべて請求に含めています。同じ内容の再送なら台帳で古い方を「除外」にしてください（二重請求の恐れ）']);
  });

  // ② 同一メールの二重処理による完全重複行を除外（二重請求の防止）
  var seenRows = {};
  var rows = [];
  candidates.forEach(function(c) {
    var key = invoiceProjectKey(c.projectName) + '|' + c.deliveryDate;
    var latest = latestByProject[key];
    if (latest.isCorrection && c.receivedAt !== latest.receivedAt) return;

    var rowKey = [c.name, c.area, c.deliveryDate, c.method, c.qty, c.price].join('|');
    if (seenRows[rowKey]) return;
    seenRows[rowKey] = true;

    var label = c.name + (c.area ? '（' + c.area + '）' : '') + ' ' + c.deliveryDate + ' ' + c.method;
    // 台帳の⚠️警告（部数不一致（本文・Excel）・単価要確認・未抽出）は確認メモへ
    String(c.note || '').split(/\s*\/\s*/).forEach(function(p) {
      if (/^⚠️(部数不一致|単価要確認|未抽出)/.test(p)) memos.push(['抽出警告', label, p]);
    });
    if (c.cancelFlag) {
      memos.push(['キャンセル連絡', label, 'この案件にキャンセル連絡が来ています。請求書に含めています。配布していなければ請求書の行を削除し、台帳M列を「除外」にしてください']);
    }
    if (isNaN(parseFloat(c.qty)) || isNaN(parseFloat(c.price))) {
      memos.push(['数量/単価未確定', label, '数量または単価が数値ではありません（' + c.qty + ' / ' + c.price + '）。請求書の該当行を手で修正してください']);
    }

    rows.push({
      name: c.name,
      area: c.area,
      deliveryDate: c.deliveryDate,
      method: c.method,
      qty: c.qty,
      price: c.price,
      note: extractInvoiceNote(c.note),   // 請求書の備考は ※重量特別単価 のみ
      sortKey: invoiceStartTime(c.deliveryDate, c.receivedAt)
    });
  });

  // 配布開始日順に並べる（同じ日は台帳の並び順を保つ）
  if (INVOICE_CONFIG.SORT_BY_DATE) {
    rows = rows.map(function(r, idx) { r.idx = idx; return r; })
               .sort(function(a, b) { return (a.sortKey - b.sortKey) || (a.idx - b.idx); });
  }

  if (rows.length === 0) {
    Logger.log('対象月 ' + month + ' の請求対象データがありません');
    return;
  }

  var ssName = '請求書_' + year + Utilities.formatString('%02d', mon) + '_ピーポスト';
  var ss = SpreadsheetApp.create(ssName);
  var sheet = ss.getSheets()[0];
  sheet.setName('請求書');

  buildInvoiceSheet(sheet, rows, year, mon);
  writeMemoSheet(ss, memos);

  var folder = DriveApp.getFolderById(INVOICE_CONFIG.OUTPUT_FOLDER_ID);
  var file = DriveApp.getFileById(ss.getId());
  folder.addFile(file);
  DriveApp.getRootFolder().removeFile(file);

  // PDFも同じフォルダに書き出す（グリッド線・メモなし）
  var pdfUrl = '';
  try {
    SpreadsheetApp.flush();
    var pdf = exportSheetAsPdf(ss.getId(), sheet.getSheetId(), ssName);
    pdfUrl = folder.createFile(pdf).getUrl();
  } catch (e) {
    Logger.log('PDF書き出しに失敗: ' + e.message);
  }

  Logger.log('請求書を作成しました：' + ss.getUrl());
  if (pdfUrl) Logger.log('PDF：' + pdfUrl);
  if (memos.length > 0) {
    Logger.log('⚠️ 確認事項が ' + memos.length + ' 件あります（スプレッドシートの「確認メモ」シート）');
    memos.forEach(function(m) { Logger.log('・[' + m[0] + '] ' + m[1] + '：' + m[2]); });
  }
}

// 社内向けの確認事項を別シートに書く（PDFは請求書シートだけを書き出すので先方には出ない）
function writeMemoSheet(ss, memos) {
  var memo = ss.insertSheet('確認メモ');
  if (memos.length === 0) {
    memo.getRange(1, 1).setValue('確認事項はありません');
    return;
  }
  memo.getRange(1, 1, 1, 3).setValues([['種類', '対象', '内容']]).setFontWeight('bold');
  memo.getRange(2, 1, memos.length, 3).setValues(memos);
  memo.setColumnWidth(1, 110);
  memo.setColumnWidth(2, 360);
  memo.setColumnWidth(3, 520);
}

function formatJst(time) {
  return Utilities.formatDate(new Date(time), 'Asia/Tokyo', 'M/d HH:mm');
}

// 指定シートをPDFとして書き出す（グリッド線なし・A4縦・幅に合わせる）
function exportSheetAsPdf(spreadsheetId, gid, fileName) {
  var url = 'https://docs.google.com/spreadsheets/d/' + spreadsheetId + '/export'
    + '?format=pdf'
    + '&gid=' + gid
    + '&size=A4'
    + '&portrait=true'
    + '&fitw=true'          // 幅をページに合わせる
    + '&gridlines=false'    // グリッド線を印刷しない
    + '&printnotes=false'   // メモを印刷しない
    + '&sheetnames=false'
    + '&printtitle=false'
    + '&pagenumbers=false'
    + '&horizontal_alignment=CENTER'
    + '&top_margin=0.5&bottom_margin=0.5&left_margin=0.5&right_margin=0.5';

  var resp = UrlFetchApp.fetch(url, {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  });
  if (resp.getResponseCode() !== 200) {
    throw new Error('PDFエクスポート失敗: HTTP ' + resp.getResponseCode());
  }
  return resp.getBlob().setName(fileName + '.pdf');
}

function buildInvoiceSheet(sheet, rows, year, mon) {
  var lastDay = new Date(year, mon, 0).getDate();
  var C = INVOICE_CONFIG;
  var split = C.SPLIT_AREA_COLUMN;

  // ---- 列配置（11月手修正版に準拠：A列は余白、B列からNo.）----
  //  分割あり：B No. | C 案件名 | D 配布エリア | E 配布日 | F 配布方法 | G 数量 | H 単価 | I 金額 | J 累計 | K 備考
  //  分割なし：B No. | C 案件名（エリア）       | D 配布日 | E 配布方法 | F 数量 | G 単価 | H 金額 | I 累計 | J 備考
  var col = { no: 2, name: 3 };
  var c = 4;
  if (split) col.area = c++;
  col.date = c++; col.method = c++; col.qty = c++; col.price = c++;
  col.amount = c++; col.cumul = c++; col.note = c++;
  var lastCol = col.note;
  var L = function(n) { return columnLetter(n); };

  // 画面・印刷ともグリッド線を非表示にする
  sheet.setHiddenGridlines(true);

  // ---- 上部（左：タイトル・宛名・請求金額・振込先／右：請求日・番号・自社情報）----
  sheet.getRange(1, col.name).setValue(mon + '月　請　求　書').setFontSize(20).setFontWeight('bold');
  sheet.getRange(3, col.name).setValue(C.BILL_TO).setFontSize(14).setFontWeight('bold');
  // 宛名の下線（案件名列の下罫線）
  sheet.getRange(3, col.name).setBorder(null, null, true, null, null, null, '#000000', SpreadsheetApp.BorderStyle.SOLID);
  sheet.getRange(5, col.name).setValue('下記の通りご請求申し上げます。');

  sheet.getRange(2, col.price).setValue('請求日：' + year + '/' + mon + '/' + lastDay);
  sheet.getRange(3, col.price).setValue('請求書番号：' + year + Utilities.formatString('%02d', mon) + '-001');
  sheet.getRange(4, col.price).setValue(C.COMPANY_NAME);
  sheet.getRange(5, col.price).setValue(C.COMPANY_ADDRESS);

  // ご請求金額ボックス（C6:D7）
  var totalCell = L(col.amount) + '10';
  sheet.getRange(6, col.name).setValue('ご請求金額').setFontSize(14).setFontWeight('bold');
  sheet.getRange(7, col.name).setFormula('=' + totalCell)
       .setFontSize(18).setFontWeight('bold')
       .setNumberFormat('#,##0').setHorizontalAlignment('right');
  sheet.getRange(7, col.name + 1).setValue('円（税込）').setFontSize(14).setFontWeight('bold');
  sheet.getRange(6, col.name, 2, 2).setBorder(true, true, true, true, false, false);

  // 振込口座情報（C8〜）
  for (var b = 0; b < C.BANK_INFO.length; b++) {
    var r = sheet.getRange(8 + b, col.name).setValue(C.BANK_INFO[b]);
    if (b === 0) r.setFontWeight('bold');
  }

  // ---- 明細 ----
  var headerRow = 12;
  var firstDataRow = headerRow + 1;
  var n = rows.length;

  var headers = [];
  headers[col.no] = 'No.';
  headers[col.name] = '案件名';
  if (split) headers[col.area] = '配布エリア';
  headers[col.date] = '配布日';
  headers[col.method] = '配布方法';
  headers[col.qty] = '数量（部）';
  headers[col.price] = '単価 (円)';
  headers[col.amount] = '金額 (円)';
  headers[col.cumul] = '累計 (円)';
  headers[col.note] = '備考';
  sheet.getRange(headerRow, col.no, 1, lastCol - col.no + 1)
       .setValues([headers.slice(col.no, lastCol + 1)])
       .setFontWeight('bold').setBackground(C.COLOR_HEADER_BG);
  // 備考の見出しだけ水色（11月手修正版に合わせる）
  sheet.getRange(headerRow, col.note).setBackground('#cfe2f3');

  // No.〜単価（値）
  var values = rows.map(function(r, i) {
    var line = [];
    line[col.no] = i + 1;
    line[col.name] = split ? r.name : (r.area ? r.name + '（' + r.area + '）' : r.name);
    if (split) line[col.area] = r.area;
    line[col.date] = r.deliveryDate;
    line[col.method] = r.method;
    line[col.qty] = r.qty;
    line[col.price] = r.price;
    return line.slice(col.no, col.price + 1);
  });
  sheet.getRange(firstDataRow, col.no, n, col.price - col.no + 1).setValues(values);

  // 金額＝数量×単価、累計＝金額の累積和（いずれも式）
  var amountFormulas = [];
  var cumulValues = [];
  for (var i = 0; i < n; i++) {
    var rowNum = firstDataRow + i;
    amountFormulas.push(['=PRODUCT(' + L(col.qty) + rowNum + ',' + L(col.price) + rowNum + ')']);
    cumulValues.push([i === 0 ? '―' : '=SUM($' + L(col.amount) + '$' + firstDataRow + ':' + L(col.amount) + rowNum + ')']);
  }
  sheet.getRange(firstDataRow, col.amount, n, 1).setFormulas(amountFormulas).setNumberFormat('#,##0');
  sheet.getRange(firstDataRow, col.cumul, n, 1).setValues(cumulValues)
       .setFontColor(C.COLOR_CUMULATIVE).setNumberFormat('#,##0').setHorizontalAlignment('right');

  // 備考（※重量特別単価・⚠️警告）
  sheet.getRange(firstDataRow, col.note, n, 1)
       .setValues(rows.map(function(r) { return [r.note || '']; }))
       .setFontSize(9).setFontColor('#cc0000');

  sheet.getRange(firstDataRow, col.qty, n, 1).setNumberFormat('#,##0');
  sheet.getRange(firstDataRow, col.price, n, 1).setNumberFormat('#,##0.##');
  sheet.getRange(headerRow, col.no, n + 1, lastCol - col.no + 1).setBorder(true, true, true, true, true, true);

  // ---- 小計・消費税・合計（ラベル＝単価列、値＝金額列、8〜10行目）----
  var amtCol = L(col.amount);
  sheet.getRange(8, col.price).setValue('小計').setFontWeight('bold').setBackground(C.COLOR_HEADER_BG);
  sheet.getRange(8, col.amount).setFormula('=SUM(' + amtCol + firstDataRow + ':' + amtCol + '1012)');
  sheet.getRange(9, col.price).setValue('消費税（' + Math.round(C.TAX_RATE * 100) + '%）').setFontWeight('bold').setBackground(C.COLOR_HEADER_BG);
  // 1円未満は切り捨て
  sheet.getRange(9, col.amount).setFormula('=ROUNDDOWN(' + amtCol + '8*' + C.TAX_RATE + ',0)');
  sheet.getRange(10, col.price).setValue('合計').setFontWeight('bold').setBackground(C.COLOR_HEADER_BG);
  sheet.getRange(10, col.amount).setFormula('=SUM(' + amtCol + '8:' + amtCol + '9)').setFontWeight('bold');
  sheet.getRange(8, col.price, 3, 2).setBorder(true, true, true, true, true, true);
  sheet.getRange(8, col.amount, 3, 1).setNumberFormat('#,##0');

  // ---- 画像：ロゴは右上、印鑑は小計ブロックの左 ----
  try {
    var logoBlob = findImageInFolder(C.IMAGE_FOLDER_ID, C.LOGO_NAME_KEYWORD);
    // 請求書番号の右（累計列・2〜4行目あたり）
    if (logoBlob) sheet.insertImage(logoBlob, col.cumul, 2, 0, 0).setWidth(70).setHeight(70);
  } catch (e) {
    Logger.log('ロゴ画像の挿入に失敗: ' + e.message);
  }
  try {
    var stampBlob = findImageInFolder(C.IMAGE_FOLDER_ID, C.STAMP_NAME_KEYWORD);
    // ロゴの下・小計ブロックの右上（累計列・6〜8行目あたり）
    if (stampBlob) sheet.insertImage(stampBlob, col.cumul, 6, 30, 5).setWidth(60).setHeight(60);
  } catch (e) {
    Logger.log('印鑑画像の挿入に失敗: ' + e.message);
  }

  // ---- 列幅・行高（11月手修正版の見た目に合わせる）----
  sheet.setColumnWidth(1, 18);            // A：余白
  sheet.setColumnWidth(col.no, 42);
  sheet.setColumnWidth(col.name, split ? 220 : 320);
  if (split) sheet.setColumnWidth(col.area, 150);
  sheet.setColumnWidth(col.date, 95);
  sheet.setColumnWidth(col.method, 65);
  sheet.setColumnWidth(col.qty, 80);
  sheet.setColumnWidth(col.price, 92);    // 「消費税（10%）」が収まる幅
  sheet.setColumnWidth(col.amount, 95);
  sheet.setColumnWidth(col.cumul, 95);
  sheet.setColumnWidth(col.note, 100);
  sheet.setRowHeight(1, 40);              // タイトル
  sheet.setRowHeight(6, 27);              // ご請求金額
  sheet.setRowHeight(7, 32);
  sheet.getRange(1, 1, firstDataRow + n, lastCol).setVerticalAlignment('middle');
}

// 列番号（1始まり）→ 列記号（A, B, …）
function columnLetter(n) {
  var s = '';
  while (n > 0) {
    var m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

// 台帳のD列（案件名）とP列（配布エリア）から {name, area} を作る
// P列が空の旧行は、D列末尾の「（市区町村…）」をエリアとして分解する
function invoiceNameArea(nameCell, areaCell) {
  var area = String(areaCell || '').trim();
  var name = String(nameCell || '').trim();
  if (area) return { name: name, area: area };
  var m = name.match(/^(.*?)[\s　]*[（(]([^（）()]*)[）)]$/);
  if (m && /[都道府県市区町村郡]$/.test(m[2].trim())) {
    return { name: m[1].trim(), area: m[2].trim() };
  }
  return { name: name, area: '' };
}

// 並べ替え用：配布開始日の時刻値（読めなければ末尾へ）
function invoiceStartTime(deliveryDate, receivedTime) {
  var m = String(deliveryDate || '').match(/(\d{1,2})\/(\d{1,2})/);
  if (!m) return Number.MAX_SAFE_INTEGER;
  var base = new Date(receivedTime);
  if (isNaN(base.getTime())) base = new Date();
  var year = base.getFullYear();
  var month = parseInt(m[1], 10);
  if (base.getMonth() + 1 === 12 && month === 1) year += 1;
  if (base.getMonth() + 1 === 1 && month === 12) year -= 1;
  return new Date(year, month - 1, parseInt(m[2], 10)).getTime();
}

// 案件名から市区名（…）・予備日表記・空白を除いた比較用キー
function invoiceProjectKey(name) {
  return String(name)
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[※＊]\s*\d{1,2}\s*(?:予備日)?/g, '')
    .replace(/[\s　]+/g, '');
}

// 台帳の備考から請求書の備考欄に載せる文言を作る
//   ・「特別単価」「重量」に触れた※注記があれば固定文言 SPECIAL_PRICE_LABEL だけを載せる
//   ・それ以外（配布指示・先方の内輪コメント・⚠️警告）は請求書に載せない（警告は確認メモへ）
function extractInvoiceNote(note) {
  if (!note) return '';
  var special = String(note).split(/\s*\/\s*/).some(function(p) {
    return /^[※＊]/.test(p) && /特別単価|重量/.test(p);
  });
  return special ? INVOICE_CONFIG.SPECIAL_PRICE_LABEL : '';
}

// 配布日文字列（例「7/30～8/2」「8/1～8/2」）から請求月判定用のDateを返す
// BILLING_BASIS が 'start' なら開始日、'end' なら終了日を使う
// 年は受信日時から推定（年末年始またぎにも対応）
function parseBillingDate(deliveryDate, receivedAt) {
  var s = String(deliveryDate || '');
  var m = s.match(/(\d{1,2})\/(\d{1,2})\s*[～〜\-–]\s*(\d{1,2})\/(\d{1,2})/);
  var month, day;

  if (m) {
    if (INVOICE_CONFIG.BILLING_BASIS === 'end') {
      month = parseInt(m[3], 10);
      day = parseInt(m[4], 10);
    } else {
      month = parseInt(m[1], 10);
      day = parseInt(m[2], 10);
    }
  } else {
    var single = s.match(/(\d{1,2})\/(\d{1,2})/);
    if (!single) return null;
    month = parseInt(single[1], 10);
    day = parseInt(single[2], 10);
  }

  var base = (receivedAt instanceof Date) ? receivedAt : new Date(receivedAt);
  if (isNaN(base.getTime())) return null;
  var year = base.getFullYear();

  // 受信が12月で配布が1月なら翌年
  if (base.getMonth() + 1 === 12 && month === 1) year += 1;
  // 受信が1月で配布が12月なら前年
  if (base.getMonth() + 1 === 1 && month === 12) year -= 1;

  var d = new Date(year, month - 1, day);
  d.setHours(0, 0, 0, 0);
  return d;
}

// フォルダ内からファイル名にキーワードを含む画像を探し、
// 縮小版（幅400px）で取得して返す（insertImageの2MB/100万画素制限対策）
function findImageInFolder(folderId, keyword) {
  if (!folderId) return null;
  var files = DriveApp.getFolderById(folderId).getFiles();
  while (files.hasNext()) {
    var file = files.next();
    var name = file.getName().toLowerCase();
    var mime = file.getMimeType();
    if (mime.indexOf('image/') === 0 && name.indexOf(keyword.toLowerCase()) !== -1) {
      var url = 'https://drive.google.com/thumbnail?id=' + file.getId() + '&sz=w400';
      var resp = UrlFetchApp.fetch(url, {
        headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
        muteHttpExceptions: true
      });
      if (resp.getResponseCode() === 200) {
        return resp.getBlob();
      }
      return file.getBlob();
    }
  }
  Logger.log('画像が見つかりません（キーワード: ' + keyword + '）');
  return null;
}
