import {LOCALE, _} from './i18n.js';

export const SECRET_ATTRIBUTES = {service: 'toggl-track'};
export const HISTORY_DAYS = 7;

const pad = n => String(n).padStart(2, '0');

export function formatDuration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}

export function formatClock(iso) {
    const date = new Date(iso);
    return `${date.getHours()}:${pad(date.getMinutes())}`;
}

// Toggl marks a running entry with a negative duration.
export function isRunning(entry) {
    return entry.duration < 0;
}

export function findRunning(entries) {
    return entries.find(isRunning) ?? null;
}

export function elapsedMs(entry, now) {
    return isRunning(entry) ? now - Date.parse(entry.start) : entry.duration * 1000;
}

// Local midnight `offset` days from `now`; going through Date keeps DST changes correct.
export function dayStart(now, offset) {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
}

// History by local day of the start, newest first.
export function groupByDay(entries, now) {
    const groups = new Map();
    const from = dayStart(now, 1 - HISTORY_DAYS);
    const sorted = entries
        .filter(e => new Date(e.start) >= from)
        .sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
    for (const entry of sorted) {
        const day = dayStart(new Date(entry.start), 0).getTime();
        if (!groups.has(day))
            groups.set(day, {label: dayLabel(day, now), totalMs: 0, entries: []});
        const group = groups.get(day);
        group.entries.push(entry);
        group.totalMs += elapsedMs(entry, now);
    }
    return [...groups.values()];
}

function dayLabel(day, now) {
    if (day === dayStart(now, 0).getTime())
        return _('Today');
    if (day === dayStart(now, -1).getTime())
        return _('Yesterday');
    return new Date(day).toLocaleDateString(LOCALE, {weekday: 'long', day: 'numeric', month: 'numeric'});
}

export function newEntryBody(source, workspaceId, now) {
    const body = {
        created_with: 'gnome-shell-toggl-track',
        description: source.description ?? '',
        workspace_id: workspaceId,
        start: now.toISOString(),
        duration: -1,
    };
    for (const key of ['project_id', 'task_id', 'tag_ids', 'billable']) {
        if (source[key])
            body[key] = source[key];
    }
    return body;
}

function atClock(text, base) {
    const match = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(text);
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59)
        throw new Error(`${_('Invalid time, use the format 8:15')}: ${text}`);
    return new Date(base.getFullYear(), base.getMonth(), base.getDate(), Number(match[1]), Number(match[2]));
}

// Request body with only the changed fields, so untouched times keep their seconds.
// `form` is {description, projectId, start, stop}; the times are H:MM texts.
export function editBody(entry, form, now) {
    const body = {};
    if (form.description !== (entry.description ?? ''))
        body.description = form.description;
    if (form.projectId !== (entry.project_id ?? null)) {
        body.project_id = form.projectId;
        // A task belongs to its project, so it cannot survive the move.
        if (entry.task_id)
            body.task_id = null;
    }

    const running = isRunning(entry);
    const startChanged = form.start.trim() !== formatClock(entry.start);
    const stopChanged = !running && form.stop.trim() !== formatClock(entry.stop);
    if (!startChanged && !stopChanged)
        return body;

    const start = startChanged ? atClock(form.start, new Date(entry.start)) : new Date(entry.start);
    if (start > now)
        throw new Error(_('Start is in the future.'));
    body.start = start.toISOString();
    if (running) {
        body.duration = -1;
        return body;
    }

    let stop = new Date(entry.stop);
    if (stopChanged) {
        stop = atClock(form.stop, start);
        // An end before the start means the work ran past midnight.
        if (stop < start)
            stop.setDate(stop.getDate() + 1);
    }
    if (stop < start)
        throw new Error(_('End is before the start.'));
    if (stop > now)
        throw new Error(_('End is in the future or before the start.'));
    body.stop = stop.toISOString();
    body.duration = Math.round((stop - start) / 1000);
    return body;
}
