import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyMigrations } from "../src/db/schema.js";
import { CostRulesRepo } from "../src/db/cost-rules-repo.js";
import { ImportsRepo } from "../src/db/imports-repo.js";
import { InboundDocumentsRepo } from "../src/db/inbound-documents-repo.js";
import { ReceiptsRepo } from "../src/db/receipts-repo.js";
import { ReconciliationsRepo } from "../src/db/reconciliations-repo.js";
import { TransactionsRepo } from "../src/db/transactions-repo.js";
import { ScannedDocumentsRepo } from "../src/db/scanned-documents-repo.js";
import { DocumentFormatsRepo } from "../src/db/document-formats-repo.js";
import { createKindDestinations } from "../src/services/receipt-kind-destinations.js";
import { ReceiptIntake } from "../src/services/receipt-intake.js";
import { ReceiptStorage } from "../src/services/receipt-storage.js";
import { deriveFormatFields, formatHints, refreshFormatFor } from "../src/services/document-formats.js";
import {
  handOffDocumentAsStatement,
  moveReceiptToDocument,
  saveDocumentExtraction,
} from "../src/services/document-intake.js";
import { parseTriage, runScanTriage } from "../src/services/scan-triage.js";
import { buildDocumentOcrPrompt, buildTriagePrompt } from "../src/services/document-ocr-prompt.js";
import { documentsRouter } from "../src/api/documents.js";
import {
  comparableKey,
  documentFormatKey,
  normalizeDocumentExtraction,
  type DocumentExtraction,
} from "../src/shared/scanned-documents.js";

/**
 * 書類スキャン (spec/feature/scan-documents.md)。
 *  - レシートとは別の受け皿 (scanned_documents) に汎用の形で保存する
 *  - 同じ形 (種類名 + 発行元) が 2 枚以上そろったら共通項目を書類フォーマットにする
 *  - クレカ / 銀行の明細は書類として持たず、 既存の明細取込 (receipts statement → transactions) へ流す
 *  - レシートスキャンの取り込み残しは、 元レシートを消さずに書類へ移す
 */

interface Harness {
  db: Database.Database;
  receipts: ReceiptsRepo;
  documents: ScannedDocumentsRepo;
  formats: DocumentFormatsRepo;
  txs: TransactionsRepo;
  intake: ReceiptIntake;
  storage: ReceiptStorage;
  root: string;
}

let h: Harness;

function harness(): Harness {
  const db = new Database(":memory:");
  applyMigrations(db);
  const root = mkdtempSync(join(tmpdir(), "qs-docs-"));
  const storage = new ReceiptStorage(root);
  const receipts = new ReceiptsRepo(db);
  const imports = new ImportsRepo(db);
  const txs = new TransactionsRepo(db);
  const costRules = new CostRulesRepo(db);
  costRules.seedIfEmpty();
  const destinations = createKindDestinations({
    db, documents: new InboundDocumentsRepo(db), costRules, imports, txs, storage, today: () => "2026-12-05",
  });
  const intake = new ReceiptIntake({ db, receipts, reconciliations: new ReconciliationsRepo(db), destinations });
  return {
    db, receipts, txs, intake, storage, root,
    documents: new ScannedDocumentsRepo(db),
    formats: new DocumentFormatsRepo(db),
  };
}

function payslip(overrides: Partial<DocumentExtraction> = {}): DocumentExtraction {
  return {
    doc_type: "給与明細",
    title: "給与明細書",
    issuer: "サンプル株式会社",
    date: "2026-11-25",
    amount: 250000,
    amount_label: "差引支給額",
    fields: [
      { key: "gross_pay", label: "総支給額", value: "300000" },
      { key: "income_tax", label: "所得税", value: "8000" },
      { key: "net_pay", label: "差引支給額", value: "250000" },
    ],
    ...overrides,
  };
}

/** レシートスキャンの取り込み残し (未投入) を 1 件作る */
function leftover(kind: "other" | "statement" | "invoice" | "receipt", status: "done" | "failed" = "done"): string {
  const id = h.receipts.insert({ captured_at: 1_790_000_000 });
  const saved = h.storage.save(id, Buffer.from("img"), 1_790_000_000);
  h.receipts.setImagePath(id, saved.relativePath);
  h.receipts.setOcrResult(id, { ocr_status: status });
  h.receipts.setLabels(id, { doc_kind: kind, sample_source: "llm" });
  return id;
}

beforeEach(() => { h = harness(); });
afterEach(() => {
  h.db.close();
  rmSync(h.root, { recursive: true, force: true });
});

describe("schema v22", () => {
  it("書類スキャンのテーブルとレシートの移し先列ができる", () => {
    expect(h.db.pragma("user_version", { simple: true })).toBe(22);
    const cols = (h.db.prepare("PRAGMA table_info(receipts)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("moved_to_document_id");
    expect(h.db.prepare("SELECT name FROM sqlite_master WHERE name IN ('scanned_documents','document_formats')").all()).toHaveLength(2);
  });

  it("2 回流しても壊れない (冪等)", () => {
    applyMigrations(h.db);
    expect(h.db.pragma("user_version", { simple: true })).toBe(22);
  });
});

describe("抽出結果の正規化", () => {
  it("金額は数字に、 key は snake_case に寄せ、 不正な項目は捨てる", () => {
    const n = normalizeDocumentExtraction({
      doc_type: "給与明細",
      amount: "¥250,000",
      date: "2026/11/25",
      fields: [
        { key: "Gross Pay", label: "総支給額", value: 300000 },
        { key: "総支給額", label: "x", value: "1" },
        { key: "gross_pay", label: "重複", value: "2" },
        { key: "memo", label: "空", value: "  " },
      ],
    });
    expect(n?.amount).toBe(250000);
    expect(n?.date).toBeNull();
    expect(n?.fields).toEqual([{ key: "gross_pay", label: "総支給額", value: "300000" }]);
  });

  it("種類名が無ければ その他の書類、 object でなければ null", () => {
    expect(normalizeDocumentExtraction({})?.doc_type).toBe("その他の書類");
    expect(normalizeDocumentExtraction("x")).toBeNull();
  });

  it("同じ形のキーは表記ゆれ・法人格の違いを吸収する", () => {
    expect(comparableKey("（株）サンプル")).toBe(comparableKey("サンプル株式会社"));
    expect(documentFormatKey("給与 明細", "サンプル株式会社")).toBe(documentFormatKey("給与明細", "(株)サンプル"));
    expect(documentFormatKey("給与明細", "A社")).not.toBe(documentFormatKey("給与明細", "B社"));
  });
});

describe("書類フォーマット (2 枚以上で作る)", () => {
  it("1 枚では作らず、 2 枚目で 2 枚に共通の項目だけをフォーマットにする", () => {
    const a = h.documents.insert({});
    const first = saveDocumentExtraction(h, a, "done", payslip(), null);
    expect(first.format.status).toBe("waiting");
    expect(h.formats.list()).toHaveLength(0);

    const b = h.documents.insert({});
    const second = saveDocumentExtraction(h, b, "done", payslip({
      fields: [
        { key: "gross_pay", label: "総支給額", value: "310000" },
        { key: "net_pay", label: "差引支給額", value: "255000" },
        { key: "overtime_pay", label: "残業手当", value: "10000" },
      ],
    }), null);
    expect(second.format.status).toBe("created");
    const [format] = h.formats.list();
    expect(format?.doc_type).toBe("給与明細");
    expect(JSON.parse(format!.fields)).toEqual([
      { key: "gross_pay", label: "総支給額" },
      { key: "net_pay", label: "差引支給額" },
    ]);
    expect(format?.sample_count).toBe(2);
  });

  it("発行元が違う書類は同じ形として数えない", () => {
    saveDocumentExtraction(h, h.documents.insert({}), "done", payslip({ issuer: "A社" }), null);
    saveDocumentExtraction(h, h.documents.insert({}), "done", payslip({ issuer: "B社" }), null);
    expect(h.formats.list()).toHaveLength(0);
  });

  it("共通項目が無ければ作らない", () => {
    expect(deriveFormatFields([
      { fields: JSON.stringify([{ key: "a", label: "A", value: "1" }]) },
      { fields: JSON.stringify([{ key: "b", label: "B", value: "1" }]) },
    ])).toEqual([]);
    const key = documentFormatKey("検収書", null);
    expect(refreshFormatFor(h, key).status).toBe("waiting");
  });

  it("既知フォーマットは読み取りの prompt に渡る", () => {
    saveDocumentExtraction(h, h.documents.insert({}), "done", payslip(), null);
    saveDocumentExtraction(h, h.documents.insert({}), "done", payslip(), null);
    const hints = formatHints(h.formats.list());
    expect(hints).toContain("給与明細");
    expect(hints).toContain("gross_pay(総支給額)");
    expect(buildDocumentOcrPrompt({ documentId: "d1", backendBaseUrl: "http://127.0.0.1:1", formatHintText: hints }))
      .toContain("gross_pay(総支給額)");
    expect(buildTriagePrompt("/tmp/x.jpg", "")).toContain('"route"');
  });
});

describe("クレカ明細は既存の明細取込へ流す", () => {
  const rows = [
    { date: "2026-11-01", description: "コンビニ", amount: 540 },
    { date: "2026-11-02", description: "書店", amount: 1200 },
  ];

  it("書類スキャンで撮った明細は receipts の statement になり、 取引に入る (書類としては残らない)", () => {
    const docId = h.documents.insert({ captured_at: 1_790_000_000, image_path: "2026/11/x.jpg" });
    const handoff = handOffDocumentAsStatement(h, docId, { rows });
    expect(handoff?.committed).toBe(true);
    expect(h.documents.find(docId)).toBeUndefined();
    const r = h.receipts.find(handoff!.receipt_id)!;
    expect(r.doc_kind).toBe("statement");
    expect(r.committed_at).not.toBeNull();
    expect(r.image_path).toBe("2026/11/x.jpg");
    expect(h.db.prepare("SELECT COUNT(*) AS c FROM transactions").get()).toEqual({ c: 2 });
  });
});

describe("取り込み残しの振り分け", () => {
  it("母集団は未投入・未移動のうちレシート以外の種別と OCR 失敗", () => {
    const other = leftover("other");
    const failed = leftover("receipt", "failed");
    leftover("receipt");
    const ids = h.receipts.listUncommittedForTriage().map((r) => r.id);
    expect([...ids].sort()).toEqual([other, failed].sort());
  });

  it("書類と判定したら書類へ移し、 元レシートは消さずに一覧から外す", async () => {
    const id = leftover("other");
    const result = await runScanTriage({
      ...h,
      runner: async () => ({ route: "document", document: payslip(), statement: null }),
    });
    expect(result.moved_document).toBe(1);
    expect(result.documentTypes).toEqual({ 給与明細: 1 });
    const receipt = h.receipts.find(id)!;
    expect(receipt.moved_to_document_id).toBeTruthy();
    expect(receipt.committed_at).toBeNull();
    const doc = h.documents.find(receipt.moved_to_document_id!)!;
    expect(doc.source_receipt_id).toBe(id);
    expect(doc.image_path).toBe(receipt.image_path);
    expect(doc.amount).toBe(250000);
    expect(h.receipts.list().map((r) => r.id)).not.toContain(id);
    // 再実行しても二重に移さない
    const again = await runScanTriage({ ...h, runner: async () => { throw new Error("呼ばれない"); } });
    expect(again.scanned).toBe(0);
  });

  it("明細と判定したら既存の明細取込へ流して投入する", async () => {
    const id = leftover("other", "failed");
    const result = await runScanTriage({
      ...h,
      runner: async () => ({ route: "statement", document: null, statement: { rows: [{ date: "2026-11-03", description: "駅", amount: 220 }] } }),
    });
    expect(result.statement_committed).toBe(1);
    const r = h.receipts.find(id)!;
    expect(r.doc_kind).toBe("statement");
    expect(r.committed_at).not.toBeNull();
  });

  it("既に明細として行があるものは LLM を呼ばずに投入する", async () => {
    const id = leftover("statement");
    h.receipts.setLabels(id, {
      kind_fields: { rows: [{ date: "2026-11-04", description: "薬局", amount: 800 }] },
      sample_source: "llm",
    });
    const result = await runScanTriage({ ...h, runner: async () => { throw new Error("呼ばれない"); } });
    expect(result.statement_committed).toBe(1);
  });

  it("レシートと判定したもの・語彙外の応答は何もしない", async () => {
    const keep = leftover("other");
    const bad = leftover("invoice");
    const answers: unknown[] = [{ route: "receipt" }, { route: "unknown" }];
    const result = await runScanTriage({ ...h, runner: async () => answers.shift() });
    expect(result.kept_receipt).toBe(1);
    expect(result.failed).toBe(1);
    expect(h.receipts.find(keep)!.moved_to_document_id).toBeNull();
    expect(h.receipts.find(bad)!.moved_to_document_id).toBeNull();
  });

  it("dry-run は書き込まない", async () => {
    const id = leftover("other");
    const result = await runScanTriage({ ...h, runner: async () => { throw new Error("呼ばれない"); } }, { dryRun: true });
    expect(result.items).toEqual([{ id, status: "planned", detail: "other/done" }]);
    expect(h.receipts.find(id)!.moved_to_document_id).toBeNull();
  });

  it("parseTriage は route に要る中身が無ければ null", () => {
    expect(parseTriage({ route: "statement", statement: { rows: [] } })).toBeNull();
    expect(parseTriage({ route: "document", document: null })).toBeNull();
    expect(parseTriage(null)).toBeNull();
  });

  it("移した書類と同じレシートをもう一度移そうとしても既存の書類を返す", () => {
    const id = leftover("other");
    const first = moveReceiptToDocument(h, h.receipts.find(id)!, payslip(), null);
    const second = moveReceiptToDocument(h, h.receipts.find(id)!, payslip(), null);
    expect(second.document_id).toBe(first.document_id);
  });
});

describe("API /v1/documents", () => {
  function app() {
    return documentsRouter({ ...h, claudeCodeModel: null });
  }

  it("PATCH で書類の読み取り結果を書き戻し、 一覧と 1 件取得で項目を配列で返す", async () => {
    const id = h.documents.insert({ captured_at: 1_790_000_000 });
    const res = await app().request(`/${id}/ocr`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ocr_status: "done", route: "document", document: payslip() }),
    });
    expect(res.status).toBe(200);
    const list = await (await app().request("/")).json() as { items: { fields: unknown[]; doc_type: string }[]; total: number };
    expect(list.total).toBe(1);
    expect(list.items[0]?.doc_type).toBe("給与明細");
    expect(list.items[0]?.fields).toHaveLength(3);
  });

  it("PATCH で明細を返されたら明細取込へ流す", async () => {
    const id = h.documents.insert({ captured_at: 1_790_000_000, image_path: "2026/11/y.jpg" });
    const res = await app().request(`/${id}/ocr`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ocr_status: "done", route: "statement", statement: { rows: [{ date: "2026-11-05", description: "店", amount: 300 }] } }),
    });
    const body = await res.json() as { routed: string; statement: { committed: boolean } };
    expect(body.routed).toBe("statement");
    expect(body.statement.committed).toBe(true);
    expect((await app().request(`/${id}`)).status).toBe(404);
  });

  it("document も statement も無い done は 400", async () => {
    const id = h.documents.insert({});
    const res = await app().request(`/${id}/ocr`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ocr_status: "done", route: "document" }),
    });
    expect(res.status).toBe(400);
  });

  it("存在しない書類は 404", async () => {
    expect((await app().request("/nope")).status).toBe(404);
    expect((await app().request("/nope/image")).status).toBe(404);
  });
});
