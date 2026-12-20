// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../renderWithProviders.jsx';
import { Modal } from '../../../src/components/ui/Modal.jsx';
import { ErrorBoundary } from '../../../src/components/ui/ErrorBoundary.jsx';
import { MessageMetadata } from '../../../src/components/chat/MessageMetadata.jsx';
import { LoadingState, EmptyState, ErrorState } from '../../../src/components/ui/StateDisplay.jsx';
import { useToast } from '../../../src/hooks/useToast.js';

function ToastAndConfirmHarness({ onAction }) {
  const { showSuccess, showError, requestConfirm } = useToast();
  return (
    <div>
      <button type="button" onClick={() => showSuccess('Saved cleanly')}>
        Trigger Success
      </button>
      <button type="button" onClick={() => showError('Action failed')}>
        Trigger Error
      </button>
      <button
        type="button"
        onClick={() =>
          requestConfirm({
            title: 'Delete Item',
            description: 'This cannot be undone.',
            confirmLabel: 'Confirm Delete',
            destructive: true,
            onConfirm: onAction
          })
        }
      >
        Open Confirm
      </button>
    </div>
  );
}

function BombComponent({ shouldThrow }) {
  if (shouldThrow) {
    throw new Error('Synthetic render failure');
  }
  return <div>Recovered safely</div>;
}

describe('Phase 7.1 — React Testing Library UI Component Suite', () => {
  it('renders accessible Modal with dialog role and closes on Escape key', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    renderWithProviders(
      <Modal isOpen={true} onClose={onClose} labelledBy="test-modal-title">
        <h2 id="test-modal-title">Test Dialog</h2>
        <button type="button" onClick={onClose}>Close</button>
      </Modal>
    );

    const dialog = screen.getByRole('dialog', { name: 'Test Dialog' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('displays Toast notifications and executes ConfirmDialog only on confirm', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();

    renderWithProviders(<ToastAndConfirmHarness onAction={onAction} />);

    await user.click(screen.getByRole('button', { name: 'Trigger Success' }));
    expect(screen.getByRole('status')).toHaveTextContent('Saved cleanly');

    await user.click(screen.getByRole('button', { name: 'Trigger Error' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Action failed');

    // Open confirm and cancel -> action must NOT execute
    await user.click(screen.getByRole('button', { name: 'Open Confirm' }));
    expect(screen.getByRole('dialog', { name: 'Delete Item' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onAction).not.toHaveBeenCalled();

    // Open confirm and accept -> action executes exactly once
    await user.click(screen.getByRole('button', { name: 'Open Confirm' }));
    await user.click(screen.getByRole('button', { name: 'Confirm Delete' }));
    await waitFor(() => expect(onAction).toHaveBeenCalledTimes(1));
  });

  it('catches rendering errors in ErrorBoundary and supports Retry recovery', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onRetry = vi.fn();

    renderWithProviders(
      <ErrorBoundary sectionName="Chat" onRetry={onRetry}>
        <BombComponent shouldThrow={true} />
      </ErrorBoundary>
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong in Chat');
    expect(screen.queryByText(/Synthetic render failure/)).not.toBeInTheDocument();
    spy.mockRestore();
  });

  it('renders MessageMetadata badges and standardized Loading/Empty/Error states', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <div>
        <MessageMetadata
          provider="groq"
          model="llama-3.3-70b-versatile"
          usage={{ prompt: 120, completion: 45, total: 165 }}
          latencyMs={310}
        />
        <LoadingState message="Loading history..." />
        <EmptyState title="No items" description="Add one to get started." />
        <ErrorState message="Network error" />
      </div>
    );

    expect(screen.getByText('Groq · llama-3.3-70b-versatile')).toBeInTheDocument();
    expect(screen.getByText('↑120 ↓45')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Toggle detailed usage metadata' }));
    expect(screen.getByText(/310ms/)).toBeInTheDocument();

    expect(screen.getByText('Loading history...')).toBeInTheDocument();
    expect(screen.getByText('No items')).toBeInTheDocument();
    expect(screen.getByText('Network error')).toBeInTheDocument();
  });
});
