/**
 * dsh-autocompact — жёсткий потолок контекста для любой сессии процесса.
 *
 * Зачем. Штатный автокомпакт (`@deepseek-ai/dsh-compaction-basic`) срабатывает на доле
 * окна модели (`thresholdRatio` по умолчанию 0.8): на окне в миллион токенов это 800
 * тысяч — к этому моменту ход уже дорогой, а провайдер может ответить переполнением
 * раньше. Плагин держит собственный потолок в абсолютных токенах давления
 * (`ctx.tokenMeter.measure(...).totalTokens`) и действует во всех сессиях процесса — и
 * новых, и возобновлённых, и уже открытых, а не только в свежих чатах.
 *
 * Два пути, оба — встроенная компакция харнеса, своего суммаризатора нет:
 *
 * 1. Агент простаивает (конец хода, открытие/возобновление сессии, загрузка плагина) —
 *    вызывается ровно встроенная команда `/compact` через `ctx.commands.execute`:
 *    в журнале сессии остаются её `command/run` и `command/done`, в транскрипте видно
 *    штатное «Compacted N history items».
 * 2. Идёт ход и давление перевалило порог — `/compact` там недоступна: её
 *    `compactNow` берёт простой через `agent.runMaintenance` и на активном агенте
 *    отвечает `busy`. Поэтому тот же движок вызывается напрямую
 *    `compaction.compactRegion(start, end, agent, signal)` — с сохранённым хвостом
 *    (`tailTokens`), чтобы не выкинуть задачу, над которой агент как раз работает.
 *
 * Движок ищется лениво (`engineOf`): в TUI/headless он на плоскости хоста, а в
 * веб-приложении живёт в изолированной группе пресета и снаружи не виден — там остаётся
 * только путь через команду `/compact` на простое (см. README).
 *
 * Почему не «просто выставить thresholdRatio»: доля окна не даёт абсолютного потолка,
 * а он нужен независимо от того, на какой модели идёт сессия.
 *
 * Точки подключения — публичная карта событий (`agent/created`, `agent/status`,
 * `agent/pre-step`). Пока давление ниже порога, плагин не пишет ничего.
 *
 * @module dsh-autocompact
 */

export const name = 'autocompact'
export const inject = ['commands', 'tokenMeter', 'agents']

/** Потолок давления по умолчанию, токены. */
const DEFAULT_THRESHOLD_TOKENS = 400_000
/** Сколько свежего контекста сохранять при компакции внутри хода, токены. */
const DEFAULT_TAIL_TOKENS = 100_000
/** Насколько давление должно вырасти после попытки в ходе, чтобы пробовать снова. */
const DEFAULT_GROWTH_TOKENS = 50_000
/**
 * Ниже этого объёма сжимаемый кусок не трогаем: сводка почти наверняка окажется не
 * меньше него, а попытка стоит отдельного запроса к модели к суммаризатору.
 */
const DEFAULT_MIN_COMPACT_TOKENS = 20_000
/** Пауза после создания агента: даём сессии встать, прежде чем мерить. */
const DEFAULT_SETTLE_MS = 1_000

/**
 * Целое положительное число из конфига либо значение по умолчанию.
 * @param value - значение из Config.
 * @param fallback - значение по умолчанию.
 * @returns проверенное число.
 */
function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

/**
 * Текст ошибки для журнала.
 * @param error - любое пойманное значение.
 * @returns строка для лога.
 */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Смонтировать потолок контекста.
 * @param ctx - контекст плагина (cordis); сервисы `commands`, `tokenMeter`, `agents`.
 * @param config - Config из patch-слоя профиля.
 */
export function apply(ctx, config = {}) {
  const enabled = config.enabled !== false
  const thresholdTokens = positiveInteger(config.thresholdTokens, DEFAULT_THRESHOLD_TOKENS)
  const tailTokens = Math.min(
    positiveInteger(config.tailTokens, DEFAULT_TAIL_TOKENS),
    Math.floor(thresholdTokens / 2),
  )
  const growthTokens = positiveInteger(config.growthTokens, DEFAULT_GROWTH_TOKENS)
  const minCompactTokens = positiveInteger(config.minCompactTokens, DEFAULT_MIN_COMPACT_TOKENS)
  const settleMs = positiveInteger(config.settleDelayMs, DEFAULT_SETTLE_MS)

  if (!enabled) {
    ctx.logger.info('autocompact: выключен конфигом (enabled: false)')
    return
  }

  /** agent -> контроллер отмены текущей компакции. */
  const inflight = new Map()
  /** Агенты, для которых компакция на простое уже идёт. */
  const idleRuns = new Set()
  /** agent -> давление сразу после последней попытки внутри хода. */
  const afterAttempt = new WeakMap()
  /** Предупреждение «движок изолирован» — один раз на процесс, а не на сессию. */
  let midTurnWarned = false
  /** Отложенные проверки после создания агента; снимаются на выгрузке. */
  const timers = new Set()

  ctx.logger.info(`autocompact: потолок ${thresholdTokens} токенов, хвост в ходе ${tailTokens}`)

  /**
   * Движок компакции, если он виден из этой области.
   *
   * В TUI/headless-профилях `compaction-basic` смонтирован на плоскости хоста, и
   * `ctx.compaction` доступен напрямую. В веб-приложении (desktop/web) тот же движок
   * живёт внутри пресета агента в изолированной группе (`isolate: compaction`), поэтому
   * ни хост, ни `agent.ctx` его не видят — там остаётся штатная команда `/compact`.
   *
   * @param agent - агент, в чьей области ищем движок.
   * @returns движок компакции либо undefined.
   */
  function engineOf(agent) {
    for (const scope of [agent.ctx, ctx]) {
      try {
        const engine = scope?.get?.('compaction')
        if (engine !== undefined && engine !== null) return engine
      } catch {
        // В этой области сервиса нет — смотрим следующую.
      }
    }
    return undefined
  }

  /**
   * Текущее давление сессии.
   * @param agent - агент, чью сессию меряем.
   * @returns оценка request+response давления в токенах.
   */
  function pressureOf(agent) {
    return ctx.tokenMeter.measure(agent.session).totalTokens
  }

  /**
   * Сбалансирован ли разрез перед позицией поверхности по парам tool-call → tool/result.
   * @param session - сессия с поверхностью.
   * @param surface - последовательность seq текущей поверхности.
   * @param keepFromIdx - индекс, перед которым проверяется разрез.
   * @returns true, когда ни один вызов инструмента не остаётся без результата.
   */
  function balancedBefore(session, surface, keepFromIdx) {
    let open = 0
    for (let index = 0; index < keepFromIdx; index += 1) {
      const event = session.eventAt(surface[index])
      if (event === undefined) return false
      if (event.type === 'assistant/message') {
        open += event.data.message.content.filter((block) => block.type === 'tool-call').length
      } else if (event.type === 'tool/result') {
        open -= 1
      }
    }
    return open === 0
  }

  /**
   * Выбрать диапазон для принудительной компакции внутри хода: всё, кроме свежего
   * хвоста в `tailTokens`, без разрыва пар tool-call/tool/result. Повторяет выбор
   * штатного движка, но со своим бюджетом хвоста.
   * @param session - сессия агента.
   * @param nodes - взвешенные узлы поверхности из `ctx.tokenMeter.measure`.
   * @returns включительный диапазон seq и его цена в токенах либо null, если сжимать нечего.
   */
  function selectRange(session, nodes) {
    if (nodes.length === 0) return null
    const surface = session.surface.nodes
    if (surface.length !== nodes.length) return null
    const head = session.eventAt(surface[0])
    const firstIdx = head !== undefined && head.type === 'system/message' ? 1 : 0
    let accumulated = 0
    let keepFromIdx = nodes.length
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      accumulated += nodes[index].tokens
      keepFromIdx = index
      if (accumulated >= tailTokens) break
    }
    if (keepFromIdx <= firstIdx) return null
    while (keepFromIdx > firstIdx) {
      if (balancedBefore(session, surface, keepFromIdx)) break
      keepFromIdx -= 1
    }
    if (keepFromIdx <= firstIdx) return null
    let tokens = 0
    for (let index = firstIdx; index < keepFromIdx; index += 1) tokens += nodes[index].tokens
    return { start: surface[firstIdx], end: surface[keepFromIdx - 1], tokens }
  }

  /**
   * Компакция на простое — встроенной командой `/compact`.
   * @param agent - агент, который сейчас простаивает.
   * @returns промис, который резолвится после попытки (ошибки не пробрасываются).
   */
  async function compactAtIdle(agent) {
    if (idleRuns.has(agent)) return
    if (agent.status !== 'idle') return
    let before
    try {
      before = pressureOf(agent)
    } catch (error) {
      ctx.logger.warn(`autocompact: не удалось измерить сессию ${agent.session.id}: ${errorText(error)}`)
      return
    }
    if (before < thresholdTokens) return

    idleRuns.add(agent)
    const controller = new AbortController()
    inflight.set(agent, controller)
    try {
      const execution = await ctx.commands.execute(agent, '/compact', [], controller.signal)
      if (execution === undefined) {
        ctx.logger.warn('autocompact: команда /compact не зарегистрирована в этом профиле, компакция не выполнена')
        return
      }
      const after = pressureOf(agent)
      const outcome = execution.result.kind === 'success' ? 'ok' : 'ошибка'
      ctx.logger.info(
        `autocompact: /compact по сессии ${agent.session.id} — ${before} → ${after} токенов (${outcome}${execution.result.text === undefined ? '' : `: ${execution.result.text}`})`,
      )
    } catch (error) {
      if (!controller.signal.aborted) {
        ctx.logger.warn(`autocompact: /compact не выполнился для сессии ${agent.session.id}: ${errorText(error)}`)
      }
    } finally {
      inflight.delete(agent)
      idleRuns.delete(agent)
    }
  }

  /**
   * Компакция внутри хода, на шаге: `/compact` там отвечает `busy`, поэтому зовём
   * движок напрямую, сохраняя свежий хвост и не разрывая пары инструментов.
   * @param agent - агент, который вот-вот сделает запрос к модели.
   * @param signal - сигнал отмены текущего хода.
   * @returns промис, который резолвится после попытки (ошибки не пробрасываются).
   */
  async function capDuringTurn(agent, signal) {
    if (signal.aborted) return
    const engine = engineOf(agent)
    if (engine === undefined) {
      if (!midTurnWarned) {
        midTurnWarned = true
        ctx.logger.info(
          'autocompact: движок компакции изолирован в пресете сессии — внутри хода не сжимаем, работаем командой /compact на простое',
        )
      }
      return
    }
    let measurement
    try {
      measurement = ctx.tokenMeter.measure(agent.session)
    } catch (error) {
      ctx.logger.warn(`autocompact: не удалось измерить сессию ${agent.session.id}: ${errorText(error)}`)
      return
    }
    const before = measurement.totalTokens
    if (before < thresholdTokens) {
      afterAttempt.delete(agent)
      return
    }
    const attemptBase = afterAttempt.get(agent)
    if (attemptBase !== undefined && before < attemptBase + growthTokens) return
    const range = selectRange(agent.session, measurement.nodes)
    if (range === null) {
      afterAttempt.set(agent, before)
      return
    }
    if (range.tokens < minCompactTokens) {
      // Давление сидит в свежем хвосте, который мы условились сохранять: сводка вышла бы
      // не меньше сжимаемого куска, а запрос к суммаризатору уже стоил бы денег.
      afterAttempt.set(agent, before)
      return
    }
    try {
      const result = await engine.compactRegion(range.start, range.end, agent, signal)
      const after = pressureOf(agent)
      afterAttempt.set(agent, after)
      ctx.logger.info(
        `autocompact: компакция в ходе сессии ${agent.session.id} — ${before} → ${after} токенов, скрыто узлов ${result.shadowedSeqs.length}`,
      )
    } catch (error) {
      afterAttempt.set(agent, before)
      if (!signal.aborted) {
        ctx.logger.warn(`autocompact: компакция в ходе сессии ${agent.session.id} не удалась: ${errorText(error)}`)
      }
    }
  }

  /**
   * Поставить проверку после создания агента (новая, возобновлённая, очищенная сессия).
   * @param agent - только что созданный агент.
   */
  function scheduleCheck(agent) {
    const timer = setTimeout(() => {
      timers.delete(timer)
      void compactAtIdle(agent)
    }, settleMs)
    timer.unref?.()
    timers.add(timer)
  }

  ctx.on('agent/created', ({ agent }) => {
    scheduleCheck(agent)
    return undefined
  })

  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') void compactAtIdle(agent)
  })

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    try {
      await capDuringTurn(agent, signal)
    } catch (error) {
      ctx.logger.warn(`autocompact: шаговая проверка упала: ${errorText(error)}`)
    }
    return next()
  })

  ctx.on('agent/disposed', ({ agent }) => {
    inflight.get(agent)?.abort(new Error('agent disposed'))
    inflight.delete(agent)
  })

  // Плагин мог загрузиться в уже работающий процесс: живые агенты проверку не получат
  // от `agent/created`, поэтому проходим по ним один раз на загрузке.
  const live = (() => {
    try {
      return ctx.agents.list()
    } catch {
      return []
    }
  })()
  for (const agent of live) scheduleCheck(agent)

  ctx.effect(() => async () => {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    for (const controller of inflight.values()) controller.abort(new Error('plugin disposed'))
    inflight.clear()
  }, 'autocompact: deferred checks and inflight compactions')
}
