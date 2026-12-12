/**
 * アプリ設定の単一 loader (AIFormat RULE.md §7.1)。
 *
 * 環境統合系の設定値 (host/port/パス/機能フラグ/間隔) は、リポ管理の
 * `quaestor.config.json` を正本として読む。環境変数は **override のみ**
 * (既定値はファイル)。「手元だけ env を立てれば動く」状態を作らない。
 *
 * シークレットはここに置かない — secret-store.ts (暗号化ストア) が担当。
 */

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

export interface AppConfig {
  mailIntake: {
    enabled: boolean;
    query: string;
    documentsRoot: string;
    maxAttachmentBytes: number;
    rules: Array<{
      kind: "invoice" | "cloud_notice" | "ci_failure" | "dependabot";
      fromDomains?: string[];
      subjectAny?: string[];
      attachmentMime?: string[];
    }>;
    /**
     * Gmail Pub/Sub リアルタイム受信 (spec/feature/mail-realtime.md)。
     * 鍵は暗号化ストアの QUAESTOR_PUBSUB_SA_JSON (Gmail 読み取りの OAuth とは別資格情報)。
     */
    realtime: {
      enabled: boolean;
      topicName: string | null;
      subscriptionName: string | null;
      labelIds: string[];
      /** ci_failure で委託を起動してよいリポジトリ (owner/name、 末尾 /* で owner 配下) */
      repoAllowlist: string[];
    };
    /**
     * Duet が置いた請求書 PDF の受け取りフォルダ (spec/feature/mail-intake.md SPEC-MAIL-INTAKE-007)。
     * dir が null なら取り込まない。env QUAESTOR_DUET_INBOX_DIR が優先。
     */
    duetInbox: {
      dir: string | null;
      intervalSec: number;
    };
  };
  server: {
    host: string;
    port: number;
    logLevel: string;
  };
  web: {
    /** Cloudflare Access で保護された Gmail OAuth の正規 HTTPS origin。null はローカル用。 */
    gmailOAuthOrigin: string | null;
    /** Vite dev server の allowedHosts (外部ホスト)。localhost / 127.0.0.1 は常に許可。 */
    allowedHosts: string[];
  };
  storage: {
    dbPath: string;
    receiptsRoot: string;
  };
  ocrWorker: {
    enabled: boolean;
    intervalMs: number;
  };
  /** レシート OCR を claude CLI (`claude -p`) で走らせるときの起動条件 */
  ocrClaudeCode: {
    /**
     * `--model` に渡すモデル。 CLI 既定に任せると、 対話セッション側で使い切った
     * モデルの上限に OCR が巻き込まれて即 exit する (2026-08-20 の failed 2 件)。
     * null で明示指定せず CLI 既定へ委ねる。
     */
    model: string | null;
  };
  ocrSidecar: {
    /** Quaestor が sidecar を子プロセスとして同時起動するか */
    manage: boolean;
    host: string;
    port: number;
    /** PaddleOCR 言語 (sidecar へ渡す) */
    lang: string;
    /** python 実行体の明示指定 (null = .venv 優先 → PATH) */
    python: string | null;
    /**
     * .venv を「作る」ときに使う python (setup.ps1/sh が読む)。
     * paddlepaddle は 3.9〜3.12 のみ wheel 提供のため、PATH 任せにせず固定できる。
     * null = setup スクリプトが 3.12→3.9 を自動探索。
     */
    venvPython: string | null;
    /** 外部 sidecar URL (指定時は manage を無視して起動しない) */
    externalUrl: string | null;
  };
  training: {
    gaRoot: string;
    /** OCR-GA のラベル別夜間評価バッチ (spec/feature/ocr-ga-evaluation.md) */
    gaBench: {
      /** 夜間ジョブを起動するか (既定 false。手動は `npm run ga:bench`) */
      enabled: boolean;
      /** 実行時刻 (0-23、ローカル時刻) */
      hour: number;
      /** 1 晩に進める世代数 */
      generationsPerNight: number;
      /** バッチ専用 sidecar (GPU 版など)。null = 運用 sidecar (ocrSidecar) を使う */
      sidecarUrl: string | null;
      /** バッチ sidecar に期待する device。gpu 指定で sidecar が cpu ならバッチを走らせない */
      device: "cpu" | "gpu";
      /** fitness の評価秒数ペナルティ係数 (1 秒あたり)。0 で無効 */
      costPerSecond: number;
    };
  };
  /** 請求書の公開マジックリンク (spec/feature/invoice-public-magic-link.md) */
  invoiceShare: {
    /** 公開 HTTPS origin (path/query/fragment/credential 不可)。 null = リンク発行不可 */
    publicUrl: string | null;
    /** 共有を許可する PDF ルート。 相対はプロセス CWD 基準 */
    roots: string[];
    /** 請求書メールの送信元 (Amazon SES)。 region/fromAddress が null ならメール送信不可 (503) */
    email: {
      region: string | null;
      fromAddress: string | null;
      configurationSet: string | null;
      /** 請求書メール本文に記す送付者名。 null のままでは請求書メールを送らない。 */
      senderName: string | null;
    };
    /** 合意証跡への外部タイムスタンプ (RFC 3161)。 enabled=false で打刻しない (status は skipped) */
    timestampAuthority: {
      url: string;
      enabled: boolean;
    };
    /**
     * ローカルテストモード。 true でリンク発行 origin を `http://localhost:<server.port>` に、
     * メール送信をファイル outbox (`app_data/outbox/`) に切り替える。 本番では必ず false。
     */
    localTest: boolean;
  };
  /** 補助金の定期クロール (#278)。 */
  subsidyCrawl: {
    enabled: boolean;       // master switch (既定 false)
    intervalMs: number;     // 既定 24h
    keywords: string[];     // クロール対象キーワード
    perKeywordLimit: number; // 1 キーワードあたりの取込上限 (既定 10)
  };
  /** 定期 Discord 通知 (アドバイザーのアドバイス push)。 webhook URL はシークレット側 */
  notifications: {
    enabled: boolean;        // 定期 worker の master switch (既定 false)
    intervalMs: number;      // 既定 6 時間
    invest: boolean;         // 投資/優待アドバイス
    portfolio: boolean;      // 配当アドバイス
    subsidies: { enabled: boolean; planId: string | null }; // 補助金は crawl+LLM が走るので既定 off
  };
}

const DEFAULTS: AppConfig = {
  mailIntake: {
    enabled: true,
    query: "after:1767193200",
    documentsRoot: "app_data/inbound",
    maxAttachmentBytes: 15_728_640,
    rules: [
      {
        kind: "cloud_notice",
        fromDomains: ["amazonaws.com", "amazon.com"],
        subjectAny: ["Invoice", "Billing", "SES", "Support", "Production Access", "Your AWS account"],
      },
      {
        kind: "cloud_notice",
        fromDomains: ["google.com", "cloud.google.com"],
        subjectAny: ["Invoice", "Billing", "budget", "Cloud"],
      },
      {
        kind: "invoice",
        attachmentMime: ["application/pdf"],
        subjectAny: ["請求書", "請求", "インボイス", "Invoice", "領収書", "Receipt"],
      },
      {
        kind: "invoice",
        attachmentMime: ["application/pdf"],
        fromDomains: ["freee.co.jp", "moneyforward.com", "misoca.jp", "invoice.ne.jp"],
      },
    ],
    duetInbox: {
      dir: null,
      intervalSec: 300,
    },
    realtime: {
      enabled: false,
      topicName: null,
      subscriptionName: null,
      labelIds: ["INBOX"],
      repoAllowlist: ["LUDIARS/*"],
    },
  },
  server:  { host: "127.0.0.1", port: 17400, logLevel: "info" },
  web: { allowedHosts: [], gmailOAuthOrigin: null },
  storage: { dbPath: "app_data/quaestor.db", receiptsRoot: "app_data/receipts" },
  ocrWorker: { enabled: true, intervalMs: 30_000 },
  ocrClaudeCode: { model: "sonnet" },
  ocrSidecar: {
    manage: true, host: "127.0.0.1", port: 17350,
    lang: "japan", python: null, venvPython: null, externalUrl: null,
  },
  training: {
    gaRoot: "app_data/training/ga",
    gaBench: { enabled: false, hour: 3, generationsPerNight: 1, sidecarUrl: null, device: "cpu", costPerSecond: 0.0005 },
  },
  invoiceShare: {
    publicUrl: null,
    roots: ["data", "app_data/invoices"],
    email: { region: null, fromAddress: null, configurationSet: null, senderName: null },
    timestampAuthority: { url: "https://freetsa.org/tsr", enabled: true },
    localTest: false,
  },
  subsidyCrawl: {
    enabled: false,
    intervalMs: 86_400_000,   // 24h
    keywords: ["創業", "補助金", "助成金", "小規模事業者"],
    perKeywordLimit: 10,
  },
  notifications: {
    enabled: false,
    intervalMs: 21_600_000, // 6h
    invest: true,
    portfolio: true,
    subsidies: { enabled: false, planId: null },
  },
};

/**
 * quaestor.config.json → env override → 既定値 の順で解決する。
 * ファイルが無い/壊れている場合は既定値で動く (起動は止めない)。
 * @implements SPEC-MAIL-INTAKE-003 (spec/feature/mail-intake.md)
 */
export function loadAppConfig(file = "quaestor.config.json"): AppConfig {
  const fromFile = readConfigFile(resolve(file));
  const c: AppConfig = {
    mailIntake: {
      enabled: flag(undefined, fromFile?.mailIntake?.enabled, DEFAULTS.mailIntake.enabled),
      query: str(undefined, fromFile?.mailIntake?.query, DEFAULTS.mailIntake.query),
      documentsRoot: str(
        undefined,
        fromFile?.mailIntake?.documentsRoot,
        DEFAULTS.mailIntake.documentsRoot,
      ),
      maxAttachmentBytes: num(
        undefined,
        fromFile?.mailIntake?.maxAttachmentBytes,
        DEFAULTS.mailIntake.maxAttachmentBytes,
      ),
      rules: fromFile?.mailIntake?.rules ?? DEFAULTS.mailIntake.rules,
      realtime: {
        enabled: flag(
          env("QUAESTOR_MAIL_REALTIME"),
          fromFile?.mailIntake?.realtime?.enabled,
          DEFAULTS.mailIntake.realtime.enabled,
        ),
        topicName: strOrNull(undefined, fromFile?.mailIntake?.realtime?.topicName),
        subscriptionName: strOrNull(undefined, fromFile?.mailIntake?.realtime?.subscriptionName),
        labelIds: arr(fromFile?.mailIntake?.realtime?.labelIds, DEFAULTS.mailIntake.realtime.labelIds),
        repoAllowlist: arr(
          fromFile?.mailIntake?.realtime?.repoAllowlist,
          DEFAULTS.mailIntake.realtime.repoAllowlist,
        ),
      },
      duetInbox: {
        dir: strOrNull(env("QUAESTOR_DUET_INBOX_DIR"), fromFile?.mailIntake?.duetInbox?.dir),
        intervalSec: num(undefined, fromFile?.mailIntake?.duetInbox?.intervalSec, DEFAULTS.mailIntake.duetInbox.intervalSec),
      },
    },
    server: {
      host:     str(env("QUAESTOR_HOST"),      fromFile?.server?.host,     DEFAULTS.server.host),
      port:     num(env("QUAESTOR_PORT"),      fromFile?.server?.port,     DEFAULTS.server.port),
      logLevel: str(env("QUAESTOR_LOG_LEVEL"), fromFile?.server?.logLevel, DEFAULTS.server.logLevel),
    },
    storage: {
      dbPath:       str(env("QUAESTOR_DB"),            fromFile?.storage?.dbPath,       DEFAULTS.storage.dbPath),
      receiptsRoot: str(env("QUAESTOR_RECEIPTS_ROOT"), fromFile?.storage?.receiptsRoot, DEFAULTS.storage.receiptsRoot),
    },
    ocrWorker: {
      enabled:    flag(env("QUAESTOR_OCR_WORKER"),         fromFile?.ocrWorker?.enabled,    DEFAULTS.ocrWorker.enabled),
      intervalMs: num(env("QUAESTOR_OCR_INTERVAL_MS"),     fromFile?.ocrWorker?.intervalMs, DEFAULTS.ocrWorker.intervalMs),
    },
    ocrClaudeCode: {
      model: claudeModel(env("QUAESTOR_OCR_CLAUDE_MODEL"), fromFile?.ocrClaudeCode),
    },
    ocrSidecar: {
      manage: flag(env("QUAESTOR_OCR_SIDECAR_MANAGE"), fromFile?.ocrSidecar?.manage, DEFAULTS.ocrSidecar.manage),
      host:   str(undefined,                            fromFile?.ocrSidecar?.host,  DEFAULTS.ocrSidecar.host),
      port:   num(env("QUAESTOR_OCR_SIDECAR_PORT"),    fromFile?.ocrSidecar?.port,   DEFAULTS.ocrSidecar.port),
      lang:   str(env("QUAESTOR_OCR_LANG"),            fromFile?.ocrSidecar?.lang,   DEFAULTS.ocrSidecar.lang),
      python: strOrNull(env("QUAESTOR_OCR_PYTHON"),    fromFile?.ocrSidecar?.python),
      venvPython: strOrNull(undefined,                 fromFile?.ocrSidecar?.venvPython),
      externalUrl: strOrNull(env("QUAESTOR_OCR_SIDECAR_URL"), fromFile?.ocrSidecar?.externalUrl),
    },
    training: {
      gaRoot: str(undefined, fromFile?.training?.gaRoot, DEFAULTS.training.gaRoot),
      gaBench: {
        enabled:             flag(env("QUAESTOR_GA_BENCH"),             fromFile?.training?.gaBench?.enabled,             DEFAULTS.training.gaBench.enabled),
        hour:                hourOfDay(num(env("QUAESTOR_GA_BENCH_HOUR"), fromFile?.training?.gaBench?.hour,              DEFAULTS.training.gaBench.hour)),
        generationsPerNight: positiveInteger(fromFile?.training?.gaBench?.generationsPerNight, DEFAULTS.training.gaBench.generationsPerNight),
        sidecarUrl:          strOrNull(env("QUAESTOR_GA_BENCH_SIDECAR_URL"), fromFile?.training?.gaBench?.sidecarUrl),
        device:              benchDevice(env("QUAESTOR_GA_BENCH_DEVICE"), fromFile?.training?.gaBench?.device),
        costPerSecond:       nonNegativeNumber(fromFile?.training?.gaBench?.costPerSecond, DEFAULTS.training.gaBench.costPerSecond),
      },
    },
    invoiceShare: {
      publicUrl: strOrNull(env("QUAESTOR_PUBLIC_URL"), fromFile?.invoiceShare?.publicUrl),
      roots: semicolonList(env("QUAESTOR_INVOICE_SHARE_ROOTS"))
        ?? arr(fromFile?.invoiceShare?.roots, DEFAULTS.invoiceShare.roots),
      email: {
        region:           strOrNull(env("QUAESTOR_SES_REGION"),            fromFile?.invoiceShare?.email?.region),
        fromAddress:      strOrNull(env("QUAESTOR_SES_FROM_ADDRESS"),      fromFile?.invoiceShare?.email?.fromAddress),
        configurationSet: strOrNull(env("QUAESTOR_SES_CONFIGURATION_SET"), fromFile?.invoiceShare?.email?.configurationSet),
        senderName:       strOrNull(env("QUAESTOR_INVOICE_SENDER_NAME"),   fromFile?.invoiceShare?.email?.senderName),
      },
      timestampAuthority: {
        url:     str(env("QUAESTOR_TSA_URL"),      fromFile?.invoiceShare?.timestampAuthority?.url,     DEFAULTS.invoiceShare.timestampAuthority.url),
        enabled: flag(env("QUAESTOR_TSA_ENABLED"), fromFile?.invoiceShare?.timestampAuthority?.enabled, DEFAULTS.invoiceShare.timestampAuthority.enabled),
      },
      localTest: flag(env("QUAESTOR_LOCAL_TEST"), fromFile?.invoiceShare?.localTest, DEFAULTS.invoiceShare.localTest),
    },
    subsidyCrawl: {
      enabled:         flag(env("QUAESTOR_SUBSIDY_CRAWL"),          fromFile?.subsidyCrawl?.enabled,         DEFAULTS.subsidyCrawl.enabled),
      intervalMs:      num(env("QUAESTOR_SUBSIDY_CRAWL_INTERVAL_MS"), fromFile?.subsidyCrawl?.intervalMs,    DEFAULTS.subsidyCrawl.intervalMs),
      keywords:        arr(fromFile?.subsidyCrawl?.keywords,         DEFAULTS.subsidyCrawl.keywords),
      perKeywordLimit: num(env("QUAESTOR_SUBSIDY_CRAWL_LIMIT"),      fromFile?.subsidyCrawl?.perKeywordLimit, DEFAULTS.subsidyCrawl.perKeywordLimit),
    },
    notifications: {
      enabled:    flag(env("QUAESTOR_NOTIFY"),             fromFile?.notifications?.enabled,    DEFAULTS.notifications.enabled),
      intervalMs: num(env("QUAESTOR_NOTIFY_INTERVAL_MS"),  fromFile?.notifications?.intervalMs, DEFAULTS.notifications.intervalMs),
      invest:     flag(undefined,                          fromFile?.notifications?.invest,     DEFAULTS.notifications.invest),
      portfolio:  flag(undefined,                          fromFile?.notifications?.portfolio,  DEFAULTS.notifications.portfolio),
      subsidies: {
        enabled: flag(undefined, fromFile?.notifications?.subsidies?.enabled, DEFAULTS.notifications.subsidies.enabled),
        planId:  strOrNull(env("QUAESTOR_NOTIFY_SUBSIDY_PLAN"), fromFile?.notifications?.subsidies?.planId),
      },
    },
    web: {
      gmailOAuthOrigin: strOrNull(env("QUAESTOR_GMAIL_OAUTH_ORIGIN"), fromFile?.web?.gmailOAuthOrigin),
      allowedHosts: arr(fromFile?.web?.allowedHosts, DEFAULTS.web.allowedHosts),
    },
  };
  return c;
}

/** @implements SPEC-INVOICE-LOCALTEST-001 (spec/feature/invoice-public-magic-link.md) */
export function assertLocalTestAllowed(localTest: boolean, environment = process.env.NODE_ENV): void {
  if (localTest && environment === "production") {
    throw new Error("invoiceShare.localTest must be disabled in production");
  }
}

/** sidecar の実効 URL (外部指定があればそれ、無ければ自前管理分) */
export function sidecarUrlOf(c: AppConfig): string {
  return c.ocrSidecar.externalUrl ?? `http://${c.ocrSidecar.host}:${c.ocrSidecar.port}`;
}

/** GA バッチが叩く sidecar URL (バッチ専用指定があればそれ、無ければ運用 sidecar) */
export function gaBenchSidecarUrlOf(c: AppConfig): string {
  return c.training.gaBench.sidecarUrl ?? sidecarUrlOf(c);
}

// ---------------------------------------------------------------------------
// 内部ヘルパー
// ---------------------------------------------------------------------------

/** 設定ファイルの部分型 (欠けたキーは既定値で補完) */
type PartialConfig = {
  mailIntake?: Partial<Omit<AppConfig["mailIntake"], "realtime">> & {
    realtime?: Partial<AppConfig["mailIntake"]["realtime"]>;
  };
  server?: Partial<AppConfig["server"]>;
  storage?: Partial<AppConfig["storage"]>;
  ocrWorker?: Partial<AppConfig["ocrWorker"]>;
  ocrClaudeCode?: Partial<AppConfig["ocrClaudeCode"]>;
  subsidyCrawl?: Partial<AppConfig["subsidyCrawl"]>;
  ocrSidecar?: Partial<AppConfig["ocrSidecar"]>;
  training?: Partial<Omit<AppConfig["training"], "gaBench">> & {
    gaBench?: Partial<AppConfig["training"]["gaBench"]>;
  };
  invoiceShare?: Partial<Omit<AppConfig["invoiceShare"], "email" | "timestampAuthority">> & {
    localTest?: boolean;
    email?: Partial<AppConfig["invoiceShare"]["email"]>;
    timestampAuthority?: Partial<AppConfig["invoiceShare"]["timestampAuthority"]>;
  };
  notifications?: Partial<Omit<AppConfig["notifications"], "subsidies">> & {
    subsidies?: Partial<AppConfig["notifications"]["subsidies"]>;
  };
  web?: Partial<AppConfig["web"]>;
};

function readConfigFile(path: string): PartialConfig | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PartialConfig;
  } catch {
    return null; // 壊れた設定で起動を止めない (既定値で動く)
  }
}

function env(name: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === "" ? undefined : v;
}

function str(envVal: string | undefined, fileVal: string | undefined | null, def: string): string {
  return envVal ?? (fileVal ?? undefined) ?? def;
}

function strOrNull(envVal: string | undefined, fileVal: string | undefined | null): string | null {
  return envVal ?? fileVal ?? null;
}

/**
 * @implements SPEC-RECEIPT-OCR-CLI-001 (spec/feature/receipt-ocr-claude-cli.md)
 *
 * claude CLI の `--model`。 他の設定と違い「キー未指定」 (既定モデルを使う) と
 * 「明示 null」 (CLI 既定へ委ねる) を区別する必要があるため専用に解決する。
 */
function claudeModel(
  envVal: string | undefined,
  fileVal: Partial<AppConfig["ocrClaudeCode"]> | undefined,
): string | null {
  if (envVal !== undefined) return validClaudeModel(envVal) ? envVal : DEFAULTS.ocrClaudeCode.model;
  if (fileVal && "model" in fileVal) {
    if (fileVal.model === null) return null;
    return validClaudeModel(fileVal.model) ? fileVal.model : DEFAULTS.ocrClaudeCode.model;
  }
  return DEFAULTS.ocrClaudeCode.model;
}

/** CLI model identifiers must remain a single shell-safe argument. */
function validClaudeModel(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

/** GA バッチ sidecar の device。cpu / gpu 以外 (typo 等) は既定 cpu (gpu に黙って倒さない) */
function benchDevice(envVal: string | undefined, fileVal: unknown): "cpu" | "gpu" {
  const v = envVal ?? fileVal;
  return v === "gpu" ? "gpu" : v === "cpu" ? "cpu" : DEFAULTS.training.gaBench.device;
}

/** 0-23 に丸める (範囲外は既定) */
function hourOfDay(v: number): number {
  return Number.isInteger(v) && v >= 0 && v <= 23 ? v : DEFAULTS.training.gaBench.hour;
}

function positiveInteger(value: unknown, def: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : def;
}

function nonNegativeNumber(value: unknown, def: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : def;
}

function num(envVal: string | undefined, fileVal: number | undefined | null, def: number): number {
  if (envVal !== undefined) {
    const n = Number(envVal);
    if (Number.isFinite(n)) return n;
  }
  return fileVal ?? def;
}

/** env は "0"/"false" を false、それ以外を true。ファイルは boolean そのまま */
function flag(envVal: string | undefined, fileVal: boolean | undefined | null, def: boolean): boolean {
  if (envVal !== undefined) return envVal !== "0" && envVal.toLowerCase() !== "false";
  return fileVal ?? def;
}

/** env の ";" 区切りリスト。 未指定/空なら undefined (= ファイル/既定値へ委譲) */
function semicolonList(envVal: string | undefined): string[] | undefined {
  if (envVal === undefined) return undefined;
  const items = envVal.split(";").map((v) => v.trim()).filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function arr(fileVal: string[] | undefined | null, def: string[]): string[] {
  if (Array.isArray(fileVal)) return fileVal.filter((v): v is string => typeof v === "string");
  return def;
}
