import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { api, ensureCsrfToken } from '@/lib/api';
import { clearFlowStudioCache } from '@/lib/flowStudioCache';
import type { AuthOrg, AuthUser, QuotaBucketItem } from '@/types/api';

interface OrgAssetPatch {
  balance_cents?: number;
  frozen_cents?: number;
  image_quota_remaining?: number;
  video_seconds_remaining?: number;
  video_seconds_frozen?: number;
  quota_buckets?: QuotaBucketItem[];
}

interface AuthContextValue {
  user: AuthUser | null;
  org: AuthOrg | null;
  loading: boolean;
  refreshAuth: () => Promise<void>;
  setSessionData: (user: AuthUser, org: AuthOrg) => void;
  updateOrgBalances: (
    balance_cents?: number,
    frozen_cents?: number,
    quotas?: Omit<OrgAssetPatch, 'balance_cents' | 'frozen_cents'>,
  ) => void;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [org, setOrg] = useState<AuthOrg | null>(null);
  const [loading, setLoading] = useState(true);

  // Monotonically increasing request sequence to discard stale GET /api/auth/me responses
  // (e.g., an initial 401 returning after the user has already logged in via setSessionData).
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const lastOrgIdRef = useRef<string | null>(null);

  const syncOrgCacheOnTransition = useCallback((nextOrgId: string | null) => {
    const prevOrgId = lastOrgIdRef.current;
    if (!nextOrgId || (prevOrgId && prevOrgId !== nextOrgId)) {
      clearFlowStudioCache();
    }
    lastOrgIdRef.current = nextOrgId;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    syncOrgCacheOnTransition(org?.id ?? null);
  }, [org?.id, syncOrgCacheOnTransition]);

  const refreshAuth = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    try {
      await ensureCsrfToken(false);
      const data = await api.getMe();
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      syncOrgCacheOnTransition(data.organization?.id ?? null);
      setUser(data.user);
      setOrg(data.organization);
    } catch {
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      clearFlowStudioCache();
      lastOrgIdRef.current = null;
      setUser(null);
      setOrg(null);
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [syncOrgCacheOnTransition]);

  useEffect(() => {
    void refreshAuth();
  }, [refreshAuth]);

  const setSessionData = useCallback(
    (nextUser: AuthUser, nextOrg: AuthOrg) => {
      // Invalidate any earlier in-flight refreshAuth() so a delayed 401 never wipes the new session.
      requestSeqRef.current += 1;
      syncOrgCacheOnTransition(nextOrg?.id ?? null);
      setUser(nextUser);
      setOrg(nextOrg);
      setLoading(false);
    },
    [syncOrgCacheOnTransition],
  );

  const updateOrgBalances = useCallback(
    (
      balance_cents?: number,
      frozen_cents?: number,
      quotas?: Omit<OrgAssetPatch, 'balance_cents' | 'frozen_cents'>,
    ) => {
      setOrg((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          balance_cents: balance_cents !== undefined ? balance_cents : prev.balance_cents,
          frozen_cents: frozen_cents !== undefined ? frozen_cents : prev.frozen_cents,
          image_quota_remaining:
            quotas?.image_quota_remaining !== undefined
              ? quotas.image_quota_remaining
              : prev.image_quota_remaining,
          video_seconds_remaining:
            quotas?.video_seconds_remaining !== undefined
              ? quotas.video_seconds_remaining
              : prev.video_seconds_remaining,
          video_seconds_frozen:
            quotas?.video_seconds_frozen !== undefined
              ? quotas.video_seconds_frozen
              : prev.video_seconds_frozen,
          quota_buckets:
            quotas?.quota_buckets !== undefined ? quotas.quota_buckets : prev.quota_buckets,
        };
      });
    },
    [],
  );

  const logout = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    clearFlowStudioCache();
    lastOrgIdRef.current = null;
    try {
      await api.logout();
    } finally {
      clearFlowStudioCache();
      lastOrgIdRef.current = null;
      if (mountedRef.current && seq === requestSeqRef.current) {
        setUser(null);
        setOrg(null);
        setLoading(false);
      }
    }
  }, []);

  return (
    <AuthContext.Provider
      value={{ user, org, loading, refreshAuth, setSessionData, updateOrgBalances, logout }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth 必须在 AuthProvider 内使用');
  return ctx;
}
