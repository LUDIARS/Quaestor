import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReceiptsRepo } from "../src/db/receipts-repo.js";
import { applyMigrations } from "../src/db/schema.js";
import { DUET_META_DIR } from "../src/services/duet-inbox-import.js";
import { DUET_RECEIPTS_DIR, importDuetReceipts } from "../src/services/duet-inbox-receipts.js";
import { ReceiptStorage } from "../src/services/receipt-storage.js";

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("fixture receipt image")]);
const SHA = createHash("sha256").update(JPEG).digest("hex");

const VALUES = {
  doc_type: "receipt",
  date: "2026-12-11",
  payee: "テスト商店",
  total: 1280,
  tax: 116,
  payment_method: "カード",
  items: [{ name: "コーヒー豆", qty: 1, amount: 980 }, { name: "紙袋", qty: 1, amount: 300 }],
  note: null,
};

/** @implements SPEC-RECEIPT-AUTO-INTAKE-003 (spec/feature/receipt-auto-intake.md) */
describe("importDuetReceipts", () => {
  let db: Database.Database;
  let inbox: string;
  let storeRoot: string;
  let receipts: ReceiptsRepo;
  let afterImport: string[];

  const deps = () => ({
    dir: inbox,
    maxBytes: 1024,
    receipts,
    storage: new ReceiptStorage(storeRoot),
    afterImport: (id: string) => { afterImport.push(id); },
  });

  function writeImage(name: string, data: Buffer) {
    mkdirSync(join(inbox, DUET_RECEIPTS_DIR), { recursive: true });
    writeFileSync(join(inbox, DUET_RECEIPTS_DIR, name), data);
  }

  function writeMeta(sha: string, overrides: Record<string, unknown> = {}, values: Record<string, unknown> = {}) {
    mkdirSync(join(inbox, DUET_META_DIR), { recursive: true });
    writeFileSync(join(inbox, DUET_META_DIR, `${sha}.json`), JSON.stringify({
      version: 1,
      kind: "receipt",
      sha256: sha,
      source: "artifact",
      captured_at: "2026-12-11T12:30:00+09:00",
      values: { ...VALUES, ...values },
      ...overrides,
    }));
  }

  beforeEach(() => {
    db = new Database(":memory:");
    applyMigrations(db);
    inbox = mkdtempSync(join(tmpdir(), "quaestor-duet-receipts-"));
    storeRoot = mkdtempSync(join(tmpdir(), "quaestor-duet-receipt-store-"));
    receipts = new ReceiptsRepo(db);
    afterImport = [];
  });

  afterEach(() => {
    db.close();
    rmSync(inbox, { recursive: true, force: true });
    rmSync(storeRoot, { recursive: true, force: true });
  });

  it("returns nothing when the receipts folder does not exist", async () => {
    expect(await importDuetReceipts(deps())).toEqual([]);
  });

  it("imports a receipt with the checked values as a finished OCR result and hands it to auto-intake", async () => {
    writeImage("a.jpg", JPEG);
    writeMeta(SHA);

    const [result] = await importDuetReceipts(deps());

    expect(result).toMatchObject({ filename: "receipts/a.jpg", sha256: SHA, status: "imported" });
    const row = receipts.find(result.receipt_id!);
    expect(row).toMatchObject({ ocr_status: "done", date: "2026-12-11", payee: "テスト商店", total: 1280 });
    expect(JSON.parse(row!.items!)).toEqual([{ name: "コーヒー豆", price: 980, qty: 1 }, { name: "紙袋", price: 300, qty: 1 }]);
    expect(JSON.parse(row!.metadata!)).toMatchObject({ source: "duet-inbox", source_sha256: SHA, tax: 116 });
    expect(row!.image_path).toMatch(/\.jpg$/);
    expect(afterImport).toEqual([result.receipt_id]);
  });

  it("does not import the same image twice", async () => {
    writeImage("a.jpg", JPEG);
    writeMeta(SHA);
    const [first] = await importDuetReceipts(deps());
    writeImage("copy.jpg", JPEG);

    const second = await importDuetReceipts(deps());

    expect(second.map((r) => r.status)).toEqual(["already_imported", "already_imported"]);
    expect(second.every((r) => r.receipt_id === first.receipt_id)).toBe(true);
    expect(afterImport).toHaveLength(1);
  });

  it("keeps invoices and other documents for review instead of auto-intake", async () => {
    writeImage("b.jpg", JPEG);
    writeMeta(SHA, {}, { doc_type: "invoice" });

    const [result] = await importDuetReceipts(deps());

    expect(result.status).toBe("imported");
    expect(afterImport).toEqual([]);
  });

  it("sends low-confidence reads to review (manual) instead of auto-intake", async () => {
    writeImage("c.jpg", JPEG);
    writeMeta(SHA, {}, { review: true });

    const [result] = await importDuetReceipts(deps());

    expect(result.status).toBe("imported");
    expect(receipts.find(result.receipt_id!)).toMatchObject({ ocr_status: "manual", total: 1280 });
    expect(afterImport).toEqual([]);
  });

  it("reports missing, broken and mismatched metadata without importing", async () => {
    writeImage("a.jpg", JPEG);
    expect((await importDuetReceipts(deps()))[0].status).toBe("missing_metadata");

    writeMeta(SHA, {}, { total: "1280" });
    expect((await importDuetReceipts(deps()))[0]).toMatchObject({ status: "invalid_metadata" });

    writeMeta(SHA, { sha256: "0".repeat(64) });
    expect((await importDuetReceipts(deps()))[0]).toMatchObject({ status: "invalid_metadata", reason: expect.stringContaining("sha256") });
    expect(receipts.findBySourceSha256(SHA)).toBeUndefined();
  });

  it("rejects files that are not images or are too large, by content and size", async () => {
    const notImage = Buffer.from("%PDF-1.4 not an image");
    writeImage("fake.jpg", notImage);
    writeMeta(createHash("sha256").update(notImage).digest("hex"));
    writeImage("big.png", Buffer.alloc(2048, 1));
    writeImage("note.txt", Buffer.from("ignored"));

    const results = await importDuetReceipts(deps());

    expect(results.map((r) => [r.filename, r.status]).sort()).toEqual([
      ["receipts/big.png", "too_large"],
      ["receipts/fake.jpg", "unsupported_type"],
    ]);
  });
});
