import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

function loadContentsAsync(file, cancellable) {
    return new Promise((resolve, reject) => {
        file.load_contents_async(cancellable, (obj, res) => {
            try {
                resolve(obj.load_contents_finish(res));
            } catch (err) {
                reject(err);
            }
        });
    });
}

function enumerateChildrenAsync(dir, cancellable) {
    return new Promise((resolve, reject) => {
        dir.enumerate_children_async(
            'standard::name',
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (obj, res) => {
                try {
                    const enumerator = obj.enumerate_children_finish(res);
                    const names = [];
                    const readBatch = () => {
                        enumerator.next_files_async(
                            64,
                            GLib.PRIORITY_DEFAULT,
                            cancellable,
                            (enumObj, batchRes) => {
                                try {
                                    const infos = enumObj.next_files_finish(batchRes);
                                    if (!infos || infos.length === 0) {
                                        enumerator.close_async(GLib.PRIORITY_DEFAULT, null, null);
                                        resolve(names.sort());
                                        return;
                                    }
                                    for (const info of infos)
                                        names.push(info.get_name());
                                    readBatch();
                                } catch (err) {
                                    enumerator.close_async(GLib.PRIORITY_DEFAULT, null, null);
                                    reject(err);
                                }
                            }
                        );
                    };
                    readBatch();
                } catch (err) {
                    reject(err);
                }
            }
        );
    });
}

function communicateUtf8Async(proc, cancellable) {
    return new Promise((resolve, reject) => {
        proc.communicate_utf8_async(null, cancellable, (obj, res) => {
            try {
                resolve(obj.communicate_utf8_finish(res));
            } catch (err) {
                reject(err);
            }
        });
    });
}

const GPU_ENABLED_KEY = 'gpu-enabled';
const GPU_TEMP_ENABLED_KEY = 'gpu-temp-enabled';
const SYS_POLL_INTERVAL_SEC = 2;
const GPU_POLL_INTERVAL_SEC = 3;

const CPU_HWMON_PRIORITY = [
    {names: ['k10temp', 'zenpower'], labels: ['tctl', 'tdie']},
    {names: ['coretemp'], labels: ['package id 0']},
    {names: ['cpu_thermal', 'soc_thermal', 'k10temp', 'zenpower', 'coretemp'], labels: []},
];
const CPU_THERMAL_ZONE_TYPES = ['x86_pkg_temp', 'acpitz'];

const TopBarStatsIndicator = GObject.registerClass(
class TopBarStatsIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.5, 'TopBar Stats', false);
        this.add_style_class_name('topbar-stats-button');

        this.metricsBox = new St.BoxLayout({
            style_class: 'topbar-stats-box',
            orientation: Clutter.Orientation.HORIZONTAL,
            y_align: Clutter.ActorAlign.CENTER,
            y_expand: true,
        });

        this.gpuMetric = this._createMetricBlock('GPU');
        this.gpuTempMetric = this._createMetricBlock('GTMP');
        this.cpuMetric = this._createMetricBlock('CPU');
        this.cpuTempMetric = this._createMetricBlock('CTMP');
        this.ramMetric = this._createMetricBlock('RAM');

        this.metricsBox.add_child(this.gpuMetric.box);
        this.metricsBox.add_child(this.gpuTempMetric.box);
        this.metricsBox.add_child(this.cpuMetric.box);
        this.metricsBox.add_child(this.cpuTempMetric.box);
        this.metricsBox.add_child(this.ramMetric.box);

        this.add_child(this.metricsBox);
    }

    _createMetricBlock(title) {
        const box = new St.BoxLayout({
            style_class: 'topbar-stats-metric',
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const titleLabel = new St.Label({
            text: title,
            style_class: 'topbar-stats-label',
            x_align: Clutter.ActorAlign.FILL,
            x_expand: true,
            opacity: 175,
        });
        titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        titleLabel.clutter_text.line_wrap = false;
        titleLabel.clutter_text.single_line_mode = true;

        const valueLabel = new St.Label({
            text: '--',
            style_class: 'topbar-stats-value',
            x_align: Clutter.ActorAlign.FILL,
            x_expand: true,
        });
        valueLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        valueLabel.clutter_text.line_wrap = false;
        valueLabel.clutter_text.single_line_mode = true;

        box.add_child(titleLabel);
        box.add_child(valueLabel);

        return {box, valueLabel};
    }
});

export default class TopBarStatsExtension extends Extension {
    enable() {
        this._decoder = new TextDecoder('utf-8');
        this._cancellable = new Gio.Cancellable();
        this._gpuCancellable = null;

        this._sysTimeoutId = null;
        this._gpuTimeoutId = null;

        this._cpuPollInFlight = false;
        this._cpuTempPollInFlight = false;
        this._ramPollInFlight = false;
        this._gpuPollInFlight = false;
        this._gpuPollToken = 0;
        this._prevCpuTotals = null;
        this._cpuTempPath = null;
        this._gpuStatusNote = null;

        this._settings = this.getSettings();
        this._indicator = new TopBarStatsIndicator();

        const gpuEnabled = this._settings.get_boolean(GPU_ENABLED_KEY);
        const gpuTempEnabled = this._settings.get_boolean(GPU_TEMP_ENABLED_KEY);

        this._gpuSwitchItem = new PopupMenu.PopupSwitchMenuItem('NVIDIA GPU Monitor', gpuEnabled);
        this._gpuTempSwitchItem = new PopupMenu.PopupSwitchMenuItem('NVIDIA GPU Temp', gpuTempEnabled);
        this._indicator.menu.addMenuItem(this._gpuSwitchItem);
        this._indicator.menu.addMenuItem(this._gpuTempSwitchItem);
        this._indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._statusMenuItem = new PopupMenu.PopupMenuItem('', {
            reactive: false,
            can_focus: false,
            style_class: 'topbar-stats-menu-status',
        });
        this._indicator.menu.addMenuItem(this._statusMenuItem);

        this._switchToggledId = this._gpuSwitchItem.connect('toggled', (_item, state) => {
            if (this._settings && this._settings.get_boolean(GPU_ENABLED_KEY) !== state)
                this._settings.set_boolean(GPU_ENABLED_KEY, state);
        });

        this._gpuTempSwitchToggledId = this._gpuTempSwitchItem.connect('toggled', (_item, state) => {
            if (this._settings && this._settings.get_boolean(GPU_TEMP_ENABLED_KEY) !== state)
                this._settings.set_boolean(GPU_TEMP_ENABLED_KEY, state);
        });

        this._gpuSettingChangedId = this._settings.connect(`changed::${GPU_ENABLED_KEY}`, () => {
            this._syncGpuState();
        });

        this._gpuTempSettingChangedId = this._settings.connect(`changed::${GPU_TEMP_ENABLED_KEY}`, () => {
            this._syncGpuState();
        });

        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');

        this._pollSystemMetrics();
        this._sysTimeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            SYS_POLL_INTERVAL_SEC,
            () => {
                this._pollSystemMetrics();
                return GLib.SOURCE_CONTINUE;
            }
        );

        this._syncGpuState();
    }

    disable() {
        if (this._sysTimeoutId !== null) {
            GLib.Source.remove(this._sysTimeoutId);
            this._sysTimeoutId = null;
        }

        this._stopGpuPolling();

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        if (this._settings && this._gpuSettingChangedId) {
            this._settings.disconnect(this._gpuSettingChangedId);
            this._gpuSettingChangedId = null;
        }

        if (this._settings && this._gpuTempSettingChangedId) {
            this._settings.disconnect(this._gpuTempSettingChangedId);
            this._gpuTempSettingChangedId = null;
        }

        if (this._gpuSwitchItem && this._switchToggledId) {
            this._gpuSwitchItem.disconnect(this._switchToggledId);
            this._switchToggledId = null;
        }

        if (this._gpuTempSwitchItem && this._gpuTempSwitchToggledId) {
            this._gpuTempSwitchItem.disconnect(this._gpuTempSwitchToggledId);
            this._gpuTempSwitchToggledId = null;
        }

        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
        delete Main.panel.statusArea[this.uuid];

        this._gpuSwitchItem = null;
        this._gpuTempSwitchItem = null;
        this._statusMenuItem = null;
        this._settings = null;
        this._decoder = null;
        this._prevCpuTotals = null;
        this._cpuTempPath = null;
        this._gpuStatusNote = null;
        this._cpuPollInFlight = false;
        this._cpuTempPollInFlight = false;
        this._ramPollInFlight = false;
        this._gpuPollInFlight = false;
    }

    _syncGpuState() {
        if (!this._settings || !this._indicator)
            return;

        const gpuEnabled = this._settings.get_boolean(GPU_ENABLED_KEY);
        const gpuTempEnabled = this._settings.get_boolean(GPU_TEMP_ENABLED_KEY);

        this._gpuSwitchItem.setToggleState(gpuEnabled);
        this._gpuTempSwitchItem.setToggleState(gpuTempEnabled);
        this._indicator.gpuMetric.box.visible = gpuEnabled;
        this._indicator.gpuTempMetric.box.visible = gpuTempEnabled;

        if (!gpuEnabled)
            this._indicator.gpuMetric.valueLabel.text = '--';
        if (!gpuTempEnabled)
            this._indicator.gpuTempMetric.valueLabel.text = '--';

        if (gpuEnabled || gpuTempEnabled) {
            this._gpuStatusNote = null;
            this._updateStatusText(gpuEnabled, gpuTempEnabled);
            const started = this._startGpuPolling();
            if (!started && !this._gpuPollInFlight)
                this._pollGpu();
        } else {
            this._stopGpuPolling();
            this._gpuStatusNote = null;
            this._updateStatusText(false, false);
        }
    }

    _updateStatusText(gpuEnabled, gpuTempEnabled, note = null) {
        if (note !== null)
            this._gpuStatusNote = note;

        const base = 'CPU / Temp / RAM: 2s';
        if (!gpuEnabled && !gpuTempEnabled) {
            this._setStatusText(`${base} · GPU: Off (D3cold safe)`);
            return;
        }

        if (this._gpuStatusNote) {
            this._setStatusText(`${base} · GPU: ${this._gpuStatusNote}`);
            return;
        }

        if (gpuEnabled && gpuTempEnabled)
            this._setStatusText(`${base} · GPU + Temp: 3s (nvidia-smi)`);
        else if (gpuEnabled)
            this._setStatusText(`${base} · GPU: 3s (nvidia-smi)`);
        else
            this._setStatusText(`${base} · GPU Temp: 3s (nvidia-smi)`);
    }

    _startGpuPolling() {
        if (this._gpuTimeoutId !== null)
            return false;

        this._gpuCancellable = new Gio.Cancellable();
        this._pollGpu();

        this._gpuTimeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            GPU_POLL_INTERVAL_SEC,
            () => {
                this._pollGpu();
                return GLib.SOURCE_CONTINUE;
            }
        );
        return true;
    }

    _stopGpuPolling() {
        if (this._gpuTimeoutId !== null) {
            GLib.Source.remove(this._gpuTimeoutId);
            this._gpuTimeoutId = null;
        }

        if (this._gpuCancellable) {
            this._gpuCancellable.cancel();
            this._gpuCancellable = null;
        }

        this._gpuPollToken++;
        this._gpuPollInFlight = false;
    }

    _setStatusText(text) {
        if (this._statusMenuItem)
            this._statusMenuItem.label.text = text;
    }

    _pollSystemMetrics() {
        this._pollCpu();
        this._pollCpuTemp();
        this._pollRam();
    }

    async _readTextFileOptionalAsync(path, cancellable) {
        try {
            const text = await this._readProcFile(path, cancellable);
            return text.trim();
        } catch (err) {
            if (this._isCancelledError(err, cancellable))
                throw err;
            return null;
        }
    }

    async _listDirNamesAsync(path, cancellable) {
        try {
            const dir = Gio.File.new_for_path(path);
            return await enumerateChildrenAsync(dir, cancellable);
        } catch (err) {
            if (this._isCancelledError(err, cancellable))
                throw err;
            return [];
        }
    }

    async _findCpuTempPathAsync(cancellable) {
        const hwmonBase = '/sys/class/hwmon';
        const hwmonEntries = await this._listDirNamesAsync(hwmonBase, cancellable);
        const hwmonDevices = [];
        for (const entry of hwmonEntries) {
            if (cancellable.is_cancelled())
                return null;
            const dirPath = `${hwmonBase}/${entry}`;
            const name = ((await this._readTextFileOptionalAsync(`${dirPath}/name`, cancellable)) ?? '').toLowerCase();
            hwmonDevices.push({dirPath, name});
        }

        for (const rule of CPU_HWMON_PRIORITY) {
            for (const dev of hwmonDevices) {
                if (!rule.names.includes(dev.name))
                    continue;

                const inputs = (await this._listDirNamesAsync(dev.dirPath, cancellable))
                    .filter(f => /^temp\d+_input$/.test(f));
                if (inputs.length === 0)
                    continue;

                if (rule.labels.length > 0) {
                    for (const preferred of rule.labels) {
                        for (const input of inputs) {
                            if (cancellable.is_cancelled())
                                return null;
                            const labelFile = input.replace('_input', '_label');
                            const label = ((await this._readTextFileOptionalAsync(`${dev.dirPath}/${labelFile}`, cancellable)) ?? '').toLowerCase();
                            if (label === preferred)
                                return `${dev.dirPath}/${input}`;
                        }
                    }
                } else {
                    const first = inputs.includes('temp1_input') ? 'temp1_input' : inputs[0];
                    return `${dev.dirPath}/${first}`;
                }
            }
        }

        const tzBase = '/sys/class/thermal';
        const zones = (await this._listDirNamesAsync(tzBase, cancellable))
            .filter(name => name.startsWith('thermal_zone'));
        for (const preferredType of CPU_THERMAL_ZONE_TYPES) {
            for (const zone of zones) {
                if (cancellable.is_cancelled())
                    return null;
                const type = ((await this._readTextFileOptionalAsync(`${tzBase}/${zone}/type`, cancellable)) ?? '').toLowerCase();
                if (type === preferredType) {
                    const tempPath = `${tzBase}/${zone}/temp`;
                    if ((await this._readTextFileOptionalAsync(tempPath, cancellable)) !== null)
                        return tempPath;
                }
            }
        }

        return null;
    }

    async _pollCpuTemp() {
        const cancellable = this._cancellable;
        if (!cancellable || cancellable.is_cancelled() || this._cpuTempPollInFlight)
            return;

        this._cpuTempPollInFlight = true;
        try {
            if (!this._cpuTempPath) {
                const found = await this._findCpuTempPathAsync(cancellable);
                if (cancellable.is_cancelled())
                    return;
                this._cpuTempPath = found;
            }

            if (!this._cpuTempPath) {
                if (this._indicator)
                    this._indicator.cpuTempMetric.valueLabel.text = '--';
                return;
            }

            const contents = await this._readProcFile(this._cpuTempPath, cancellable);
            if (cancellable.is_cancelled() || !this._indicator)
                return;

            const raw = Number.parseInt((contents ?? '').trim(), 10);
            const tempC = Number.isNaN(raw) ? NaN : Math.round(raw / 1000);
            if (Number.isNaN(tempC) || tempC <= -40 || tempC >= 150) {
                this._indicator.cpuTempMetric.valueLabel.text = '--';
                return;
            }

            this._indicator.cpuTempMetric.valueLabel.text = `${tempC}°C`;
        } catch (err) {
            if (!this._isCancelledError(err, cancellable)) {
                this._cpuTempPath = null;
                if (this._indicator)
                    this._indicator.cpuTempMetric.valueLabel.text = '--';
                console.error(`topbar-stats: failed to read CPU temperature: ${err.message}`);
            }
        } finally {
            if (this._cancellable === cancellable)
                this._cpuTempPollInFlight = false;
        }
    }

    async _readProcFile(path, cancellable) {
        const file = Gio.File.new_for_path(path);
        const [bytes] = await loadContentsAsync(file, cancellable);
        return this._decoder.decode(bytes);
    }

    _isCancelledError(err, cancellable) {
        if (cancellable?.is_cancelled())
            return true;
        return err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
    }

    async _pollCpu() {
        const cancellable = this._cancellable;
        if (!cancellable || cancellable.is_cancelled() || this._cpuPollInFlight)
            return;

        this._cpuPollInFlight = true;
        try {
            const contents = await this._readProcFile('/proc/stat', cancellable);
            if (cancellable.is_cancelled() || !this._indicator)
                return;

            const totals = this._parseCpuTotals(contents);
            if (!totals)
                return;

            if (this._prevCpuTotals !== null) {
                const deltaTotal = totals.total - this._prevCpuTotals.total;
                const deltaIdle = totals.idle - this._prevCpuTotals.idle;
                if (deltaTotal > 0) {
                    const usage = Math.round((1 - deltaIdle / deltaTotal) * 100);
                    const clamped = Math.max(0, Math.min(100, usage));
                    this._indicator.cpuMetric.valueLabel.text = `${clamped}%`;
                }
            }
            this._prevCpuTotals = totals;
        } catch (err) {
            if (!this._isCancelledError(err, cancellable))
                console.error(`topbar-stats: failed to read /proc/stat: ${err.message}`);
        } finally {
            if (this._cancellable === cancellable)
                this._cpuPollInFlight = false;
        }
    }

    _parseCpuTotals(contents) {
        const line = contents.split('\n').find(l => l.startsWith('cpu '));
        if (!line)
            return null;

        const parts = line.trim().split(/\s+/).slice(1, 9).map(Number);
        if (parts.length < 4 || parts.some(Number.isNaN))
            return null;

        const idle = parts[3] + (parts[4] || 0);
        const total = parts.reduce((sum, value) => sum + value, 0);
        return {idle, total};
    }

    async _pollRam() {
        const cancellable = this._cancellable;
        if (!cancellable || cancellable.is_cancelled() || this._ramPollInFlight)
            return;

        this._ramPollInFlight = true;
        try {
            const contents = await this._readProcFile('/proc/meminfo', cancellable);
            if (cancellable.is_cancelled() || !this._indicator)
                return;

            const usage = this._parseRamUsage(contents);
            if (usage !== null)
                this._indicator.ramMetric.valueLabel.text = `${usage}%`;
        } catch (err) {
            if (!this._isCancelledError(err, cancellable))
                console.error(`topbar-stats: failed to read /proc/meminfo: ${err.message}`);
        } finally {
            if (this._cancellable === cancellable)
                this._ramPollInFlight = false;
        }
    }

    _parseRamUsage(contents) {
        let memTotal = null;
        let memAvailable = null;

        for (const line of contents.split('\n')) {
            if (line.startsWith('MemTotal:'))
                memTotal = Number.parseInt(line.slice(9), 10);
            else if (line.startsWith('MemAvailable:'))
                memAvailable = Number.parseInt(line.slice(13), 10);

            if (memTotal !== null && memAvailable !== null)
                break;
        }

        if (!memTotal || memTotal <= 0 || memAvailable === null || Number.isNaN(memAvailable))
            return null;

        const usage = Math.round(((memTotal - memAvailable) / memTotal) * 100);
        return Math.max(0, Math.min(100, usage));
    }

    async _pollGpu() {
        const cancellable = this._gpuCancellable;
        if (!cancellable || cancellable.is_cancelled() || this._gpuPollInFlight)
            return;

        const queryUtil = Boolean(this._settings?.get_boolean(GPU_ENABLED_KEY));
        const queryTemp = Boolean(this._settings?.get_boolean(GPU_TEMP_ENABLED_KEY));
        if (!queryUtil && !queryTemp)
            return;

        const fields = [];
        if (queryUtil)
            fields.push('utilization.gpu');
        if (queryTemp)
            fields.push('temperature.gpu');

        const token = ++this._gpuPollToken;
        this._gpuPollInFlight = true;

        let proc = null;
        try {
            proc = Gio.Subprocess.new(
                ['nvidia-smi', `--query-gpu=${fields.join(',')}`, '--format=csv,noheader,nounits'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );

            const [stdout] = await communicateUtf8Async(proc, cancellable);
            if (cancellable.is_cancelled() || !this._indicator || !this._settings)
                return;

            const showUtil = this._settings.get_boolean(GPU_ENABLED_KEY);
            const showTemp = this._settings.get_boolean(GPU_TEMP_ENABLED_KEY);

            if (!proc.get_successful()) {
                if (showUtil)
                    this._indicator.gpuMetric.valueLabel.text = '--';
                if (showTemp)
                    this._indicator.gpuTempMetric.valueLabel.text = '--';
                this._updateStatusText(showUtil, showTemp, 'nvidia-smi error');
                return;
            }

            const firstLine = (stdout ?? '').trim().split(/\r?\n/)[0]?.trim() ?? '';
            const parts = firstLine.split(',').map(part => part.trim());
            let idx = 0;
            let gotAny = false;

            if (queryUtil) {
                const parsedUtil = Number.parseFloat(parts[idx++] ?? '');
                if (showUtil) {
                    if (Number.isNaN(parsedUtil)) {
                        this._indicator.gpuMetric.valueLabel.text = '--';
                    } else {
                        const clamped = Math.max(0, Math.min(100, Math.round(parsedUtil)));
                        this._indicator.gpuMetric.valueLabel.text = `${clamped}%`;
                        gotAny = true;
                    }
                }
            }

            if (queryTemp) {
                const parsedTemp = Number.parseFloat(parts[idx++] ?? '');
                if (showTemp) {
                    if (Number.isNaN(parsedTemp) || parsedTemp <= -40 || parsedTemp >= 150) {
                        this._indicator.gpuTempMetric.valueLabel.text = '--';
                    } else {
                        this._indicator.gpuTempMetric.valueLabel.text = `${Math.round(parsedTemp)}°C`;
                        gotAny = true;
                    }
                }
            }

            if (gotAny)
                this._updateStatusText(showUtil, showTemp, '');
            else
                this._updateStatusText(showUtil, showTemp, 'unavailable');
        } catch (err) {
            if (this._isCancelledError(err, cancellable)) {
                if (proc) {
                    try {
                        proc.force_exit();
                    } catch (_exitErr) {
                        // ignore
                    }
                }
                return;
            }
            if (this._indicator) {
                const showUtil = Boolean(this._settings?.get_boolean(GPU_ENABLED_KEY));
                const showTemp = Boolean(this._settings?.get_boolean(GPU_TEMP_ENABLED_KEY));
                if (showUtil)
                    this._indicator.gpuMetric.valueLabel.text = '--';
                if (showTemp)
                    this._indicator.gpuTempMetric.valueLabel.text = '--';
                this._updateStatusText(showUtil, showTemp, 'nvidia-smi unavailable');
            }
        } finally {
            if (this._gpuPollToken === token)
                this._gpuPollInFlight = false;
        }
    }
}
