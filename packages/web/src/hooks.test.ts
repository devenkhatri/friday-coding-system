import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useDraft } from './hooks';

// Task #74: useDraft is what makes a typed-but-not-submitted input survive closing
// its tab, switching projects, and coming back. It is a thin localStorage-backed
// useState, so its edge cases (missing key, key changing under a mounted component,
// clearing) are worth covering directly rather than only through the components
// that happen to use it.

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe('useDraft', () => {
  it('starts from the fallback when nothing is saved yet', () => {
    const { result } = renderHook(() => useDraft('task-new:7:root:title', 'default'));
    expect(result.current[0]).toBe('default');
  });

  it('starts from whatever is already saved under the key, ignoring the fallback', () => {
    localStorage.setItem('friday.draft.task-new:7:root:title', 'saved earlier');
    const { result } = renderHook(() => useDraft('task-new:7:root:title', 'default'));
    expect(result.current[0]).toBe('saved earlier');
  });

  it('persists what is set, so a fresh hook instance on the same key picks it up', () => {
    const { result, unmount } = renderHook(() => useDraft('task-new:7:root:title'));
    act(() => result.current[1]('login broken'));
    expect(result.current[0]).toBe('login broken');
    unmount();

    const { result: second } = renderHook(() => useDraft('task-new:7:root:title'));
    expect(second.current[0]).toBe('login broken');
  });

  it('removes the storage entry once the value is set back to empty', () => {
    const { result } = renderHook(() => useDraft('task-new:7:root:title'));
    act(() => result.current[1]('login broken'));
    expect(localStorage.getItem('friday.draft.task-new:7:root:title')).toBe('login broken');

    act(() => result.current[1](''));
    expect(localStorage.getItem('friday.draft.task-new:7:root:title')).toBeNull();
  });

  it('clear() resets the value and drops the storage entry', () => {
    const { result } = renderHook(() => useDraft('task-new:7:root:title'));
    act(() => result.current[1]('login broken'));

    act(() => result.current[2]());
    expect(result.current[0]).toBe('');
    expect(localStorage.getItem('friday.draft.task-new:7:root:title')).toBeNull();
  });

  it('keeps two keys independent', () => {
    const a = renderHook(() => useDraft('task-new:7:root:title'));
    const b = renderHook(() => useDraft('task-new:7:root:description'));
    act(() => a.result.current[1]('title text'));
    act(() => b.result.current[1]('description text'));

    expect(a.result.current[0]).toBe('title text');
    expect(b.result.current[0]).toBe('description text');
  });

  it('re-reads from storage when the key itself changes under a mounted component', () => {
    localStorage.setItem('friday.draft.task-new:7:5:title', 'subtask draft');
    const { result, rerender } = renderHook(({ key }) => useDraft(key), {
      initialProps: { key: 'task-new:7:root:title' },
    });
    expect(result.current[0]).toBe('');

    rerender({ key: 'task-new:7:5:title' });
    expect(result.current[0]).toBe('subtask draft');
  });

  it('never touches localStorage when the key is null, acting as plain in-memory state', () => {
    const { result } = renderHook(() => useDraft(null, 'seeded'));
    expect(result.current[0]).toBe('seeded');

    act(() => result.current[1]('typed but not persisted'));
    expect(result.current[0]).toBe('typed but not persisted');
    expect(localStorage.length).toBe(0);
  });
});
