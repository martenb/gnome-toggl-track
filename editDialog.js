import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';

import {_} from './i18n.js';
import {editBody, formatClock, isRunning} from './lib.js';

function projectLabel(project) {
    return project.client_name ? `${project.name} (${project.client_name})` : project.name;
}

const NO_PROJECT = {id: null, name: _('No project')};

export const EditDialog = GObject.registerClass(
class TogglEditDialog extends ModalDialog.ModalDialog {
    // onSave(body, project) and onDelete() resolve to an error text, or null on success.
    // Without onDelete the dialog starts a new entry.
    _init(entry, onSave, onDelete = null) {
        super._init();
        this._entry = entry;
        this._onSave = onSave;
        this._onDelete = onDelete;
        this._project = entry.project_id
            ? {id: entry.project_id, name: entry.project_name ?? _('Current project'), color: entry.project_color}
            : NO_PROJECT;
        this._projectRows = [];
        this._closed = false;
        this.connect('closed', () => (this._closed = true));
        this.connect('destroy', () => (this._closed = true));

        const box = new St.BoxLayout({
            style_class: 'toggl-dialog',
            orientation: Clutter.Orientation.VERTICAL,
        });
        this.contentLayout.add_child(box);
        box.add_child(new St.Label({text: onDelete ? _('Edit time entry') : _('New time entry'), style_class: 'toggl-title'}));

        this._description = this._addField(box, _('Description'), entry.description ?? '');

        const times = new St.BoxLayout({style_class: 'toggl-times'});
        box.add_child(times);
        this._start = this._addField(times, _('Start'), formatClock(entry.start));
        if (!isRunning(entry))
            this._stop = this._addField(times, _('End'), formatClock(entry.stop));

        this._addProjectPicker(box);
        this.setProjects([]);

        this._errorLabel = new St.Label({style_class: 'toggl-error', visible: false});
        this._errorLabel.clutter_text.line_wrap = true;
        box.add_child(this._errorLabel);

        this._showButtons();
        this.setInitialKeyFocus(this._description);
    }

    _addField(parent, label, text) {
        const field = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        field.add_child(new St.Label({text: label, style_class: 'toggl-sub'}));
        const input = new St.Entry({text, accessible_name: label, can_focus: true, x_expand: true});
        input.clutter_text.connect('activate', () => this._save());
        field.add_child(input);
        parent.add_child(field);
        return input;
    }

    // A field with the chosen project that expands into a searchable list.
    _addProjectPicker(parent) {
        const field = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        field.add_child(new St.Label({text: _('Project'), style_class: 'toggl-sub'}));
        this._projectButton = new St.Button({style_class: 'toggl-select', can_focus: true, x_expand: true});
        this._projectButton.connect('clicked', () => this._togglePicker(!this._picker.visible));
        field.add_child(this._projectButton);
        parent.add_child(field);

        this._picker = new St.BoxLayout({
            style_class: 'toggl-picker',
            orientation: Clutter.Orientation.VERTICAL,
            visible: false,
        });
        this._filter = new St.Entry({
            hint_text: _('Search projects'),
            accessible_name: _('Search projects'),
            can_focus: true,
            x_expand: true,
        });
        this._filter.clutter_text.connect('text-changed', () => this._applyFilter());
        this._filter.clutter_text.connect('activate', () => {
            const first = this._projectRows.find(row => row.visible);
            if (first)
                this._selectProject(first.project);
        });
        this._picker.add_child(this._filter);

        this._projectBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        this._projectScroll = new St.ScrollView({
            style_class: 'toggl-projects',
            hscrollbar_policy: St.PolicyType.NEVER,
            child: this._projectBox,
        });
        this._picker.add_child(this._projectScroll);
        this._noMatch = new St.Label({text: _('No matching project'), style_class: 'toggl-project toggl-sub'});
        this._picker.add_child(this._noMatch);
        parent.add_child(this._picker);
    }

    // Not a button `key`: that would close the dialog even while the list is open.
    vfunc_key_press_event(event) {
        if (event.get_key_symbol() !== Clutter.KEY_Escape)
            return super.vfunc_key_press_event(event);
        if (this._picker.visible)
            this._togglePicker(false);
        else if (this._confirming)
            this._showButtons();
        else
            this.close();
        return Clutter.EVENT_STOP;
    }

    _togglePicker(open) {
        this._picker.visible = open;
        this._filter.text = '';
        (open ? this._filter : this._projectButton).grab_key_focus();
    }

    _selectProject(project) {
        this._project = project;
        this._markSelected();
        this._togglePicker(false);
    }

    setProjects(projects) {
        if (this._closed)
            return;
        const list = [NO_PROJECT, ...projects];
        // Take the loaded details of the chosen project, or keep it when Toggl did not list it.
        const loaded = list.find(p => p.id === this._project.id);
        if (loaded)
            this._project = loaded;
        else
            list.splice(1, 0, this._project);

        this._projectBox.destroy_all_children();
        this._projectRows = list.map(project => {
            const row = new St.Button({style_class: 'toggl-project', can_focus: true, x_expand: true});
            row.project = project;
            row.check = new St.Icon({icon_name: 'object-select-symbolic', style_class: 'toggl-check'});
            row.set_child(this._projectContent(project, row.check));
            row.accessible_name = projectLabel(project);
            row.connect('clicked', () => this._selectProject(project));
            row.connect('key-focus-in', () => ensureActorVisibleInScrollView(this._projectScroll, row));
            this._projectBox.add_child(row);
            return row;
        });
        this._markSelected();
        this._applyFilter();
    }

    _projectContent(project, endIcon) {
        const content = new St.BoxLayout({style_class: 'toggl-project-content', x_expand: true});
        // The colour comes from the server and goes into a style string.
        const color = /^#[0-9a-f]{6}$/i.test(project.color ?? '') ? project.color : 'rgba(128, 128, 128, 0.6)';
        content.add_child(new St.Widget({
            style_class: 'toggl-dot',
            style: `background-color: ${color};`,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        content.add_child(new St.Label({text: project.name, y_align: Clutter.ActorAlign.CENTER}));
        content.add_child(new St.Label({
            text: project.client_name ?? '',
            style_class: 'toggl-sub',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        content.add_child(endIcon);
        return content;
    }

    showError(text) {
        if (this._closed)
            return;
        this._errorLabel.text = text;
        this._errorLabel.visible = true;
    }

    _markSelected() {
        this._projectButton.set_child(this._projectContent(this._project,
            new St.Icon({icon_name: 'pan-down-symbolic', style_class: 'toggl-check'})));
        this._projectButton.accessible_name = `${_('Project')}: ${projectLabel(this._project)}`;
        for (const row of this._projectRows)
            row.check.opacity = row.project.id === this._project.id ? 255 : 0;
    }

    _applyFilter() {
        const needle = this._filter.text.trim().toLowerCase();
        for (const row of this._projectRows)
            row.visible = projectLabel(row.project).toLowerCase().includes(needle);
        this._noMatch.visible = !this._projectRows.some(row => row.visible);
    }

    async _save() {
        if (this._saving)
            return;
        let body;
        try {
            body = editBody(this._entry, {
                description: this._description.text.trim(),
                projectId: this._project.id,
                start: this._start.text,
                stop: this._stop?.text,
            }, new Date());
        } catch (e) {
            this.showError(e.message);
            return;
        }
        if (this._onDelete && Object.keys(body).length === 0) {
            this.close();
            return;
        }

        await this._submit(() => this._onSave(body, this._project));
    }

    async _submit(action) {
        if (this._saving)
            return;
        this._saving = true;
        const error = await action();
        this._saving = false;
        if (error)
            this.showError(error);
        else if (!this._closed)
            this.close();
    }

    _showButtons() {
        this._confirming = false;
        this._errorLabel.visible = false;
        const buttons = [
            {label: _('Cancel'), action: () => this.close()},
            {label: this._onDelete ? _('Save') : _('Start timer'), action: () => this._save(), default: true},
        ];
        if (this._onDelete)
            buttons.unshift({label: _('Delete'), action: () => this._confirmDelete()});
        this.setButtons(buttons);
    }

    _confirmDelete() {
        this._confirming = true;
        this.showError(_('Delete this entry? This cannot be undone.'));
        // Delete moves from the left to the right, so a double click cannot confirm it.
        this.setButtons([
            {label: _('Back'), action: () => this._showButtons(), default: true},
            {label: _('Delete'), action: () => this._submit(this._onDelete)},
        ]);
    }
});
