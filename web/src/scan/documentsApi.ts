/**
 * 書類スキャン (/v1/documents) の HTTP クライアント。 UI に依存しない関数だけを置く。
 *
 * @implements SPEC-SCAN-DOC-005 (spec/feature/scan-documents.md)
 */

export interface DocumentFieldView {
  key: string;
  label: string;
  value: string;
}

export interface ScannedDocumentView {
  id: string;
  captured_at: number;
  ocr_status: "pending" | "processing" | "done" | "failed" | "manual";
  doc_type: string | null;
  title: string | null;
  issuer: string | null;
  date: string | null;
  amount: number | null;
  amount_label: string | null;
  fields: DocumentFieldView[];
  format_key: string | null;
  source_receipt_id: string | null;
}

export interface DocumentFormatView {
  format_key: string;
  doc_type: string;
  issuer: string | null;
  fields: { key: string; label: string }[];
  sample_count: number;
}

export async function uploadDocument(body: { b64: string; ext?: "jpg" | "png"; metadata?: Record<string, unknown> }): Promise<ScannedDocumentView> {
  const res = await fetch("/v1/documents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      image_b64: body.b64,
      ext: body.ext ?? "jpg",
      captured_at: Math.floor(Date.now() / 1000),
      metadata: body.metadata ?? {},
    }),
  });
  if (!res.ok) throw new Error(`POST /v1/documents ${res.status}`);
  return ((await res.json()) as { document: ScannedDocumentView }).document;
}

export async function listDocuments(params: { limit?: number; format_key?: string } = {}): Promise<ScannedDocumentView[]> {
  const q = new URLSearchParams();
  if (params.limit) q.set("limit", String(params.limit));
  if (params.format_key) q.set("format_key", params.format_key);
  const res = await fetch(`/v1/documents?${q.toString()}`);
  if (!res.ok) throw new Error(`GET /v1/documents ${res.status}`);
  return ((await res.json()) as { items: ScannedDocumentView[] }).items;
}

/** 一覧に出ない (明細として取引へ流れた) 書類は 404 になる */
export async function getDocument(id: string): Promise<ScannedDocumentView | null> {
  const res = await fetch(`/v1/documents/${id}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET /v1/documents/${id} ${res.status}`);
  return ((await res.json()) as { document: ScannedDocumentView }).document;
}

export async function listDocumentFormats(): Promise<DocumentFormatView[]> {
  const res = await fetch("/v1/documents/formats");
  if (!res.ok) throw new Error(`GET /v1/documents/formats ${res.status}`);
  return ((await res.json()) as { items: DocumentFormatView[] }).items;
}

export async function rerunDocumentOcr(id: string): Promise<boolean> {
  const res = await fetch(`/v1/documents/${id}/ocr/run`, { method: "POST" });
  return res.ok;
}

export function documentImageUrl(id: string): string {
  return `/v1/documents/${id}/image`;
}

export const DOCUMENT_STATUS_LABEL: Record<ScannedDocumentView["ocr_status"], string> = {
  pending: "待機中",
  processing: "読み取り中",
  done: "読み取り済み",
  manual: "要確認",
  failed: "読み取り失敗",
};

export function formatYen(v: number | null): string {
  return v == null ? "—" : `¥${v.toLocaleString("ja-JP")}`;
}
