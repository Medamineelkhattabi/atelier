import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import type { RunEvent } from '../../api/types';
import { event, renderWithProviders } from '../../test/utils';
import { AGENTS } from './__fixtures__/hiringTask';
import { ActivityFeed, keyed } from './ActivityFeed';
import type { ActivityContext, ActivityItem } from './activity';

const CONTEXT: ActivityContext = { rootRunId: 'root1', names: AGENTS, rootAgentId: 'orchestrator' };

/** One activity line per event: the owner pauses and resumes, again and again. */
const toggles = (count: number): RunEvent[] =>
  Array.from({ length: count }, (_, i) => event(i % 2 ? 'run.unpaused' : 'run.paused', 'user', {}, { run_id: 'root1', root_run_id: 'root1', id: i + 1, seq: i + 1 }));

describe('ActivityFeed', () => {
  it('keeps every row in place when a new event arrives past the visible page (screen readers do not read it all again)', () => {
    const events = toggles(61);
    const view = renderWithProviders(<ActivityFeed events={events} context={CONTEXT} />);
    const rows = () => within(screen.getByRole('log', { name: 'Activity' })).getAllByRole('listitem');
    expect(rows()).toHaveLength(60);
    const before = rows();

    view.rerender(<ActivityFeed events={[...events, ...toggles(62).slice(61)]} context={CONTEXT} />);
    const after = rows();
    expect(after).toHaveLength(60);
    // The oldest visible row left; every other row is the very same element, one place up; the new one is last.
    expect(before[0]).not.toBeInTheDocument();
    for (let i = 1; i < 60; i += 1) expect(after[i - 1]).toBe(before[i]);
    expect(screen.getByRole('button', { name: 'Show earlier activity (2)' })).toBeInTheDocument();
  });
});

describe('keyed', () => {
  it("keys each item by its event's id, and its rank when an event gives several", () => {
    const item = (id: number) => ({ id, ts: '', kind: 'message', actor: null, text: '', everyAction: false }) as ActivityItem;
    expect(keyed([item(4), item(5), item(5), item(7)]).map((k) => k.key)).toEqual(['4', '5', '5.1', '7']);
  });
});
