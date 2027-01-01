import type { FlowProject, FlowWorkspaceData } from '@/types/flow';

const MAX_CACHED_WORKSPACES_PER_ORG = 8;

export interface FlowOrgCacheEntry {
  projects: FlowProject[];
  workspaces: Map<string, FlowWorkspaceData>;
  lastProjectId?: string;
  updatedAt: number;
}

const flowStudioCache = new Map<string, FlowOrgCacheEntry>();
let activeCacheOrgId: string | null = null;

/**
 * Pure, side-effect-free cache read safe to call inside React state initializers.
 */
export function readOrgFlowCache(
  orgId: string | null | undefined,
): FlowOrgCacheEntry | null {
  if (!orgId || activeCacheOrgId !== orgId) return null;
  return flowStudioCache.get(orgId) ?? null;
}

export function clearFlowStudioCache(targetOrgId?: string | null): void {
  if (!targetOrgId) {
    flowStudioCache.clear();
    activeCacheOrgId = null;
    return;
  }
  flowStudioCache.delete(targetOrgId);
  if (activeCacheOrgId === targetOrgId) {
    activeCacheOrgId = null;
  }
}

function getOrCreateOwnedOrgCache(orgId: string): FlowOrgCacheEntry {
  if (activeCacheOrgId !== orgId) {
    flowStudioCache.clear();
    activeCacheOrgId = orgId;
  }
  let entry = flowStudioCache.get(orgId);
  if (!entry) {
    entry = {
      projects: [],
      workspaces: new Map(),
      updatedAt: Date.now(),
    };
    flowStudioCache.set(orgId, entry);
  }
  return entry;
}

export function writeOrgProjectsCache(
  orgId: string | null | undefined,
  projects: FlowProject[],
  lastProjectId?: string,
): void {
  if (!orgId) return;
  const ownedProjects = projects.filter((p) => !p.org_id || p.org_id === orgId);
  if (projects.length > 0 && ownedProjects.length === 0) {
    return;
  }

  const entry = getOrCreateOwnedOrgCache(orgId);
  entry.projects = ownedProjects;

  if (
    lastProjectId &&
    (ownedProjects.some((p) => p.id === lastProjectId) ||
      entry.workspaces.has(lastProjectId))
  ) {
    entry.lastProjectId = lastProjectId;
  } else if (
    entry.lastProjectId &&
    ownedProjects.length > 0 &&
    !ownedProjects.some((p) => p.id === entry.lastProjectId)
  ) {
    entry.lastProjectId = ownedProjects[0].id;
  } else if (!entry.lastProjectId && ownedProjects.length > 0) {
    entry.lastProjectId = ownedProjects[0].id;
  } else if (ownedProjects.length === 0) {
    entry.lastProjectId = undefined;
  }
  entry.updatedAt = Date.now();
}

export function writeOrgWorkspaceCache(
  orgId: string | null | undefined,
  data: FlowWorkspaceData,
): void {
  if (!orgId) return;
  if (data.project.org_id && data.project.org_id !== orgId) return;

  const entry = getOrCreateOwnedOrgCache(orgId);
  const pid = data.project.id;

  // Refresh LRU recency
  entry.workspaces.delete(pid);
  entry.workspaces.set(pid, data);
  while (entry.workspaces.size > MAX_CACHED_WORKSPACES_PER_ORG) {
    const oldestKey = entry.workspaces.keys().next().value;
    if (oldestKey === undefined) break;
    entry.workspaces.delete(oldestKey);
  }

  entry.lastProjectId = pid;
  const summary: FlowProject = {
    ...data.project,
    clip_count: data.clips.length,
    asset_count: data.assets.length,
    job_count: data.jobs.length,
  };
  const existingOwned = entry.projects.filter((p) => !p.org_id || p.org_id === orgId);
  if (existingOwned.some((p) => p.id === pid)) {
    entry.projects = existingOwned.map((p) => (p.id === pid ? summary : p));
  } else {
    entry.projects = [summary, ...existingOwned];
  }
  entry.updatedAt = Date.now();
}

export function evictOrgWorkspaceCache(
  orgId: string | null | undefined,
  targetProjectId: string,
): void {
  if (!orgId || activeCacheOrgId !== orgId) return;
  const entry = flowStudioCache.get(orgId);
  if (!entry) return;
  entry.workspaces.delete(targetProjectId);
  entry.projects = entry.projects.filter((p) => p.id !== targetProjectId);
  if (entry.lastProjectId === targetProjectId) {
    entry.lastProjectId = entry.projects[0]?.id;
  }
  entry.updatedAt = Date.now();
}
