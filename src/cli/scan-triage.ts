/**
 * レシートスキャンの取り込み残しの振り分け CLI (scan-triage.ts のフロント)。
 *
 *   npm run scan:triage                        # 取り込み残しを全部 (直列、 中断再開可)
 *   npm run scan:triage -- --limit 20          # 20 件だけ
 *   npm run scan:triage -- --dry-run           # 対象を列挙するだけ (LLM を呼ばない、 書き込みなし)
 *   npm run scan:triage -- --db tmp/copy.db    # 別 DB (既定は quaestor.config.json storage.dbPath)
 *
 * 書類 (給与明細・源泉徴収票・検収書など) は書類スキャンへ移し、 クレカ / 銀行の明細は既存の明細取込へ流す。
 * レシートと判定したものは何もしない。 出力は件数と書類の種類ごとの枚数だけ (中身は出さない)。
 *
 * @implements SPEC-SCAN-DOC-004 (spec/feature/scan-documents.md)
 */

import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { applyMigrations } from "../db/schema.js";
import { ReceiptsRepo } from "../db/receipts-repo.js";
import { ScannedDocumentsRepo } from "../db/scanned-documents-repo.js";
import { DocumentFormatsRepo } from "../db/document-formats-repo.js";
import { InboundDocumentsRepo } from "../db/inbound-documents-repo.js";
import { CostRulesRepo } from "../db/cost-rules-repo.js";
import { ImportsRepo } from "../db/imports-repo.js";
import { TransactionsRepo } from "../db/transactions-repo.js";
import { ReconciliationsRepo } from "../db/reconciliations-repo.js";
import { ReceiptStorage } from "../services/receipt-storage.js";
import { createKindDestinations } from "../services/receipt-kind-destinations.js";
import { ReceiptIntake } from "../services/receipt-intake.js";
import { loadAppConfig } from "../services/app-config.js";
import { runClaudeCliJson } from "../services/claude-cli.js";
import { runScanTriage } from "../services/scan-triage.js";

interface CliArgs {
  limit?: number;
  dryRun: boolean;
  db?: string;
  help: boolean;
}

function positiveInt(v: string | undefined): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error("--limit には正の整数を指定する");
  return n;
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = { dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--limit") out.limit = positiveInt(argv[++i]);
    else if (a.startsWith("--limit=")) out.limit = positiveInt(a.slice("--limit=".length));
    else if (a === "--db") {
      const p = argv[++i];
      if (!p) throw new Error("--db にはパスを指定する");
      out.db = p;
    } else if (a.startsWith("--db=")) out.db = a.slice("--db=".length);
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

function usage(): void {
  console.log("usage: npm run scan:triage -- [--limit N] [--dry-run] [--db <path>]");
}

async function main(argv: string[]): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (e: unknown) {
    console.error(e instanceof Error ? e.message : String(e));
    usage();
    return 1;
  }
  if (args.help) { usage(); return 0; }

  const config = loadAppConfig();
  const dbPath = resolve(args.db ?? config.storage.dbPath);
  if (!existsSync(dbPath)) {
    console.error(`DB が見つからない: ${dbPath}`);
    return 1;
  }
  const db = new Database(dbPath);
  try {
    applyMigrations(db);
    const receipts = new ReceiptsRepo(db);
    const storage = new ReceiptStorage(resolve(config.storage.receiptsRoot));
    const imports = new ImportsRepo(db);
    const txs = new TransactionsRepo(db);
    const destinations = createKindDestinations({
      db,
      documents: new InboundDocumentsRepo(db),
      costRules: new CostRulesRepo(db),
      imports,
      txs,
      storage,
    });
    const intake = new ReceiptIntake({
      db,
      receipts,
      reconciliations: new ReconciliationsRepo(db),
      destinations,
    });
    const model = config.ocrClaudeCode.model;

    console.log(`model: ${model ?? "(claude cli default)"}${args.dryRun ? " [dry-run]" : ""}`);
    const result = await runScanTriage(
      {
        db,
        receipts,
        documents: new ScannedDocumentsRepo(db),
        formats: new DocumentFormatsRepo(db),
        intake,
        storage,
        runner: (prompt) => runClaudeCliJson(prompt, {
          model,
          allowedTools: ["Read"],
          timeoutMs: 180_000,
          // prompt には個人データである画像の絶対パスが入るため、 cost telemetry には残さない。
          costPrompt: "[scan triage prompt redacted]",
        }),
        logger: {
          info: (f) => console.log(`  ${JSON.stringify(f)}`),
          warn: (f) => console.warn(`  ${JSON.stringify(f)}`),
        },
      },
      { limit: args.limit, dryRun: args.dryRun },
    );

    if (args.dryRun) {
      for (const it of result.items) console.log(`  plan ${it.id} (${it.detail ?? ""})`);
    }
    console.log(
      `done: scanned ${result.scanned} / moved_document ${result.moved_document}`
      + ` / statement_committed ${result.statement_committed} / statement_pending ${result.statement_pending}`
      + ` / kept_receipt ${result.kept_receipt} / failed ${result.failed}`,
    );
    for (const [type, n] of Object.entries(result.documentTypes)) console.log(`  document ${type}: ${n}`);
    return result.failed > 0 ? 2 : 0;
  } finally {
    db.close();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
