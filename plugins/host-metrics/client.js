/**
 * dsh-host-metrics — Client half.
 *
 * The left sidebar is where the shell keeps navigation, so this plugin takes the one seat that
 * is additive there: a global panel row (`sidebar.panellist`) that reads the machine out loud —
 * `CPU 24% · RAM 38% · DSK 24%` — and opens a full page (`main`, keyed by the same id) with the
 * slow-moving detail: totals in bytes, disk read/write, network rates, load 1/5/15, uptime and
 * which source the Host read.
 *
 * The row's label is the only place these numbers can live: the sidebar draws a panel row's
 * glyph from the slot and its title from the entry's `label`, and it resolves that label when
 * the entry changes. So the label is recomputed from each poll and the entry is re-registered
 * only when the text actually differs — one slot mutation per visible change, not per tick.
 *
 * Numbers come from `GET /plugin/host-metrics`; the browser never touches the machine. One
 * shared poller serves the row and the page, so opening the page costs nothing extra.
 *
 * @module dsh-host-metrics/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-host-metrics',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace of this plugin, matching `./locale/*.json`. */
    const NS = 'host-metrics'
    /** Snapshot route, same origin as the page. */
    const ENDPOINT = '/plugin/host-metrics'
    /** Panel id in `sidebar.panellist` and the key of the same id in `main`. */
    const PANEL_ID = 'host-metrics'
    /** Poll interval while the detail page is open, before the Host reports its own, ms. */
    const FAST_POLL_MS = 5_000
    /** Poll interval while only the sidebar row is mounted, ms: a glance does not need seconds. */
    const SLOW_POLL_MS = 30_000
    /** Request timeout, ms: a hung poll must not stop the next one. */
    const REQUEST_TIMEOUT_MS = 4_000

    /** English strings; a slot-provided `t` takes over when the Host ships dictionaries. */
    const DICT = {
      panelTitle: 'Server metrics',
      rowCpu: 'CPU',
      rowMemory: 'RAM',
      rowDisk: 'DSK',
      cpu: 'CPU',
      memory: 'Memory',
      disk: 'Disk',
      load: 'Load average',
      network: 'Network',
      diskIo: 'Disk throughput',
      uptime: 'Uptime',
      cores: '{count} cores',
      usedOf: '{used} of {total}',
      mountPoint: 'on {mount}',
      read: 'read',
      write: 'write',
      inbound: 'in',
      outbound: 'out',
      sourceExporter: 'node_exporter',
      sourceProc: '/proc fallback',
      sampled: 'sampled {age} ago',
      refresh: 'every {seconds}s',
      unavailable: 'no metrics',
      topTitle: 'What eats the resources',
      topSampled: '{count} processes',
      topCpu: 'CPU',
      topMemory: 'Memory',
      topIo: 'Disk I/O',
      topIdle: 'nothing right now',
      topNote: 'CPU is a share of one core, the way top counts it; CPU and disk are averages over the poll interval; memory is the resident set; disk counts block I/O, not cache.',
      hint: 'The Host half reads the exporter on loopback and falls back to /proc; nothing here talks to the machine directly.',
    }

    /**
     * @param t - translate function from the slot, or undefined.
     * @param key - dictionary key.
     * @param params - `{name}` substitutions.
     * @returns the translated string.
     */
    function translate(t, key, params) {
      const fallback = interpolate(DICT[key] ?? key, params)
      if (typeof t !== 'function') return fallback
      let text
      try {
        text = t(key, params)
      } catch {
        return fallback
      }
      return typeof text === 'string' && text !== key ? text : fallback
    }

    /**
     * @param template - text with `{name}` placeholders.
     * @param params - substitution map.
     * @returns the substituted text.
     */
    function interpolate(template, params) {
      if (params === undefined) return template
      return String(template).replace(/\{(\w+)\}/g, (whole, name) =>
        params[name] === undefined ? whole : String(params[name]),
      )
    }

    /** @returns the page locale, for number formatting. */
    function intlLocale() {
      try {
        if (typeof window !== 'undefined' && typeof window.navigator?.language === 'string') {
          return window.navigator.language
        }
      } catch {
        // A restricted navigator only costs locale-aware digits.
      }
      return 'en'
    }

    /**
     * @param value - number to format.
     * @param digits - fraction digits.
     * @returns locale-formatted digits, or an em dash.
     */
    function number(value, digits = 0) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      try {
        return new Intl.NumberFormat(intlLocale(), {
          minimumFractionDigits: 0,
          maximumFractionDigits: digits,
        }).format(value)
      } catch {
        return String(Math.round(value * 10 ** digits) / 10 ** digits)
      }
    }

    /**
     * @param value - percentage, 0..100.
     * @param digits - fraction digits.
     * @returns the percentage text, or an em dash.
     */
    function percentText(value, digits = 1) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      return `${number(value, digits)}%`
    }

    /**
     * @param value - byte count.
     * @returns human-readable size, binary units.
     */
    function bytes(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
      let size = Math.abs(value)
      let unit = 0
      while (size >= 1024 && unit < units.length - 1) {
        size /= 1024
        unit += 1
      }
      return `${number(size, unit === 0 ? 0 : size < 10 ? 1 : 0)} ${units[unit]}`
    }

    /**
     * @param value - bytes per second.
     * @returns readable throughput.
     */
    function throughput(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      return `${bytes(value)}/s`
    }

    /**
     * @param seconds - uptime in seconds.
     * @returns compact uptime such as `12d 4h 9m`.
     */
    function duration(seconds) {
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '—'
      const days = Math.floor(seconds / 86400)
      const hours = Math.floor((seconds % 86400) / 3600)
      const minutes = Math.floor((seconds % 3600) / 60)
      const parts = []
      if (days > 0) parts.push(`${days}d`)
      if (hours > 0 || days > 0) parts.push(`${hours}h`)
      parts.push(`${minutes}m`)
      return parts.join(' ')
    }

    /**
     * @param iso - ISO timestamp of the sample.
     * @returns how long ago it was taken.
     */
    function age(iso) {
      const sampled = Date.parse(iso)
      if (Number.isNaN(sampled)) return '—'
      const seconds = Math.max(0, Math.round((Date.now() - sampled) / 1000))
      return seconds < 120 ? `${seconds}s` : duration(seconds)
    }

    /**
     * Tone of a percentage, in the host's state colors.
     * @param value - percentage.
     * @param warnAt - first threshold.
     * @param dangerAt - second threshold.
     * @returns a tone name.
     */
    function tone(value, warnAt, dangerAt) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'ok'
      if (value >= dangerAt) return 'danger'
      if (value >= warnAt) return 'warn'
      return 'ok'
    }

    /**
     * One shared snapshot store. The row and the page read the same poll, and the poll only runs
     * as fast as something on screen needs it: the page asks for the fast cadence, the row is
     * content with the slow one, and a hidden tab stops polling altogether.
     * @param endpoint - snapshot route.
     * @returns the store with `getSnapshot`, `subscribe`, `start` and `stop`.
     */
    function createStore(endpoint) {
      let state = { data: null, error: null }
      /** Mounted subscribers, mapped to whether each wants the fast cadence. */
      const listeners = new Map()
      let running = false
      let busy = false
      let handle
      let controller
      /** Cadence reported by the Host, used while something asks for the fast one. */
      let fastMs = FAST_POLL_MS

      /** @param next - new state; notifies every subscriber. */
      const publish = (next) => {
        state = next
        for (const listener of [...listeners.keys()]) {
          try {
            listener()
          } catch {
            // One broken subscriber must not stop the poll.
          }
        }
      }

      /** @returns whether any mounted subscriber asked for the fast cadence. */
      const wantsFast = () => {
        for (const fast of listeners.values()) if (fast) return true
        return false
      }

      /** @returns whether the page is in a background tab. */
      const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

      /**
       * @returns the delay before the next poll, or null to stop polling: a hidden tab with
       * nothing but the sidebar row costs nothing at all.
       */
      const delay = () => {
        if (hidden()) return wantsFast() ? SLOW_POLL_MS : null
        return wantsFast() ? fastMs : SLOW_POLL_MS
      }

      /** @param ms - delay, or null to leave the poll idle. */
      const schedule = (ms) => {
        if (!running) return
        if (handle !== undefined) {
          clearTimeout(handle)
          handle = undefined
        }
        if (ms === null) return
        handle = setTimeout(load, ms)
      }

      /** Re-plan the next poll after the set of subscribers changed. */
      const replan = () => {
        if (running) schedule(delay())
      }

      /** Fetch one snapshot and schedule the next. */
      const load = async () => {
        if (!running || busy) return
        busy = true
        controller = typeof AbortController === 'function' ? new AbortController() : undefined
        const timeout =
          controller === undefined ? undefined : setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
        try {
          // Only an open page needs the rankings: the sidebar row must not pay for a /proc walk.
          const url = wantsFast() ? `${endpoint}?procs=1` : endpoint
          const response = await fetch(url, {
            headers: { accept: 'application/json' },
            signal: controller?.signal,
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const next = await response.json()
          if (typeof next.refreshMs === 'number' && next.refreshMs >= 1_000) fastMs = next.refreshMs
          publish({ data: next, error: null })
        } catch (failure) {
          publish({
            data: state.data,
            error: failure instanceof Error ? failure.message : String(failure),
          })
        } finally {
          if (timeout !== undefined) clearTimeout(timeout)
          busy = false
          schedule(delay())
        }
      }

      /** A returning tab polls at once instead of waiting out the idle delay. */
      const onVisibility = () => {
        if (hidden()) {
          if (handle !== undefined) {
            clearTimeout(handle)
            handle = undefined
          }
          return
        }
        if (!busy) load()
      }

      return {
        /** @returns the current snapshot. */
        getSnapshot: () => state,
        /**
         * @param listener - called after every publish.
         * @param fast - ask for the cadence of an open page instead of the sidebar's.
         * @returns the unsubscribe function.
         */
        subscribe(listener, fast = false) {
          listeners.set(listener, fast)
          // The row's snapshot has no rankings; a page that mounts onto it asks right away
          // instead of waiting out the interval.
          if (fast && !busy && state.data !== null && state.data.processes === undefined) {
            load()
          } else {
            replan()
          }
          return () => {
            listeners.delete(listener)
            replan()
          }
        },
        /** Start polling once. */
        start() {
          if (running) return
          running = true
          if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', onVisibility)
          }
          load()
        },
        /** Stop polling and abort the request in flight. */
        stop() {
          running = false
          if (handle !== undefined) clearTimeout(handle)
          handle = undefined
          if (controller !== undefined) controller.abort()
          if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVisibility)
          }
        },
      }
    }

    const store = createStore(ENDPOINT)

    /**
     * @param fast - subscribe with the cadence of an open page instead of the sidebar's.
     * @returns the live snapshot state.
     */
    function useSnapshot(fast = false) {
      const subscribe = React.useCallback((listener) => store.subscribe(listener, fast), [fast])
      if (typeof React.useSyncExternalStore === 'function') {
        return React.useSyncExternalStore(subscribe, store.getSnapshot, store.getSnapshot)
      }
      const [state, setState] = React.useState(store.getSnapshot())
      React.useEffect(() => subscribe(() => setState(store.getSnapshot())), [subscribe])
      return state
    }

    /**
     * Alignment for the row glyph. It lives with the glyph, not with the page: the sidebar row
     * renders this component whether or not the page was ever opened, and an inline `<svg>` on
     * a 22px line box sits above the label's baseline without it.
     */
    const GLYPH_CSS = [
    ].join('')

    /** Page styling: host tokens only, classes under this plugin's prefix. */
    const CSS = [
      '.dshhm_page{box-sizing:border-box;width:100%;height:100%;min-height:0;overflow:auto;',
      'background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);',
      'font-size:14px;line-height:1.6}',
      '.dshhm_inner{box-sizing:border-box;max-width:880px;padding:24px 28px 40px;',
      'display:flex;flex-direction:column;gap:16px}',
      '.dshhm_head{display:flex;flex-direction:column;gap:4px}',
      '.dshhm_h1{margin:0;font-size:20px;font-weight:600;line-height:1.3}',
      '.dshhm_sub{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px;',
      'display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.dshhm_badge{display:inline-flex;align-items:center;height:20px;padding:0 6px;border-radius:6px;',
      'border:.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);',
      'font-size:11px;letter-spacing:.04em;text-transform:uppercase;font-weight:500}',
      '.dshhm_grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(232px,1fr));gap:12px}',
      '.dshhm_card{box-sizing:border-box;display:flex;flex-direction:column;gap:8px;',
      'padding:14px 16px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);',
      'background:var(--dsw-alias-bg-layer-1)}',
      '.dshhm_cardHead{display:flex;justify-content:space-between;align-items:baseline;gap:12px;',
      'font-size:13px;color:var(--dsw-alias-label-secondary)}',
      '.dshhm_big{font-size:24px;font-weight:600;line-height:1.2;font-variant-numeric:tabular-nums}',
      '.dshhm_noteSmall{font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dshhm_bar{height:6px;border-radius:3px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}',
      '.dshhm_fill{height:100%;border-radius:3px;background:var(--dsw-alias-brand-primary)}',
      '.dshhm_fill.dshhm_warn{background:var(--dsw-alias-state-warn-primary)}',
      '.dshhm_fill.dshhm_danger{background:var(--dsw-alias-state-error-primary)}',
      '.dshhm_lines{display:flex;flex-direction:column;gap:4px;font-size:12px;',
      'color:var(--dsw-alias-label-secondary)}',
      '.dshhm_line{display:flex;justify-content:space-between;gap:12px}',
      '.dshhm_value{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}',
      '.dshhm_alert{border:1px solid var(--dsw-alias-state-warn-primary);border-radius:10px;',
      'padding:10px 12px;font-size:12px;color:var(--dsw-alias-state-warn-primary)}',
      '.dshhm_hint{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.dshhm_section{display:flex;flex-direction:column;gap:10px}',
      '.dshhm_h2{margin:0;font-size:14px;font-weight:600;display:flex;align-items:baseline;gap:10px}',
      '.dshhm_h2Note{margin:0;font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary)}',
      '.dshhm_top{display:flex;flex-direction:column;gap:5px;margin-top:2px}',
      '.dshhm_topRow{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;',
      'gap:10px;font-size:12px;line-height:16px}',
      '.dshhm_topName{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
      'color:var(--dsw-alias-label-primary)}',
      '.dshhm_topPid{margin-left:6px;font-size:10px;color:var(--dsw-alias-label-secondary);',
      'font-variant-numeric:tabular-nums}',
      '.dshhm_topValue{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);',
      'white-space:nowrap}',
      '.dshhm_topIdle{font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dshhm_glyph{display:flex;align-items:center;justify-content:center;line-height:0;flex:none}',
      '.dshhm_glyph svg{display:block}',
    ].join('')

    /**
     * One labelled line inside a card.
     * @param props - name and value.
     * @returns the row.
     */
    function Line({ name, value }) {
      return h(
        'span',
        { className: 'dshhm_line' },
        h('span', null, name),
        h('span', { className: 'dshhm_value' }, value),
      )
    }

    /**
     * A percentage card with its bar and a note.
     * @param props - title, percentage, tone and note.
     * @returns the card.
     */
    function PercentCard({ title, percent, toneName, note }) {
      const width = typeof percent === 'number' && Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0
      return h(
        'div',
        { className: 'dshhm_card' },
        h('div', { className: 'dshhm_cardHead' }, h('span', null, title)),
        h('div', { className: 'dshhm_big' }, percentText(percent)),
        h(
          'div',
          { className: 'dshhm_bar' },
          h('div', {
            className: `dshhm_fill${toneName === 'ok' ? '' : ` dshhm_${toneName}`}`,
            style: { width: `${width}%` },
          }),
        ),
        note === undefined ? null : h('div', { className: 'dshhm_noteSmall' }, note),
      )
    }

    /** Colour of one bar or value, from the host's state palette. */
    const toneColour = (toneName) =>
      toneName === 'danger'
        ? 'var(--dsw-alias-state-error-primary)'
        : toneName === 'warn'
          ? 'var(--dsw-alias-state-warn-primary)'
          : 'var(--dsw-alias-label-primary)'

    /** One `LABEL 00%` group of the row: a fixed-width value box, so digits never shift. */
    const rowGroupStyle = {
      display: 'inline-flex',
      alignItems: 'baseline',
      gap: '3px',
    }
    const rowLabelStyle = {
      fontSize: '9px',
      lineHeight: '12px',
      letterSpacing: '0.06em',
      textTransform: 'uppercase',
      color: 'var(--dsw-alias-label-secondary)',
    }
    const rowValueStyle = {
      fontSize: '11px',
      lineHeight: '12px',
      fontWeight: 600,
      fontVariantNumeric: 'tabular-nums',
      minWidth: '30px',
      textAlign: 'right',
    }

    /**
     * The panel row content: three bars for CPU, memory and the root filesystem plus their
     * percentages.
     *
     * It owns the row end to end — the entry's label stays empty. Two reasons: the sidebar only
     * draws a label while it is expanded (56px of icons otherwise, so nothing would show), and a
     * label it re-projects only when the entry changes would have to be rebuilt by replacing the
     * entry, which is what made the numbers twitch. Rendered here they update in place, and the
     * fixed-width value boxes keep the row still while digits change.
     * @param props - `size` from the sidebar, 16 when wide and 18 in the rail.
     */
    function MetricsGlyph(props) {
      const t = (key, params) => translate(props.t, key, params)
      const size = props.size ?? 16
      // The rail is 36px wide: the bars carry the reading and the numbers would be clipped.
      const compact = size >= 18
      const { data } = useSnapshot()
      const bars = [
        { key: 'cpu', name: t('rowCpu'), percent: data?.cpu?.percent, tone: tone(data?.cpu?.percent, 70, 90) },
        { key: 'mem', name: t('rowMemory'), percent: data?.memory?.percent, tone: tone(data?.memory?.percent, 80, 92) },
        { key: 'disk', name: t('rowDisk'), percent: data?.disk?.percent, tone: tone(data?.disk?.percent, 80, 92) },
      ]

      const gauge = h(
        'svg',
        {
          key: 'gauge',
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block', flex: 'none' },
        },
        bars.map((bar, index) => {
          const value = typeof bar.percent === 'number' && Number.isFinite(bar.percent) ? bar.percent : 0
          const height = Math.max(2, Math.round((Math.min(100, Math.max(0, value)) / 100) * 15))
          return h('rect', {
            key: bar.key,
            x: 3 + index * 7,
            y: 17 - height,
            width: 5,
            height,
            rx: 1.4,
            fill: toneColour(bar.tone),
            opacity: 0.95,
          })
        }),
        h('path', { d: 'M2 20.5h20', stroke: 'currentColor', strokeWidth: 1, opacity: 0.4, key: 'base' }),
      )

      const values = compact
        ? []
        : bars.map((bar) =>
            h(
              'span',
              { key: bar.key, style: rowGroupStyle },
              h('span', { style: rowLabelStyle }, bar.name),
              h(
                'span',
                {
                  style:
                    bar.tone === 'ok'
                      ? rowValueStyle
                      : { ...rowValueStyle, color: toneColour(bar.tone) },
                },
                typeof bar.percent === 'number' && Number.isFinite(bar.percent)
                  ? `${Math.round(bar.percent)}%`
                  : '—',
              ),
            ),
          )

      return h(
        'span',
        {
          className: 'dshhm_glyph',
          // Inline on purpose: the row renders inside a <button>, and a <style> element there is
          // at best unnecessary. Without these an inline <svg> sits on the label's baseline.
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '8px',
            lineHeight: 0,
            flex: 'none',
            overflow: 'hidden',
            whiteSpace: 'nowrap',
          },
        },
        gauge,
        values,
      )
    }

    /**
     * One ranking: a list of processes with the value that put them there.
     * @param props - title, entries, formatter and translate function.
     * @returns the card.
     */
    function TopCard({ title, entries, format, t }) {
      return h(
        'div',
        { className: 'dshhm_card' },
        h('div', { className: 'dshhm_cardHead' }, h('span', null, title)),
        entries.length === 0
          ? h('div', { className: 'dshhm_topIdle' }, t('topIdle'))
          : h(
              'div',
              { className: 'dshhm_top' },
              entries.map((row) =>
                h(
                  'div',
                  { className: 'dshhm_topRow', key: row.pid },
                  h(
                    'span',
                    { className: 'dshhm_topName', title: `${row.name} (pid ${row.pid})` },
                    row.name,
                    h('span', { className: 'dshhm_topPid' }, String(row.pid)),
                  ),
                  h('span', { className: 'dshhm_topValue' }, format(row)),
                ),
              ),
            ),
      )
    }

    /**
     * The panel body: every number the Host reports, in host page language.
     * @param props - slot props; `t` arrives from the slot locale.
     */
    function MetricsPage(props) {
      const t = (key, params) => translate(props.t, key, params)
      const { data, error } = useSnapshot(true)
      const cores = Math.max(1, data?.cores ?? 1)
      const loadTone = tone(((data?.load?.one ?? 0) / cores) * 100, 70, 100)
      /** Per-process rankings; absent until the page's own poll brings them. */
      const rankings = data?.processes ?? null

      const header = h(
        'div',
        { className: 'dshhm_head' },
        h('h1', { className: 'dshhm_h1' }, data?.hostname ?? t('panelTitle')),
        h(
          'p',
          { className: 'dshhm_sub' },
          h('span', null, t('panelTitle')),
          data === null
            ? null
            : h(
                'span',
                { className: 'dshhm_badge' },
                data.source === 'node_exporter' ? t('sourceExporter') : t('sourceProc'),
              ),
          data === null ? null : h('span', null, t('refresh', { seconds: Math.round((data.refreshMs ?? 5000) / 1000) })),
          data === null ? null : h('span', null, t('sampled', { age: age(data.sampledAt) })),
        ),
      )

      if (data === null) {
        return h(
          'div',
          { className: 'dshhm_page' },
          h(
            'div',
            { className: 'dshhm_inner' },
            h('style', { key: 'style' }, CSS),
            header,
            h('div', { className: 'dshhm_alert' }, error === null ? t('unavailable') : error),
            h('p', { className: 'dshhm_hint' }, t('hint')),
          ),
        )
      }

      const cards = [
        h(PercentCard, {
          key: 'cpu',
          title: t('cpu'),
          percent: data.cpu?.percent,
          toneName: tone(data.cpu?.percent, 70, 90),
          note: t('cores', { count: data.cores ?? 0 }),
        }),
        h(PercentCard, {
          key: 'mem',
          title: t('memory'),
          percent: data.memory?.percent,
          toneName: tone(data.memory?.percent, 80, 92),
          note: t('usedOf', {
            used: bytes(data.memory?.usedBytes),
            total: bytes(data.memory?.totalBytes),
          }),
        }),
        h(PercentCard, {
          key: 'disk',
          title: t('disk'),
          percent: data.disk?.percent,
          toneName: tone(data.disk?.percent, 80, 92),
          note: `${t('usedOf', {
            used: bytes(data.disk?.usedBytes),
            total: bytes(data.disk?.totalBytes),
          })} · ${t('mountPoint', { mount: data.disk?.mount ?? '/' })}`,
        }),
        h(
          'div',
          { className: 'dshhm_card', key: 'load' },
          h('div', { className: 'dshhm_cardHead' }, h('span', null, t('load'))),
          h(
            'div',
            {
              className: 'dshhm_big',
              style:
                loadTone === 'ok' ? undefined : { color: `var(--dsw-alias-state-${loadTone}-primary)` },
            },
            number(data.load?.one, 2),
          ),
          h(
            'div',
            { className: 'dshhm_lines' },
            h(Line, { name: '5 min', value: number(data.load?.five, 2) }),
            h(Line, { name: '15 min', value: number(data.load?.fifteen, 2) }),
          ),
          h('div', { className: 'dshhm_noteSmall' }, t('cores', { count: data.cores ?? 0 })),
        ),
        h(
          'div',
          { className: 'dshhm_card', key: 'io' },
          h('div', { className: 'dshhm_cardHead' }, h('span', null, t('diskIo'))),
          h(
            'div',
            { className: 'dshhm_lines' },
            h(Line, { name: t('read'), value: throughput(data.disk?.readBytesPerSecond) }),
            h(Line, { name: t('write'), value: throughput(data.disk?.writeBytesPerSecond) }),
          ),
        ),
        h(
          'div',
          { className: 'dshhm_card', key: 'net' },
          h('div', { className: 'dshhm_cardHead' }, h('span', null, t('network'))),
          h(
            'div',
            { className: 'dshhm_lines' },
            h(Line, { name: t('inbound'), value: throughput(data.network?.rxBytesPerSecond) }),
            h(Line, { name: t('outbound'), value: throughput(data.network?.txBytesPerSecond) }),
          ),
        ),
        h(
          'div',
          { className: 'dshhm_card', key: 'uptime' },
          h('div', { className: 'dshhm_cardHead' }, h('span', null, t('uptime'))),
          h('div', { className: 'dshhm_big' }, duration(data.uptimeSeconds)),
        ),
      ]

      return h(
        'div',
        { className: 'dshhm_page' },
        h(
          'div',
          { className: 'dshhm_inner' },
          h('style', { key: 'style' }, CSS),
          header,
          typeof data.note === 'string' && data.note !== ''
            ? h('div', { className: 'dshhm_alert', key: 'note' }, data.note)
            : null,
          error === null ? null : h('div', { className: 'dshhm_alert', key: 'error' }, error),
          h('div', { className: 'dshhm_grid', key: 'grid' }, cards),
          rankings === null
            ? null
            : h(
                'div',
                { className: 'dshhm_section', key: 'top' },
                h(
                  'h2',
                  { className: 'dshhm_h2' },
                  t('topTitle'),
                  h('span', { className: 'dshhm_h2Note' }, t('topSampled', { count: rankings.sampled ?? 0 })),
                ),
                h(
                  'div',
                  { className: 'dshhm_grid' },
                  h(TopCard, {
                    title: t('topCpu'),
                    entries: rankings.cpu ?? [],
                    format: (row) => percentText(row.cpuPercent),
                    t,
                  }),
                  h(TopCard, {
                    title: t('topMemory'),
                    entries: rankings.memory ?? [],
                    format: (row) => bytes(row.memoryBytes),
                    t,
                  }),
                  h(TopCard, {
                    title: t('topIo'),
                    entries: rankings.io ?? [],
                    format: (row) => throughput(row.value),
                    t,
                  }),
                ),
                h('p', { className: 'dshhm_hint' }, t('topNote')),
              ),
          h('p', { className: 'dshhm_hint' }, t('hint')),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, 'en', DICT), 'host-metrics: dictionary')
        const t = ctx.locale.bind(NS)

        /** Disposer of the panel-row registration. */
        let rowDisposer

        /**
         * Install the panel row. The label stays empty on purpose: the numbers are drawn by the
         * component in the icon seat, which the sidebar renders in both the expanded column and
         * the rail, and which updates in place instead of replacing the entry.
         */
        const registerRow = () => {
          if (rowDisposer !== undefined) {
            rowDisposer()
            rowDisposer = undefined
          }
          rowDisposer = ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: -10,
              label: '',
              locale: NS,
            },
            MetricsGlyph,
          )
        }

        ctx.effect(() => {
          store.start()
          return () => {
            store.stop()
            if (rowDisposer !== undefined) {
              rowDisposer()
              rowDisposer = undefined
            }
          }
        }, 'host-metrics: poller')

        ctx.slots.inject('sidebar.panellist', () => {
          registerRow()
          return () => {
            if (rowDisposer !== undefined) {
              rowDisposer()
              rowDisposer = undefined
            }
          }
        })

        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
              locale: NS,
            },
            MetricsPage,
          ),
        )
      },
    }
  },
})
