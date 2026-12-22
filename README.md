# TopBar Stats

A compact, stacked CPU, CPU temperature, RAM, and optional NVIDIA GPU utilization and temperature monitor for the GNOME Shell top bar.

## Screenshot

![TopBar Stats in the GNOME top bar](assets/preview.png)

## Features

- **Low-overhead system metrics**: Reads `/proc/stat`, `/proc/meminfo`, and `/sys/class/hwmon` (with thermal zone fallback) asynchronously every 2 seconds without spawning external commands.
- **D3cold-safe NVIDIA GPU monitoring**: GPU utilization and GPU temperature are **disabled by default** so hybrid laptops can keep the discrete GPU powered down. Enable either toggle from the panel menu to poll `nvidia-smi` every 3 seconds.
- **Tabular numerals**: Fixed-width stacked layout prevents jitter in the top bar.

## Compatibility

- GNOME Shell **51**
- Optional: `nvidia-smi` (only required when NVIDIA GPU monitoring toggles are enabled)

## Installation

### From GNOME Extensions (Extension Manager / extensions.gnome.org)

Once approved on [extensions.gnome.org](https://extensions.gnome.org/), search for **TopBar Stats** in Extension Manager or install it directly from the browser.

### From Source

```bash
gnome-extensions pack . \
  --extra-source=LICENSE \
  --schema=schemas/org.gnome.shell.extensions.topbar-stats.gschema.xml \
  --out-dir=dist \
  --force

gnome-extensions install --force dist/topbar-stats@shashwat-cloud-gpu.github.io.shell-extension.zip
```

Log out and back in on Wayland (or reload GNOME Shell on X11), then enable it:

```bash
gnome-extensions enable topbar-stats@shashwat-cloud-gpu.github.io
```

## License

Licensed under the [GNU General Public License v3.0 or later](LICENSE) (`GPL-3.0-or-later`).
