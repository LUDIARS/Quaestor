/**
 * 書類スキャンの読み取り結果を受け皿へ流す。
 *
 *  - route=document : scanned_documents に汎用の形で保存し、 同じ形が 2 枚以上なら書類フォーマットを更新する
 *  - route=statement: 書類としては持たず、 既存の明細取込 (receipts の statement → transactions) へ流す。
 *                     receipts に statement 行を作り、 OCR 完了時と同じ ReceiptIntake.afterOcr で投入・突合する
 *  - レシートスキャンの取り込み残しを書類へ移す (元レシートは消さずに移し先の印を付ける)
 *
 * 書類は家計の支出・収入に数えない (receipts の投入済み集計に入らない別テーブル)。
 *
 * @implements SPEC-SCAN-DOC-001 (spec/feature/scan-documents.md)
 * @implements SPEC-SCAN-DOC-003 (spec/feature/scan-documents.md)
 */

import type Database from "better-sqlite3";
import type { ReceiptRow, ReceiptsRepo } from "../db/receipts-repo.js";
import type { ScannedDocumentsRepo } from "../db/scanned-documents-repo.js";
import type { DocumentFormatsRepo } from "../db/document-formats-repo.js";
import { normalizeKindFields } from "../shared/receipt-kind-fields.js";
import {
  documentFormatKey,
  type DocumentExtraction,
  type DocumentOcrStatus,
} from "../shared/scanned-documents.js";
import { refreshFormatFor, type FormatOutcome } from "./document-formats.js";
import type { IntakeOutcome, ReceiptIntake } from "./receipt-intake.js";
import { applyLlmLabels } from "./receipt-labels.js";
import { commitReasonCode } from "./receipt-commit.js";

export interface DocumentIntakeDeps {
  db: Database.Database;
  documents: ScannedDocumentsRepo;
  formats: DocumentFormatsRepo;
  receipts: ReceiptsRepo;
  /** 明細を既存の取込へ流すときの投入 + 突合。 未設定なら明細は要確認 (未投入) のまま残る */
  intake?: ReceiptIntake;
}

/** 明細行 (LLM 出力そのまま。 正規化は receipt-kind-fields が持つ) */
export interface StatementPayload {
  rows: unknown;
}

/** 明細を既存の取込へ流した結果 */
export interface StatementHandoff {
  receipt_id: string;
  committed: boolean;
  reason: string | null;
}

/** 書類として保存した結果 */
export interface DocumentSaved {
  document_id: string;
  format: FormatOutcome;
}

/**
 * 書類 1 枚の読み取り結果を保存し、 フォーマットを更新する。
 */
export function saveDocumentExtraction(
  deps: Pick<DocumentIntakeDeps, "documents" | "formats">,
  documentId: string,
  status: DocumentOcrStatus,
  extraction: DocumentExtraction,
  ocrRaw: string | null,
): DocumentSaved {
  const formatKey = documentFormatKey(extraction.doc_type, extraction.issuer);
  deps.documents.setExtraction(documentId, status, extraction, formatKey, ocrRaw);
  return { document_id: documentId, format: refreshFormatFor(deps, formatKey) };
}

/**
 * 既存 receipt を明細 (statement) として既存の取込へ流す。 種別と行を書いてから
 * OCR 完了時と同じ投入経路 (ReceiptIntake.afterOcr) を通す。
 */
export function routeReceiptAsStatement(
  deps: Pick<DocumentIntakeDeps, "receipts" | "intake">,
  receiptId: string,
  statement: StatementPayload | null,
): StatementHandoff {
  // statement = null は「既に明細として行が書けている」 receipt をそのまま投入経路へ通す
  if (statement) {
    const labels = applyLlmLabels(deps.receipts, receiptId, {
      kind: "statement",
      kind_fields: normalizeKindFields("statement", statement),
      sample: null,
      content_tags: [],
    });
    if (!labels.applied) return { receipt_id: receiptId, committed: false, reason: labels.reason };
  }
  const current = deps.receipts.find(receiptId);
  if (current && current.ocr_status === "failed") {
    // 取り込み残しの OCR 失敗行は、 振り分けで行が読めた時点で読み取り済みにする
    deps.receipts.setOcrResult(receiptId, { ocr_status: "done" });
  }
  return finishStatement(deps.intake?.afterOcr(receiptId), receiptId);
}

/**
 * 書類スキャンで撮った明細を既存の取込へ流す。 同じ画像で statement の receipt を作り、
 * 書類側の行は消す (明細は書類として持たない)。
 */
export function handOffDocumentAsStatement(
  deps: DocumentIntakeDeps,
  documentId: string,
  statement: StatementPayload,
): StatementHandoff | null {
  const doc = deps.documents.find(documentId);
  if (!doc) return null;
  const receiptId = deps.db.transaction(() => {
    const id = deps.receipts.insert({
      captured_at: doc.captured_at,
      image_path: doc.image_path,
      metadata: { source: "document-scan", kind: "manual", routed_from_document: true },
    });
    deps.receipts.setOcrResult(id, { ocr_status: "done" });
    deps.documents.delete(documentId);
    return id;
  })();
  return routeReceiptAsStatement(deps, receiptId, statement);
}

/**
 * レシートスキャンの取り込み残しを書類へ移す。 書類を作って読み取り結果を書き、
 * 元レシートには移し先の印を付ける (消さない)。 既に移していれば既存の書類を返す。
 */
export function moveReceiptToDocument(
  deps: Pick<DocumentIntakeDeps, "db" | "documents" | "formats" | "receipts">,
  receipt: ReceiptRow,
  extraction: DocumentExtraction,
  ocrRaw: string | null,
): DocumentSaved {
  const existing = deps.documents.findBySourceReceipt(receipt.id);
  if (existing) {
    return { document_id: existing.id, format: refreshFormatFor(deps, existing.format_key ?? "") };
  }
  const formatKey = documentFormatKey(extraction.doc_type, extraction.issuer);
  const documentId = deps.db.transaction(() => {
    const id = deps.documents.insert({
      captured_at: receipt.captured_at,
      image_path: receipt.image_path,
      source_receipt_id: receipt.id,
      metadata: { source: "receipt-scan", moved_from_receipt: receipt.id },
    });
    deps.documents.setExtraction(id, "done", extraction, formatKey, ocrRaw);
    if (!deps.receipts.markMovedToDocument(receipt.id, id)) {
      throw new Error("receipt is already committed or moved");
    }
    return id;
  })();
  return { document_id: documentId, format: refreshFormatFor(deps, formatKey) };
}

function finishStatement(outcome: IntakeOutcome | undefined, receiptId: string): StatementHandoff {
  if (!outcome?.commit) return { receipt_id: receiptId, committed: false, reason: outcome ? "not_attempted" : "intake_disabled" };
  return outcome.commit.ok
    ? { receipt_id: receiptId, committed: true, reason: null }
    : { receipt_id: receiptId, committed: false, reason: commitReasonCode(outcome.commit) };
}
