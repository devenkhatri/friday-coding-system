import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  api,
  FALLBACK_MODELS,
  type ModelEntry,
  type PlanSession,
  type ProjectCodeMap,
  type ProjectContext,
  type ProjectRepoHeads,
  type RepoBranches,
} from './api';

// The Claude model registry: editable in Settings > Models, optionally synced
// live from Anthropic's Models API. Values go straight to the CLI --model flag.
export function useModels(): { models: ModelEntry[]; syncAvailable: boolean } {
  const { data } = useQuery<{ models: ModelEntry[]; syncAvailable: boolean }>({
    queryKey: ['models'],
    queryFn: () => api.get('/api/models'),
    staleTime: 60_000,
  });
  return { models: data?.models?.length ? data.models : FALLBACK_MODELS, syncAvailable: data?.syncAvailable ?? false };
}

// A project's Whiteboard sessions. Shared between the Whiteboard page itself and
// the sidebar/tab "something is running" indicators, so both read one cached list
// instead of each polling their own.
export function usePlanSessions(projectId: number | undefined) {
  return useQuery<PlanSession[]>({
    queryKey: ['plan-sessions', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}/plan/sessions`),
    enabled: projectId != null,
  });
}

// What "Refresh repo memory" knows per repository: when it was last read into
// memory, whether it changed since, and whether a refresh is running now. The
// Memory page, the Memory tab's dot and the Repositories tab all read this one
// cached answer; it polls only while a refresh is in progress.
export function useRepoContext(projectId: number | undefined, enabled = true) {
  return useQuery<ProjectContext>({
    queryKey: ['context', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}/context`),
    refetchInterval: q => (q.state.data?.running ? 3000 : false),
    enabled: enabled && projectId != null,
  });
}

// What docs/map/ knows of each repository (docs/code-map-plan.md): whether it
// has a map, how many areas are stale, and the last sync's outcome. Mirrors
// useRepoContext - the Repositories tab reads this one cached answer and it
// polls only while a generation or refresh is in progress.
export function useCodeMap(projectId: number | undefined, enabled = true) {
  return useQuery<ProjectCodeMap>({
    queryKey: ['code-map', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}/code-map`),
    refetchInterval: q => (q.state.data?.running ? 3000 : false),
    enabled: enabled && projectId != null,
  });
}

// The branches a repository offers. The Repositories tab's base-branch picker
// and the footer's branch switcher read this one cached list, so a repo is
// asked for its refs once however many rows are looking at it. Lazy by design:
// `enabled` stays false until something is about to show the list, because
// listing branches shells out to git.
export function useRepoBranches(projectId: number | undefined, repoId: number | undefined, enabled = true) {
  return useQuery<RepoBranches>({
    queryKey: ['repo-branches', projectId, repoId],
    queryFn: () => api.get(`/api/projects/${projectId}/repos/${repoId}/branches`),
    enabled: enabled && projectId != null && repoId != null,
    staleTime: 60_000,
  });
}

// Which branch each of a project's repositories is checked out on right now,
// and whether the caller may move them. Behind the repo status footer shown
// while a project is open; read live from disk, so it is only asked for while
// the footer is actually on screen.
export function useRepoHeads(projectId: number | undefined, enabled = true) {
  return useQuery<ProjectRepoHeads>({
    queryKey: ['repo-heads', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}/repo-heads`),
    enabled: enabled && projectId != null,
    staleTime: 30_000,
  });
}

const DRAFT_PREFIX = 'friday.draft.';

function readDraft(key: string | null, fallback: string): string {
  if (!key) return fallback;
  try {
    const saved = localStorage.getItem(DRAFT_PREFIX + key);
    return saved ?? fallback;
  } catch {
    return fallback;
  }
}

// The one writer for a draft key: an empty value clears it rather than storing
// an empty string, so a cleared draft and one never written read the same way.
// Exported so a caller that has to hand words to a dialog that has not mounted
// yet (useNewTaskForm's restoreBlank) writes through the same path useDraft does.
export function writeDraft(key: string, value: string): void {
  try {
    if (value) localStorage.setItem(DRAFT_PREFIX + key, value);
    else localStorage.removeItem(DRAFT_PREFIX + key);
  } catch {
    /* private mode */
  }
}

// Text typed into an input outlives the component that owns it: closing the
// dialog, switching projects, or navigating away and back all restore exactly
// what was there. Backed by localStorage so a reload does not lose it either.
// Pass a null key to opt an input out (e.g. one already seeded from
// server-persisted state, which would otherwise fight with this).
export function useDraft(key: string | null, fallback = ''): [string, (value: string) => void, () => void] {
  const [value, setValue] = useState(() => readDraft(key, fallback));

  // The key can change without the component remounting (e.g. the same board
  // reused across a project switch), so re-read whenever it does.
  useEffect(() => {
    setValue(readDraft(key, fallback));
    // Only meant to reset when the key itself changes; a caller passing a
    // fresh `fallback` string on some unrelated re-render must not blow away
    // what the person has already typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const set = (next: string) => {
    setValue(next);
    if (key) writeDraft(key, next);
  };

  return [value, set, () => set('')];
}

// Like useDraft, but for a value that has to be stable from the moment it is
// minted, not only from the moment it is edited (task #92: a bucket token that
// files get uploaded against before anything is typed). A second mount before the
// value ever changes must still recover it, so the freshly minted value is
// persisted immediately rather than waiting for a call to the setter.
export function useStickyValue(key: string | null, mint: () => string): [string, (value: string) => void] {
  const mintAndSave = (): string => {
    const fresh = mint();
    if (key) {
      try {
        localStorage.setItem(DRAFT_PREFIX + key, fresh);
      } catch {
        /* private mode */
      }
    }
    return fresh;
  };
  const [value, setValue] = useState(() => {
    const saved = readDraft(key, '');
    return saved || mintAndSave();
  });

  // Without a key there is nothing in storage to recover - the value the
  // component mounted with (from the lazy initializer above) already stands, and
  // re-running mint() here would only replace it with an unrelated fresh one.
  useEffect(() => {
    if (!key) return;
    const saved = readDraft(key, '');
    setValue(saved || mintAndSave());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const set = (next: string) => {
    setValue(next);
    if (!key) return;
    try {
      if (next) localStorage.setItem(DRAFT_PREFIX + key, next);
      else localStorage.removeItem(DRAFT_PREFIX + key);
    } catch {
      /* private mode */
    }
  };

  return [value, set];
}
