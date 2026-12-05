# 書類スキャン (scan-documents)

neco 指示 (2026-12-05): 「レシートスキャンと書類スキャンで分けて」「pending になっている給与明細、源泉徴収票、
検収書などをそちらに回す」「書類の形は様々なのでフォーマットは 2 枚以上同じ形のが来てから作る」
「クレカ明細はレシートスキャン含めて投入時に既存の取り込みフローに流す」。

レシートスキャン (receipts、 `spec/feature/scan-document-kinds.md`) とは別の受け皿を持つ。 レシートの書類種別
(6 種) と投入ゲートには手を入れない。

## SPEC-SCAN-DOC-001 — 書類スキャンの受け皿

- `scanned_documents` (schema v22) に、 種類ごとの決め打ちを持たない汎用の形で保存する:
  種類名 `doc_type` (日本語、 LLM が付ける) / 表題 / 発行元 `issuer` / 日付 / 主な金額 `amount` と その名前 `amount_label` /
  読めた項目の一覧 `fields` (`[{key, label, value}]`、 key は英小文字 snake_case)。
- 撮影は `POST /v1/documents`。 画像はレシートと同じ画像ルートに置き、 claude CLI の読み取りを起動する
  (`ClaudeCodeOcr` に書類用 prompt を渡す)。 結果は claude が `PATCH /v1/documents/:id/ocr` で書き戻す。
- 書類は家計の支出・収入に数えない (receipts の投入済み集計 4 箇所の母集団に入らない別テーブル)。
- 語彙と正規化は `src/shared/scanned-documents.ts`、 読み書きは `src/db/scanned-documents-repo.ts`。

## SPEC-SCAN-DOC-002 — 書類フォーマットは 2 枚以上そろってから作る

- 同じ形 = 同じ `format_key` (種類名 + 発行元。 表記ゆれ・法人格の違いは `comparableKey` で寄せる)。
- 読み取り済みの同じ形が 2 枚以上になった時点で、 2 枚以上に出てきた項目を共通項目として `document_formats` に置く。
  共通項目が無ければ作らない。 以後の枚数増加で共通項目と枚数を更新する。
- 既知フォーマットは次の読み取りの prompt に渡し、 同じ形の書類の項目名 (key) をそろえる。
- 実装は `src/services/document-formats.ts`、 保存は `src/db/document-formats-repo.ts`。
- `GET /v1/documents/formats` で一覧を返す。

## SPEC-SCAN-DOC-003 — クレカ / 銀行の明細は既存の明細取込へ流す

- 書類スキャンで撮った明細 (`route=statement`) は書類として持たない。 同じ画像で receipts に `doc_kind='statement'`
  の行を作り、 OCR 完了時と同じ `ReceiptIntake.afterOcr` (→ `commitReceipt` → `scan-statement-intake.ts`) で
  imports / transactions へ入れて突合する。 書類側の行は消す。
- レシートスキャンの取り込み残しで明細と判定したものも、 同じ経路で投入する。
- 実装は `src/services/document-intake.ts` (`handOffDocumentAsStatement` / `routeReceiptAsStatement`)。

## SPEC-SCAN-DOC-004 — 取り込み残しの振り分け CLI

- `npm run scan:triage` (`src/cli/scan-triage.ts` → `src/services/scan-triage.ts`)。
- 母集団: 未投入・書類へ未移動・画像あり・OCR 済み (done / manual / failed) の receipts のうち、
  レシートとして投入できない種別 (receipt / handwritten 以外) と OCR 失敗 (`listUncommittedForTriage`)。
- 既に明細として行があるものは LLM を呼ばずに既存の明細取込へ流す。 それ以外は 1 件ずつ claude CLI
  (`--allowedTools Read`、 モデルは `ocrClaudeCode.model`) に画像を見せ、 route を返させる:
  `receipt` = 何もしない / `statement` = 既存の明細取込へ流す / `document` = 書類へ移す。
- 書類へ移すときは元レシートを消さず、 `receipts.moved_to_document_id` に移し先を残す。 移したレシートは
  レシート一覧・取り込み残し・後付けラベルの対象から外れる。 `scanned_documents.source_receipt_id` が元レシート。
- 中断再開可 (移した / 投入したものは母集団から外れる)。 応答が語彙外 / 例外のものは書かずに次へ進み、
  終了コード 2 で件数を報告する。 出力は件数と書類の種類ごとの枚数だけ (中身は出さない)。
- `--limit N` / `--dry-run` / `--db <path>`。 DB が無ければ作らず失敗する。 本番 DB への実行は運用者が行う。

## SPEC-SCAN-DOC-005 — 画面

- 撮影画面 (`web/src/pages/Scan.tsx`) に 「撮る対象: レシート / 書類」 の切替を置く。 書類は
  `web/src/scan/DocumentShutter.tsx` (手動シャッター、 読み取り中は数秒ごとに状態を取り直す)。
- 書類一覧ページ (`web/src/pages/Documents.tsx`、 ナビ 「取込 > 書類」) に、 種類ごとの絞り込みと
  書類フォーマットの一覧を出す。 1 枚の表示は `web/src/scan/DocumentCard.tsx`、 HTTP は `web/src/scan/documentsApi.ts`。

## 実装の置き場所

| 条項 | 実装 | テスト |
| --- | --- | --- |
| 001 語彙・正規化 | `src/shared/scanned-documents.ts` | `tests/scanned-documents.test.ts` |
| 001 schema v22 / 読み書き | `src/db/schema.ts`、 `src/db/scanned-documents-repo.ts`、 `src/db/receipts-repo.ts` | `tests/scanned-documents.test.ts` |
| 001 API / 読み取り起動 | `src/api/documents.ts`、 `src/services/document-ocr-prompt.ts`、 `src/services/claude-code-ocr.ts`、 `src/app.ts` | `tests/scanned-documents.test.ts` |
| 002 書類フォーマット | `src/services/document-formats.ts`、 `src/db/document-formats-repo.ts` | `tests/scanned-documents.test.ts` |
| 003 明細の既存取込への流し込み | `src/services/document-intake.ts` | `tests/scanned-documents.test.ts` |
| 004 振り分け CLI | `src/services/scan-triage.ts`、 `src/cli/scan-triage.ts` | `tests/scanned-documents.test.ts` |
| 005 画面 | `web/src/pages/Scan.tsx`、 `web/src/pages/Documents.tsx`、 `web/src/scan/DocumentShutter.tsx`、 `web/src/scan/DocumentCard.tsx`、 `web/src/scan/documentsApi.ts`、 `web/src/lib/pages.ts`、 `web/src/App.tsx` | — |
