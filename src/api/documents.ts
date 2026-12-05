/**
 * 書類スキャン API (/v1/documents)。 レシートスキャン (/v1/receipts) とは別の受け口。
 *
 *   POST   /v1/documents               撮影画像を保存して読み取りを起動 (claude CLI)
 *   GET    /v1/documents               一覧 (format_key で絞り込み可)
 *   GET    /v1/documents/formats       書類フォーマット (同じ形が 2 枚以上そろったもの)
 *   GET    /v1/documents/:id           1 件
 *   GET    /v1/documents/:id/image     画像
 *   PATCH  /v1/documents/:id/ocr       読み取り結果の書き戻し (claude CLI から)
 *   POST   /v1/documents/:id/ocr/run   読み取りのやり直し
 *
 * @implements SPEC-SCAN-DOC-001 (spec/feature/scan-documents.md)
 * @implements SPEC-SCAN-DOC-002 (spec/feature/scan-documents.md)
 */

import { Hono } from "hono";
import { z } from "zod";
import { Buffer } from "node:buffer";
import type { ScannedDocumentsRepo } from "../db/scanned-documents-repo.js";
import type { DocumentFormatsRepo } from "../db/document-formats-repo.js";
import type { ReceiptStorage } from "../services/receipt-storage.js";
import { ClaudeCodeOcr, detectClaudeCli, projectRoot } from "../services/claude-code-ocr.js";
import { buildDocumentOcrPrompt } from "../services/document-ocr-prompt.js";
import { formatHints, parseFormatFields } from "../services/document-formats.js";
import {
  handOffDocumentAsStatement,
  saveDocumentExtraction,
  type DocumentIntakeDeps,
} from "../services/document-intake.js";
import {
  DOCUMENT_OCR_STATUSES,
  DOCUMENT_ROUTES,
  normalizeDocumentExtraction,
  parseDocumentFields,
} from "../shared/scanned-documents.js";
import type { ScannedDocumentRow } from "../db/scanned-documents-repo.js";

const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

const CreateSchema = z.object({
  image_b64: z.string().min(1),
  captured_at: z.number().int().optional(),
  ext: z.enum(["jpg", "jpeg", "png"]).optional(),
  metadata: z.record(z.unknown()).optional(),
});

const ListQuerySchema = z.object({
  format_key: z.string().max(200).optional(),
  ocr_status: z.enum(DOCUMENT_OCR_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const OcrResultSchema = z.object({
  ocr_status: z.enum(DOCUMENT_OCR_STATUSES),
  route: z.enum(DOCUMENT_ROUTES).optional(),
  document: z.unknown().optional(),
  statement: z.object({ rows: z.array(z.unknown()).max(500) }).nullable().optional(),
  ocr_raw: z.string().max(100_000).nullable().optional(),
});

export interface DocumentsApiDeps extends DocumentIntakeDeps {
  storage: ReceiptStorage;
  formats: DocumentFormatsRepo;
  documents: ScannedDocumentsRepo;
  /** claude CLI OCR の `--model` (レシート OCR と同じ設定) */
  claudeCodeModel?: string | null;
}

export function documentsRouter(deps: DocumentsApiDeps): Hono {
  const app = new Hono();

  const newOcr = (): ClaudeCodeOcr => new ClaudeCodeOcr({
    backendBaseUrl: `http://127.0.0.1:${process.env.QUAESTOR_PORT ?? 17400}`,
    workingDir: projectRoot(),
    model: deps.claudeCodeModel,
    promptFor: (id, base) => buildDocumentOcrPrompt({
      documentId: id,
      backendBaseUrl: base,
      formatHintText: formatHints(deps.formats.list()),
    }),
  });

  /** 読み取りを起動する。 終了時に processing のままなら失敗にする (結果が書き戻されなかった)。 */
  const trigger = async (id: string): Promise<boolean> => {
    if (!detectClaudeCli()) return false;
    const started = await newOcr().triggerAsync(id, (ev) => {
      const cur = deps.documents.find(id);
      if (cur && cur.ocr_status === "processing") {
        deps.documents.setStatus(id, "failed", JSON.stringify({
          claude_exit: { code: ev.code, signal: ev.signal, durationMs: ev.durationMs },
        }));
      }
    });
    if (started.ok) deps.documents.setStatus(id, "processing");
    return started.ok;
  };

  app.post("/", async (c) => {
    const parsed = CreateSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
    const buf = Buffer.from(parsed.data.image_b64, "base64");
    if (buf.length === 0) return c.json({ error: "empty image" }, 400);
    if (buf.length > MAX_IMAGE_BYTES) return c.json({ error: "image too large (>25MB)" }, 413);

    const capturedAt = parsed.data.captured_at ?? Math.floor(Date.now() / 1000);
    const id = deps.documents.insert({
      captured_at: capturedAt,
      metadata: { ...(parsed.data.metadata ?? {}), source: "document-scan" },
    });
    const ext = parsed.data.ext === "png" ? "png" : "jpg";
    // 画像はレシートと同じ画像ルートに置く (明細として既存の取込へ流すとき、 同じ画像を receipts が参照する)
    const saved = deps.storage.save(`doc-${id}`, buf, capturedAt, ext);
    deps.documents.setImagePath(id, saved.relativePath);
    const autoTriggered = await trigger(id);
    return c.json({ document: present(deps.documents.find(id)!), stored_size: saved.size, auto_triggered: autoTriggered }, 201);
  });

  app.get("/", (c) => {
    const parsed = ListQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
    return c.json({
      items: deps.documents.list(parsed.data).map(present),
      total: deps.documents.count(parsed.data),
      limit: parsed.data.limit ?? 200,
      offset: parsed.data.offset ?? 0,
    });
  });

  app.get("/formats", (c) => c.json({
    items: deps.formats.list().map((f) => ({ ...f, fields: parseFormatFields(f.fields) })),
  }));

  app.get("/:id", (c) => {
    const d = deps.documents.find(c.req.param("id"));
    return d ? c.json({ document: present(d) }) : c.json({ error: "not_found" }, 404);
  });

  app.get("/:id/image", (c) => {
    const d = deps.documents.find(c.req.param("id"));
    if (!d?.image_path) return c.json({ error: "not_found" }, 404);
    const buf = deps.storage.load(d.image_path);
    if (!buf) return c.json({ error: "image_missing" }, 404);
    const mime = d.image_path.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
    return new Response(buf, { headers: { "content-type": mime } });
  });

  app.patch("/:id/ocr", async (c) => {
    const id = c.req.param("id");
    if (!deps.documents.find(id)) return c.json({ error: "not_found" }, 404);
    const parsed = OcrResultSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
    const { ocr_status: status, route, document, statement, ocr_raw: raw } = parsed.data;

    if (status === "pending" || status === "processing" || status === "failed") {
      deps.documents.setStatus(id, status, raw ?? null);
      return c.json({ document: present(deps.documents.find(id)!) });
    }
    if (route === "statement") {
      if (!statement || statement.rows.length === 0) return c.json({ error: "statement rows are required" }, 400);
      const handoff = handOffDocumentAsStatement(deps, id, statement);
      return c.json({ routed: "statement", statement: handoff });
    }
    const extraction = normalizeDocumentExtraction(document);
    if (!extraction) return c.json({ error: "document is required" }, 400);
    const saved = saveDocumentExtraction(deps, id, status, extraction, raw ?? null);
    return c.json({ document: present(deps.documents.find(id)!), format: saved.format });
  });

  app.post("/:id/ocr/run", async (c) => {
    const id = c.req.param("id");
    if (!deps.documents.find(id)) return c.json({ error: "not_found" }, 404);
    const started = await trigger(id);
    return started ? c.json({ triggered: true }) : c.json({ error: "claude_cli_unavailable" }, 503);
  });

  return app;
}

/** API 応答の形。 fields は JSON 文字列でなく配列で返す。 */
function present(d: ScannedDocumentRow) {
  return { ...d, fields: parseDocumentFields(d.fields), metadata: undefined, ocr_raw: undefined };
}
