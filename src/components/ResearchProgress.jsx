import { getResearchStageLabel } from '../utils/researchProgressState';
import './ToolCallTrace.css';

/**
 * Phase 4.6: Compact Deep Research Stage & Progress Indicator
 */
export function ResearchProgress({ progress = null }) {
  if (!progress || typeof progress !== 'object') return null;

  const stage = progress.stage || 'started';
  const label = getResearchStageLabel(stage);
  const isTerminal = ['completed', 'failed', 'cancelled', 'limit_reached'].includes(stage);
  const elapsedSec =
    typeof progress.elapsedMs === 'number' && progress.elapsedMs > 0
      ? `${(progress.elapsedMs / 1000).toFixed(1)}s`
      : null;

  return (
    <div className="tool-trace-container research-progress-card" role="status" aria-label="Deep research progress">
      <div className="tool-trace-toggle" style={{ cursor: 'default' }}>
        <span className="tool-trace-toggle-left">
          <span aria-hidden="true">🔬</span>
          <span className="tool-trace-title">{label}</span>
          {!isTerminal && <span className="tool-trace-status-badge status-running">Running</span>}
          {stage === 'completed' && <span className="tool-trace-status-badge status-completed">Done</span>}
          {stage === 'limit_reached' && <span className="tool-trace-status-badge status-timed_out">Partial</span>}
          {stage === 'cancelled' && <span className="tool-trace-status-badge status-cancelled">Cancelled</span>}
          {stage === 'failed' && <span className="tool-trace-status-badge status-failed">Failed</span>}
        </span>
        {elapsedSec && <span className="tool-trace-duration">{elapsedSec}</span>}
      </div>

      <div className="tool-trace-list" style={{ gap: '4px', paddingTop: '4px' }}>
        <div className="tool-trace-detail">
          Queries: <strong>{progress.queriesCompleted || 0}/{progress.queriesTotal || 0}</strong>
          {' · '}
          Discovered: <strong>{progress.sourcesDiscovered || 0}</strong>
          {' · '}
          Fetched: <strong>{progress.sourcesFetched || 0}</strong>
          {' · '}
          Summarized: <strong>{progress.sourcesSummarized || 0}</strong>
          {(progress.sourcesFailed || 0) > 0 && (
            <>
              {' · '}
              Failed: <strong>{progress.sourcesFailed}</strong>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default ResearchProgress;
