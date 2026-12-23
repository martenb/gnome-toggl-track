// Run: gjs -m test.js
import {editBody, elapsedMs, findRunning, formatClock, formatDuration, groupByDay, newEntryBody} from './lib.js';
import {_} from './i18n.js';

function eq(actual, expected) {
    const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
    if (a !== b)
        throw new Error(`expected ${b}, got ${a}`);
}
function throws(fn) {
    try {
        fn();
    } catch {
        return;
    }
    throw new Error('expected an error');
}
// Local times, so the test does not depend on the time zone.
const at = (day, h, m, s = 0) => new Date(2026, 0, day, h, m, s).toISOString();
const now = new Date(2026, 0, 10, 12, 0);

eq(formatDuration(-5), '0:00:00');
eq(formatDuration(100 * 3_600_000), '100:00:00');
eq(formatClock(at(1, 8, 5)), '8:05');

const entries = [
    {id: 1, start: at(9, 8, 0), stop: at(9, 9, 0), duration: 3600},
    {id: 2, start: at(10, 11, 0), duration: -1},
    {id: 3, start: at(10, 8, 0), stop: at(10, 8, 30), duration: 1800},
    {id: 4, start: at(4, 0, 0), stop: at(4, 0, 1), duration: 60},
    {id: 5, start: at(3, 23, 59), stop: at(4, 0, 1), duration: 120},
];
eq(findRunning(entries).id, 2);
eq(elapsedMs(entries[1], now), 3_600_000);
const groups = groupByDay(entries, now);
eq(groups.map(g => g.entries.map(e => e.id)), [[2, 3], [1], [4]]);
eq(groups.slice(0, 2).map(g => [g.label, g.totalMs]), [[_('Today'), 5_400_000], [_('Yesterday'), 3_600_000]]);

eq(newEntryBody({description: 'x', project_id: 7, billable: false, id: 9}, 5, new Date(0)), {
    created_with: 'gnome-shell-toggl-track', description: 'x', workspace_id: 5,
    start: '1970-01-01T00:00:00.000Z', duration: -1, project_id: 7,
});

const entry = {description: 'a', project_id: 7, task_id: 3, start: at(9, 8, 0, 30), stop: at(9, 9, 0, 10), duration: 3580};
const form = {description: 'a', projectId: 7, start: '8:00', stop: '9:00'};
eq(editBody(entry, form, now), {});
eq(editBody(entry, {...form, description: 'b', projectId: null}, now), {description: 'b', project_id: null, task_id: null});
eq(editBody(entry, {...form, start: '7:30'}, now), {start: at(9, 7, 30), stop: at(9, 9, 0, 10), duration: 5410});
eq(editBody(entry, {...form, stop: '1:00'}, now), {start: at(9, 8, 0, 30), stop: at(10, 1, 0), duration: 61170});
throws(() => editBody(entry, {...form, start: '9:30'}, now));
throws(() => editBody(entry, {...form, start: '25:00'}, now));
throws(() => editBody(entry, {...form, stop: 'x'}, now));
throws(() => editBody({...entry, start: at(10, 8, 0), stop: at(10, 9, 0)}, {...form, stop: '13:00'}, now));
const running = {description: '', start: at(10, 11, 0), duration: -1};
eq(editBody(running, {description: '', projectId: null, start: '10:45'}, now), {start: at(10, 10, 45), duration: -1});
throws(() => editBody(running, {description: '', projectId: null, start: '12:30'}, now));
print('OK');
