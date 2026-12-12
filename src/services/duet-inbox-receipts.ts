/**
 * claude.ai の「書類取り込み」ページで読み取り・確認したレシート画像を、受け取りフォルダから取り込む。
 * Quaestor 独自の OCR は通さず、ページで本人が確かめた値をそのまま OCR 結果として入れ、
 * 既存の自動投入 (ReceiptIntake) に渡す。
 *
 * - 画像は `<受け取りフォルダ>/receipts/` 直下の .jpg / .jpeg / .png だけを読む (下位フォルダ・リンクは読まない)。
 * - 値は `.duet-inbox/meta/<sha256>.json` (kind: "receipt") に置かれる。書くのは本社 PC の
 *   受け取り役セッション (Castra の document-intake スキル)。
 * - 同じ画像 (sha256) は二度取り込まない。値が無い・壊れている画像は取り込まず、理由を状態に出す。
 * - 受け取りフォルダのファイルは書き換えも削除もしない。
 *
 * @implements SPEC-RECEIPT-AUTO-INTAKE-003 (spec/feature/receipt-auto-intake.md)
 */

import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import type { ReceiptsRepo } from "../db/receipts-repo.js";
import type { ReceiptStorage } from "./receipt-storage.js";
import { DUET_META_DIR, type DuetFileResult } from "./duet-inbox-import.js";

export const DUET_RECEIPTS_DIR = "receipts";
const MAX_ITEMS = 60;
/** 画像の上限。手動のレシート登録口 (POST /v1/receipts) と同じ 25MB。 */
export const DUET_RECEIPT_MAX_BYTES = 25 * 1024 * 1024;

const ItemSchema = z.object({
  name: z.string().min(1).max(200),
  qty: z.number().finite().positive().max(10_000),
  amount: z.number().int().safe(),
});

const ValuesSchema = z.object({
  doc_type: z.enum(["receipt", "invoice", "other"]),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => !Number.isNaN(Date.parse(value)), "date must be a real day"),
  payee: z.string().max(200).nullable(),
  total: z.number().int().safe(),
  tax: z.number().int().safe().nullable(),
  payment_method: z.string().max(60).nullable(),
  items: z.array(ItemSchema).max(MAX_ITEMS),
  note: z.string().max(500).nullable(),
  /** ページが確認なしで送った、確度の低い読み取り。要確認 (ocr_status "manual") に回し、自動投入しない。 */
  review: z.boolean().optional(),
});

const ReceiptMetaSchema = z.object({
  version: z.literal(1),
  kind: z.literal("receipt"),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  source: z.literal("artifact"),
  captured_at: z.string().refine((value) => !Number.isNaN(Date.parse(value)), "captured_at must be ISO 8601"),
  values: ValuesSchema,
}).passthrough();

export type DuetReceiptMeta = z.infer<typeof ReceiptMetaSchema>;

const IMAGE_TYPES: ReadonlyArray<{ ext: string; magic: number[] }> = [
  { ext: "jpg", magic: [0xff, 0xd8, 0xff] },
  { ext: "png", magic: [0x89, 0x50, 0x4e, 0x47] },
];

export interface DuetReceiptImportDeps {
  dir: string;
  maxBytes: number;
  receipts: Pick<ReceiptsRepo, "insert" | "setImagePath" | "setOcrResult" | "findBySourceSha256">;
  storage: Pick<ReceiptStorage, "save">;
  /** 値を入れた直後に呼ぶ (自動投入・突合)。レシート以外は呼ばない。 */
  afterImport: (receiptId: string) => void;
}

/** 中身の先頭バイトで画像の種類を決める (拡張子は信じない)。 */
function imageExt(data: Buffer): string | null {
  const found = IMAGE_TYPES.find(({ magic }) => magic.every((byte, i) => data[i] === byte));
  return found ? found.ext : null;
}

async function readReceiptMeta(dir: string, sha256: string): Promise<DuetReceiptMeta | null> {
  let raw: string;
  try {
    raw = await readFile(join(dir, DUET_META_DIR, `${sha256}.json`), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const parsed = ReceiptMetaSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error(`invalid metadata: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
  if (parsed.data.sha256 !== sha256) throw new Error("invalid metadata: sha256 does not match the file");
  return parsed.data;
}

/** 1 枚を取り込む。戻り値は新しいレシートの id。 */
function importOne(deps: DuetReceiptImportDeps, meta: DuetReceiptMeta, data: Buffer, ext: string): string {
  const capturedAt = Math.floor(Date.parse(meta.captured_at) / 1000);
  const { values } = meta;
  const id = deps.receipts.insert({
    captured_at: capturedAt,
    metadata: {
      source: "duet-inbox",
      kind: "artifact",
      source_sha256: meta.sha256,
      image_hash: createHash("sha1").update(data).digest("hex"),
      doc_type: values.doc_type,
      tax: values.tax,
      payment_method: values.payment_method,
      note: values.note,
    },
  });
  const saved = deps.storage.save(id, data, capturedAt, ext);
  deps.receipts.setImagePath(id, saved.relativePath);
  deps.receipts.setOcrResult(id, {
    ocr_status: values.review ? "manual" : "done",
    date: values.date,
    payee: values.payee,
    total: values.total,
    items: values.items.map((item) => ({ name: item.name, price: item.amount, qty: item.qty })),
    ocr_raw: JSON.stringify({ source: "artifact", values }),
  });
  return id;
}

/** receipts/ を 1 回見て、未取り込みの画像を取り込む。フォルダが無ければ何もしない。 */
export async function importDuetReceipts(deps: DuetReceiptImportDeps): Promise<DuetFileResult[]> {
  const receiptsDir = join(deps.dir, DUET_RECEIPTS_DIR);
  let entries;
  try {
    entries = await readdir(receiptsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const results: DuetFileResult[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(jpe?g|png)$/i.test(entry.name)) continue;
    const filename = `${DUET_RECEIPTS_DIR}/${entry.name}`;
    const path = join(receiptsDir, entry.name);
    try {
      if ((await stat(path)).size > deps.maxBytes) {
        results.push({ filename, status: "too_large" });
        continue;
      }
      const data = await readFile(path);
      const sha256 = createHash("sha256").update(data).digest("hex");
      const existing = deps.receipts.findBySourceSha256(sha256);
      if (existing) {
        results.push({ filename, sha256, status: "already_imported", receipt_id: existing.id });
        continue;
      }
      const ext = imageExt(data);
      if (!ext) {
        results.push({ filename, sha256, status: "unsupported_type" });
        continue;
      }
      let meta: DuetReceiptMeta | null;
      try {
        meta = await readReceiptMeta(deps.dir, sha256);
      } catch (error) {
        results.push({ filename, sha256, status: "invalid_metadata", reason: (error as Error).message });
        continue;
      }
      if (!meta) {
        results.push({ filename, sha256, status: "missing_metadata" });
        continue;
      }
      const receiptId = importOne(deps, meta, data, ext);
      // 請求書・その他と、確度が低く要確認のものは自動投入せず、画面での確認に残す。
      if (meta.values.doc_type === "receipt" && !meta.values.review) deps.afterImport(receiptId);
      results.push({ filename, sha256, status: "imported", receipt_id: receiptId });
    } catch (error) {
      results.push({ filename, status: "error", reason: (error as Error).message });
    }
  }
  return results;
}
