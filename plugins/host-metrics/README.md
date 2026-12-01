# host-metrics

Live health of the machine that runs DSH, as a row in the left sidebar.

The Web GUI says what the Harness is doing and nothing about the box underneath it: a filling
disk, a load spike or a memory ceiling stay invisible until something breaks.

## What you see

A global panel row in the left sidebar, first in the panel list — above Plugins and Schedules —
reading the machine out loud:

```
[▮▮▮] CPU 24% RAM 38% DSK 34%
```

The plugin draws that whole line itself, in the row's icon seat, and leaves the entry's `label`
empty. Two reasons, both learned the hard way:

- the sidebar only draws a label while it is expanded, so a label-based reading vanishes in the
  collapsed rail (56px of icons);
- the sidebar re-projects a label only when the entry changes, so a live label has to be a
  replaced entry on every update — which made the numbers twitch.

Rendered in the icon seat the numbers update in place, and each value sits in a fixed-width,
right-aligned box with tabular digits, so a value going from 9% to 100% moves nothing else. The
three bars carry the same reading with no text at all, which is all the collapsed rail has room
for; each bar takes its own tone — warning at 70/80/80%, error at 90/92/92%.

The price of the empty label is that the panel has no text in the panel list's More menu: its
bars are there and it opens the page, but it reads nameless.

Cost is bounded on both sides. The row polls every 30 s, the page every `refreshMs` (5 s) while it
is open, and a hidden tab stops polling entirely; one timer serves both, and the Host scrapes
only when a request arrives. Nothing replaces the slot entry after the first registration, so a
poll is a React re-render of one small component, not a registry mutation.

The process ranking is the one expensive thing here, so it is opt-in per request: the page polls
`/plugin/host-metrics?procs=1` and the row polls the bare route, whose payload carries no
processes at all. A full `/proc` walk over 307 processes costs about 47 ms with a 16-wide reader
pool, runs only while that page is open, and is cached for `refreshMs`. The first request also
samples twice, 250 ms apart, because per-process figures are counter deltas too.

Clicking the row opens a full page (`main`, keyed by the same id) with the slow-moving detail:
CPU, memory and root filesystem percentages with bars and byte totals, disk read/write,
network in/out, load 1/5/15 with the core count, uptime, the age of the sample and which source
the Host read — and, underneath, **what eats it**: the top processes by CPU, by resident memory
and by block I/O, each with its pid and value.

CPU there is a share of one core, the way `top` counts it: a process at 100% is using one whole
core, so on a six-core box the whole machine is 600%. Values are averages over the poll
interval, memory is the resident set, and disk counts real block I/O (`/proc/<pid>/io`
`read_bytes`/`write_bytes`), not bytes handed to the page cache.

## Why a panel row and not the brand row

`sidebar.brand.mark` and `sidebar.brand.name` belong to `dsh-client-ui-brand-official` (logo and
product wordmark), `sidebar.workspaces` to the session browser, and `shell.leading` to the
sidebar's own rail controls. Between the brand row and the New session button there is no seat
at all: `SidebarRoot` renders `logoRow`, then the `newSession` button, then the panel list, then
the session region. A global panel row is the one additive seat in that column, so the numbers
live in its icon seat.

## How the numbers are collected

The Host half talks to `prometheus-node-exporter` on loopback and keeps one cached snapshot per
`refreshMs`; the browser only ever calls `GET /plugin/host-metrics` on its own origin.

```
sudo apt-get install -y prometheus-node-exporter
# keep it off the network: the packaged unit listens on *:9100 by default
sudo sed -i 's|^ARGS=""|ARGS="--web.listen-address=127.0.0.1:9100"|' /etc/default/prometheus-node-exporter
sudo systemctl restart prometheus-node-exporter
curl -s http://127.0.0.1:9100/metrics | head -3
```

The exporter is the primary source, not the only one. When the scrape fails (unit stopped,
endpoint moved) the same sample is read straight from `/proc` and `statfs`, and the payload
carries `source: "proc"` with the reason in `note` — the page shows that instead of going blank.

CPU, disk and network are counters, so a rate only exists between two samples. The first call
of a fresh process samples twice, 250 ms apart, so the first paint already has real numbers.
The root filesystem is reported with `df` semantics: used = total − free, so ext4's root reserve
does not inflate the percentage.

## Configuration

Row `host-metrics` in `cordis.patch.yml`; every field is optional.

| Field | Default | Meaning |
|---|---|---|
| `metricsUrl` | `http://127.0.0.1:9100/metrics` | exporter scrape URL |
| `refreshMs` | `5000` | snapshot lifetime, clamped to 1000..60000 |
| `label` | `os.hostname()` | name the page shows |
| `mount` | `/` | filesystem whose usage is reported |
| `topLimit` | `5` | rows per ranking, clamped to 1..20 |

## Verification

```
curl -sS http://127.0.0.1:3080/plugin/host-metrics | python3 -m json.tool
```

and the slots: `cordis_inspect_query` → client `Slots.listSubTree` with
`root: "sidebar.panellist"` must list `host-metrics` among `occupants`, and with
`root: "main"` must list the same id as an occupied `key`.

## License

MIT.
