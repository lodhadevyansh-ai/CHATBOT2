import { useState } from 'react';
import {
  normalizeCitationList,
  formatCitationSource,
  getCitationAriaLabel
} from '../utils/citationsView';
import './CitationList.css';

/**
 * Phase 3.8: Compact Source Citation List & Popover
 *
 * Displays backend-validated `[1]`, `[2]` source markers beneath assistant messages
 * backed by retrieved document chunks. Clicking a marker reveals the trusted
 * filename and page number without altering messages that have no citations.
 */
export function CitationList({ citations = [] }) {
  const [activeRef, setActiveRef] = useState(null);
  const items = normalizeCitationList(citations);

  if (items.length === 0) return null;

  const activeCitation = items.find((c) => c.reference === activeRef) || null;

  return (
    <div className="citation-list-container" aria-label="Document sources">
      <div className="citation-chips-row">
        <span className="citation-list-label">Sources:</span>
        {items.map((cit) => {
          const isSelected = cit.reference === activeRef;
          return (
            <button
              key={`${cit.reference}-${cit.chunkId}`}
              type="button"
              className={`citation-chip ${isSelected ? 'active' : ''}`}
              aria-label={getCitationAriaLabel(cit)}
              aria-expanded={isSelected}
              title={formatCitationSource(cit)}
              onClick={() => setActiveRef((prev) => (prev === cit.reference ? null : cit.reference))}
            >
              <span className="citation-source-kind" aria-hidden="true">
                {cit.sourceType === 'web' ? '🌐' : '📄'}
              </span>
              <span className="citation-chip-ref">[{cit.reference}]</span>
              <span className="citation-chip-name">{cit.filename}</span>
              {cit.sourceType === 'web' && cit.domain && (
                <span className="citation-chip-page">{cit.domain}</span>
              )}
              {cit.page !== null && <span className="citation-chip-page">p.{cit.page}</span>}
            </button>
          );
        })}
      </div>

      {activeCitation && (
        <div className="citation-detail-popover" role="region" aria-label={`Source details for citation ${activeCitation.reference}`}>
          <div className="citation-detail-header">
            <span className="citation-detail-badge">[{activeCitation.reference}]</span>
            {activeCitation.sourceType === 'web' && activeCitation.url ? (
              <a
                href={activeCitation.url}
                target="_blank"
                rel="noopener noreferrer"
                className="citation-detail-filename"
              >
                {activeCitation.title || activeCitation.filename}
              </a>
            ) : (
              <span className="citation-detail-filename">{activeCitation.filename}</span>
            )}
            {activeCitation.sourceType === 'web' && activeCitation.domain && (
              <span className="citation-detail-page">{activeCitation.domain}</span>
            )}
            {activeCitation.page !== null && (
              <span className="citation-detail-page">Page {activeCitation.page}</span>
            )}
            <button
              type="button"
              className="citation-detail-close"
              aria-label="Close source details"
              onClick={() => setActiveRef(null)}
            >
              ×
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
