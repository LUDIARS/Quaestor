/**
 * 書類フォーマットの作成。 書類の形は様々なので種類ごとの決め打ちは持たず、
 * 同じ形 (format_key = 種類名 + 発行元) の読み取り済み書類が 2 枚以上そろった時点で、
 * 2 枚以上に出てきた項目をその形の共通項目 (フォーマット) にする。
 *
 * フォーマットは以後の読み取りで LLM に 「この形ならこの項目名で返す」 と渡し、
 * 同じ形の書類の項目名をそろえる (グラフ等の集計に使える形にする)。
 *
 * @implements SPEC-SCAN-DOC-002 (spec/feature/scan-documents.md)
 */

import type { DocumentFormatRow, DocumentFormatsRepo } from "../db/document-formats-repo.js";
import type { ScannedDocumentRow, ScannedDocumentsRepo } from "../db/scanned-documents-repo.js";
import {
  FORMAT_MIN_SAMPLES,
  parseDocumentFields,
  type DocumentFormatField,
} from "../shared/scanned-documents.js";

/**
 * 同じ形の書類群から共通項目を出す (純関数)。 FORMAT_MIN_SAMPLES 枚以上に出てきた key を、
 * 最初に出てきた順で返す。 label は最初に出てきた書類の表記を使う。 枚数が足りなければ null。
 */
export function deriveFormatFields(docs: Pick<ScannedDocumentRow, "fields">[]): DocumentFormatField[] | null {
  if (docs.length < FORMAT_MIN_SAMPLES) return null;
  const order: string[] = [];
  const labels = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const d of docs) {
    const keysInDoc = new Set<string>();
    for (const f of parseDocumentFields(d.fields)) {
      if (keysInDoc.has(f.key)) continue;
      keysInDoc.add(f.key);
      if (!labels.has(f.key)) {
        labels.set(f.key, f.label);
        order.push(f.key);
      }
      counts.set(f.key, (counts.get(f.key) ?? 0) + 1);
    }
  }
  return order
    .filter((k) => (counts.get(k) ?? 0) >= FORMAT_MIN_SAMPLES)
    .map((key) => ({ key, label: labels.get(key) ?? key }));
}

export interface DocumentFormatDeps {
  documents: ScannedDocumentsRepo;
  formats: DocumentFormatsRepo;
}

export type FormatOutcome =
  | { status: "created" | "updated"; format_key: string; fields: number; samples: number }
  | { status: "waiting"; format_key: string; samples: number }
  | { status: "no_common_fields"; format_key: string; samples: number };

/**
 * 1 枚読み取れた直後に呼ぶ。 同じ形が 2 枚以上そろっていればフォーマットを作る / 共通項目を更新する。
 * 共通項目が 1 つも無ければ作らない (形が同じとは言えない)。
 */
export function refreshFormatFor(deps: DocumentFormatDeps, formatKey: string): FormatOutcome {
  const docs = deps.documents.listByFormatKey(formatKey);
  const fields = deriveFormatFields(docs);
  if (!fields) return { status: "waiting", format_key: formatKey, samples: docs.length };
  if (fields.length === 0) return { status: "no_common_fields", format_key: formatKey, samples: docs.length };
  const existed = deps.formats.find(formatKey) != null;
  const first = docs[0]!;
  deps.formats.upsert({
    format_key: formatKey,
    doc_type: first.doc_type ?? formatKey,
    issuer: first.issuer,
    fields,
    sample_count: docs.length,
  });
  return { status: existed ? "updated" : "created", format_key: formatKey, fields: fields.length, samples: docs.length };
}

/** LLM の prompt に渡す既知フォーマットの一覧 (人が読める形)。 無ければ空文字。 */
export function formatHints(formats: DocumentFormatRow[]): string {
  if (formats.length === 0) return "";
  const lines = formats.map((f) => {
    const fields = parseFormatFields(f.fields).map((x) => `${x.key}(${x.label})`).join(", ");
    return `   - 種類「${f.doc_type}」 発行元「${f.issuer ?? "不明"}」: ${fields}`;
  });
  return [
    "既知の書類フォーマット (同じ種類・同じ発行元の書類なら、 次の key を同じ意味で使う。 書類に無い項目は省く):",
    ...lines,
  ].join("\n");
}

export function parseFormatFields(json: string): DocumentFormatField[] {
  try {
    const v = JSON.parse(json) as unknown;
    if (!Array.isArray(v)) return [];
    return v.flatMap((x) => {
      const o = x as Record<string, unknown>;
      return typeof o?.key === "string" && typeof o?.label === "string" ? [{ key: o.key, label: o.label }] : [];
    });
  } catch {
    return [];
  }
}
