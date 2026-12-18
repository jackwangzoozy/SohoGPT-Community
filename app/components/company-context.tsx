"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";

export type CompanyOption = { id: string; name: string };

type CompanyContextValue = {
  companies: CompanyOption[];
  currentCompanyId: string;
  currentCompany: CompanyOption | null;
  setCurrentCompanyId: (id: string) => void;
  refreshCompanies: () => Promise<void>;
  loaded: boolean;
};

const CompanyContext = createContext<CompanyContextValue | null>(null);
const STORAGE_KEY = "sohobot:current-company";
const CHANGE_EVENT = "sohobot:company-change";

function storedCompanyId() {
  try {
    return localStorage.getItem(STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

export function CompanyProvider({ children }: { children: ReactNode }) {
  const path = usePathname();
  const [companies, setCompanies] = useState<CompanyOption[]>([]);
  const [currentCompanyId, setCurrentCompanyIdState] = useState("");
  const [loaded, setLoaded] = useState(false);

  const refreshCompanies = useCallback(async () => {
    const response = await fetch("/api/settings", { cache: "no-store" }).catch(() => null);
    if (!response?.ok) {
      setLoaded(true);
      return;
    }
    const data = await response.json();
    const next = (data.companies ?? []) as CompanyOption[];
    /**
     * 内容没变就原样返回旧数组。
     *
     * 这个函数每次切换页面都会跑一次（下面的 effect 依赖 pathname）。如果每次都
     * setCompanies(新数组)，context value 就会变，所有用到 useCurrentCompany 的页面
     * 会跟着整页重渲染一遍——正好卡在切页动画里，看起来就是「切过去抖一下」。
     */
    setCompanies((prev) =>
      prev.length === next.length && prev.every((company, i) => company.id === next[i].id && company.name === next[i].name) ? prev : next,
    );
    setCurrentCompanyIdState((current) => {
      const preferred = current || storedCompanyId();
      return next.some((company) => company.id === preferred) ? preferred : next[0]?.id || "";
    });
    setLoaded(true);
  }, []);

  useEffect(() => {
    void refreshCompanies();
  }, [path, refreshCompanies]);

  useEffect(() => {
    const sync = (event: Event) => {
      const id = (event as CustomEvent<string>).detail || storedCompanyId();
      setCurrentCompanyIdState(id);
    };
    window.addEventListener(CHANGE_EVENT, sync);
    return () => window.removeEventListener(CHANGE_EVENT, sync);
  }, []);

  const setCurrentCompanyId = useCallback((id: string) => {
    setCurrentCompanyIdState(id);
    try {
      if (id) localStorage.setItem(STORAGE_KEY, id);
      else localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* 隐私模式下只保留本次页面状态 */
    }
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: id }));
  }, []);

  const value = useMemo<CompanyContextValue>(() => ({
    companies,
    currentCompanyId,
    currentCompany: companies.find((company) => company.id === currentCompanyId) ?? null,
    setCurrentCompanyId,
    refreshCompanies,
    loaded,
  }), [companies, currentCompanyId, loaded, refreshCompanies, setCurrentCompanyId]);

  return <CompanyContext.Provider value={value}>{children}</CompanyContext.Provider>;
}

export function useCurrentCompany() {
  const value = useContext(CompanyContext);
  if (!value) throw new Error("useCurrentCompany 必须在 CompanyProvider 内使用");
  return value;
}

export function companyQuery(companyId: string) {
  return companyId ? `companyId=${encodeURIComponent(companyId)}` : "";
}
