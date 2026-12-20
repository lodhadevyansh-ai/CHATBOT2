import { render } from '@testing-library/react';
import { ToastProvider } from '../../src/context/ToastContext';
import { AuthProvider } from '../../src/context/AuthContext';

export function renderWithProviders(ui, { withAuth = false, ...renderOptions } = {}) {
  function Wrapper({ children }) {
    return (
      <ToastProvider>
        {withAuth ? <AuthProvider>{children}</AuthProvider> : children}
      </ToastProvider>
    );
  }
  return render(ui, { wrapper: Wrapper, ...renderOptions });
}

export default renderWithProviders;
