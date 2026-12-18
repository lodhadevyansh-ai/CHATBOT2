import { useState, useEffect, useCallback, useMemo } from 'react';
import { api, TOKEN_STORAGE_KEY } from '../api/client';
import { socketManager } from '../socket';
import { AuthContext } from './authContextValue';

function readStoredToken() {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || null;
  } catch {
    return null;
  }
}

function readSavedAccounts() {
  try {
    const saved = localStorage.getItem('chatbot_saved_accounts');
    return saved ? JSON.parse(saved) : [];
  } catch {
    return [];
  }
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [token, setToken] = useState(readStoredToken);
  const [savedAccounts, setSavedAccounts] = useState(readSavedAccounts);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [authModalTab, setAuthModalTab] = useState('login');
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [targetDeleteAccount, setTargetDeleteAccount] = useState(null);
  const [isSwitchingAccount, setIsSwitchingAccount] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem('chatbot_saved_accounts', JSON.stringify(savedAccounts));
    } catch (e) {
      console.warn('Failed to save accounts to localStorage:', e);
    }
  }, [savedAccounts]);

  // Restore session on mount from existing 'chatbot_token'
  useEffect(() => {
    const storedToken = readStoredToken();
    if (!storedToken) return;
    let active = true;
    api.get('/api/auth/me', { token: storedToken })
      .then((data) => {
        if (!active) return;
        setUser(data.user);
        setToken(storedToken);
      })
      .catch(() => {
        if (!active) return;
        try { localStorage.removeItem(TOKEN_STORAGE_KEY); } catch { /* ignore */ }
        setUser(null);
        setToken(null);
      });
    return () => {
      active = false;
    };
  }, []);

  // Centralized HTTP 401 expired-session handler (Phase 6.1 integration)
  useEffect(() => {
    api.setUnauthorizedHandler(() => {
      setUser(null);
      setToken(null);
      setAuthModalTab('login');
      setIsAuthModalOpen(true);
      socketManager.updateAuthToken(null);
    });
    return () => {
      api.setUnauthorizedHandler(null);
    };
  }, []);

  const openAuthModal = useCallback((tab = 'login') => {
    setAuthModalTab(tab);
    setIsAuthModalOpen(true);
  }, []);

  const closeAuthModal = useCallback(() => {
    setIsAuthModalOpen(false);
  }, []);

  const handleAuthSuccess = useCallback((userData, authToken) => {
    api.resetUnauthorizedGuard();
    setUser(userData);
    setToken(authToken);
    try { localStorage.setItem(TOKEN_STORAGE_KEY, authToken); } catch { /* ignore */ }

    setSavedAccounts((prev) => {
      const filtered = prev.filter((acc) => acc.user.id !== userData.id && acc.user.email !== userData.email);
      return [{ user: userData, token: authToken, lastActive: new Date().toISOString() }, ...filtered];
    });

    socketManager.updateAuthToken(authToken);
    setIsAuthModalOpen(false);
    if (typeof window !== 'undefined') {
      if (window.location.pathname !== '/') {
        window.history.pushState({}, '', '/');
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, []);

  const switchAccount = useCallback((accountToSwitch) => {
    if (!accountToSwitch) return;
    setIsSwitchingAccount(true);
    const { user: newUser, token: newToken } = accountToSwitch;
    api.resetUnauthorizedGuard();
    setUser(newUser);
    setToken(newToken);
    try { localStorage.setItem(TOKEN_STORAGE_KEY, newToken); } catch { /* ignore */ }

    setSavedAccounts((prev) =>
      prev.map((acc) =>
        acc.user.id === newUser.id ? { ...acc, lastActive: new Date().toISOString() } : acc
      )
    );
    socketManager.updateAuthToken(newToken);
    setTimeout(() => setIsSwitchingAccount(false), 1200);
  }, []);

  const logoutAccount = useCallback(
    (accountToLogout) => {
      const targetUserId = accountToLogout?.user?.id || user?.id;
      const targetToken = accountToLogout?.token || (user?.id === targetUserId ? token : null);
      if (targetToken) {
        api.post('/api/auth/logout', undefined, { token: targetToken }).catch(() => {});
      }
      const remaining = savedAccounts.filter((acc) => acc.user.id !== targetUserId);
      setSavedAccounts(remaining);

      if (user && user.id === targetUserId) {
        if (remaining.length > 0) {
          switchAccount(remaining[0]);
        } else {
          setUser(null);
          setToken(null);
          try { localStorage.removeItem(TOKEN_STORAGE_KEY); } catch { /* ignore */ }
          socketManager.updateAuthToken(null);
        }
      }
    },
    [user, token, savedAccounts, switchAccount]
  );

  const logoutAllAccounts = useCallback(() => {
    if (token) {
      api.post('/api/auth/logout', undefined, { token }).catch(() => {});
    }
    setSavedAccounts([]);
    setUser(null);
    setToken(null);
    try {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
      localStorage.removeItem('chatbot_saved_accounts');
    } catch { /* ignore */ }
    socketManager.updateAuthToken(null);
  }, [token]);

  const openDeleteAccountModal = useCallback((account = null) => {
    setTargetDeleteAccount(account);
    setIsDeleteModalOpen(true);
  }, []);

  const closeDeleteAccountModal = useCallback(() => {
    setIsDeleteModalOpen(false);
    setTargetDeleteAccount(null);
  }, []);

  const handleAccountDeleted = useCallback(
    (deletedAcc) => {
      const targetId = deletedAcc?.user?.id || user?.id;
      const remaining = savedAccounts.filter((acc) => acc.user.id !== targetId);
      setSavedAccounts(remaining);
      if (user && user.id === targetId) {
        if (remaining.length > 0) {
          switchAccount(remaining[0]);
        } else {
          setUser(null);
          setToken(null);
          try { localStorage.removeItem(TOKEN_STORAGE_KEY); } catch { /* ignore */ }
          socketManager.updateAuthToken(null);
        }
      }
    },
    [user, savedAccounts, switchAccount]
  );

  const value = useMemo(
    () => ({
      user,
      token,
      isAuthenticated: Boolean(token && user),
      isGuest: !token,
      savedAccounts,
      isAuthModalOpen,
      authModalTab,
      isDeleteModalOpen,
      targetDeleteAccount,
      isSwitchingAccount,
      openAuthModal,
      closeAuthModal,
      handleAuthSuccess,
      switchAccount,
      logoutAccount,
      logoutAllAccounts,
      openDeleteAccountModal,
      closeDeleteAccountModal,
      handleAccountDeleted
    }),
    [
      user,
      token,
      savedAccounts,
      isAuthModalOpen,
      authModalTab,
      isDeleteModalOpen,
      targetDeleteAccount,
      isSwitchingAccount,
      openAuthModal,
      closeAuthModal,
      handleAuthSuccess,
      switchAccount,
      logoutAccount,
      logoutAllAccounts,
      openDeleteAccountModal,
      closeDeleteAccountModal,
      handleAccountDeleted
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export default AuthContext;
