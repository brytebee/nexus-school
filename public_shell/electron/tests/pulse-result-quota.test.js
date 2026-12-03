import { describe, it, expect } from 'vitest';
const {
  validateResultScopeAccess,
  formatBlockedResultPrompt,
} = require('../pulse-bot.js');

describe('Pulse Bot — Term-Scoped Free Quota Scope & Prompt Guards', () => {
  const freeFirstTerm = {
    allowed:              true,
    pin_valid:            false,
    free_quota_remaining: 1,
    granted_session:      '2026/2027',
    granted_term:         'First Term',
  };

  it('allows matching granted term and session for free quota', () => {
    expect(validateResultScopeAccess(freeFirstTerm, '2026/2027', 'First Term', 'term')).toEqual({ ok: true });
    expect(validateResultScopeAccess(freeFirstTerm, '2026/2027', 'first  term', 'specific')).toEqual({ ok: true });
  });

  it('blocks Full Academic Year requests when parent only has complimentary term access', () => {
    expect(validateResultScopeAccess(freeFirstTerm, '2026/2027', null, 'year')).toEqual({
      ok: false,
      reason: 'year_not_covered',
    });
  });

  it('blocks mismatched terms or next-term rollout without a paid PIN', () => {
    expect(validateResultScopeAccess(freeFirstTerm, '2026/2027', 'Second Term', 'specific')).toEqual({
      ok: false,
      reason: 'term_mismatch',
    });
    expect(validateResultScopeAccess(freeFirstTerm, '2027/2028', 'First Term', 'term')).toEqual({
      ok: false,
      reason: 'term_mismatch',
    });
  });

  it('always allows any scope or term when parent holds a paid ResultPin', () => {
    const withPin = { allowed: true, pin_valid: true, pin_uses_left: 2 };
    expect(validateResultScopeAccess(withPin, '2026/2027', null, 'year')).toEqual({ ok: true });
    expect(validateResultScopeAccess(withPin, '2027/2028', 'Third Term', 'specific')).toEqual({ ok: true });
  });

  it('formats distinct messages for offline, exhausted quota, and term mismatch', () => {
    expect(formatBlockedResultPrompt({ offline: true })).toContain('network unavailable');
    expect(formatBlockedResultPrompt({ free_exhausted: true, granted_term: 'First Term' })).toContain('used your complimentary');
    expect(
      formatBlockedResultPrompt({
        reason: 'term_mismatch',
        granted_term: 'First Term',
        granted_session: '2026/2027',
      })
    ).toContain('First Term (2026/2027)');
  });
});
