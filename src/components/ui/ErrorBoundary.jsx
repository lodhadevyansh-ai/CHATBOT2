import { Component } from 'react';
import { reportFrontendError } from '../../utils/errorReporting';
import './FeedbackUI.css';

/**
 * Phase 6.8: Reusable React Error Boundary
 * Catches rendering errors in descendant subtrees, logs safe diagnostics,
 * and presents a controlled recovery UI without exposing stack traces or secrets.
 */
export class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
    this.handleRetry = this.handleRetry.bind(this);
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error, errorInfo) {
    const section = this.props.sectionName || 'Application';
    console.error(`[ErrorBoundary:${section}] Render failure:`, error?.message || 'Unknown error', errorInfo?.componentStack ? '(component stack captured)' : '');
    reportFrontendError(error, { section, type: 'react_error_boundary' });
    if (typeof this.props.onError === 'function') {
      try {
        this.props.onError(error, errorInfo);
      } catch {
        // Never throw from error callback
      }
    }
  }

  handleRetry() {
    this.setState({ hasError: false });
    if (typeof this.props.onRetry === 'function') {
      this.props.onRetry();
    }
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    if (typeof this.props.fallback === 'function') {
      return this.props.fallback({ retry: this.handleRetry });
    }

    const section = this.props.sectionName || 'this section';
    return (
      <div className="ui-error-boundary" role="alert">
        <div className="ui-error-boundary-card">
          <div className="ui-error-boundary-icon" aria-hidden="true">⚠️</div>
          <h2 className="ui-error-boundary-title">
            {this.props.title || `Something went wrong in ${section}`}
          </h2>
          <p className="ui-error-boundary-desc">
            {this.props.description || 'An unexpected display error occurred. Your data is safe—try reloading this section.'}
          </p>
          <div className="ui-error-boundary-actions">
            <button type="button" className="ui-confirm-btn ui-confirm-btn--primary" onClick={this.handleRetry}>
              Retry
            </button>
            {typeof this.props.onReset === 'function' && (
              <button type="button" className="ui-confirm-btn ui-confirm-btn--cancel" onClick={() => {
                this.setState({ hasError: false });
                this.props.onReset();
              }}>
                {this.props.resetLabel || 'Return to New Chat'}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
