import { EFFORT_LEVELS, type EffortLevel } from '@friday/shared';

// Reading a task's effort level back off a row, a request or an agent's answer.
// The column is a plain TEXT with a default, so every read has to narrow it, and
// anything that is not one of the three means "nobody chose one" - which is what
// standard is. Kept in its own module so both services/tasks.ts (the public task
// shape) and services/runner/rungs.ts (the shift) can use it without either
// importing the other.

export function asEffortLevel(value: unknown, fallback: EffortLevel = 'standard'): EffortLevel {
  const level = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return (EFFORT_LEVELS as readonly string[]).includes(level) ? (level as EffortLevel) : fallback;
}
