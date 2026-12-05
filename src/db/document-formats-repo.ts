/**
 * 書類フォーマット (document_formats) の読み書き。 どの項目を共通とみなすかは
 * services/document-formats.ts が決め、 ここは保存だけを持つ。
 *
 * @implements SPEC-SCAN-DOC-002 (spec/feature/scan-documents.md)
 */

import type Database from "better-sqlite3";
import type { DocumentFormatField } from "../shared/scanned-documents.js";

export interface DocumentFormatRow {
  format_key: string;
  doc_type: string;
  issuer: string | null;
  /** JSON: [{key, label}] */
  fields: string;
  sample_count: number;
  created_at: number;
  updated_at: number;
}

export interface UpsertDocumentFormatInput {
  format_key: string;
  doc_type: string;
  issuer: string | null;
  fields: DocumentFormatField[];
  sample_count: number;
}

export class DocumentFormatsRepo {
  constructor(private readonly db: Database.Database) {}

  find(formatKey: string): DocumentFormatRow | undefined {
    return this.db
      .prepare(`SELECT * FROM document_formats WHERE format_key = ?`)
      .get(formatKey) as DocumentFormatRow | undefined;
  }

  list(): DocumentFormatRow[] {
    return this.db
      .prepare(`SELECT * FROM document_formats ORDER BY doc_type ASC, issuer ASC`)
      .all() as DocumentFormatRow[];
  }

  /** 作成、 または共通項目・枚数の更新 (created_at は保つ)。 */
  upsert(input: UpsertDocumentFormatInput): void {
    const now = Math.floor(Date.now() / 1000);
    this.db
      .prepare(
        `INSERT INTO document_formats (format_key, doc_type, issuer, fields, sample_count, created_at, updated_at)
         VALUES (@format_key, @doc_type, @issuer, @fields, @sample_count, @now, @now)
         ON CONFLICT(format_key) DO UPDATE SET
           doc_type = excluded.doc_type, issuer = excluded.issuer, fields = excluded.fields,
           sample_count = excluded.sample_count, updated_at = excluded.updated_at`,
      )
      .run({
        format_key: input.format_key,
        doc_type: input.doc_type,
        issuer: input.issuer,
        fields: JSON.stringify(input.fields),
        sample_count: input.sample_count,
        now,
      });
  }
}
