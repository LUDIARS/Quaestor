/**
 * 書類一覧ページ。 書類スキャンで撮った書類と、 レシートスキャンの取り込み残しから移した書類を出す。
 * 同じ形が 2 枚以上そろって作られた書類フォーマットも並べる。
 *
 * @implements SPEC-SCAN-DOC-005 (spec/feature/scan-documents.md)
 */

import { useEffect, useMemo, useState } from "react";
import { DocumentCard } from "../scan/DocumentCard.js";
import {
  listDocumentFormats,
  listDocuments,
  type DocumentFormatView,
  type ScannedDocumentView,
} from "../scan/documentsApi.js";

export function Documents() {
  const [docs, setDocs] = useState<ScannedDocumentView[] | null>(null);
  const [formats, setFormats] = useState<DocumentFormatView[]>([]);
  const [filter, setFilter] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([listDocuments({ limit: 500 }), listDocumentFormats()])
      .then(([d, f]) => { setDocs(d); setFormats(f); })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  const types = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of docs ?? []) {
      const t = d.doc_type ?? "読み取り待ち";
      counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [docs]);

  const shown = (docs ?? []).filter((d) => !filter || (d.doc_type ?? "読み取り待ち") === filter);

  return (
    <div style={{ display: "grid", gap: "1rem" }}>
      <h1 className="text-lg font-semibold">書類</h1>
      {error && <div className="error">読み込めませんでした: {error}</div>}
      {docs == null && !error && <div className="text-subtle">読み込み中…</div>}

      {types.length > 0 && (
        <div className="flex items-center gap-2" style={{ flexWrap: "wrap" }}>
          <button type="button" className={filter ? "fd-btn-ghost" : "fd-btn"} onClick={() => setFilter("")}>
            すべて ({docs?.length ?? 0})
          </button>
          {types.map(([t, n]) => (
            <button key={t} type="button" className={filter === t ? "fd-btn" : "fd-btn-ghost"} onClick={() => setFilter(t)}>
              {t} ({n})
            </button>
          ))}
        </div>
      )}

      <section>
        <h2 className="text-sm font-semibold">書類フォーマット</h2>
        <p className="text-xs text-subtle">同じ種類・同じ発行元の書類が 2 枚以上そろうと、 共通の項目からフォーマットを作ります。</p>
        {formats.length === 0
          ? <div className="text-xs text-subtle">まだありません</div>
          : (
            <ul className="text-sm" style={{ margin: "0.25rem 0 0 1rem" }}>
              {formats.map((f) => (
                <li key={f.format_key}>
                  {f.doc_type}{f.issuer ? ` (${f.issuer})` : ""} — {f.sample_count} 枚 / 項目: {f.fields.map((x) => x.label).join("、")}
                </li>
              ))}
            </ul>
          )}
      </section>

      <section style={{ display: "grid", gap: "0.5rem" }}>
        {shown.map((d) => <DocumentCard key={d.id} doc={d} />)}
        {docs != null && shown.length === 0 && <div className="text-subtle">書類はまだありません</div>}
      </section>
    </div>
  );
}
