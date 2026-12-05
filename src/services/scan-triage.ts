/**
 * レシートスキャンの取り込み残しの振り分け (バッチ)。
 *
 * 未投入・未移動・OCR 済みのうち、 レシートとして投入できない種別 (receipt / handwritten 以外) と
 * OCR 失敗を撮影順に 1 件ずつ見て、 行き先を決める:
 *
 *  - 既に明細 (statement) と読めていて行がある → LLM を呼ばず、 既存の明細取込へ流す
 *  - それ以外は LLM に画像を見せて route を返させる
 *      receipt   : レシートのまま残す (何もしない)
 *      statement : 行を書いて既存の明細取込へ流す
 *      document  : 書類スキャンへ移す (元レシートは消さずに移し先の印を付ける)
 *
 * 中断再開可 (移した / 投入したものは母集団から外れる)。 LLM 応答が語彙外 / 例外のものは書かずに
 * 次へ進む。 runner は DI (テストはモック、 本番は claude CLI)。
 *
 * @implements SPEC-SCAN-DOC-004 (spec/feature/scan-documents.md)
 */

import type { ReceiptRow } from "../db/receipts-repo.js";
import { statementRowsOf } from "./statement-rows.js";
import {
  BACKFILL_ROUTES,
  normalizeDocumentExtraction,
  type BackfillRoute,
} from "../shared/scanned-documents.js";
import type { ReceiptStorage } from "./receipt-storage.js";
import { buildTriagePrompt } from "./document-ocr-prompt.js";
import { formatHints } from "./document-formats.js";
import {
  moveReceiptToDocument,
  routeReceiptAsStatement,
  type DocumentIntakeDeps,
} from "./document-intake.js";

/** prompt を投げて JSON 値 (unknown) を返す。 claude-cli.ts の runClaudeCliJson と同じ形。 */
export type TriageRunner = (prompt: string) => Promise<unknown>;

export interface ScanTriageDeps extends DocumentIntakeDeps {
  storage: ReceiptStorage;
  runner: TriageRunner;
  logger?: { info?: (...a: unknown[]) => void; warn?: (...a: unknown[]) => void };
}

export interface ScanTriageOptions {
  limit?: number;
  /** true なら LLM を呼ばず、 対象を列挙するだけ (書き込みも無し) */
  dryRun?: boolean;
}

export type TriageItemStatus =
  | "kept_receipt"
  | "statement_committed"
  | "statement_pending"
  | "moved_document"
  | "failed"
  | "planned";

export interface TriageItemResult {
  id: string;
  status: TriageItemStatus;
  /** 書類へ移した先 / 明細の未投入理由 など */
  detail?: string;
  doc_type?: string;
}

export interface ScanTriageResult {
  scanned: number;
  kept_receipt: number;
  statement_committed: number;
  statement_pending: number;
  moved_document: number;
  failed: number;
  dryRun: boolean;
  /** 移した書類の種類ごとの枚数 */
  documentTypes: Record<string, number>;
  items: TriageItemResult[];
}

export async function runScanTriage(deps: ScanTriageDeps, opts: ScanTriageOptions = {}): Promise<ScanTriageResult> {
  const targets = deps.receipts.listUncommittedForTriage(opts.limit ?? 100_000);
  const result: ScanTriageResult = {
    scanned: 0, kept_receipt: 0, statement_committed: 0, statement_pending: 0, moved_document: 0, failed: 0,
    dryRun: !!opts.dryRun, documentTypes: {}, items: [],
  };
  for (const r of targets) {
    result.scanned++;
    if (opts.dryRun) {
      result.items.push({ id: r.id, status: "planned", detail: `${r.doc_kind}/${r.ocr_status}` });
      continue;
    }
    const item = await triageOne(deps, r);
    result.items.push(item);
    result[item.status as Exclude<TriageItemStatus, "planned">]++;
    if (item.status === "moved_document" && item.doc_type) {
      result.documentTypes[item.doc_type] = (result.documentTypes[item.doc_type] ?? 0) + 1;
    }
  }
  return result;
}

async function triageOne(deps: ScanTriageDeps, r: ReceiptRow): Promise<TriageItemResult> {
  const current = deps.receipts.find(r.id);
  if (!current || current.committed_at != null || current.moved_to_document_id) {
    return { id: r.id, status: "kept_receipt", detail: "changed_since_listing" };
  }
  try {
    // 既に明細と読めていて行があるものは LLM を呼ばずに既存の取込へ流す
    if (current.doc_kind === "statement" && statementRowsOf(current).length > 0) {
      const handoff = routeReceiptAsStatement(deps, current.id, null);
      return statementItem(current.id, handoff.committed, handoff.reason);
    }
    if (!current.image_path) return { id: r.id, status: "failed", detail: "no_image_path" };
    const imagePath = deps.storage.resolve(current.image_path);
    const raw = await deps.runner(buildTriagePrompt(imagePath, formatHints(deps.formats.list())));
    const decision = parseTriage(raw);
    if (!decision) return { id: r.id, status: "failed", detail: "invalid_response" };

    if (decision.route === "receipt") return { id: r.id, status: "kept_receipt" };
    if (decision.route === "statement") {
      const handoff = routeReceiptAsStatement(deps, current.id, { rows: decision.rows });
      return statementItem(current.id, handoff.committed, handoff.reason);
    }
    const extraction = decision.document;
    const saved = moveReceiptToDocument(deps, current, extraction, JSON.stringify(raw));
    deps.logger?.info?.({ id: r.id, document: saved.document_id, format: saved.format.status }, "scan-triage: moved to documents");
    return { id: r.id, status: "moved_document", detail: saved.document_id, doc_type: extraction.doc_type };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    deps.logger?.warn?.({ id: r.id, err: msg }, "scan-triage: failed");
    return { id: r.id, status: "failed", detail: msg };
  }
}

type TriageDecision =
  | { route: "receipt" }
  | { route: "statement"; rows: unknown }
  | { route: "document"; document: NonNullable<ReturnType<typeof normalizeDocumentExtraction>> };

/** LLM 応答の検証。 route が語彙外、 または route に要る中身が無ければ null。 */
export function parseTriage(raw: unknown): TriageDecision | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const route = obj.route as BackfillRoute;
  if (!(BACKFILL_ROUTES as readonly string[]).includes(route as string)) return null;
  if (route === "receipt") return { route };
  if (route === "statement") {
    const st = obj.statement as Record<string, unknown> | null | undefined;
    return Array.isArray(st?.rows) && st.rows.length > 0 ? { route, rows: st.rows } : null;
  }
  const document = normalizeDocumentExtraction(obj.document);
  return document ? { route, document } : null;
}

function statementItem(id: string, committed: boolean, reason: string | null): TriageItemResult {
  return committed
    ? { id, status: "statement_committed" }
    : { id, status: "statement_pending", detail: reason ?? undefined };
}
