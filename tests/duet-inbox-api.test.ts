import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { DUET_META_DIR } from "../src/services/duet-inbox-import.js";

// 1 ページの PDF (「Duet inbox test」とだけ書かれたもの)。
const PDF = Buffer.from("JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAyMDAgMTAwXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA0NSA+PgpzdHJlYW0KQlQgL0YxIDE4IFRmIDIwIDUwIFRkIChEdWV0IGluYm94IHRlc3QpIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PCAvVHlwZSAvRm9udCAvU3VidHlwZSAvVHlwZTEgL0Jhc2VGb250IC9IZWx2ZXRpY2EgPj4KZW5kb2JqCnhyZWYKMCA2CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAwOSAwMDAwMCBuIAowMDAwMDAwMDU4IDAwMDAwIG4gCjAwMDAwMDAxMTUgMDAwMDAgbiAKMDAwMDAwMDI0MSAwMDAwMCBuIAowMDAwMDAwMzM2IDAwMDAwIG4gCnRyYWlsZXIKPDwgL1NpemUgNiAvUm9vdCAxIDAgUiA+PgpzdGFydHhyZWYKNDA2CiUlRU9GCg==", "base64");
const env = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };

/** @implements SPEC-MAIL-INTAKE-007 (spec/feature/mail-intake.md) */
describe("duet inbox API", () => {
  const cleanup: Array<() => void | Promise<void>> = [];
  let root: string;
  let db: Database.Database;

  afterEach(async () => {
    for (const fn of cleanup.splice(0)) await fn();
    db?.close();
    rmSync(root, { recursive: true, force: true });
  });

  function build(duetDir: string | null) {
    root = mkdtempSync(join(tmpdir(), "quaestor-duet-api-"));
    db = new Database(":memory:");
    return buildApp({ db, receiptsRoot: root,
      trainingRoot: join(root, "training"), gaRoot: join(root, "ga"), notifyStatePath: join(root, "notify.json"),
      allocationAdvicePath: join(root, "advice.json"), slackInvoiceNotifier: "disabled", securityMapper: "disabled",
      perkClient: "disabled", dividendClient: "disabled", stockClient: "disabled", planReviewer: "disabled",
      subsidyMatcher: "disabled", subsidyCrawler: "disabled", allocationAdvisor: "disabled", apportionmentLlm: "disabled",
      registerCleanup: (fn) => cleanup.push(fn), discordNotifier: "disabled", ocr: "disabled", invoiceEmailNotifier: "disabled",
      mailIntake: { enabled: true, query: "", documentsRoot: join(root, "inbound"), maxAttachmentBytes: 16_384,
        realtime: { enabled: false, topicName: null, subscriptionName: null, labelIds: [], repoAllowlist: [] },
        rules: [{ kind: "invoice", attachmentMime: ["application/pdf"], subjectAny: ["Invoice"] }] },
      duetInbox: duetDir === null ? undefined : { dir: duetDir, intervalSec: 300 },
    });
  }

  it("reports disabled when no folder is configured", async () => {
    const app = build(null);
    const response = await app.request("http://127.0.0.1/v1/mail/duet-inbox", {}, env);
    expect(await response.json()).toEqual({ enabled: false, reason: "mailIntake.duetInbox.dir is not set" });
  });

  it("refuses to start with a folder that does not exist", () => {
    expect(() => build(join(tmpdir(), "quaestor-duet-missing-folder"))).toThrow(/duet inbox folder does not exist/);
  });

  it("imports on request and records the mail as an invoice", async () => {
    const inbox = mkdtempSync(join(tmpdir(), "quaestor-duet-api-inbox-"));
    cleanup.push(() => rmSync(inbox, { recursive: true, force: true }));
    const sha = createHash("sha256").update(PDF).digest("hex");
    writeFileSync(join(inbox, "test.pdf"), PDF);
    mkdirSync(join(inbox, DUET_META_DIR), { recursive: true });
    writeFileSync(join(inbox, DUET_META_DIR, `${sha}.json`), JSON.stringify({ version: 1, sha256: sha,
      gmail_message_id: "19a0000000000001", from_address: "billing@example.com", subject: "Invoice 2026-12",
      received_at: "2026-12-05T09:00:00+09:00" }));
    const app = build(inbox);
    const response = await app.request("http://127.0.0.1/v1/mail/duet-inbox/import", { method: "POST" }, env);
    const body = await response.json() as { last_results: Array<{ status: string }> };
    expect(body.last_results).toEqual([expect.objectContaining({ filename: "test.pdf", status: "imported" })]);
    const row = db.prepare("SELECT kind, outcome FROM mail_messages WHERE message_id = ?").get("19a0000000000001") as { kind: string; outcome: string };
    expect(row.kind).toBe("invoice");
    expect(db.prepare("SELECT COUNT(*) AS n FROM inbound_documents WHERE sha256 = ?").get(sha)).toEqual({ n: 1 });
  });

  /** @implements SPEC-RECEIPT-AUTO-INTAKE-003 (spec/feature/receipt-auto-intake.md) */
  it("imports a checked receipt image from receipts/ in the same run", async () => {
    const inbox = mkdtempSync(join(tmpdir(), "quaestor-duet-api-receipt-"));
    cleanup.push(() => rmSync(inbox, { recursive: true, force: true }));
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("receipt fixture")]);
    const sha = createHash("sha256").update(jpeg).digest("hex");
    mkdirSync(join(inbox, "receipts"), { recursive: true });
    writeFileSync(join(inbox, "receipts", `${sha}.jpg`), jpeg);
    mkdirSync(join(inbox, DUET_META_DIR), { recursive: true });
    writeFileSync(join(inbox, DUET_META_DIR, `${sha}.json`), JSON.stringify({ version: 1, kind: "receipt", sha256: sha,
      source: "artifact", captured_at: "2026-12-11T12:30:00+09:00",
      values: { doc_type: "receipt", date: "2026-12-11", payee: "テスト商店", total: 540, tax: 40, payment_method: null,
        items: [{ name: "パン", qty: 2, amount: 540 }], note: null } }));
    const app = build(inbox);
    const response = await app.request("http://127.0.0.1/v1/mail/duet-inbox/import", { method: "POST" }, env);
    const body = await response.json() as { last_results: Array<{ status: string; receipt_id?: string }> };
    expect(body.last_results).toEqual([expect.objectContaining({ filename: `receipts/${sha}.jpg`, status: "imported" })]);
    const row = db.prepare("SELECT ocr_status, date, payee, total FROM receipts WHERE id = ?").get(body.last_results[0].receipt_id);
    expect(row).toMatchObject({ date: "2026-12-11", payee: "テスト商店", total: 540 });
  });
});
