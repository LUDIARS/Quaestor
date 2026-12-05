/**
 * 書類スキャン (scanned_documents) の語彙と LLM 抽出結果の正規化。
 *
 * レシートスキャン (receipts) とは別の受け皿。 給与明細・源泉徴収票・検収書・契約書など形が様々な書類を、
 * 種類ごとの決め打ちフォーマットを持たずに汎用の形 (種類名 / 発行元 / 日付 / 主な金額 / 読めた項目の一覧)
 * で保存する。 同じ形の書類が 2 枚以上そろった時点で、 その共通項目を書類フォーマットにする
 * (`services/document-formats.ts`)。
 *
 * クレカ / 銀行の明細だけは書類として持たず、 既存の明細取込 (receipts の statement → transactions) へ流す。
 *
 * Node 依存を持たない純粋な定数と関数だけを置く (web からも読む)。
 *
 * @implements SPEC-SCAN-DOC-001 (spec/feature/scan-documents.md)
 * @implements SPEC-SCAN-DOC-002 (spec/feature/scan-documents.md)
 */

/** 書類スキャンの行き先。 document = 書類として保存、 statement = 既存の明細取込へ流す */
export const DOCUMENT_ROUTES = ["document", "statement"] as const;
export type DocumentRoute = (typeof DOCUMENT_ROUTES)[number];

/** 取り込み残しの振り分け (後付け CLI)。 receipt = レシートのまま残す */
export const BACKFILL_ROUTES = ["receipt", "statement", "document"] as const;
export type BackfillRoute = (typeof BACKFILL_ROUTES)[number];

export const DOCUMENT_OCR_STATUSES = ["pending", "processing", "done", "failed", "manual"] as const;
export type DocumentOcrStatus = (typeof DOCUMENT_OCR_STATUSES)[number];

/** 読めた項目 1 つ。 key は英小文字 snake_case、 label は書類上の表記 (日本語)。 */
export interface DocumentField {
  key: string;
  label: string;
  value: string;
}

/** 書類の汎用抽出結果。 読めない項目は null。 */
export interface DocumentExtraction {
  /** 書類の種類名 (日本語。 例: 給与明細 / 源泉徴収票 / 検収書 / 契約書) */
  doc_type: string;
  /** 書類の表題 (書類上の見出し) */
  title: string | null;
  /** 発行元 (会社名・取引先) */
  issuer: string | null;
  /** 書類の日付 (支給日・発行日・契約日)。 ISO yyyy-mm-dd */
  date: string | null;
  /** 主な金額 (円、 整数) */
  amount: number | null;
  /** 主な金額の書類上の名前 (例: 差引支給額 / 支払金額 / 契約金額) */
  amount_label: string | null;
  fields: DocumentField[];
}

/** 種類名が読めないときの既定 */
export const UNKNOWN_DOC_TYPE = "その他の書類";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const FIELD_KEY = /^[a-z][a-z0-9_]{0,47}$/;
const MAX_TEXT = 200;
const MAX_VALUE = 500;
export const MAX_DOCUMENT_FIELDS = 80;

function record(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function text(v: unknown, max = MAX_TEXT): string | null {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

function isoDate(v: unknown): string | null {
  return typeof v === "string" && ISO_DATE.test(v.trim()) ? v.trim() : null;
}

/** "1,234円" / "¥1,234" / 1234 → 1234。 読めなければ null */
export function yenInteger(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v !== "string") return null;
  const normalized = v.normalize("NFKC").replace(/[,¥￥円\s]/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(normalized)) return null;
  return Math.trunc(Number(normalized));
}

/** 項目キーを英小文字 snake_case に寄せる。 寄せられなければ null */
export function normalizeFieldKey(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const slug = v.trim().toLowerCase().replace(/[\s-]+/g, "_").replace(/[^a-z0-9_]/g, "");
  return FIELD_KEY.test(slug) ? slug : null;
}

/** 項目の配列を正規化する。 key 不正 / value 空は捨て、 同じ key は最初の 1 つだけ残す。 */
export function normalizeDocumentFields(v: unknown): DocumentField[] {
  if (!Array.isArray(v)) return [];
  const out: DocumentField[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    const obj = record(item);
    if (!obj) continue;
    const key = normalizeFieldKey(obj.key);
    const value = text(obj.value, MAX_VALUE);
    if (!key || value == null || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, label: text(obj.label) ?? key, value });
    if (out.length >= MAX_DOCUMENT_FIELDS) break;
  }
  return out;
}

/** LLM の書類抽出 (unknown JSON) を DocumentExtraction にする。 object でなければ null。 */
export function normalizeDocumentExtraction(v: unknown): DocumentExtraction | null {
  const obj = record(v);
  if (!obj) return null;
  return {
    doc_type: text(obj.doc_type, 60) ?? UNKNOWN_DOC_TYPE,
    title: text(obj.title),
    issuer: text(obj.issuer),
    date: isoDate(obj.date),
    amount: yenInteger(obj.amount),
    amount_label: text(obj.amount_label, 60),
    fields: normalizeDocumentFields(obj.fields),
  };
}

/** DB 列 (JSON) → 項目配列。 壊れていれば []。 */
export function parseDocumentFields(json: string | null | undefined): DocumentField[] {
  if (!json) return [];
  try {
    return normalizeDocumentFields(JSON.parse(json));
  } catch {
    return [];
  }
}

/**
 * 表記ゆれを寄せた比較キー。 全角/半角・空白・記号・「株式会社」 等の法人格の違いを吸収する。
 * 例: "給与 明細書" と "給与明細書" は同じ、 "（株）ABC" と "ABC株式会社" は同じ。
 */
export function comparableKey(v: string | null | undefined): string {
  if (!v) return "";
  return v
    .normalize("NFKC")
    .toLowerCase()
    .replace(/株式会社|有限会社|合同会社|\(株\)|\(有\)|\(同\)|㈱|㈲/g, "")
    .replace(/[\s　・,.、。()（）「」『』【】\[\]\-_/:：]+/g, "");
}

/**
 * 「同じ形の書類」 を束ねるキー。 種類名と発行元の組 (発行元が違えば同じ給与明細でも形が違う)。
 */
export function documentFormatKey(docType: string, issuer: string | null): string {
  return `${comparableKey(docType) || comparableKey(UNKNOWN_DOC_TYPE)}|${comparableKey(issuer)}`;
}

/** 書類フォーマットを作るのに要る同じ形の書類の枚数 */
export const FORMAT_MIN_SAMPLES = 2;

/** 書類フォーマットの項目 (共通項目)。 */
export interface DocumentFormatField {
  key: string;
  label: string;
}
