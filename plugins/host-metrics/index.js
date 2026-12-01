/**
 * dsh-host-metrics — Host half.
 *
 * The Web GUI shows what the Harness is doing and nothing about the machine that runs it:
 * a filling disk, a load spike or a memory ceiling stay invisible until something breaks.
 * This half collects those numbers and serves one cached snapshot to the Client half over
 * `GET /plugin/host-metrics`, so the browser never talks to the machine itself.
 *
 * Two sources, on purpose. The Config points at `prometheus-node-exporter`, the standard
 * collector, but a widget that goes blank whenever that unit is stopped is worse than no
 * widget: when the scrape fails the same sample is read from `/proc` and the payload says so
 * in `source` and `note`. CPU, disk and network are counters, so a rate only exists between
 * two samples - the first call of a fresh process samples twice, `SAMPLE_GAP_MS` apart.
 *
 * Reported: CPU busy %, memory used %, root filesystem used %, load 1/5/15, network in/out
 * bytes per second, disk read/write bytes per second, uptime.
 *
 * @module dsh-host-metrics
 */

import { readdir, readFile, statfs } from 'node:fs/promises'
import { cpus, hostname } from 'node:os'

/** Route the Client half polls. */
const ROUTE_PATH = '/plugin/host-metrics'
/** Default exporter endpoint; the packaged unit listens on loopback only. */
const DEFAULT_METRICS_URL = 'http://127.0.0.1:9100/metrics'
/** Snapshot lifetime when Config does not override it, ms. */
const DEFAULT_REFRESH_MS = 5_000
const MIN_REFRESH_MS = 1_000
const MAX_REFRESH_MS = 60_000
/** Timeout of one exporter scrape, ms: a slow scrape must not hold the widget hostage. */
const SCRAPE_TIMEOUT_MS = 2_500
/** Gap between the two samples that produce a rate, ms. */
const SAMPLE_GAP_MS = 250
/** Filesystem whose usage is reported. */
const ROOT_MOUNT = '/'
/**
 * Whole physical disks only, so partitions, `dm-*` mirrors and `loop*` images are not
 * counted twice in the read/write rates.
 */
const WHOLE_DISK = /^(?:sd[a-z]+|hd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+)$/
/** One Prometheus text exposition line. */
const SAMPLE_LINE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+(\S+)/
/** One `name="value"` label pair inside a label set. */
const LABEL_PAIR = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g
/** How many processes each ranking keeps. */
const DEFAULT_TOP_LIMIT = 5
/** Concurrent `/proc/<pid>` readers in one scan: 16 keeps a 320-process scan near 50 ms. */
const SCAN_CONCURRENCY = 16
/** Gap between the two process samples that produce per-process rates, ms. */
const PROCESS_GAP_MS = 250
/** Pages to bytes; Linux x86_64 page size. */
const PAGE_SIZE = 4096
/** Clock ticks per second in `/proc/<pid>/stat` (USER_HZ). */
const CLOCK_TICKS = 100
/** Argument of the row route that also asks for the per-process rankings. */
const PROCESSES_QUERY = 'procs'

export const name = 'host-metrics'

/** Only the HTTP route is required; nothing else is read from the Harness. */
export const inject = ['webServer']

/**
 * Mount the snapshot route.
 * @param ctx - plugin context.
 * @param config - plugin row from `cordis.patch.yml`; every field is optional.
 */
export function apply(ctx, config = {}) {
  const settings = {
    metricsUrl: nonEmpty(config.metricsUrl) ?? DEFAULT_METRICS_URL,
    refreshMs: clampInterval(config.refreshMs),
    label: nonEmpty(config.label) ?? hostname(),
    mount: nonEmpty(config.mount) ?? ROOT_MOUNT,
    topLimit: clampLimit(config.topLimit),
  }

  /** Last composed payload and the moment it was built, ms; 0 means none yet. */
  let snapshot = null
  /** Last raw sample per source: rates are only computed between counters of one origin. */
  let baseline = null
  /** Shared collection promise, so concurrent polls never multiply scrapes. */
  let inFlight = undefined
  /** Last process scan, kept for its counters and its own cache window. */
  let processSample = null
  /** Cache of the per-process payload. */
  let processCache = null
  /** Shared scan promise, so the page's polls never multiply the `/proc` walk. */
  let processInFlight = undefined

  const dispose = ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PATH,
    handler: async (request, response) => {
      if (request.method !== 'GET') {
        respond(response, 405, { error: 'method not allowed' }, { allow: 'GET' })
        return
      }
      try {
        const wantsProcesses = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get(PROCESSES_QUERY) === '1'
        const base = await current()
        if (!wantsProcesses) {
          respond(response, 200, base)
          return
        }
        respond(response, 200, { ...base, processes: await processRankings() })
      } catch (error) {
        respond(response, 500, { error: message(error) })
      }
    },
  })
  ctx.effect(() => () => dispose(), 'host-metrics: snapshot route')

  /**
   * @returns the snapshot, rebuilt when it is older than the refresh interval.
   */
  async function current() {
    if (snapshot !== null && Date.now() - snapshot.builtAt < settings.refreshMs) return payload(snapshot)
    if (inFlight !== undefined) return await inFlight
    inFlight = collect().finally(() => {
      inFlight = undefined
    })
    return await inFlight
  }

  /**
   * Sample the machine, then compose a payload against the previous sample of the same source.
   * @returns the payload the Client half receives.
   */
  async function collect() {
    let source = 'node_exporter'
    let note = null
    let sample = null
    try {
      sample = await readExporter(settings.metricsUrl, settings.mount)
    } catch (error) {
      note = `node_exporter unreachable: ${message(error)}`
      source = 'proc'
    }
    if (sample === null) {
      try {
        sample = await readProc(settings.mount)
      } catch (error) {
        throw new Error(`${note ?? 'no metrics source'}; /proc failed too: ${message(error)}`)
      }
    }

    let previous = baseline !== null && baseline.source === sample.source ? baseline.sample : null
    if (previous === null) {
      // Rates need two counters: take the second sample now instead of showing gaps.
      await delay(SAMPLE_GAP_MS)
      const second = sample.source === 'proc'
        ? await readProc(settings.mount).catch(() => null)
        : await readExporter(settings.metricsUrl, settings.mount).catch(() => null)
      if (second !== null && second.source === sample.source) {
        previous = sample
        sample = second
      }
    }
    baseline = { source: sample.source, sample }

    snapshot = {
      builtAt: Date.now(),
      data: compose(sample, previous, {
        label: settings.label,
        note,
        refreshMs: settings.refreshMs,
        mount: settings.mount,
      }),
    }
    return payload(snapshot)
  }

  /**
   * @param entry - cached snapshot.
   * @returns the wire payload, `builtAt` stripped.
   */
  function payload(entry) {
    return entry.data
  }

  /**
   * @returns the per-process rankings, rebuilt when older than the refresh interval.
   */
  async function processRankings() {
    if (processCache !== null && Date.now() - processCache.builtAt < settings.refreshMs) {
      return processCache.data
    }
    if (processInFlight !== undefined) return await processInFlight
    processInFlight = rank().finally(() => {
      processInFlight = undefined
    })
    return await processInFlight
  }

  /**
   * Scan `/proc` twice if needed, then rank the processes by CPU, memory and disk I/O.
   * @returns the `processes` part of the payload.
   */
  async function rank() {
    const limit = settings.topLimit
    let rows = await scanProcesses()

    if (processSample === null) {
      // Per-process rates are counter deltas too: one gap now beats an empty first answer.
      await delay(PROCESS_GAP_MS)
      const second = await scanProcesses().catch(() => null)
      if (second !== null) {
        processSample = { at: rows.at, rows: indexProcesses(rows.rows) }
        rows = second
      }
    }

    const previous = processSample
    processSample = { at: rows.at, rows: indexProcesses(rows.rows) }
    const elapsed = previous === null ? 0 : (rows.at - previous.at) / 1000
    const measured = rows.rows.map((row) => {
      const before = previous === null ? undefined : previous.rows.get(row.pid)
      const usable = before !== undefined && elapsed > 0
      const tickDelta = usable ? Math.max(0, row.ticks - before.ticks) : 0
      return {
        pid: row.pid,
        comm: row.comm,
        // One tick is 1/100 s, so ticks over elapsed seconds is already a one-core percentage.
        cpuPercent: usable ? Math.round(((tickDelta / CLOCK_TICKS) / elapsed) * 1000) / 10 : 0,
        memoryBytes: row.memoryBytes,
        readBytesPerSecond: usable ? Math.max(0, (row.read - before.read) / elapsed) : 0,
        writeBytesPerSecond: usable ? Math.max(0, (row.write - before.write) / elapsed) : 0,
      }
    })

    /**
     * @param selector - ranking comparison.
     * @param worth - whether a row belongs in the list at all: a zero row says nothing.
     * @returns the top rows, longest first.
     */
    const rank = (selector, worth) => measured.filter(worth).sort(selector).slice(0, limit)
    const cpu = rank((a, b) => b.cpuPercent - a.cpuPercent, (row) => row.cpuPercent > 0)
    const memory = rank((a, b) => b.memoryBytes - a.memoryBytes, (row) => row.memoryBytes > 0)
    const io = rank(
      (a, b) => b.readBytesPerSecond + b.writeBytesPerSecond - (a.readBytesPerSecond + a.writeBytesPerSecond),
      (row) => row.readBytesPerSecond + row.writeBytesPerSecond > 0,
    )

    // Only the winners need a readable name, and their command line costs one more read each.
    const winners = [...new Map([...cpu, ...memory, ...io].map((row) => [row.pid, row])).values()]
    const names = new Map(await Promise.all(winners.map(async (row) => [row.pid, await processName(row.pid, row.comm)])))
    const shape = (row, value) => ({
      pid: row.pid,
      name: names.get(row.pid) ?? row.comm,
      value,
      cpuPercent: row.cpuPercent,
      memoryBytes: row.memoryBytes,
      readBytesPerSecond: Math.round(row.readBytesPerSecond),
      writeBytesPerSecond: Math.round(row.writeBytesPerSecond),
    })

    const data = {
      sampled: measured.length,
      limit,
      cpu: cpu.map((row) => shape(row, row.cpuPercent)),
      memory: memory.map((row) => shape(row, row.memoryBytes)),
      io: io.map((row) => shape(row, Math.round(row.readBytesPerSecond + row.writeBytesPerSecond))),
    }
    processCache = { builtAt: Date.now(), data }
    return data
  }
}

/**
 * Read every process once: CPU ticks, resident memory and I/O counters.
 * @returns the scan timestamp and the rows, unordered.
 */
async function scanProcesses() {
  const entries = await readdir('/proc').catch(() => [])
  const pids = entries.filter((entry) => /^\d+$/.test(entry))
  const rows = []
  let index = 0

  /**
   * @param pid - process id.
   */
  const readOne = async (pid) => {
    let stat
    try {
      stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    } catch {
      // The process exited between the directory listing and this read.
      return
    }
    const open = stat.indexOf('(')
    const close = stat.lastIndexOf(')')
    if (open < 0 || close < 0) return
    const comm = stat.slice(open + 1, close)
    const fields = stat.slice(close + 2).split(' ')
    const ticks = (Number(fields[11]) || 0) + (Number(fields[12]) || 0)
    const pages = Number(fields[21]) || 0

    // Kernel threads carry no I/O accounting; a failure there is normal, not an error.
    let read = 0
    let write = 0
    try {
      const io = await readFile(`/proc/${pid}/io`, 'utf8')
      read = Number(/read_bytes:\s*(\d+)/.exec(io)?.[1] ?? 0)
      write = Number(/write_bytes:\s*(\d+)/.exec(io)?.[1] ?? 0)
    } catch {
      // Leave the counters at zero.
    }

    rows.push({ pid: Number(pid), comm, ticks, memoryBytes: pages * PAGE_SIZE, read, write })
  }

  /** Small worker pool: `/proc` reads are cheap, but not free one by one. */
  const runners = Array.from({ length: Math.min(SCAN_CONCURRENCY, pids.length) }, async () => {
    while (index < pids.length) {
      const at = index++
      await readOne(pids[at])
    }
  })
  await Promise.all(runners)

  return { at: Date.now(), rows }
}

/**
 * @param rows - scanned rows.
 * @returns the rows keyed by pid, for the next sample's deltas.
 */
function indexProcesses(rows) {
  const map = new Map()
  for (const row of rows) map.set(row.pid, row)
  return map
}

/**
 * @param pid - process id.
 * @param fallback - the kernel's truncated command name.
 * @returns the executable's basename from the command line, or the fallback.
 */
async function processName(pid, fallback) {
  try {
    const cmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8')
    // Daemons such as sshd rewrite their argv in place, so the first chunk can hold spaces.
    const token = (cmdline.split('\0')[0] ?? '').trim().split(/\s+/)[0] ?? ''
    if (token === '') return fallback
    const base = token.split('/').pop() ?? ''
    if (base === '') return fallback
    return base.length > 32 ? base.slice(0, 32) : base
  } catch {
    return fallback
  }
}

/**
 * @param value - candidate top-list size.
 * @returns a usable size between 1 and 20.
 */
function clampLimit(value) {
  const limit = Number(value)
  if (!Number.isFinite(limit)) return DEFAULT_TOP_LIMIT
  return Math.min(20, Math.max(1, Math.round(limit)))
}

/**
 * Flatten a cached snapshot for JSON.
 * @param sample - the newest raw sample.
 * @param previous - the sample of the same source one interval earlier, or null.
 * @param meta - label, fallback note, refresh interval and mount point.
 * @returns the payload the Client half renders.
 */
function compose(sample, previous, meta) {
  const elapsed = previous === null ? 0 : (sample.at - previous.at) / 1000
  /**
   * @param now - current counter value.
   * @param before - earlier counter value.
   * @returns the per-second rate, or null when no comparable pair exists.
   */
  const rate = (now, before) => {
    if (previous === null || elapsed <= 0) return null
    if (!Number.isFinite(now) || !Number.isFinite(before) || now < before) return null
    return (now - before) / elapsed
  }

  const cpuTotalDelta = previous === null ? 0 : sample.cpuTotal - previous.cpuTotal
  const cpuIdleDelta = previous === null ? 0 : sample.cpuIdle - previous.cpuIdle
  const cpuPercent =
    previous !== null && cpuTotalDelta > 0 && cpuIdleDelta >= 0
      ? percent((cpuTotalDelta - cpuIdleDelta) / cpuTotalDelta)
      : null

  const memoryUsed = Math.max(0, sample.memTotal - sample.memAvailable)
  // `df` semantics: blocks reserved for root are used, not free. Reporting `total - avail`
  // instead would inflate the number by ext4's 5% reserve and disagree with `df -h`.
  const diskUsed = Math.max(0, sample.fsTotal - sample.fsFree)

  return {
    hostname: meta.label,
    source: sample.source,
    note: meta.note,
    sampledAt: new Date(sample.at).toISOString(),
    refreshMs: meta.refreshMs,
    cores: cpus().length,
    cpu: { percent: cpuPercent },
    memory: {
      percent: sample.memTotal > 0 ? percent(memoryUsed / sample.memTotal) : null,
      usedBytes: memoryUsed,
      totalBytes: sample.memTotal,
      availableBytes: sample.memAvailable,
    },
    disk: {
      mount: meta.mount,
      percent: sample.fsTotal > 0 ? percent(diskUsed / sample.fsTotal) : null,
      usedBytes: diskUsed,
      totalBytes: sample.fsTotal,
      readBytesPerSecond: rate(sample.diskRead, previous?.diskRead ?? NaN),
      writeBytesPerSecond: rate(sample.diskWrite, previous?.diskWrite ?? NaN),
    },
    network: {
      rxBytesPerSecond: rate(sample.netRx, previous?.netRx ?? NaN),
      txBytesPerSecond: rate(sample.netTx, previous?.netTx ?? NaN),
    },
    load: sample.load,
    uptimeSeconds: sample.uptimeSeconds,
  }
}

/**
 * Read one sample from `prometheus-node-exporter`'s text exposition.
 * @param url - scrape URL.
 * @param mount - filesystem whose usage is reported.
 * @returns a raw sample in the same shape `readProc` returns.
 */
async function readExporter(url, mount) {
  const response = await fetch(url, {
    headers: { accept: 'text/plain' },
    signal: AbortSignal.timeout(SCRAPE_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const samples = parseExposition(await response.text())

  /**
   * @param name - metric name.
   * @param accept - optional label predicate.
   * @returns the sum of every matching sample.
   */
  const sum = (name, accept) => {
    let total = 0
    let found = false
    for (const sample of samples) {
      if (sample.name !== name) continue
      if (accept !== undefined && !accept(sample.labels)) continue
      total += sample.value
      found = true
    }
    return found ? total : null
  }
  /**
   * @param name - metric name.
   * @returns the first matching sample's value, or null.
   */
  const first = (name) => {
    const found = samples.find((sample) => sample.name === name)
    return found === undefined ? null : found.value
  }

  const cpuTotal = sum('node_cpu_seconds_total')
  const cpuIdle = sum('node_cpu_seconds_total', (labels) => labels.mode === 'idle')
  const memTotal = first('node_memory_MemTotal_bytes')
  const memFree = first('node_memory_MemFree_bytes')
  const memAvailable =
    first('node_memory_MemAvailable_bytes') ??
    (memFree === null
      ? null
      : memFree + (first('node_memory_Buffers_bytes') ?? 0) + (first('node_memory_Cached_bytes') ?? 0))
  const bootTime = first('node_boot_time_seconds')
  const filesystem = pickFilesystem(samples, mount)

  if (cpuTotal === null || memTotal === null || memAvailable === null) {
    throw new Error('exposition lacks cpu or memory counters')
  }

  return {
    source: 'node_exporter',
    at: Date.now(),
    cpuTotal,
    cpuIdle: cpuIdle ?? 0,
    memTotal,
    memAvailable,
    netRx: sum('node_network_receive_bytes_total', (labels) => labels.device !== 'lo') ?? 0,
    netTx: sum('node_network_transmit_bytes_total', (labels) => labels.device !== 'lo') ?? 0,
    diskRead: sum('node_disk_read_bytes_total', (labels) => WHOLE_DISK.test(labels.device ?? '')) ?? 0,
    diskWrite: sum('node_disk_written_bytes_total', (labels) => WHOLE_DISK.test(labels.device ?? '')) ?? 0,
    fsTotal: filesystem.total,
    fsFree: filesystem.free,
    load: {
      one: first('node_load1') ?? 0,
      five: first('node_load5') ?? 0,
      fifteen: first('node_load15') ?? 0,
    },
    uptimeSeconds:
      bootTime === null ? 0 : Math.max(0, Math.round(Date.now() / 1000 - bootTime)),
  }
}

/**
 * Pick the reported filesystem out of the exposition: the mount point asked for, largest
 * instance first, so an overlay mount does not win over the real root device.
 * @param samples - parsed exposition.
 * @param mount - mount point to report.
 * @returns total and available bytes; zeroes when the exporter describes no such mount.
 */
function pickFilesystem(samples, mount) {
  const sizes = samples.filter(
    (sample) => sample.name === 'node_filesystem_size_bytes' && sample.labels.mountpoint === mount,
  )
  if (sizes.length === 0) return { total: 0, free: 0 }
  const chosen = sizes.reduce((best, candidate) => (candidate.value > best.value ? candidate : best))
  const read = (name) =>
    samples.find(
      (sample) =>
        sample.name === name &&
        sample.labels.mountpoint === mount &&
        sample.labels.device === chosen.labels.device,
    )?.value ?? null
  // `free` is f_bfree (`df` semantics); older exporters omit it, then `avail` is the fallback.
  const free = read('node_filesystem_free_bytes') ?? read('node_filesystem_avail_bytes') ?? 0
  return { total: chosen.value, free }
}

/**
 * Parse the Prometheus text exposition format, ignoring comments and timestamps.
 * @param text - exposition body.
 * @returns named samples with their labels.
 */
function parseExposition(text) {
  const samples = []
  for (const line of text.split('\n')) {
    if (line === '' || line.startsWith('#')) continue
    const match = SAMPLE_LINE.exec(line)
    if (match === null) continue
    const value = Number(match[3])
    if (!Number.isFinite(value)) continue
    samples.push({ name: match[1], labels: parseLabels(match[2] ?? ''), value })
  }
  return samples
}

/**
 * @param source - label set body, `a="1",b="2"`.
 * @returns the label map.
 */
function parseLabels(source) {
  const labels = {}
  LABEL_PAIR.lastIndex = 0
  let match = LABEL_PAIR.exec(source)
  while (match !== null) {
    labels[match[1]] = match[2].replace(/\\(["\\])/g, '$1')
    match = LABEL_PAIR.exec(source)
  }
  return labels
}

/**
 * Read one sample straight from `/proc` plus `statfs`, so the widget survives a stopped
 * exporter.
 * @param mount - filesystem whose usage is reported.
 * @returns a raw sample.
 */
async function readProc(mount) {
  const [stat, meminfo, netdev, diskstats, uptime, loadavg, filesystem] = await Promise.all([
    readFile('/proc/stat', 'utf8'),
    readFile('/proc/meminfo', 'utf8'),
    readFile('/proc/net/dev', 'utf8'),
    readFile('/proc/diskstats', 'utf8'),
    readFile('/proc/uptime', 'utf8'),
    readFile('/proc/loadavg', 'utf8'),
    statfs(mount).catch(() => null),
  ])

  const cpuLine = stat.split('\n').find((line) => line.startsWith('cpu '))
  if (cpuLine === undefined) throw new Error('/proc/stat has no aggregate cpu line')
  const cpuFields = cpuLine.trim().split(/\s+/).slice(1, 9).map(Number)
  if (cpuFields.some((field) => !Number.isFinite(field))) throw new Error('/proc/stat cpu line is malformed')
  const cpuIdle = (cpuFields[3] ?? 0) + (cpuFields[4] ?? 0)
  const cpuTotal = cpuFields.reduce((total, field) => total + field, 0)

  const memory = parseMeminfo(meminfo)
  const memTotal = memory.MemTotal ?? 0
  const memAvailable =
    memory.MemAvailable ??
    (memory.MemFree ?? 0) + (memory.Buffers ?? 0) + (memory.Cached ?? 0)

  let netRx = 0
  let netTx = 0
  for (const line of netdev.split('\n')) {
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const device = line.slice(0, colon).trim()
    if (device === '' || device === 'lo' || device.startsWith('lo:')) continue
    const fields = line.slice(colon + 1).trim().split(/\s+/).map(Number)
    if (fields.length < 16) continue
    netRx += fields[0] ?? 0
    netTx += fields[8] ?? 0
  }

  let diskRead = 0
  let diskWrite = 0
  for (const line of diskstats.split('\n')) {
    const fields = line.trim().split(/\s+/)
    if (fields.length < 10) continue
    if (!WHOLE_DISK.test(fields[2])) continue
    diskRead += (Number(fields[5]) || 0) * 512
    diskWrite += (Number(fields[9]) || 0) * 512
  }

  const loadValues = loadavg.trim().split(/\s+/).slice(0, 3).map(Number)

  return {
    source: 'proc',
    at: Date.now(),
    cpuTotal,
    cpuIdle,
    memTotal,
    memAvailable,
    netRx,
    netTx,
    diskRead,
    diskWrite,
    fsTotal: filesystem === null ? 0 : filesystem.bsize * filesystem.blocks,
    fsFree: filesystem === null ? 0 : filesystem.bsize * filesystem.bfree,
    load: {
      one: Number.isFinite(loadValues[0]) ? loadValues[0] : 0,
      five: Number.isFinite(loadValues[1]) ? loadValues[1] : 0,
      fifteen: Number.isFinite(loadValues[2]) ? loadValues[2] : 0,
    },
    uptimeSeconds: Number(uptime.trim().split(/\s+/)[0]) || 0,
  }
}

/**
 * @param text - `/proc/meminfo` body.
 * @returns byte values keyed by field name.
 */
function parseMeminfo(text) {
  const values = {}
  for (const line of text.split('\n')) {
    const match = /^([A-Za-z_()]+):\s+(\d+)(?:\s+kB)?/.exec(line)
    if (match === null) continue
    values[match[1]] = Number(match[2]) * 1024
  }
  return values
}

/**
 * @param value - fraction, 0..1.
 * @returns the percentage rounded to one decimal, clamped to 0..100.
 */
function percent(value) {
  if (!Number.isFinite(value)) return null
  return Math.min(100, Math.max(0, Math.round(value * 1000) / 10))
}

/**
 * @param value - candidate refresh interval, ms.
 * @returns a usable interval inside the accepted bounds.
 */
function clampInterval(value) {
  const interval = Number(value)
  if (!Number.isFinite(interval)) return DEFAULT_REFRESH_MS
  return Math.min(MAX_REFRESH_MS, Math.max(MIN_REFRESH_MS, Math.round(interval)))
}

/**
 * @param value - Config value.
 * @returns the string, or undefined when it is absent or blank.
 */
function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * @param error - thrown value.
 * @returns its message.
 */
function message(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * @param ms - delay in milliseconds.
 * @returns a promise resolved after the delay.
 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Write a JSON answer.
 * @param response - server response.
 * @param status - HTTP status code.
 * @param body - JSON-serializable body.
 * @param headers - extra response headers.
 */
function respond(response, status, body, headers = {}) {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...headers,
  })
  response.end(text)
}
