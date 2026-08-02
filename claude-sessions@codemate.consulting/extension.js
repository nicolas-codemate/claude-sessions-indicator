import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

// The refresh cadence follows the panel: a session that works or waits can change on its
// own, so it is polled often; once everything is at rest nothing moves without the user,
// and the slower beat spares the battery the cost of respawning the collector.
const REFRESH_ACTIVE_SECONDS = 2;
const REFRESH_IDLE_SECONDS = 10;
const FRAME_INTERVAL_MS = 450;

// Two-frame loops per mood. Measured on the rendered 18px icon: the swinging gaze
// changes 84 pixels, the stepping legs 28. Sleeping holds still, which is the point.
const FRAMES = {
    working: ['working', 'walking'],
    asking: ['asking', 'askingAlt'],
};

// Ordered worst-first: the panel reflects the most demanding session. `row` tints the
// whole line, and only the states that are waiting on the user carry one: a tint on every
// row would be wallpaper rather than a signal.
const STATES = {
    // "waiting" is an interactive session stopped on a question or a permission prompt;
    // "blocked" is its background equivalent. Both are the reason this indicator exists.
    waiting: {glyph: '●', label: 'attend ta réponse', css: 'claude-attention', rank: 0, icon: 'asking', row: 'claude-row-attention'},
    blocked: {glyph: '●', label: 'attend ta réponse', css: 'claude-attention', rank: 0, icon: 'asking', row: 'claude-row-attention'},
    failed: {glyph: '●', label: 'en échec', css: 'claude-failed', rank: 1, icon: 'asking', row: 'claude-row-failed'},
    busy: {glyph: '◐', label: 'travaille', css: 'claude-busy', rank: 2, icon: 'working'},
    running: {glyph: '◐', label: 'travaille', css: 'claude-busy', rank: 2, icon: 'working'},
    // `claude -p` runs are listed as interactive but report neither status nor state.
    headless: {glyph: '▪', label: 'headless (-p)', css: 'claude-busy', rank: 3, icon: 'working'},
    completed: {glyph: '○', label: 'terminée', css: 'claude-done', rank: 4, icon: 'sleeping'},
    idle: {glyph: '○', label: 'au repos', css: 'claude-idle', rank: 5, icon: 'sleeping'},
    stopped: {glyph: '○', label: 'arrêtée', css: 'claude-idle', rank: 6, icon: 'sleeping'},
};

const UNKNOWN_STATE = {glyph: '○', label: 'état inconnu', css: 'claude-idle', rank: 7, icon: 'sleeping'};
const DORMANT_STATE = {glyph: '○', label: 'en sommeil', css: 'claude-idle', rank: 8, icon: 'sleeping'};

const DORMANT_AFTER_MS = 24 * 60 * 60 * 1000;

// The notification sound says a session stopped working, not which one. Past this delay
// the question is no longer being asked, so the answer stops being highlighted.
const UNREAD_WINDOW_MS = 10 * 60 * 1000;

// A background session keeps its last state on disk once its process is gone, so one
// blocked weeks ago still reads "blocked". Past a day without an update it stops
// deserving the panel's attention colour.
function isDormant(session) {
    return session.kind === 'background'
        && session.updatedAt > 0
        && Date.now() - session.updatedAt > DORMANT_AFTER_MS;
}

function sessionAppearance(session) {
    if (isDormant(session))
        return DORMANT_STATE;
    return STATES[session.state] ?? UNKNOWN_STATE;
}

// The states drawn with the working mascot are exactly those where the session advances
// on its own, so leaving that group is what "it finished" means.
function isWorking(session) {
    return sessionAppearance(session).icon === 'working';
}

// A background session may have no transcript to date, and then only its job state does.
function lastSeen(session) {
    return session.lastActivity || session.updatedAt || 0;
}

// The panel's colour and mood already carry the most demanding state, so the count
// beside them reads as how many sessions are in that state out of how many live, not a
// bare total that looked the same whether one of three was working or all three were.
function panelCount(total, demanding, needsAnswer) {
    if (!total)
        return '0';
    const count = demanding === total ? `${total}` : `${demanding}/${total}`;
    return needsAnswer ? `? ${count}` : count;
}

function formatAge(timestamp) {
    const minutes = Math.floor((Date.now() - timestamp) / 60000);
    if (minutes < 1)
        return 'à l\'instant';
    if (minutes < 60)
        return `il y a ${minutes} min`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24)
        return `il y a ${hours} h`;
    const days = Math.floor(hours / 24);
    return `il y a ${days} jour${days > 1 ? 's' : ''}`;
}

function shortenPath(path) {
    const home = GLib.get_home_dir();
    return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

function rowTitle(session) {
    return session.title || session.name || session.id.slice(0, 8);
}

// Only background sessions get their kind spelled out; a terminal one is the default and
// saying so on every row would just cost width. The age carries no glyph either: a clock
// face shrunk to a menu line is a smudge, and "il y a 5 min" needs no label anyway.
function rowDetail(session, state) {
    const parts = session.kind === 'background' ? [state.label, 'arrière-plan'] : [state.label];
    const activity = lastSeen(session);
    if (activity > 0)
        parts.push(formatAge(activity));
    if (session.model)
        parts.push(session.model);
    return parts.join(' · ');
}

// What a row is built out of, as opposed to what it currently says. Two lists sharing a
// shape hold the same actors in the same order, so one can be written over the other
// instead of replacing it.
function rowShape(session) {
    return [session.id, session.kind, session.shellPid, session.branch,
        session.isWorktree ? session.mainRepo : ''].join(':');
}

const ClaudeSessionsIndicator = GObject.registerClass(
class ClaudeSessionsIndicator extends PanelMenu.Button {
    _init(collectorPath, closerPath, projectsPath, accentPath, iconDir) {
        super._init(0.0, 'Claude Sessions');

        this._collectorPath = collectorPath;
        this._closerPath = closerPath;
        this._projectsPath = projectsPath;
        this._recentProjects = [];
        this._accentPath = accentPath;
        this._accent = null;
        this._pulsing = false;
        this._frameTimeoutId = 0;
        this._frameIndex = 0;
        this._frameKeys = null;
        this._claudeBin = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'claude']);
        this._timeoutId = 0;
        this._cancellable = null;
        // Only a transition seen between two polls counts, so a reload never highlights
        // a session that finished hours ago.
        this._workingSessionIds = new Set();
        this._unreadFinished = new Map();
        this._menuShape = null;
        this._rows = [];

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});

        // Claude Code's mascot in three moods. Symbolic, so each also takes the state
        // colour from CSS; shape and colour then say the same thing twice.
        this._gicons = {
            working: Gio.icon_new_for_string(GLib.build_filenamev([iconDir, 'claude-code-symbolic.svg'])),
            walking: Gio.icon_new_for_string(GLib.build_filenamev([iconDir, 'claude-code-walking-symbolic.svg'])),
            askingAlt: Gio.icon_new_for_string(GLib.build_filenamev([iconDir, 'claude-code-asking-alt-symbolic.svg'])),
            sleeping: Gio.icon_new_for_string(GLib.build_filenamev([iconDir, 'claude-code-sleeping-symbolic.svg'])),
            asking: Gio.icon_new_for_string(GLib.build_filenamev([iconDir, 'claude-code-asking-symbolic.svg'])),
        };

        this._icon = new St.Icon({
            gicon: this._gicons.sleeping,
            style_class: 'claude-panel-icon claude-idle',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(this._icon);

        this._panelLabel = new St.Label({
            text: '0',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'claude-panel-label claude-idle',
        });
        box.add_child(this._panelLabel);

        this.add_child(box);

        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen) {
                this._refresh();
                this._refreshProjects();
                return;
            }
            // The menu was the answer to "which ones finished?": once seen, they are read.
            this._unreadFinished.clear();
        });

        this._intervalSeconds = 0;
        this._refresh();
        this._refreshProjects();
        this._readAccent();
        // Starts fast so the first state shows quickly; _render settles the cadence once
        // it knows whether anything is actually moving.
        this._applyCadence(REFRESH_ACTIVE_SECONDS);
    }

    // Rearms the poll only when the cadence actually changes, so a steady state keeps its
    // one timer rather than tearing it down and rebuilding it every render.
    _applyCadence(seconds) {
        if (seconds === this._intervalSeconds)
            return;
        this._intervalSeconds = seconds;

        if (this._timeoutId)
            GLib.Source.remove(this._timeoutId);

        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    // The collector shells out to `claude agents --json` and reads transcript tails,
    // so it always runs off the compositor thread.
    _refresh() {
        if (this._cancellable)
            return;

        this._cancellable = new Gio.Cancellable();
        let proc;
        try {
            proc = Gio.Subprocess.new([this._collectorPath], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (error) {
            this._cancellable = null;
            this._render([], `collecteur introuvable : ${error.message}`);
            return;
        }

        proc.communicate_utf8_async(null, this._cancellable, (source, result) => {
            this._cancellable = null;
            try {
                const [, stdout] = source.communicate_utf8_finish(result);
                this._render(JSON.parse(stdout || '[]'), null);
            } catch (error) {
                this._render([], `lecture impossible : ${error.message}`);
            }
        });
    }

    // The last session to leave the working group is the one the notification was about.
    _trackFinished(sessions) {
        const now = Date.now();
        const working = new Set();

        for (const session of sessions) {
            if (isWorking(session)) {
                working.add(session.id);
                this._unreadFinished.delete(session.id);
            } else if (this._workingSessionIds.has(session.id)) {
                this._unreadFinished.set(session.id, now);
            }
        }
        this._workingSessionIds = working;

        const live = new Set(sessions.map(session => session.id));
        for (const [id, at] of this._unreadFinished) {
            if (!live.has(id) || now - at > UNREAD_WINDOW_MS)
                this._unreadFinished.delete(id);
        }
    }

    _render(sessions, errorMessage) {
        this._trackFinished(sessions);

        // Unread rows lead whatever their state: after the notification they are what is
        // being looked for. Among them, and below them, the most demanding state comes
        // first and the freshest session breaks the tie.
        const unread = session => (this._unreadFinished.has(session.id) ? 0 : 1);
        sessions.sort((a, b) =>
            unread(a) - unread(b)
            || sessionAppearance(a).rank - sessionAppearance(b).rank
            || lastSeen(b) - lastSeen(a));

        // Taken over the whole list, since the first row is the session that just
        // finished rather than the most demanding one.
        const worst = sessions.length
            ? sessions.map(sessionAppearance).reduce((best, other) => (other.rank < best.rank ? other : best))
            : UNKNOWN_STATE;
        // Counted by tone, not by state: `busy`, `running` and a headless `-p` run all
        // paint the panel the same blue, so the count has to treat them as one group or
        // it would contradict the colour it sits next to.
        const demanding = sessions.filter(s => sessionAppearance(s).css === worst.css).length;
        const needsAnswer = worst.css === STATES.waiting.css;

        const tone = sessions.length ? worst.css : 'claude-idle';
        this._baseIcon = sessions.length ? worst.icon : 'sleeping';
        this._icon.gicon = this._gicons[this._baseIcon];
        this._setPulsing(needsAnswer);
        // An animated mood is exactly a session that can change on its own, so the same
        // signal that drives the legs also picks the poll cadence.
        const frames = FRAMES[this._baseIcon] ?? null;
        this._setFrames(frames);
        this._applyCadence(frames ? REFRESH_ACTIVE_SECONDS : REFRESH_IDLE_SECONDS);
        this._icon.style_class = `claude-panel-icon ${tone}`;
        this._panelLabel.style_class = `claude-panel-label ${tone}`;
        // The question mark lives in the label: drawn into the 16px mascot it is an
        // unreadable speck, as a rendering at real size showed.
        this._panelLabel.text = panelCount(sessions.length, demanding, needsAnswer);

        // Rebuilding the menu on every poll made it flicker, and collapsed the open
        // "Nouvelle session" submenu just as it was being used. Only a change in the
        // list's shape rebuilds it now; a row that merely reads differently is rewritten
        // where it stands.
        const shape = errorMessage ?? sessions.map(rowShape).join('|');
        if (shape === this._menuShape) {
            sessions.forEach((session, index) => this._refreshRow(this._rows[index], session));
            return;
        }
        this._menuShape = shape;
        this._rows = [];

        this.menu.removeAll();

        if (errorMessage)
            this.menu.addMenuItem(new PopupMenu.PopupMenuItem(errorMessage, {reactive: false}));
        else if (!sessions.length)
            this.menu.addMenuItem(new PopupMenu.PopupMenuItem('Aucune session Claude', {reactive: false}));
        else
            for (const session of sessions) {
                const row = this._buildRow(session);
                this._rows.push(row);
                this.menu.addMenuItem(row.item);
            }

        // The footer stays even with no sessions listed: that is exactly when starting
        // one is what you came for.
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addMenuItem(this._buildNewSessionMenu());

        // gnome-shell's PATH has no ~/.local/bin, so the binary must be named in full.
        const openView = new PopupMenu.PopupImageMenuItem('Ouvrir la vue claude agents', 'utilities-terminal-symbolic');
        openView.connect('activate', () => {
            try {
                Gio.Subprocess.new(['x-terminal-emulator', '-e', `${this._claudeBin} agents`], Gio.SubprocessFlags.NONE);
            } catch (error) {
                Main.notify('Claude Sessions', `Lancement impossible : ${error.message}`);
            }
        });
        this.menu.addMenuItem(openView);
    }

    _buildNewSessionMenu() {
        const item = new PopupMenu.PopupSubMenuMenuItem('Nouvelle session', true);
        item.icon.icon_name = 'list-add-symbolic';
        if (this._accent)
            item.icon.set_style(`color: ${this._accent};`);

        for (const project of this._recentProjects) {
            const entry = new PopupMenu.PopupMenuItem(project.name);
            entry.connect('activate', () => this._launchIn(project.path));
            item.menu.addMenuItem(entry);
        }

        if (this._recentProjects.length)
            item.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const other = new PopupMenu.PopupMenuItem('Autre dossier…');
        other.connect('activate', () => this._pickFolder());
        item.menu.addMenuItem(other);

        return item;
    }

    _setFrames(keys) {
        const signature = keys ? keys.join() : null;
        if (signature === this._frameKeys)
            return;
        this._frameKeys = signature;

        if (this._frameTimeoutId) {
            GLib.Source.remove(this._frameTimeoutId);
            this._frameTimeoutId = 0;
        }

        if (!keys) {
            this._icon.gicon = this._gicons[this._baseIcon];
            return;
        }

        this._frameIndex = 0;
        this._frameTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FRAME_INTERVAL_MS, () => {
            this._frameIndex = (this._frameIndex + 1) % keys.length;
            this._icon.gicon = this._gicons[keys[this._frameIndex]];
            return GLib.SOURCE_CONTINUE;
        });
    }

    // Only the waiting state pulses. Motion is what pulls the eye, and "busy" is the
    // common case: animating it would leave the top bar twitching all day for news that
    // needs no reaction.
    _setPulsing(active) {
        if (active === this._pulsing)
            return;
        this._pulsing = active;

        this._icon.remove_all_transitions();
        this._icon.opacity = 255;

        if (!active)
            return;

        this._icon.ease({
            opacity: 110,
            duration: 900,
            mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
            autoReverse: true,
            repeatCount: -1,
        });
    }

    // GNOME 46 has no accent-color key, so the value is dug out of the theme once at
    // startup rather than on every render.
    _readAccent() {
        let proc;
        try {
            proc = Gio.Subprocess.new([this._accentPath], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (error) {
            return;
        }

        proc.communicate_utf8_async(null, null, (source, result) => {
            try {
                const [, stdout] = source.communicate_utf8_finish(result);
                const value = (stdout || '').trim();
                if (/^#[0-9a-fA-F]{6}$/.test(value))
                    this._accent = value;
            } catch (error) {
                this._accent = null;
            }
        });
    }

    // The list is derived from 69 project entries and their transcript dates, which is
    // too slow for the 5s cycle — it only needs to be current when the menu opens.
    _refreshProjects() {
        let proc;
        try {
            proc = Gio.Subprocess.new([this._projectsPath], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (error) {
            return;
        }

        proc.communicate_utf8_async(null, null, (source, result) => {
            let projects = [];
            try {
                const [, stdout] = source.communicate_utf8_finish(result);
                projects = JSON.parse(stdout || '[]');
            } catch (error) {
                projects = [];
            }

            // The submenu is only built along with the rest of the menu, so a list that
            // arrives afterwards has to ask for that rebuild itself.
            if (JSON.stringify(projects) !== JSON.stringify(this._recentProjects)) {
                this._recentProjects = projects;
                this._menuShape = null;
            }
        });
    }

    // A terminal inherits the launcher's directory, so no terminal-specific flag is
    // needed to start the session in the right place.
    _launchIn(directory) {
        try {
            const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
            launcher.set_cwd(directory);
            launcher.spawnv(['x-terminal-emulator', '-e', this._claudeBin]);
        } catch (error) {
            Main.notify('Claude Sessions', `Lancement impossible : ${error.message}`);
        }
    }

    _pickFolder() {
        let proc;
        try {
            proc = Gio.Subprocess.new(
                ['zenity', '--file-selection', '--directory', '--title=Dossier de la nouvelle session Claude'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (error) {
            Main.notify('Claude Sessions', `Sélecteur de dossier indisponible : ${error.message}`);
            return;
        }

        proc.communicate_utf8_async(null, null, (source, result) => {
            try {
                const [, stdout] = source.communicate_utf8_finish(result);
                const directory = (stdout || '').trim();
                if (directory)
                    this._launchIn(directory);
            } catch (error) {
                Main.notify('Claude Sessions', `Sélection annulée : ${error.message}`);
            }
        });
    }

    _buildRow(session) {
        const state = sessionAppearance(session);
        const item = new PopupMenu.PopupBaseMenuItem();
        if (state.row)
            item.add_style_class_name(state.row);

        const stripe = new St.Widget({style_class: 'claude-row-stripe', y_expand: true});
        if (this._unreadFinished.has(session.id))
            stripe.add_style_class_name('claude-row-stripe-unread');
        item.add_child(stripe);

        const column = new St.BoxLayout({vertical: true, x_expand: true});

        const glyph = new St.Label({
            text: state.glyph,
            style_class: `claude-row-glyph ${state.css}`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const title = new St.Label({
            text: rowTitle(session),
            style_class: 'claude-row-title',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const heading = new St.BoxLayout({x_expand: true});
        heading.add_child(glyph);
        heading.add_child(title);
        column.add_child(heading);

        const detail = new St.Label({
            text: rowDetail(session, state),
            style_class: 'claude-row-detail',
        });
        column.add_child(detail);

        // One fact per line: a path, a branch and a repository read as three things,
        // not as one sentence.
        column.add_child(new St.Label({
            text: `📁 ${shortenPath(session.cwd)}`,
            style_class: 'claude-row-detail',
        }));

        if (session.branch)
            column.add_child(new St.Label({
                text: `🌿 ${session.branch}`,
                style_class: 'claude-row-detail',
            }));

        if (session.isWorktree && session.mainRepo)
            column.add_child(new St.Label({
                text: `🌲 worktree de ${shortenPath(session.mainRepo)}`,
                style_class: 'claude-row-detail',
            }));

        item.add_child(column);
        item.add_child(this._buildActions(session));
        item.connect('activate', () => this._focusSession(session));
        return {item, stripe, glyph, title, detail, tint: state.row, unread: this._unreadFinished.has(session.id)};
    }

    // Writes a poll's news into a row already on screen. Only what a session can change
    // without changing the list's shape is touched: its state, its title, its age.
    _refreshRow(row, session) {
        const state = sessionAppearance(session);

        if (row.tint !== state.row) {
            if (row.tint)
                row.item.remove_style_class_name(row.tint);
            if (state.row)
                row.item.add_style_class_name(state.row);
            row.tint = state.row;
        }

        const unread = this._unreadFinished.has(session.id);
        if (unread !== row.unread) {
            if (unread)
                row.stripe.add_style_class_name('claude-row-stripe-unread');
            else
                row.stripe.remove_style_class_name('claude-row-stripe-unread');
            row.unread = unread;
        }

        row.glyph.text = state.glyph;
        row.glyph.style_class = `claude-row-glyph ${state.css}`;
        row.title.text = rowTitle(session);
        row.detail.text = rowDetail(session, state);
    }

    _buildActions(session) {
        const box = new St.BoxLayout({x_align: Clutter.ActorAlign.END});

        if (session.kind === 'background') {
            box.add_child(this._actionButton('media-playback-start-symbolic', 'Reprendre', false, () =>
                this._spawn(['x-terminal-emulator', '-e', `${this._claudeBin} attach ${session.short}`],
                    `Session ${session.short} rouverte dans un terminal.`)));
            box.add_child(this._actionButton('media-playback-stop-symbolic', 'Arrêter', true, () =>
                this._spawn([this._claudeBin, 'stop', session.short],
                    `Session ${session.short} arrêtée. Conversation gardée : claude attach ${session.short}`)));
            box.add_child(this._actionButton('user-trash-symbolic', 'Supprimer', true, () =>
                this._spawn([this._claudeBin, 'rm', session.short],
                    `Session ${session.short} supprimée.`)));
        } else if (session.shellPid > 0) {
            box.add_child(this._actionButton('window-close-symbolic', 'Fermer', true, () =>
                this._spawn([this._closerPath, `${session.shellPid}`],
                    'Terminal fermé. La conversation reste reprenable avec claude --resume.')));
        }

        return box;
    }

    // Destructive actions arm on the first click and fire on the second, so a stray click
    // in a menu that also focuses windows cannot kill a session. Arming also spells the
    // verb out, which is what tells an icon-only button apart from its neighbours.
    _actionButton(iconName, verb, destructive, action) {
        const button = new St.Button({
            style_class: 'claude-action-button',
            can_focus: true,
            accessible_name: verb,
        });

        const showIcon = () => button.set_child(new St.Icon({
            icon_name: iconName,
            style_class: 'claude-action-icon',
        }));
        showIcon();

        let armed = false;
        let disarmId = 0;

        const disarm = () => {
            armed = false;
            showIcon();
            button.remove_style_class_name('claude-action-armed');
            if (disarmId) {
                GLib.Source.remove(disarmId);
                disarmId = 0;
            }
        };

        button.connect('clicked', () => {
            if (!destructive) {
                action();
                this.menu.close();
                return;
            }
            if (armed) {
                disarm();
                action();
                this.menu.close();
                return;
            }
            armed = true;
            button.set_child(new St.Label({text: `${verb} ?`, style_class: 'claude-action-armed-label'}));
            button.add_style_class_name('claude-action-armed');
            disarmId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
                disarmId = 0;
                disarm();
                return GLib.SOURCE_REMOVE;
            });
        });

        button.connect('destroy', () => {
            if (disarmId)
                GLib.Source.remove(disarmId);
        });

        return button;
    }

    _spawn(argv, okMessage) {
        let proc;
        try {
            proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (error) {
            Main.notify('Claude Sessions', `Échec : ${error.message}`);
            return;
        }

        proc.communicate_utf8_async(null, null, (source, result) => {
            let stdout = '';
            let stderr = '';
            try {
                [, stdout, stderr] = source.communicate_utf8_finish(result);
            } catch (error) {
                Main.notify('Claude Sessions', `Échec : ${error.message}`);
                return;
            }

            // `claude rm` needs the supervisor and reports the failure on stdout with a
            // zero exit code, so the message matters more than the status here.
            const output = `${stdout}${stderr}`.trim();
            if (!source.get_successful() || /couldn't|error|failed/i.test(output))
                Main.notify('Claude Sessions', output || 'La commande a échoué.');
            else
                Main.notify('Claude Sessions', okMessage);

            this._refresh();
        });
    }

    // Claude writes the session's aiTitle into the terminal window title, which is the
    // only link between a session and its window: Terminator hosts every window in one
    // process, so matching on PID would pick an arbitrary one.
    _focusSession(session) {
        const windows = global.get_window_actors().map(actor => actor.meta_window);

        // Claude writes its aiTitle into the terminal window title, which is the only
        // link precise enough to tell two windows of one process apart — Terminator
        // hosts all of its windows in a single process.
        if (session.title) {
            const byTitle = windows.find(window => (window.get_title() ?? '').includes(session.title));
            if (byTitle) {
                Main.activateWindow(byTitle);
                return;
            }
        }

        // An IDE terminal never propagates that title to its window, so fall back to the
        // process that owns it, found by walking up from the claude process.
        const owned = windows.filter(window => (session.ancestors ?? []).includes(window.get_pid()));

        if (owned.length === 1) {
            Main.activateWindow(owned[0]);
            return;
        }

        if (owned.length > 1) {
            const folder = session.cwd.split('/').pop();
            const byFolder = owned.find(window => (window.get_title() ?? '').includes(folder));
            if (byFolder) {
                Main.activateWindow(byFolder);
                return;
            }
            Main.notify('Claude Sessions', `${owned.length} fenêtres appartiennent au même processus, aucune ne nomme ${folder} — impossible de choisir.`);
            return;
        }

        if (session.kind === 'background')
            Main.notify('Claude Sessions', `Session en arrière-plan sans fenêtre. Reprends-la avec : claude attach ${session.id.slice(0, 8)}`);
        else
            Main.notify('Claude Sessions', 'Fenêtre introuvable — elle a peut-être été fermée.');
    }

    destroy() {
        this._icon.remove_all_transitions();
        if (this._frameTimeoutId) {
            GLib.Source.remove(this._frameTimeoutId);
            this._frameTimeoutId = 0;
        }
        if (this._timeoutId) {
            GLib.Source.remove(this._timeoutId);
            this._timeoutId = 0;
        }
        this._cancellable?.cancel();
        this._cancellable = null;
        super.destroy();
    }
});

export default class ClaudeSessionsExtension extends Extension {
    enable() {
        // GNOME caches extension modules, so a redeploy is not always live. This line
        // tells the journal which build is actually running.
        console.log(`claude-sessions: enable, build ${this.metadata.version}`);

        const collectorPath = GLib.build_filenamev([this.path, 'claude-sessions.sh']);
        const closerPath = GLib.build_filenamev([this.path, 'close-session.sh']);
        const projectsPath = GLib.build_filenamev([this.path, 'recent-projects.sh']);
        const accentPath = GLib.build_filenamev([this.path, 'accent-color.sh']);
        const iconDir = GLib.build_filenamev([this.path, 'icons']);
        this._indicator = new ClaudeSessionsIndicator(collectorPath, closerPath, projectsPath, accentPath, iconDir);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
