import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import Secret from 'gi://Secret';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {_} from './i18n.js';
import {SECRET_ATTRIBUTES} from './lib.js';

Gio._promisify(Secret, 'password_store', 'password_store_finish');
Gio._promisify(Secret, 'password_clear', 'password_clear_finish');

export default class TogglTrackPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup({
            title: _('Account'),
            description: _('The token is stored in the GNOME keyring. Saving an empty value deletes it.'),
        });
        const row = new Adw.PasswordEntryRow({title: 'API token', show_apply_button: true});
        row.connect('apply', () => this._save(window, row.text.trim()));
        group.add(row);

        const link = new Adw.ActionRow({
            title: _('Where to find the token'),
            subtitle: _('Toggl Track profile, at the very bottom'),
            activatable: true,
        });
        link.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic'}));
        link.connect('activated', () =>
            new Gtk.UriLauncher({uri: 'https://track.toggl.com/profile'}).launch(window, null, null));
        group.add(link);

        page.add(group);
        window.add(page);
    }

    async _save(window, token) {
        const schema = Secret.Schema.new('org.gnome.shell.extensions.toggl-track',
            Secret.SchemaFlags.NONE, {service: Secret.SchemaAttributeType.STRING});
        let title;
        try {
            if (token) {
                await Secret.password_store(schema, SECRET_ATTRIBUTES,
                    Secret.COLLECTION_DEFAULT, 'Toggl Track API token', token, null);
                title = _('Saved. Open the Toggl menu in the top bar.');
            } else {
                await Secret.password_clear(schema, SECRET_ATTRIBUTES, null);
                title = _('Token deleted.');
            }
        } catch (e) {
            title = `${_('Saving failed')}: ${e.message}`;
        }
        window.add_toast(new Adw.Toast({title}));
    }
}
