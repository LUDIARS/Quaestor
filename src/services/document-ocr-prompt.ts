/**
 * 書類スキャンの LLM prompt。
 *
 *  - buildDocumentOcrPrompt: 書類スキャン撮影時。 claude CLI が画像を取得して読み取り、
 *    PATCH /v1/documents/:id/ocr で書き戻す (レシートの claude-code-ocr.ts と同じ流儀)。
 *  - buildTriagePrompt: 取り込み残しの振り分け CLI。 ローカル画像を Read で見て、
 *    レシート / 明細 / 書類 のどれかと、 書類・明細なら中身を JSON 1 個で返す。
 *
 * どちらも書類の中身は同じ汎用の形 (shared/scanned-documents.ts) で返させ、
 * クレカ / 銀行の明細だけは行 (rows) で返させて既存の明細取込へ流す。
 *
 * @implements SPEC-SCAN-DOC-001 (spec/feature/scan-documents.md)
 * @implements SPEC-SCAN-DOC-004 (spec/feature/scan-documents.md)
 */

/** 書類の汎用抽出の形と判定基準。 */
function documentShapeSection(formatHintText: string): string {
  return `- \`document\`: 書類の中身 (読めない項目は null)
   {"doc_type": 種類名 (日本語。 例: 給与明細 / 源泉徴収票 / 検収書 / 契約書 / 見積書 / 納品書),
    "title": 書類上の見出し|null,
    "issuer": 発行元の会社名・取引先|null,
    "date": 書類の日付 (支給日・発行日・契約日) "yyyy-mm-dd"|null,
    "amount": 主な金額 (円整数。 給与明細なら差引支給額、 源泉徴収票なら支払金額、 契約書なら契約金額)|null,
    "amount_label": 主な金額の書類上の名前|null,
    "fields": [{"key": 英小文字 snake_case, "label": 書類上の項目名, "value": 書類上の値 (文字列)}, ...]}
   - fields は書類から読めた項目をすべて入れる (金額・期間・氏名以外の識別番号など)。 金額は数字だけにする
   - 同じ意味の項目には毎回同じ key を使う (例: 総支給額 → gross_pay、 差引支給額 → net_pay、 所得税 → income_tax、
     健康保険料 → health_insurance、 厚生年金 → pension、 雇用保険 → employment_insurance、 住民税 → resident_tax、
     支給対象期間 → pay_period、 契約期間 → contract_period)
${formatHintText ? `   - ${formatHintText.replaceAll("\n", "\n     ")}` : ""}`;
}

/** 明細行の形。 */
function statementShapeSection(): string {
  return `- \`statement\`: クレカ / 銀行の明細 (日付・摘要・金額の行が複数並ぶ表) のときだけ
   {"rows": [{"date": "yyyy-mm-dd"|null, "description": 摘要, "amount": 円整数 (出金・利用は正、 入金・返金は負)|null}, ...]}`;
}

export interface DocumentOcrPromptInput {
  documentId: string;
  backendBaseUrl: string;
  /** formatHints() の結果。 既知フォーマットが無ければ空文字 */
  formatHintText: string;
}

/** 書類スキャン撮影時の claude CLI 用 prompt。 */
export function buildDocumentOcrPrompt(input: DocumentOcrPromptInput): string {
  const { documentId: id, backendBaseUrl: base } = input;
  return `# Quaestor 書類スキャン OCR タスク

あなたは Quaestor (個人会計サービス) の書類読み取りヘルパーとして起動された。
以下の手順を **必ず最後まで** 実行する。 完了するまで他のタスクには手を出さない。

## 書類 ID
${id}

## 手順

1. **画像取得**: 一時ディレクトリに画像をダウンロード
   \`\`\`bash
   curl -s -o /tmp/document-${id}.jpg ${base}/v1/documents/${id}/image
   \`\`\`

2. **画像解析**: Read tool で /tmp/document-${id}.jpg を読む (画像は multimodal で視認できる)

3. **判定と抽出**:
- \`route\`: クレカ / 銀行の明細なら "statement"、 それ以外の書類はすべて "document"
${documentShapeSection(input.formatHintText)}
${statementShapeSection()}
- \`confidence\`: "high" / "medium" / "low"

4. **PATCH 送信**: 結果を Quaestor backend に書き戻す
   \`\`\`bash
   curl -s -X PATCH ${base}/v1/documents/${id}/ocr \\
     -H 'content-type: application/json' \\
     --data-binary @- <<'JSON'
   {
     "ocr_status": "done",
     "route": "document",
     "document": {"doc_type": "給与明細", "title": "給与明細書", "issuer": "発行元", "date": "yyyy-mm-dd",
                  "amount": 250000, "amount_label": "差引支給額",
                  "fields": [{"key": "gross_pay", "label": "総支給額", "value": "300000"}]},
     "statement": null,
     "ocr_raw": "{...抽出 JSON 全部...}"
   }
   JSON
   \`\`\`
   - route="statement" のときは "document": null、 "statement": {"rows": [...]} にする
   - confidence="low" の場合は \`"ocr_status": "manual"\` (人間レビュー待ち)
   - PATCH 失敗 (HTTP error) なら \`"ocr_status": "failed"\` で再送

5. 終了。 1-2 文で結果サマリを出力 (例: "給与明細 / 発行元 / 2026-11-25 / ¥250000 で PATCH 済")

## 注意

- 数字は半角、 カンマ・通貨記号除いて整数化
- 自信の無い項目は入れない (推測で埋めない)
- 作業中に他のファイルを編集したり別タスクに脱線しないこと
`;
}

/** 取り込み残しの振り分け CLI 用 prompt。 画像はローカルファイルを Read で見る。 */
export function buildTriagePrompt(absoluteImagePath: string, formatHintText: string): string {
  return `# Quaestor 取り込み残しの振り分けタスク

あなたは Quaestor (個人会計サービス) の書類振り分けヘルパーとして起動された。
レシートスキャンで撮られたが取り込まれずに残っている画像 1 枚を見て、 行き先を決める。

## 手順

1. Read tool で次の画像ファイルを読む (multimodal で視認できる):
   ${absoluteImagePath}

2. 次の基準で判定する。
- \`route\`:
   - "receipt": 店頭のレシート・領収書・請求書・検針票 (レシートとして扱えるもの)
   - "statement": クレカ / 銀行の明細 (日付・摘要・金額の行が複数並ぶ表。 画面キャプチャを含む)
   - "document": それ以外の書類 (給与明細・源泉徴収票・検収書・契約書・見積書・納品書 など)
${documentShapeSection(formatHintText)}
${statementShapeSection()}

3. 応答は次の JSON オブジェクト **1 個だけ** を出力する (前後に説明文やコードフェンスを付けない):

{"route": "document", "document": {"doc_type": "源泉徴収票", "title": "給与所得の源泉徴収票", "issuer": "発行元", "date": "2026-01-20", "amount": 4000000, "amount_label": "支払金額", "fields": []}, "statement": null}

- route="receipt" のときは document / statement とも null
- route="statement" のときは document を null、 statement に rows を入れる

## 注意

- 画像ファイルを編集したり、 他のファイルを触ったり、 別タスクに脱線しない
- 判別に迷う場合は route="receipt" にする (取り込み残しのまま残る。 推測で書類へ移さない)
`;
}
