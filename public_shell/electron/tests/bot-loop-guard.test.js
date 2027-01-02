import { describe, expect, it } from 'vitest';
import { BotLoopGuard, PAUSE_MESSAGE } from '../src/lib/botLoopGuard.js';

describe('Desktop BotLoopGuard', () => {
  it('pauses on 4th identical repeat, drops 5th+, and resumes on different message', () => {
    const guard = new BotLoopGuard();
    const t0 = 1_700_000_000_000;
    const text = 'Please enter a valid 10-digit account number';

    expect(guard.checkIncoming({ schoolId: 'local', senderPhone: '8030000803', text, now: t0 }).action).toBe('allow');
    expect(guard.checkIncoming({ schoolId: 'local', senderPhone: '8030000803', text, now: t0 + 5000 }).action).toBe('allow');
    expect(guard.checkIncoming({ schoolId: 'local', senderPhone: '8030000803', text, now: t0 + 10000 }).action).toBe('allow');

    const paused = guard.checkIncoming({ schoolId: 'local', senderPhone: '8030000803', text, now: t0 + 15000 });
    expect(paused.action).toBe('pause_notice');
    expect(paused.reply).toBe(PAUSE_MESSAGE);

    expect(guard.checkIncoming({ schoolId: 'local', senderPhone: '8030000803', text, now: t0 + 20000 }).action).toBe('drop');
    expect(guard.checkIncoming({ schoolId: 'local', senderPhone: '8030000803', text: 'HELP', now: t0 + 25000 })).toEqual({
      action: 'allow',
      resumed: true,
    });
  });

  it('detects alternating A-B loops and exempts registered menu keys up to 5x', () => {
    const guard = new BotLoopGuard();
    const t0 = 1_700_000_000_000;

    expect(guard.checkIncoming({ schoolId: 'local', senderPhone: '8090001111', text: 'A', now: t0 }).action).toBe('allow');
    expect(guard.checkIncoming({ schoolId: 'local', senderPhone: '8090001111', text: 'B', now: t0 + 3000 }).action).toBe('allow');
    expect(guard.checkIncoming({ schoolId: 'local', senderPhone: '8090001111', text: 'A', now: t0 + 6000 }).action).toBe('allow');
    expect(guard.checkIncoming({ schoolId: 'local', senderPhone: '8090001111', text: 'B', now: t0 + 9000 }).action).toBe('pause_notice');

    for (let i = 1; i <= 5; i++) {
      expect(
        guard.checkIncoming({ schoolId: 'local', senderPhone: '7066324306', text: '1', isRegistered: true, now: t0 + i * 5000 }).action
      ).toBe('allow');
    }
    expect(
      guard.checkIncoming({ schoolId: 'local', senderPhone: '7066324306', text: '1', isRegistered: true, now: t0 + 30000 }).action
    ).toBe('pause_notice');
  });
});
