/**
 * Duet (claude.ai のクラウド側) が Gmail から取り出して PC の受け取りフォルダに置いた請求書 PDF を、
 * Gmail 取得と同じ請求書処理で取り込む。Quaestor 自身の Gmail 認証に依らない補完経路。
 *
 * - 受け取りフォルダは本社 PC の受け取り役セッション (Castra の duet-pdf-inbox スキル) が書く。
 *   PDF はフォルダ直下、メール側の情報は `.duet-inbox/meta/<sha256>.json` に置かれる。
 * - フォルダ直下の `.pdf` だけを読む (下位フォルダ・リンクは読まない)。書き換え・削除はしない。
 * - 既に取り込んだ PDF (inbound_documents の sha256) と、処理済みの Gmail message_id は二度処理しない。
 * - メール側の情報が無い・食い違う PDF は取り込まず、理由を状態に出す (推測で埋めない)。
 *
 * @implements SPEC-MAIL-INTAKE-007 (spec/feature/mail-intake.md)
 */

import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { MailMessage } from "@ludiars/mail-inbox";
import { z } from "zod";

import type { InboundDocumentsRepo } from "../db/inbound-documents-repo.js";

export const DUET_META_DIR = join(".duet-inbox", "meta");

const MetaSchema = z.object({
  version: z.literal(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  gmail_message_id: z.string().regex(/^[0-9A-Za-z]{8,64}$/),
  gmail_thread_id: z.string().regex(/^[0-9A-Za-z]{8,64}$/).optional(),
  from_address: z.string().regex(/^[^\s@<>]+@[^\s@<>]+$/).max(320),
  from_name: z.string().max(200).optional(),
  subject: z.string().max(998),
  received_at: z.string().refine((value) => !Number.isNaN(Date.parse(value)), "received_at must be ISO 8601"),
}).passthrough();

export type DuetMeta = z.infer<typeof MetaSchema>;

export type DuetFileStatus =
  | "imported"
  | "already_imported"
  | "already_processed"
  | "missing_metadata"
  | "invalid_metadata"
  | "too_large"
  | "unsupported_type"
  | "error";

export interface DuetFileResult {
  filename: string;
  sha256?: string;
  status: DuetFileStatus;
  outcome?: string;
  reason?: string;
  /** レシートとして取り込んだときの receipts.id (SPEC-RECEIPT-AUTO-INTAKE-003) */
  receipt_id?: string;
}

export interface DuetInboxImportDeps {
  dir: string;
  maxBytes: number;
  documents: Pick<InboundDocumentsRepo, "findByHash">;
  importInvoice: (message: MailMessage) => Promise<{ status: "imported" | "already_processed" | "error"; outcome: string }>;
}

/** メール側の情報を読む。無ければ null、壊れていれば例外 (理由つき)。 */
async function readMeta(dir: string, sha256: string): Promise<DuetMeta | null> {
  let raw: string;
  try {
    raw = await readFile(join(dir, DUET_META_DIR, `${sha256}.json`), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const parsed = MetaSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error(`invalid metadata: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
  if (parsed.data.sha256 !== sha256) throw new Error("invalid metadata: sha256 does not match the file");
  return parsed.data;
}

export function toMailMessage(meta: DuetMeta, filename: string, data: Buffer): MailMessage {
  return {
    id: meta.gmail_message_id,
    threadId: meta.gmail_thread_id ?? meta.gmail_message_id,
    from: { address: meta.from_address.toLowerCase(), ...(meta.from_name ? { name: meta.from_name } : {}) },
    to: [],
    subject: meta.subject,
    date: new Date(meta.received_at),
    text: "",
    snippet: "",
    labelIds: [],
    attachments: [{ filename, mimeType: "application/pdf", size: data.length, data, attachmentId: "duet-inbox" }],
    headers: {},
  };
}

/** 受け取りフォルダを 1 回見て、未取り込みの PDF を取り込む。 */
export async function importDuetInbox(deps: DuetInboxImportDeps): Promise<DuetFileResult[]> {
  const results: DuetFileResult[] = [];
  const entries = await readdir(deps.dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".pdf")) continue;
    const filename = entry.name;
    const path = join(deps.dir, filename);
    try {
      if ((await stat(path)).size > deps.maxBytes) {
        results.push({ filename, status: "too_large" });
        continue;
      }
      const data = await readFile(path);
      const sha256 = createHash("sha256").update(data).digest("hex");
      if (deps.documents.findByHash(sha256)) {
        results.push({ filename, sha256, status: "already_imported" });
        continue;
      }
      let meta: DuetMeta | null;
      try {
        meta = await readMeta(deps.dir, sha256);
      } catch (error) {
        results.push({ filename, sha256, status: "invalid_metadata", reason: (error as Error).message });
        continue;
      }
      if (!meta) {
        results.push({ filename, sha256, status: "missing_metadata" });
        continue;
      }
      const imported = await deps.importInvoice(toMailMessage(meta, filename, data));
      results.push({ filename, sha256, status: imported.status, outcome: imported.outcome });
    } catch (error) {
      results.push({ filename, status: "error", reason: (error as Error).message });
    }
  }
  return results;
}

export interface DuetInboxStatus {
  enabled: true;
  dir: string;
  running: boolean;
  last_run_at: string | null;
  last_error: string | null;
  last_results: DuetFileResult[];
}

/** 一定間隔で importDuetInbox を回す (同時に 1 回だけ)。 */
export class DuetInboxRunner {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private lastRunAt: string | null = null;
  private lastError: string | null = null;
  private lastResults: DuetFileResult[] = [];

  constructor(
    private readonly deps: DuetInboxImportDeps,
    private readonly intervalMs: number,
    private readonly logger?: { info?(fields: Record<string, unknown>, message?: string): void; warn(fields: Record<string, unknown>, message?: string): void },
    /** レシート画像 (receipts/) の取り込み。請求書 PDF の後に同じ回で回す (SPEC-RECEIPT-AUTO-INTAKE-003) */
    private readonly importReceipts?: () => Promise<DuetFileResult[]>,
  ) {}

  start(): void {
    this.timer = setInterval(() => { void this.runOnce(); }, this.intervalMs);
    this.timer.unref();
    void this.runOnce();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 実行中なら待たずに直近の結果を返す。 */
  async runOnce(): Promise<DuetInboxStatus> {
    if (this.running) return this.status();
    this.running = true;
    try {
      this.lastResults = [
        ...await importDuetInbox(this.deps),
        ...(this.importReceipts ? await this.importReceipts() : []),
      ];
      this.lastError = null;
      const imported = this.lastResults.filter((result) => result.status === "imported").length;
      const problems = this.lastResults.filter((result) => !["imported", "already_imported", "already_processed"].includes(result.status));
      // ファイル名とハッシュと状態だけを出す (件名・差出人・本文は出さない、SPEC-MAIL-INTAKE-002)。
      if (imported > 0) this.logger?.info?.({ imported }, "duet inbox imported");
      if (problems.length > 0) {
        this.logger?.warn({ problems: problems.map(({ filename, status, reason }) => ({ filename, status, reason })) }, "duet inbox has files that were not imported");
      }
    } catch (error) {
      this.lastError = (error as Error).message;
      this.logger?.warn({ err: this.lastError }, "duet inbox scan failed");
    } finally {
      this.lastRunAt = new Date().toISOString();
      this.running = false;
    }
    return this.status();
  }

  status(): DuetInboxStatus {
    return {
      enabled: true,
      dir: this.deps.dir,
      running: this.running,
      last_run_at: this.lastRunAt,
      last_error: this.lastError,
      last_results: this.lastResults.filter((result) => result.status !== "already_imported"),
    };
  }
}
