import { describe, expect, it } from 'vitest';
import { formatDuration, formatTokens } from './format';

describe('formatDuration', () => {
  it('shows each unit as before', () => {
    expect(formatDuration(null)).toBe('—');
    expect(formatDuration(Number.NaN)).toBe('—');
    expect(formatDuration(-1)).toBe('0 ms');
    expect(formatDuration(0.4)).toBe('400 ms');
    expect(formatDuration(5)).toBe('5.0 s');
    expect(formatDuration(42)).toBe('42 s');
    expect(formatDuration(125)).toBe('2m 05s');
    expect(formatDuration(3900)).toBe('1h 05m');
  });

  it('rounds first, then splits: a value that rounds up to the next unit is shown in that unit', () => {
    expect(formatDuration(0.9996)).toBe('1.0 s');
    expect(formatDuration(9.96)).toBe('10 s');
    expect(formatDuration(59.7)).toBe('1m 00s');
    expect(formatDuration(119.6)).toBe('2m 00s');
    expect(formatDuration(3599.4)).toBe('59m 59s');
    expect(formatDuration(3599.6)).toBe('1h 00m');
    expect(formatDuration(7199.9)).toBe('2h 00m');
  });
});

describe('formatTokens', () => {
  it('shows each unit as before', () => {
    expect(formatTokens(null)).toBe('—');
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(1200)).toBe('1.2k');
    expect(formatTokens(42_000)).toBe('42k');
    expect(formatTokens(1_250_000)).toBe('1.25M');
  });

  it('switches unit when rounding reaches the next one', () => {
    expect(formatTokens(9_960)).toBe('10k');
    expect(formatTokens(999_499)).toBe('999k');
    expect(formatTokens(999_950)).toBe('1.00M');
  });
});
