import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Secret from 'gi://Secret';
import Soup from 'gi://Soup';
import St from 'gi://St';

import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {EditDialog} from './editDialog.js';
import {_} from './i18n.js';
import {
    HISTORY_DAYS, SECRET_ATTRIBUTES, dayStart, elapsedMs, findRunning, formatClock,
    formatDuration, groupByDay, isRunning, newEntryBody,
} from './lib.js';

const API = 'https://api.track.toggl.com/api/v9';
// Toggl allows as few as 30 requests per hour, so polling stays well below that.
const POLL_SECONDS = 300;
const MENU_REFRESH_MS = 120_000;
const PROJECTS_CACHE_MS = 600_000;

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');
Gio._promisify(Secret, 'password_lookup', 'password_lookup_finish');

// Toggl returns these only when listing entries, not after a change.
function projectMeta(project) {
    return {project_name: project.id ? project.name : null, project_color: project.color};
}

const Indicator = GObject.registerClass(
class TogglIndicator extends PanelMenu.Button {
    _init(openPreferences) {
        super._init(0.5, 'Toggl Track');

        this._entries = [];
        this._projects = null;
        this._projectsLoaded = 0;
        this._error = null;
        this._token = null;
        this._workspaceId = null;
        this._lastRefresh = 0;
        this._tickId = 0;
        this._dialog = null;
        this._queue = Promise.resolve();
        this._cancellable = new Gio.Cancellable();
        this._session = new Soup.Session({timeout: 15});

        this._icon = new St.Icon({style_class: 'system-status-icon toggl-icon'});
        this.add_child(this._icon);
        this.menu.box.add_style_class_name('toggl-menu');

        this._errorItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._errorItem.label.clutter_text.line_wrap = true;
        this.menu.addMenuItem(this._errorItem);

        this._currentSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._currentSection);

        const inputItem = new PopupMenu.PopupBaseMenuItem({activate: false, hover: false, can_focus: false});
        this._input = new St.Entry({
            hint_text: _('What are you working on? (Enter starts)'),
            accessible_name: _('New entry description'),
            can_focus: true,
            x_expand: true,
        });
        this._input.clutter_text.connect('activate', () => {
            const description = this._input.text.trim();
            this._input.text = '';
            this._start({description});
        });
        inputItem.add_child(this._input);
        inputItem.add_child(this._iconButton('list-add-symbolic', _('New entry with details'), () => this._new()));
        this.menu.addMenuItem(inputItem);

        const historyHeader = new PopupMenu.PopupSeparatorMenuItem(_('Last %d days').replace('%d', HISTORY_DAYS));
        this.menu.addMenuItem(historyHeader);
        this._historyBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        this._historyScroll = new St.ScrollView({
            style_class: 'toggl-history',
            hscrollbar_policy: St.PolicyType.NEVER,
            child: this._historyBox,
        });
        const historySection = new PopupMenu.PopupMenuSection();
        historySection.actor.add_child(this._historyScroll);
        this.menu.addMenuItem(historySection);
        this._signedInActors = [this._currentSection.actor, inputItem, historyHeader, historySection.actor];

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction(_('Settings'), openPreferences);

        this.menu.connect('open-state-changed', (_menu, open) => {
            this._stopTick();
            if (!open)
                return;
            this._render();
            this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                this._updateTime();
                return GLib.SOURCE_CONTINUE;
            });
            if (this._error || Date.now() - this._lastRefresh > MENU_REFRESH_MS)
                this._refresh(true);
        });

        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_SECONDS, () => {
            // Without a token only opening the menu retries, so a locked keyring does not prompt repeatedly.
            if (this._token)
                this._refresh(false);
            return GLib.SOURCE_CONTINUE;
        });

        this._render();
        this._refresh(true);
    }

    // Requests run one after another so a slow refresh cannot overwrite a newer change.
    // Resolves to an error text, or null on success.
    _enqueue(task) {
        const run = async () => {
            if (this._cancellable.is_cancelled())
                return null;
            let error = null;
            try {
                await task();
            } catch (e) {
                error = e.message;
            }
            if (this._cancellable.is_cancelled())
                return null;
            this._error = error;
            this._render();
            return error;
        };
        this._queue = this._queue.then(run);
        return this._queue;
    }

    async _loadToken() {
        const schema = Secret.Schema.new('org.gnome.shell.extensions.toggl-track',
            Secret.SchemaFlags.NONE, {service: Secret.SchemaAttributeType.STRING});
        const token = await Secret.password_lookup(schema, SECRET_ATTRIBUTES, this._cancellable);
        if (token !== this._token) {
            this._token = token;
            this._workspaceId = null;
            this._entries = [];
            this._projects = null;
        }
    }

    async _request(method, path, body = null) {
        if (!this._token)
            throw new Error(_('API token is missing. Enter it in Settings.'));

        const message = Soup.Message.new(method, `${API}${path}`);
        const credentials = GLib.base64_encode(new TextEncoder().encode(`${this._token}:api_token`));
        message.request_headers.append('Authorization', `Basic ${credentials}`);
        if (body) {
            message.set_request_body_from_bytes('application/json',
                new GLib.Bytes(new TextEncoder().encode(JSON.stringify(body))));
        }

        const bytes = await this._session.send_and_read_async(
            message, GLib.PRIORITY_DEFAULT, this._cancellable);
        const status = message.get_status();
        // Elsewhere 403 can mean a missing permission for one entry, not a bad token.
        if ((status === 401 || status === 403) && path.startsWith('/me')) {
            this._token = null;
            this._entries = [];
            throw new Error(_('Toggl rejected the API token. Check it in Settings.'));
        }
        if (status === 402 || status === 429)
            throw new Error(_('Toggl API request limit reached. Try again later.'));
        const text = new TextDecoder().decode(bytes.get_data() ?? new Uint8Array());
        if (status < 200 || status > 299)
            throw new Error(`Toggl API: ${status} ${text.slice(0, 120)}`);
        return method === 'DELETE' ? null : JSON.parse(text);
    }

    _refresh(reloadToken) {
        return this._enqueue(async () => {
            if (reloadToken)
                await this._loadToken();
            this._workspaceId ??= (await this._request('GET', '/me')).default_workspace_id;
            const now = new Date();
            const from = encodeURIComponent(dayStart(now, 1 - HISTORY_DAYS).toISOString());
            const to = encodeURIComponent(dayStart(now, 1).toISOString());
            this._entries = await this._request('GET',
                `/me/time_entries?meta=true&start_date=${from}&end_date=${to}`) ?? [];
            this._lastRefresh = Date.now();
        });
    }

    // `start` backdates the entry; by default it starts now.
    _create(source, start = null) {
        return this._enqueue(async () => {
            const workspaceId = source.workspace_id ?? this._workspaceId;
            if (!workspaceId)
                throw new Error(_('Toggl is not loaded yet. Open the menu and try again.'));
            const now = new Date();
            const created = await this._request('POST', `/workspaces/${workspaceId}/time_entries`,
                newEntryBody(source, workspaceId, start ? new Date(start) : now));
            // Toggl stops the previous running entry itself; mirror that without another request.
            for (const entry of this._entries.filter(isRunning)) {
                entry.stop = now.toISOString();
                entry.duration = Math.round(elapsedMs(entry, now) / 1000);
            }
            this._entries.unshift({...created, project_name: source.project_name, project_color: source.project_color});
        });
    }

    async _start(source) {
        const error = await this._create(source);
        if (error) {
            if (!source.id && !this._input.text)
                this._input.text = source.description;
            this._notifyIfClosed(_('Could not start the timer'), error);
        }
    }

    async _stop() {
        const error = await this._enqueue(async () => {
            const running = findRunning(this._entries);
            if (!running)
                return;
            Object.assign(running, await this._request('PATCH',
                `/workspaces/${running.workspace_id}/time_entries/${running.id}/stop`));
        });
        if (error)
            this._notifyIfClosed(_('Could not stop the timer'), error);
    }

    _edit(entry) {
        const path = `/workspaces/${entry.workspace_id}/time_entries/${entry.id}`;
        this._openDialog(entry, (body, project) => this._enqueue(async () => {
            const updated = await this._request('PUT', path, body);
            // A refresh may have replaced the entry objects while the dialog was open.
            const current = this._entries.find(e => e.id === entry.id);
            if (current)
                Object.assign(current, updated, projectMeta(project));
        }), () => this._enqueue(async () => {
            await this._request('DELETE', path);
            this._entries = this._entries.filter(e => e.id !== entry.id);
        }));
    }

    _new() {
        const draft = {
            description: this._input.text.trim(),
            workspace_id: this._workspaceId,
            start: new Date().toISOString(),
            duration: -1,
        };
        this._openDialog(draft, async (body, project) => {
            const error = await this._create({...draft, ...body, ...projectMeta(project)}, body.start);
            if (error)
                return error;
            this._input.text = '';
            // Only Toggl knows where it cut the previous entry when the new one is backdated.
            if (body.start)
                this._refresh(false);
            return null;
        });
    }

    async _openDialog(entry, onSave, onDelete) {
        this.menu.close();
        this._dialog?.destroy();
        const dialog = new EditDialog(entry, onSave, onDelete);
        this._dialog = dialog;
        dialog.connect('destroy', () => {
            if (this._dialog === dialog)
                this._dialog = null;
        });
        dialog.open();

        let error = null;
        if (!this._projects || Date.now() - this._projectsLoaded > PROJECTS_CACHE_MS) {
            error = await this._enqueue(async () => {
                this._projects = await this._request('GET', '/me/projects') ?? [];
                this._projectsLoaded = Date.now();
            });
        }
        if (this._dialog !== dialog)
            return;
        if (error) {
            dialog.showError(`${_('Could not load projects')}: ${error}`);
            return;
        }
        dialog.setProjects((this._projects ?? [])
            .filter(p => p.workspace_id === entry.workspace_id &&
                (p.active !== false || p.id === entry.project_id))
            .sort((a, b) => a.name.localeCompare(b.name)));
    }

    _notifyIfClosed(title, error) {
        if (!this.menu.isOpen)
            Main.notifyError(`Toggl Track: ${title}`, error);
    }

    _render() {
        const running = findRunning(this._entries);
        this._icon.icon_name = running ? 'media-record-symbolic' : 'preferences-system-time-symbolic';
        this._icon.remove_style_class_name(running ? 'toggl-idle' : 'toggl-running');
        this._icon.add_style_class_name(running ? 'toggl-running' : 'toggl-idle');
        this.accessible_name = `Toggl Track: ${running ? _('Timer is running') : _('Timer is not running')}`;

        for (const actor of this._signedInActors)
            actor.visible = !!this._token;
        this._errorItem.visible = !!this._error;
        this._errorItem.label.text = this._error ?? '';

        this._currentSection.actor.destroy_all_children();
        this._timeLabel = null;
        if (running) {
            const {row, time} = this._entryRow(running, `${_('since')} ${formatClock(running.start)}`);
            this._timeLabel = time;
            row.add_child(this._iconButton('media-playback-stop-symbolic', _('Stop'), () => this._stop()));
            this._currentSection.actor.add_child(row);
        } else {
            this._currentSection.actor.add_child(
                new St.Label({text: _('Timer is not running'), style_class: 'toggl-row toggl-sub'}));
        }

        this._historyBox.destroy_all_children();
        const now = new Date();
        for (const group of groupByDay(this._entries, now)) {
            const header = new St.BoxLayout({style_class: 'toggl-day'});
            header.add_child(new St.Label({text: group.label, x_expand: true}));
            header.add_child(new St.Label({text: formatDuration(group.totalMs), style_class: 'toggl-time'}));
            this._historyBox.add_child(header);
            for (const entry of group.entries.filter(e => !isRunning(e))) {
                const {row} = this._entryRow(entry, `${formatClock(entry.start)}–${formatClock(entry.stop)}`);
                row.add_child(this._iconButton('media-playback-start-symbolic', _('Start again'),
                    () => this._start(entry)));
                this._historyBox.add_child(row);
            }
        }
        this._updateTime();
    }

    _entryRow(entry, when) {
        const row = new St.BoxLayout({style_class: 'toggl-row'});
        const texts = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        texts.add_child(new St.Label({text: entry.description || _('(no description)')}));
        texts.add_child(new St.Label({
            text: entry.project_name ? `${entry.project_name} · ${when}` : when,
            style_class: 'toggl-sub',
        }));
        const time = new St.Label({
            text: formatDuration(elapsedMs(entry, new Date())),
            style_class: 'toggl-time',
            y_align: Clutter.ActorAlign.CENTER,
        });
        row.add_child(texts);
        row.add_child(time);
        row.add_child(this._iconButton('document-edit-symbolic', _('Edit'), () => this._edit(entry)));
        return {row, time};
    }

    _iconButton(iconName, label, onClick) {
        const button = new St.Button({
            style_class: 'icon-button flat',
            icon_name: iconName,
            accessible_name: label,
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        button.connect('clicked', onClick);
        button.connect('key-focus-in', () => {
            if (this._historyScroll.contains(button))
                ensureActorVisibleInScrollView(this._historyScroll, button);
        });
        return button;
    }

    _updateTime() {
        const running = findRunning(this._entries);
        if (running && this._timeLabel)
            this._timeLabel.text = formatDuration(elapsedMs(running, new Date()));
    }

    _stopTick() {
        if (this._tickId)
            GLib.source_remove(this._tickId);
        this._tickId = 0;
    }

    destroy() {
        this._cancellable.cancel();
        this._session.abort();
        GLib.source_remove(this._pollId);
        this._dialog?.destroy();
        super.destroy();
        this._stopTick();
    }
});

export default class TogglTrackExtension extends Extension {
    enable() {
        this._indicator = new Indicator(() => this.openPreferences());
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
