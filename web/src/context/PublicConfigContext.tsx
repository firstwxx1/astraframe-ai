import React, { createContext, useContext, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import type { PublicConfig } from '@/types/api';

const SAFE_DEFAULT_CONFIG: PublicConfig = {
  siteName: '星映工坊 AstraFrame AI',
  allowDemoAccounts: false,
  allowSandboxPay: false,
  redeemOnly: true,
  redeem_only: true,
  mode: 'production',
};

interface PublicConfigContextValue extends PublicConfig {
  loaded: boolean;
}

const PublicConfigContext = createContext<PublicConfigContextValue>({
  ...SAFE_DEFAULT_CONFIG,
  loaded: false,
});

export function PublicConfigProvider({ children }: { children: React.ReactNode }) {
  const [config, setConfig] = useState<PublicConfig>(SAFE_DEFAULT_CONFIG);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let active = true;
    api
      .getPublicConfig()
      .then((data) => {
        if (active) setConfig(data);
      })
      .catch(() => {
        // 发生异常时安全降级为严格纯激活码生产模式
        if (active) setConfig(SAFE_DEFAULT_CONFIG);
      })
      .finally(() => {
        if (active) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <PublicConfigContext.Provider value={{ ...config, loaded }}>
      {children}
    </PublicConfigContext.Provider>
  );
}

export function usePublicConfig() {
  return useContext(PublicConfigContext);
}
