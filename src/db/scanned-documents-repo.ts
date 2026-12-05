/**
 * 書類スキャン (scanned_documents) の読み書き。 判断 (振り分け・フォーマット化) は services 側が持ち、
 * ここは SQL だけを持つ。
 *
 * @implements SPEC-SCAN-DOC-001 (spec/feature/scan-documents.md)
 */

import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { DocumentExtraction, DocumentOcrStatus } from "../shared/scanned-documents.js";

export interface ScannedDocumentRow {
  id: string;
  captured_at: number;
  image_path: string | null;
  ocr_status: DocumentOcrStatus;
  doc_type: string | null;
  title: string | null;
  issuer: string | null;
  date: string | null;
  amount: number | null;
  amount_label: string | null;
  /** JSON: [{key, label, value}] */
  fields: string | null;
  format_key: string | null;
  ocr_raw: string | null;
  metadata: string | null;
  source_receipt_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface CreateScannedDocumentInput {
  id?: string;
  captured_at?: number;
  image_path?: string | null;
  metadata?: Record<string, unknown> | null;
  source_receipt_id?: string | null;
}

export interface ScannedDocumentListFilter {
  format_key?: string;
  ocr_status?: DocumentOcrStatus;
  limit?: number;
  offset?: number;
}

export class ScannedDocumentsRepo {
  constructor(private readonly db: Database.Database) {}

  insert(input: CreateScannedDocumentInput): string {
    const id = input.id ?? randomUUID();
    const now = nowSec();
    this.db
      .prepare(
        `INSERT INTO scanned_documents
         (id, captured_at, image_path, ocr_status, metadata, source_receipt_id, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.captured_at ?? now,
        input.image_path ?? null,
        input.metadata ? JSON.stringify(input.metadata) : null,
        input.source_receipt_id ?? null,
        now,
        now,
      );
    return id;
  }

  setImagePath(id: string, relativePath: string): boolean {
    const r = this.db
      .prepare(`UPDATE scanned_documents SET image_path = ?, updated_at = ? WHERE id = ?`)
      .run(relativePath, nowSec(), id);
    return r.changes > 0;
  }

  setStatus(id: string, status: DocumentOcrStatus, ocrRaw?: string | null): boolean {
    const r = ocrRaw === undefined
      ? this.db.prepare(`UPDATE scanned_documents SET ocr_status = ?, updated_at = ? WHERE id = ?`)
        .run(status, nowSec(), id)
      : this.db.prepare(`UPDATE scanned_documents SET ocr_status = ?, ocr_raw = ?, updated_at = ? WHERE id = ?`)
        .run(status, ocrRaw, nowSec(), id);
    return r.changes > 0;
  }

  /** 抽出結果を書く。 format_key は呼び元が算出して渡す。 */
  setExtraction(
    id: string,
    status: DocumentOcrStatus,
    extraction: DocumentExtraction,
    formatKey: string,
    ocrRaw: string | null,
  ): boolean {
    const r = this.db
      .prepare(
        `UPDATE scanned_documents SET
           ocr_status = @status, doc_type = @doc_type, title = @title, issuer = @issuer, date = @date,
           amount = @amount, amount_label = @amount_label, fields = @fields, format_key = @format_key,
           ocr_raw = @ocr_raw, updated_at = @updated_at
         WHERE id = @id`,
      )
      .run({
        id,
        status,
        doc_type: extraction.doc_type,
        title: extraction.title,
        issuer: extraction.issuer,
        date: extraction.date,
        amount: extraction.amount,
        amount_label: extraction.amount_label,
        fields: JSON.stringify(extraction.fields),
        format_key: formatKey,
        ocr_raw: ocrRaw,
        updated_at: nowSec(),
      });
    return r.changes > 0;
  }

  find(id: string): ScannedDocumentRow | undefined {
    return this.db.prepare(`SELECT * FROM scanned_documents WHERE id = ?`).get(id) as ScannedDocumentRow | undefined;
  }

  findBySourceReceipt(receiptId: string): ScannedDocumentRow | undefined {
    return this.db
      .prepare(`SELECT * FROM scanned_documents WHERE source_receipt_id = ?`)
      .get(receiptId) as ScannedDocumentRow | undefined;
  }

  list(filter: ScannedDocumentListFilter = {}): ScannedDocumentRow[] {
    const { whereSql, params } = buildWhere(filter);
    return this.db
      .prepare(`SELECT * FROM scanned_documents ${whereSql} ORDER BY captured_at DESC, id DESC LIMIT @limit OFFSET @offset`)
      .all({ ...params, limit: filter.limit ?? 200, offset: filter.offset ?? 0 }) as ScannedDocumentRow[];
  }

  count(filter: ScannedDocumentListFilter = {}): number {
    const { whereSql, params } = buildWhere(filter);
    const r = this.db.prepare(`SELECT COUNT(*) AS c FROM scanned_documents ${whereSql}`).get(params) as { c: number };
    return r.c;
  }

  /** 同じ形 (format_key) の読み取り済み書類。 フォーマット化の材料 */
  listByFormatKey(formatKey: string): ScannedDocumentRow[] {
    return this.db
      .prepare(
        `SELECT * FROM scanned_documents WHERE format_key = ? AND ocr_status IN ('done','manual')
         ORDER BY captured_at ASC, id ASC`,
      )
      .all(formatKey) as ScannedDocumentRow[];
  }

  delete(id: string): boolean {
    const r = this.db.prepare(`DELETE FROM scanned_documents WHERE id = ?`).run(id);
    return r.changes > 0;
  }
}

function buildWhere(filter: ScannedDocumentListFilter): { whereSql: string; params: Record<string, unknown> } {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  if (filter.format_key) { where.push("format_key = @format_key"); params.format_key = filter.format_key; }
  if (filter.ocr_status) { where.push("ocr_status = @ocr_status"); params.ocr_status = filter.ocr_status; }
  return { whereSql: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}
