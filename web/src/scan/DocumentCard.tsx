/**
 * 書類 1 枚の表示 (撮影直後の一覧と書類ページで共有)。
 *
 * @implements SPEC-SCAN-DOC-005 (spec/feature/scan-documents.md)
 */

import { useState } from "react";
import {
  DOCUMENT_STATUS_LABEL,
  documentImageUrl,
  formatYen,
  rerunDocumentOcr,
  type ScannedDocumentView,
} from "./documentsApi.js";

export function DocumentCard({ doc, routedToStatement = false }: { doc: ScannedDocumentView; routedToStatement?: boolean }) {
  const [open, setOpen] = useState(false);
  const [rerun, setRerun] = useState<"idle" | "sent" | "error">("idle");

  if (routedToStatement) {
    return (
      <div className="fd-card" style={{ padding: "0.5rem 0.75rem" }}>
        <strong>明細</strong>
        <span className="text-subtle text-xs" style={{ marginLeft: "0.5rem" }}>明細取込へ流しました (取引一覧で確認できます)</span>
      </div>
    );
  }

  return (
    <div className="fd-card" style={{ padding: "0.5rem 0.75rem", display: "flex", gap: "0.75rem", alignItems: "flex-start" }}>
      <a href={documentImageUrl(doc.id)} target="_blank" rel="noreferrer">
        <img src={documentImageUrl(doc.id)} alt="" style={{ width: 64, height: 64, objectFit: "cover", borderRadius: 4 }} />
      </a>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "baseline" }}>
          <strong>{doc.doc_type ?? "読み取り待ち"}</strong>
          <span className="text-xs text-subtle">{DOCUMENT_STATUS_LABEL[doc.ocr_status]}</span>
          {doc.source_receipt_id && <span className="text-xs text-subtle">レシートスキャンから移動</span>}
        </div>
        <div className="text-sm">
          {[doc.issuer, doc.date].filter(Boolean).join(" / ") || "—"}
          {doc.amount != null && <span style={{ marginLeft: "0.5rem" }}>{doc.amount_label ?? "金額"} {formatYen(doc.amount)}</span>}
        </div>
        {doc.fields.length > 0 && (
          <button type="button" className="fd-btn-ghost text-xs" style={{ padding: "0 0.4rem" }} onClick={() => setOpen((v) => !v)}>
            {open ? "項目を閉じる" : `項目 ${doc.fields.length} 件`}
          </button>
        )}
        {(doc.ocr_status === "failed" || doc.ocr_status === "manual") && (
          <button
            type="button"
            className="fd-btn-ghost text-xs"
            style={{ padding: "0 0.4rem", marginLeft: "0.25rem" }}
            disabled={rerun === "sent"}
            onClick={() => void rerunDocumentOcr(doc.id).then((ok) => setRerun(ok ? "sent" : "error"))}
          >
            {rerun === "sent" ? "読み取りを再実行中" : rerun === "error" ? "再実行できませんでした" : "読み取りをやり直す"}
          </button>
        )}
        {open && (
          <table className="text-xs" style={{ marginTop: "0.25rem" }}>
            <tbody>
              {doc.fields.map((f) => (
                <tr key={f.key}>
                  <td className="text-subtle" style={{ paddingRight: "0.75rem" }}>{f.label}</td>
                  <td>{f.value}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
