/**
 * Quaestor backend エントリポイント。 loopback (127.0.0.1:17400) のみで bind。
 *
 * 個人会計データを扱うため、 既定で外部公開しない。 LAN 共有や Tauri 同梱時にホストや port を上書き可。
 *
 * 設定は quaestor.config.json (単一 loader: app-config.ts、env は override のみ)。
 * シークレットは暗号化ストア (secret-store.ts) から起動時にプロセスメモリへ注入する。
 */

import { serve } from "@hono/node-server";
import Database from "better-sqlite3";
import pino from "pino";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { buildApp } from "./app.js";
import { OutboxFileNotifier } from "./services/outbox-file-notifier.js";
import { applyMigrations } from "./db/schema.js";
import { ReceiptsRepo } from "./db/receipts-repo.js";
import { ReceiptStorage } from "./services/receipt-storage.js";
import { AnthropicOcrClient } from "./services/ocr-client.js";
import { OcrWorker } from "./services/ocr-worker.js";
import { ReceiptIntake } from "./services/receipt-intake.js";
import { ReconciliationsRepo } from "./db/reconciliations-repo.js";
import { CostRulesRepo } from "./db/cost-rules-repo.js";
import { ImportsRepo } from "./db/imports-repo.js";
import { InboundDocumentsRepo } from "./db/inbound-documents-repo.js";
import { TransactionsRepo } from "./db/transactions-repo.js";
import { createKindDestinations } from "./services/receipt-kind-destinations.js";
import { OcrSidecarSupervisor } from "./services/ocr-sidecar-supervisor.js";
import { HttpOcrSidecarClient } from "./services/ocr-sidecar-client.js";
import { GaBenchNightlyJob } from "./services/ocr-ga-bench/nightly-job.js";
import { runGaBench } from "./services/ocr-ga-bench/bench-runner.js";
import { assertLocalTestAllowed, gaBenchSidecarUrlOf, loadAppConfig, sidecarUrlOf } from "./services/app-config.js";
import { SecretStore } from "./services/secret-store.js";
import { GmailOAuth } from "./services/gmail-oauth.js";
import { NotificationWorker } from "./services/notification-worker.js";
import { SubsidyCrawlWorker } from "./services/subsidy-crawl-worker.js";
import { SubsidiesRepo } from "./db/subsidies-repo.js";
import { JGrantsCrawler, MirasapoPlusCrawler, CompositeCrawler } from "./services/subsidy-crawler.js";
import { runtimeVersionFromEnvironment } from "./services/runtime-version.js";

// シークレット (ANTHROPIC_API_KEY 等) を暗号化ストアから注入 (メモリのみ、平文ファイル無し)
const secretStore = new SecretStore();
const injectedSecrets = secretStore.injectIntoEnv();

// 注入済みシークレットも通常の env override と同じ扱いで設定へ反映する。
const config = loadAppConfig();
assertLocalTestAllowed(config.invoiceShare.localTest);

const log = pino({
  level: config.server.logLevel,
  transport: process.env.NODE_ENV === "production" ? undefined : { target: "pino-pretty" },
});

// 公開マジックリンク経路の調査ログ (`[verbose-invoice-share]`) だけを、 端末を閉じても
// 後から grep できるようファイルにも書く。 他のアプリログまで永続化して、 既存ログに
// 含まれ得るローカルパスや業務識別子の保存範囲を意図せず広げない。
const INVOICE_SHARE_LOG_FILE = process.env.QUAESTOR_LOG_FILE ?? "logs/quaestor.log";
const INVOICE_SHARE_LOG_LEVEL = "info";
const invoiceShareLog = pino({
  level: INVOICE_SHARE_LOG_LEVEL,
  transport: {
    targets: [
      ...(process.env.NODE_ENV === "production"
        ? [{ target: "pino/file", options: { destination: 1 }, level: INVOICE_SHARE_LOG_LEVEL }]
        : [{ target: "pino-pretty", options: {}, level: INVOICE_SHARE_LOG_LEVEL }]),
      {
        target: "pino/file",
        options: { destination: INVOICE_SHARE_LOG_FILE, mkdir: true },
        level: INVOICE_SHARE_LOG_LEVEL,
      },
    ],
  },
});
if (injectedSecrets.length > 0) {
  log.info({ names: injectedSecrets }, "secrets injected from encrypted store");
}

const DB_PATH = resolve(config.storage.dbPath);
const RECEIPTS_ROOT = resolve(config.storage.receiptsRoot);
const appCleanups: Array<() => void | Promise<void>> = [];

mkdirSync(dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
/**
 * ローカルテストモード (invoiceShare.localTest / QUAESTOR_LOCAL_TEST):
 * リンク発行 origin を `http://localhost:<server.port>` に、 メール送信をファイル outbox に
 * 切り替える。 実メールも Cloudflare も通さずに、 同一マシンのブラウザでマジックリンク〜
 * パスキー署名を検証するための構成。 本番では必ず false。
 */
const localTest = config.invoiceShare.localTest;
if (localTest) {
  log.warn(
    { publicUrl: `http://localhost:${config.server.port}`, outbox: "app_data/outbox" },
    "invoiceShare.localTest is ON: links use http://localhost and mail is written to the outbox directory",
  );
}
const app = buildApp({
  db,
  receiptsRoot: RECEIPTS_ROOT,
  gaRoot: config.training.gaRoot,
  // sidecar は backend からだけ叩く (web へは公開しない)
  ocrSidecarUrl: sidecarUrlOf(config),
  mailIntake: config.mailIntake,
  gmailOAuth: new GmailOAuth(secretStore, config.web.gmailOAuthOrigin ?? `http://127.0.0.1:${config.server.port}`, {
    QUAESTOR_GMAIL_CLIENT_ID: process.env.QUAESTOR_GMAIL_CLIENT_ID,
    QUAESTOR_GMAIL_CLIENT_SECRET: process.env.QUAESTOR_GMAIL_CLIENT_SECRET,
    QUAESTOR_GMAIL_REFRESH_TOKEN: process.env.QUAESTOR_GMAIL_REFRESH_TOKEN,
  }),
  // 常駐プロセスだけが Pub/Sub の StreamingPull を張る (テストや埋め込み利用では張らない)。
  startMailWatch: true,
  startMailCrawler: true,
  duetInbox: config.mailIntake.duetInbox,
  startDuetInbox: true,
  ocrClaudeCodeModel: config.ocrClaudeCode.model,
  invoiceShare: localTest
    ? { ...config.invoiceShare, publicUrl: `http://localhost:${config.server.port}` }
    : config.invoiceShare,
  // 本番プロセスだけが暗号化ストア由来の送信専用キーで SES クライアントを持つ。 未設定なら 503 not_configured。
  // ローカルテストモードは SES へ出さず、 送信内容をファイル outbox へ書く。
  invoiceEmailNotifier: localTest ? new OutboxFileNotifier() : "auto",
  // 合意証跡の RFC 3161 タイムスタンプも本番プロセスだけが実 TSA を叩く (設定で無効化可)。
  evidenceTimestamp: "auto",
  logger: {
    warn: (fields, message) => log.warn(fields, message),
    info: (fields, message) => log.info(fields, message),
  },
  invoiceShareAccessLogger: {
    info: (fields, message) => invoiceShareLog.info(fields, message),
    warn: (fields, message) => invoiceShareLog.warn(fields, message),
  },
  registerCleanup: (cleanup) => { appCleanups.push(cleanup); },
});

// OCR worker: ANTHROPIC_API_KEY あり (env or 暗号化ストア) かつ ocrWorker.enabled で起動
let ocrWorker: OcrWorker | null = null;
if (process.env.ANTHROPIC_API_KEY && config.ocrWorker.enabled) {
  try {
    applyMigrations(db); // buildApp が既にやってるが念のため
    const client = new AnthropicOcrClient();
    const workerReceipts = new ReceiptsRepo(db);
    const workerStorage = new ReceiptStorage(RECEIPTS_ROOT);
    const workerCostRules = new CostRulesRepo(db);
    workerCostRules.seedIfEmpty();
    const workerDestinations = createKindDestinations({
      db,
      documents: new InboundDocumentsRepo(db),
      costRules: workerCostRules,
      imports: new ImportsRepo(db),
      txs: new TransactionsRepo(db),
      storage: workerStorage,
    });
    ocrWorker = new OcrWorker({
      receipts: workerReceipts,
      storage: workerStorage,
      client,
      // worker 経由の OCR も API 経由と同じく、 完備していれば投入 → 突合まで進める
      intake: new ReceiptIntake({
        db,
        receipts: workerReceipts,
        reconciliations: new ReconciliationsRepo(db),
        destinations: workerDestinations,
        logger: log,
      }),
      intervalMs: config.ocrWorker.intervalMs,
      logger: log,
    });
    ocrWorker.start();
  } catch (e: unknown) {
    log.warn({ err: e instanceof Error ? e.message : String(e) }, "ocr worker disabled (init failed)");
  }
}

// OCR sidecar (PaddleOCR) を同時起動。
//  - ocrSidecar.manage=false で無効
//  - ocrSidecar.externalUrl (外部 sidecar) 指定時は本機を起動しない
let ocrSidecar: OcrSidecarSupervisor | null = null;
if (config.ocrSidecar.manage && !config.ocrSidecar.externalUrl) {
  ocrSidecar = new OcrSidecarSupervisor({
    host: config.ocrSidecar.host,
    port: config.ocrSidecar.port,
    python: config.ocrSidecar.python,
    lang: config.ocrSidecar.lang,
    logger: log,
  });
  ocrSidecar.start();
}

// OCR-GA 夜間評価バッチ (ラベル別コーパスで 1 周 = 1 世代)。training.gaBench.enabled の時のみ
// (既定 off、手動は `npm run ga:bench`)。ocrWorker と同じくここで起動し shutdown で止める。
// sidecar 不達 / device 不一致は run 時に warn を出して翌日へ回す (プロセスは落とさない)。
let gaBenchJob: GaBenchNightlyJob | null = null;
if (config.training.gaBench.enabled) {
  const bench = config.training.gaBench;
  const benchSidecarUrl = gaBenchSidecarUrlOf(config);
  gaBenchJob = new GaBenchNightlyJob({
    hour: bench.hour,
    logger: log,
    run: () => runGaBench({
      db,
      storage: new ReceiptStorage(RECEIPTS_ROOT),
      gaRoot: config.training.gaRoot,
      sidecar: new HttpOcrSidecarClient({ baseUrl: benchSidecarUrl }),
      generations: bench.generationsPerNight,
      costPerSecond: bench.costPerSecond,
      expectedDevice: bench.device,
      logger: log,
    }),
  });
  gaBenchJob.start();
  log.info(
    { hour: bench.hour, generationsPerNight: bench.generationsPerNight, sidecarUrl: benchSidecarUrl, device: bench.device },
    "ga bench nightly job started",
  );
}

// 補助金定期クロールワーカー: subsidyCrawl.enabled の時のみ起動
let subsidyCrawlWorker: SubsidyCrawlWorker | null = null;
if (config.subsidyCrawl.enabled) {
  subsidyCrawlWorker = new SubsidyCrawlWorker({
    crawler: new CompositeCrawler([new JGrantsCrawler(), new MirasapoPlusCrawler()]),
    repo: new SubsidiesRepo(db),
    keywords: config.subsidyCrawl.keywords,
    perKeywordLimit: config.subsidyCrawl.perKeywordLimit,
    intervalMs: config.subsidyCrawl.intervalMs,
    logger: log,
  });
  subsidyCrawlWorker.start();
  log.info({ intervalMs: config.subsidyCrawl.intervalMs, keywords: config.subsidyCrawl.keywords }, "subsidy crawl worker started");
}

// 定期 Discord 通知ワーカー: notifications.enabled かつ webhook URL がある時のみ起動
let notificationWorker: NotificationWorker | null = null;

/** @implements SPEC-RUNTIME-VERSION-001 (spec/feature/runtime-version.md) */
const httpServer = serve({ fetch: app.fetch, hostname: config.server.host, port: config.server.port }, (info) => {
  log.info(
    {
      host: config.server.host,
      port: info.port,
      dbPath: DB_PATH,
      ocrWorker: ocrWorker !== null,
      version: runtimeVersionFromEnvironment(),
    },
    "Quaestor listening",
  );
  const hasWebhook = !!(process.env.QUAESTOR_DISCORD_WEBHOOK_URL ?? process.env.DISCORD_WEBHOOK_URL);
  if (config.notifications.enabled && hasWebhook) {
    notificationWorker = new NotificationWorker({
      baseUrl: `http://${config.server.host}:${info.port}`,
      intervalMs: config.notifications.intervalMs,
      invest: config.notifications.invest,
      portfolio: config.notifications.portfolio,
      subsidies: config.notifications.subsidies,
      logger: log,
    });
    notificationWorker.start();
    log.info({ intervalMs: config.notifications.intervalMs }, "notification worker started");
  } else if (config.notifications.enabled && !hasWebhook) {
    log.warn("notifications.enabled だが QUAESTOR_DISCORD_WEBHOOK_URL 未設定のため通知ワーカーは起動しません");
  }
});

let shuttingDown = false;
const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, "shutting down");
  // 新規 HTTP と定期ジョブを先に止め、進行中の receipt detect / baseline 永続化を
  // sidecar と DB を閉じる前に drain する。
  httpServer.close();
  ocrWorker?.stop();
  gaBenchJob?.stop();
  notificationWorker?.stop();
  subsidyCrawlWorker?.stop();
  await Promise.allSettled(appCleanups.splice(0).map(async (cleanup) => cleanup()));
  ocrSidecar?.stop();
  db.close();
  process.exit(0);
};
process.on("SIGINT", () => { void shutdown("SIGINT"); });
process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
