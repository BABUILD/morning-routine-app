// ============================================================
// 配布完了報告：配布が完了した案件のメール下書きを自動作成する
// タイマー（毎日1回・夕方）に createCompletionReportDraft を設定
//   → 当日完了分をその日の夕方に報告できる
// 台帳O列「完了報告」で報告済み管理（二重報告防止）
// ============================================================

var REPORT_CONFIG = {
  DRAFT_TO: 'hashimoto@milaie.com',        // 下書きの宛先（送信は手動）
  NOTIFY_TO: 'namimatsukanta@gmail.com',   // 下書き作成の通知先
  GREETING_TO: 'ポスティングプロ　橋本様',
  REPORT_STATUS_COL: 15,          // O列：完了報告ステータス
  REPORT_STATUS_DONE: '下書き作成済み',
  LOOKBACK_DAYS: 7                // 完了日が直近N日以内の案件のみ報告対象
};

function createCompletionReportDraft() {
  var ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  var sheet = ss.getSheetByName(CONFIG.LEDGER_SHEET_NAME);
  if (!sheet) return;

  if (sheet.getRange(1, REPORT_CONFIG.REPORT_STATUS_COL).getValue() === '') {
    sheet.getRange(1, REPORT_CONFIG.REPORT_STATUS_COL).setValue('完了報告');
  }

  var data = sheet.getDataRange().getValues();
  var today = new Date();
  today.setHours(0, 0, 0, 0);

  // 古すぎる案件は対象外にする（初回や実行漏れ時の大量報告を防止）
  var oldestAllowed = new Date(today.getTime());
  oldestAllowed.setDate(oldestAllowed.getDate() - REPORT_CONFIG.LOOKBACK_DAYS);

  var targets = [];
  for (var i = 1; i < data.length; i++) {
    var receivedAt = data[i][0];   // A: 受信日時
    var projectName = data[i][3];  // D: 案件名
    var nameArea = reportNameArea(data[i][3], data[i][15]);  // 案件名・配布エリア（P列があれば優先）
    var deliveryDate = String(data[i][4] || '');  // E: 配布日
    var method = data[i][5];       // F: 配布方式
    var qty = data[i][6];          // G: 部数
    var price = data[i][7];        // H: 単価
    var confirmStatus = String(data[i][11] || '');  // L: 確認ステータス
    var billStatus = String(data[i][12] || '');     // M: 請求書反映ステータス
    var reported = data[i][REPORT_CONFIG.REPORT_STATUS_COL - 1]; // O列

    if (!projectName || projectName === '未抽出') continue;
    if (reported) continue;
    // 修正メールで差し替えられた旧行・別請求の取引先は報告対象外
    if (billStatus.indexOf('除外') === 0) continue;
    // キャンセル連絡が来た案件は完了報告に載せない
    if (confirmStatus.indexOf('キャンセル') !== -1) continue;

    var endDate = parseDeliveryEndDate(deliveryDate, receivedAt);
    if (!endDate) continue;
    if (endDate > today) continue;          // 配布期間中（明日以降が最終日）はスキップ
    if (endDate < oldestAllowed) continue;  // 古い案件はスキップ

    targets.push({
      rowIdx: i + 1,
      projectName: projectName,
      name: nameArea.name,
      area: nameArea.area,
      deliveryDate: deliveryDate,
      method: method,
      qty: qty,
      price: price,
      endDate: endDate,
      isCorrection: confirmStatus.indexOf('要確認') !== -1,
      receivedAt: (receivedAt instanceof Date) ? receivedAt.getTime() : new Date(receivedAt).getTime()
    });
  }

  if (targets.length === 0) {
    Logger.log('本日の報告対象はありません');
    return;
  }

  // ① 同じ案件＋配布日の行が複数のメールから来ている場合は、修正検知の有無に関わらず
  //    最新メール由来の行だけを集計する（旧行が残っていても部数が合算されない）
  //    → 複数メールがあった案件は通知メールで知らせる（下書き本文には出さない）
  var latestByProject = {};
  var mailsByProject = {};
  targets.forEach(function(t) {
    var key = projectKey(t.projectName) + '|' + t.deliveryDate;
    if (!latestByProject[key] || t.receivedAt > latestByProject[key]) {
      latestByProject[key] = t.receivedAt;
    }
    if (!mailsByProject[key]) mailsByProject[key] = {};
    mailsByProject[key][t.receivedAt] = true;
  });

  var conflicts = [];
  Object.keys(mailsByProject).forEach(function(key) {
    var times = Object.keys(mailsByProject[key]);
    if (times.length < 2) return;
    var label = key.split('|');
    var latestStr = Utilities.formatDate(new Date(latestByProject[key]), 'Asia/Tokyo', 'M/d HH:mm');
    conflicts.push(label[0] + '（' + label[1] + '）：' + times.length + '通のメールあり → ' + latestStr + ' 受信分のみ集計');
  });

  // ② 同一メールが二重処理されて出来た完全重複行を除外する
  //    （案件名は市区名込みで比較するので、別地区の同条件行は残る）
  var seenRows = {};
  var countTargets = [];
  targets.forEach(function(t) {
    var key = projectKey(t.projectName) + '|' + t.deliveryDate;
    if (t.receivedAt !== latestByProject[key]) return;

    var rowKey = [t.name, t.area, t.deliveryDate, t.method, t.qty, t.price].join('|');
    if (seenRows[rowKey]) return;
    seenRows[rowKey] = true;
    countTargets.push(t);
  });

  // 完了日ごと → 案件ごとに部数を合算（最新メール由来の行のみ）
  var dateOrder = [];
  var byDate = {};
  countTargets.forEach(function(t) {
    var dateKey = Utilities.formatDate(t.endDate, 'Asia/Tokyo', 'M月d日');
    if (!byDate[dateKey]) {
      byDate[dateKey] = { order: [], projects: {}, sortKey: t.endDate.getTime() };
      dateOrder.push(dateKey);
    }
    var g = byDate[dateKey];
    // 案件名（エリア抜き）でまとめる。同じ案件の複数エリア分は部数を合算
    var name = t.name;
    if (!g.projects[name]) {
      g.projects[name] = 0;
      g.order.push(name);
    }
    var q = parseInt(t.qty, 10);
    if (!isNaN(q)) g.projects[name] += q;
  });
  dateOrder.sort(function(a, b) { return byDate[a].sortKey - byDate[b].sortKey; });

  var bodyLines = [
    REPORT_CONFIG.GREETING_TO,
    '',
    'お世話になっております。',
    '',
    '下記案件につきまして、配布指定期間内にすべて配布完了いたしましたので、ご報告いたします。',
    ''
  ];

  dateOrder.forEach(function(dateKey) {
    var g = byDate[dateKey];
    bodyLines.push('【' + dateKey + ' 配布完了】');
    bodyLines.push('');
    g.order.forEach(function(name) {
      var qty = g.projects[name];
      bodyLines.push('■' + name + '　' + (qty > 0 ? formatNumber(qty) + '部' : '部数要確認'));
      bodyLines.push('');
    });
    bodyLines.push('');
  });

  bodyLines.push('以上、ご確認のほどよろしくお願いいたします。');
  bodyLines.push('');
  bodyLines.push('P.Post並松');

  var todayStr = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'M/d');
  var subject = '【配布完了報告】' + todayStr;
  var draftBody = bodyLines.join('\n');

  GmailApp.createDraft(REPORT_CONFIG.DRAFT_TO, subject, draftBody);

  var stamp = REPORT_CONFIG.REPORT_STATUS_DONE + '（' + Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd') + '）';
  targets.forEach(function(t) {
    sheet.getRange(t.rowIdx, REPORT_CONFIG.REPORT_STATUS_COL).setValue(stamp);
  });

  sendDraftNotification(subject, draftBody, dateOrder, countTargets.length, conflicts);

  Logger.log('完了報告の下書きを作成しました：' + countTargets.length + '行（重複除外前 ' + targets.length + '行）');
}

// ============================================================
// 一時使用：指定日より前に完了した案件を「報告済み（手動）」にする
// 過去分の一括クリア用。CUTOFF より前の完了案件が対象
// 実行後はこの関数を削除してOK
// ============================================================
function markOldRowsAsReported() {
  var CUTOFF = new Date(2026, 6, 28);   // 2026/7/28 より前に完了した案件を対象
  CUTOFF.setHours(0, 0, 0, 0);

  var sheet = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID)
                .getSheetByName(CONFIG.LEDGER_SHEET_NAME);
  var data = sheet.getDataRange().getValues();
  var count = 0;

  for (var i = 1; i < data.length; i++) {
    if (data[i][REPORT_CONFIG.REPORT_STATUS_COL - 1]) continue;
    var endDate = parseDeliveryEndDate(String(data[i][4] || ''), data[i][0]);
    if (!endDate) continue;
    if (endDate >= CUTOFF) continue;

    sheet.getRange(i + 1, REPORT_CONFIG.REPORT_STATUS_COL).setValue('報告済み（手動）');
    count++;
  }
  Logger.log('過去分を報告済みにしました：' + count + '行');
}

// 下書きを作成したことを知らせる通知メール
// conflicts：同じ案件＋配布日が複数メールにあり、最新分のみ集計した案件の一覧
function sendDraftNotification(draftSubject, draftBody, dateOrder, rowCount, conflicts) {
  try {
    var lines = [
      '配布完了報告のメール下書きを作成しました。',
      '',
      '【下書き件名】',
      draftSubject,
      '',
      '【対象】',
      '・完了日：' + dateOrder.join('、'),
      '・台帳行数：' + rowCount + '行'
    ];

    if (conflicts && conflicts.length > 0) {
      lines.push('');
      lines.push('【⚠️ 複数メールあり・要確認】');
      lines.push('同じ案件＋配布日が複数のメールから台帳に入っています。');
      lines.push('最新メールの分だけを集計しました。追加分の見落としや旧行の消し忘れがないか確認してください。');
      conflicts.forEach(function(c) { lines.push('・' + c); });
    }

    lines = lines.concat([
      '',
      '【下書き本文プレビュー】',
      '----------------------------------------',
      draftBody,
      '----------------------------------------',
      '',
      'Gmailの下書きを開く：',
      'https://mail.google.com/mail/u/0/#drafts',
      '',
      '宛先は ' + REPORT_CONFIG.DRAFT_TO + ' が入力済みです。',
      '内容を確認のうえ送信してください。'
    ]);

    var subjectPrefix = (conflicts && conflicts.length > 0) ? '【下書き作成完了・⚠️要確認】' : '【下書き作成完了】';
    MailApp.sendEmail(
      REPORT_CONFIG.NOTIFY_TO,
      subjectPrefix + draftSubject,
      lines.join('\n')
    );
  } catch (e) {
    Logger.log('下書き通知メールの送信に失敗: ' + e.message);
  }
}

// ============================================================
// 診断用：報告に集計された行を洗い出す
// 実行すると直近14日に完了した全行を、完了日ごとにログ表示する
// （報告済みフラグは無視して全件表示）
// ============================================================
function debugReportRows() {
  var DAYS = 14;
  var sheet = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID)
                .getSheetByName(CONFIG.LEDGER_SHEET_NAME);
  var data = sheet.getDataRange().getValues();

  var today = new Date();
  today.setHours(0, 0, 0, 0);
  var oldest = new Date(today.getTime());
  oldest.setDate(oldest.getDate() - DAYS);

  var found = [];
  for (var i = 1; i < data.length; i++) {
    var projectName = data[i][3];
    if (!projectName || projectName === '未抽出') continue;

    var deliveryDate = String(data[i][4] || '');
    var endDate = parseDeliveryEndDate(deliveryDate, data[i][0]);
    if (!endDate) continue;
    if (endDate > today || endDate < oldest) continue;

    found.push({
      row: i + 1,
      endKey: Utilities.formatDate(endDate, 'Asia/Tokyo', 'M月d日'),
      sortKey: endDate.getTime(),
      received: Utilities.formatDate(
        (data[i][0] instanceof Date) ? data[i][0] : new Date(data[i][0]),
        'Asia/Tokyo', 'MM/dd HH:mm'),
      subject: data[i][2],
      projectName: reportDisplayName(data[i][3], data[i][15]),
      deliveryDate: deliveryDate,
      method: data[i][5],
      qty: data[i][6],
      price: data[i][7],
      reported: data[i][REPORT_CONFIG.REPORT_STATUS_COL - 1]
    });
  }

  found.sort(function(a, b) {
    if (a.sortKey !== b.sortKey) return a.sortKey - b.sortKey;
    return String(a.projectName).localeCompare(String(b.projectName));
  });

  var currentKey = '';
  var groupTotal = {};
  found.forEach(function(f) {
    if (f.endKey !== currentKey) {
      currentKey = f.endKey;
      Logger.log('===== 【' + currentKey + ' 配布完了】 =====');
    }
    Logger.log(
      '行' + f.row + ' | ' + f.projectName + ' | 配布日:' + f.deliveryDate +
      ' | ' + f.method + ' ' + f.qty + '部 ' + f.price + '円' +
      ' | 受信:' + f.received +
      ' | 件名:' + f.subject +
      (f.reported ? ' | ' + f.reported : ' | 未報告')
    );
    var name = projectKey(f.projectName);
    var gkey = f.endKey + '/' + name;
    var q = parseInt(f.qty, 10);
    groupTotal[gkey] = (groupTotal[gkey] || 0) + (isNaN(q) ? 0 : q);
  });

  Logger.log('');
  Logger.log('===== 案件ごとの合計（完了日/案件名） =====');
  Object.keys(groupTotal).forEach(function(k) {
    Logger.log(k + ' → ' + formatNumber(groupTotal[k]) + '部');
  });
}

// 台帳のD列（案件名）とP列（配布エリア）から {name, area} を作る
// P列が空の旧行は、D列末尾の「（市区町村…）」をエリアとして分解する
function reportNameArea(nameCell, areaCell) {
  var area = String(areaCell || '').trim();
  var name = String(nameCell || '').trim();
  if (area) return { name: name, area: area };
  var m = name.match(/^(.*?)[\s　]*[（(]([^（）()]*)[）)]$/);
  if (m && /[都道府県市区町村郡]$/.test(m[2].trim())) {
    return { name: m[1].trim(), area: m[2].trim() };
  }
  return { name: name, area: '' };
}

// 表示用「案件名（エリア）」
function reportDisplayName(nameCell, areaCell) {
  var na = reportNameArea(nameCell, areaCell);
  return na.area ? na.name + '（' + na.area + '）' : na.name;
}

// 案件名から市区名（…）・予備日表記・空白を除いた比較用キー
function projectKey(name) {
  return String(name)
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[※＊]\s*\d{1,2}\s*(?:予備日)?/g, '')
    .replace(/[\s　]+/g, '');
}

function formatNumber(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// 配布日文字列（例「7/16～7/18」）から最終日のDateを返す
// 年は受信日時から推定（年末年始またぎにも対応）
function parseDeliveryEndDate(deliveryDate, receivedAt) {
  var m = String(deliveryDate).match(/(\d{1,2})\/(\d{1,2})\s*[～〜\-–]\s*(\d{1,2})\/(\d{1,2})/);
  var endMonth, endDay;
  if (m) {
    endMonth = parseInt(m[3], 10);
    endDay = parseInt(m[4], 10);
  } else {
    var s = String(deliveryDate).match(/^(\d{1,2})\/(\d{1,2})$/);
    if (!s) return null;
    endMonth = parseInt(s[1], 10);
    endDay = parseInt(s[2], 10);
  }

  var base = (receivedAt instanceof Date) ? receivedAt : new Date(receivedAt);
  if (isNaN(base.getTime())) base = new Date();
  var year = base.getFullYear();

  if (base.getMonth() + 1 === 12 && endMonth === 1) year += 1;

  var d = new Date(year, endMonth - 1, endDay);
  d.setHours(0, 0, 0, 0);
  return d;
}
