import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InboundDocumentsRepo } from "../src/db/inbound-documents-repo.js";
import { MailMessagesRepo } from "../src/db/mail-messages-repo.js";
import { ReceiptsRepo } from "../src/db/receipts-repo.js";
import { ReconciliationsRepo } from "../src/db/reconciliations-repo.js";
import { applyMigrations } from "../src/db/schema.js";
import type { PdfExtraction } from "../src/mail/pdf-extract.js";
import { DUET_META_DIR, DuetInboxRunner, importDuetInbox } from "../src/services/duet-inbox-import.js";
import { MailIntakeService } from "../src/services/mail-intake-service.js";
import type { NotificationService } from "../src/services/notification-service.js";
import { ReceiptIntake } from "../src/services/receipt-intake.js";

const REVIEW: PdfExtraction = { issuer: "Google", date: null, total: 1200, due_date: null, invoice_no: null, confidence: "low" };
const PDF = Buffer.from("%PDF-1.4\nGoogle Workspace invoice\n%%EOF");
const SHA = createHash("sha256").update(PDF).digest("hex");

/** @implements SPEC-MAIL-INTAKE-007 (spec/feature/mail-intake.md) */
describe("importDuetInbox", () => {
  let db: Database.Database;
  let inbox: string;
  let documentsRoot: string;
  let documents: InboundDocumentsRepo;
  let messages: MailMessagesRepo;
  let service: MailIntakeService;

  const deps = () => ({
    dir: inbox,
    maxBytes: 1024,
    documents,
    importInvoice: (message: Parameters<MailIntakeService["importExternalInvoice"]>[0]) => service.importExternalInvoice(message),
  });

  function writeMeta(sha: string, overrides: Record<string, unknown> = {}) {
    mkdirSync(join(inbox, DUET_META_DIR), { recursive: true });
    writeFileSync(join(inbox, DUET_META_DIR, `${sha}.json`), JSON.stringify({
      version: 1,
      sha256: sha,
      gmail_message_id: "19a2b3c4d5e6f708",
      from_address: "Payments-NoReply@google.com",
      from_name: "Google Payments",
      subject: "Google Workspace: Your invoice is available",
      received_at: "2026-12-03T10:15:00+09:00",
      ...overrides,
    }));
  }

  beforeEach(() => {
    db = new Database(":memory:");
    applyMigrations(db);
    inbox = mkdtempSync(join(tmpdir(), "quaestor-duet-inbox-"));
    documentsRoot = mkdtempSync(join(tmpdir(), "quaestor-duet-docs-"));
    documents = new InboundDocumentsRepo(db);
    messages = new MailMessagesRepo(db);
    const receipts = new ReceiptsRepo(db);
    service = new MailIntakeService({
      messages,
      documents,
      receipts,
      intake: new ReceiptIntake({ db, receipts, reconciliations: new ReconciliationsRepo(db) }),
      notifications: {} as NotificationService,
      config: { enabled: true, query: "", documentsRoot, maxAttachmentBytes: 1024,
        rules: [{ kind: "invoice", attachmentMime: ["application/pdf"], subjectAny: ["請求書", "Invoice"] }] },
      extractPdf: async () => REVIEW,
    });
  });

  afterEach(() => {
    db.close();
    rmSync(inbox, { recursive: true, force: true });
    rmSync(documentsRoot, { recursive: true, force: true });
  });

  it("imports a PDF with its mail metadata like a Gmail invoice, once", async () => {
    writeFileSync(join(inbox, "google-workspace.pdf"), PDF);
    writeMeta(SHA);
    const first = await importDuetInbox(deps());
    expect(first).toEqual([expect.objectContaining({ filename: "google-workspace.pdf", status: "imported", outcome: "needs_review" })]);
    expect(messages.find("19a2b3c4d5e6f708")).toMatchObject({
      kind: "invoice", rule_index: 0, from_address: "payments-noreply@google.com",
      received_at: Math.floor(Date.parse("2026-12-03T10:15:00+09:00") / 1000),
    });
    expect(documents.findByHash(SHA)).toMatchObject({ message_id: "19a2b3c4d5e6f708", status: "needs_review" });
    expect((await importDuetInbox(deps()))[0]?.status).toBe("already_imported");
  });

  it("does not process a Gmail message that was already handled", async () => {
    writeFileSync(join(inbox, "a.pdf"), PDF);
    writeMeta(SHA);
    messages.claim({ message_id: "19a2b3c4d5e6f708", thread_id: "t", received_at: 1, from_address: "x@y.z",
      subject: "s", kind: "invoice", rule_index: 0, outcome: "committed: receipt r1", error: null, processed_at: 1 });
    expect((await importDuetInbox(deps()))[0]).toMatchObject({ status: "already_processed", outcome: "committed: receipt r1" });
    expect(documents.findByHash(SHA)).toBeUndefined();
  });

  it("leaves PDFs without valid metadata, oversized files and non-PDF names alone", async () => {
    writeFileSync(join(inbox, "no-meta.pdf"), PDF);
    const other = Buffer.from("%PDF-1.4\nother\n%%EOF");
    const otherSha = createHash("sha256").update(other).digest("hex");
    writeFileSync(join(inbox, "bad-meta.pdf"), other);
    writeMeta(otherSha, { gmail_message_id: "../../x" });
    writeFileSync(join(inbox, "big.pdf"), Buffer.alloc(2048, 1));
    writeFileSync(join(inbox, "note.txt"), "x");
    mkdirSync(join(inbox, "sub"));
    writeFileSync(join(inbox, "sub", "nested.pdf"), PDF);
    const byName = Object.fromEntries((await importDuetInbox(deps())).map((result) => [result.filename, result.status]));
    expect(byName).toEqual({ "no-meta.pdf": "missing_metadata", "bad-meta.pdf": "invalid_metadata", "big.pdf": "too_large" });
    expect(messages.list()).toHaveLength(0);
  });

  it("refuses metadata written for a different file", async () => {
    writeFileSync(join(inbox, "a.pdf"), PDF);
    writeMeta(SHA, { sha256: "0".repeat(64) });
    expect((await importDuetInbox(deps()))[0]?.status).toBe("invalid_metadata");
  });

  it("runner reports the last results without already-imported files", async () => {
    writeFileSync(join(inbox, "a.pdf"), PDF);
    writeMeta(SHA);
    const runner = new DuetInboxRunner(deps(), 60_000);
    expect((await runner.runOnce()).last_results).toEqual([expect.objectContaining({ status: "imported" })]);
    expect((await runner.runOnce()).last_results).toEqual([]);
  });
});
