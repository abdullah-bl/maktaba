import { date, kindLabel, linksCount, num } from "../lib/format";
import { Link } from "../lib/router";
import type { DocSummary } from "../lib/types";
import { Icon, StatusChip } from "./ui";

const EXT: Record<string, string> = { pdf: "PDF", docx: "DOCX", pptx: "PPTX", xlsx: "XLSX", html: "HTML", md: "MD", txt: "TXT", image: "IMG" };

/** Card image: the page-1 thumbnail, or a type tile set in Amiri. */
export function DocThumb({ doc }: { doc: { id: string; kind: string } }) {
  return (
    <div className="doc-thumb">
      <img
        src={`/api/files/${encodeURIComponent(doc.id)}/thumb.jpg`}
        alt=""
        loading="lazy"
        onError={(e) => {
          const img = e.currentTarget;
          if (img.src.endsWith("thumb.jpg")) img.src = img.src.replace("thumb.jpg", "thumb.png");
          else img.replaceWith(Object.assign(document.createElement("span"), { className: "doc-tile", textContent: EXT[doc.kind] ?? doc.kind.toUpperCase() }));
        }}
      />
    </div>
  );
}

/** Card summaries are plain text: drop markdown emphasis and heading marks. */
const plain = (md: string) => md.replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim();

export function DocCard({ doc, compact }: { doc: DocSummary; compact?: boolean }) {
  return (
    <Link to={`/doc/${doc.id}`} className={`doc-card${compact ? " doc-card-compact" : ""}`}>
      {!compact && <DocThumb doc={doc} />}
      <div className="doc-card-body">
        <h3 className="doc-title" dir="auto">{doc.title}</h3>
        <p className="doc-meta">
          {kindLabel(doc.kind)}
          {doc.pageCount ? ` · ${num(doc.pageCount)} ص` : ""} · {date(doc.createdAt)}
        </p>
        {!compact && doc.summary && <p className="doc-summary" dir="auto">{plain(doc.summary)}</p>}
        <div className="doc-card-foot">
          <StatusChip status={doc.status} error={doc.error} />
          {doc.duplicateOf && <span className="status">نسخة مكررة</span>}
          {doc.collectionName && <span className="tag">{doc.collectionName}</span>}
          {doc.linkCount > 0 && (
            <span className="muted small" title={linksCount(doc.linkCount)}>
              <Icon name="link" size={14} /> {num(doc.linkCount)}
            </span>
          )}
        </div>
      </div>
    </Link>
  );
}
