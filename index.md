# dsh-plug — catalog

Content lives in [wiki/](wiki/); how it is maintained is in [AGENTS.md](AGENTS.md). One line per
page: what it covers and when it was written. Code lives in [plugins/](plugins/) and is not
duplicated here.

## Plugins

- [provider-limits](wiki/plugins/provider-limits.md) — OpenCode Zen and GLM Coding Plan quotas
  plus the account balance as pills under the composer, next to cache hit and the context meter;
  the Host half serves a snapshot at `/plugin/provider-limits`, keys come from `credentials`; 2026-10-29.

- [mcp-manager](wiki/plugins/mcp-manager.md) — подключение любого MCP-сервера из GUI: список,
  добавление, правка, тест рукопожатием, вкл/выкл, удаление; состояние в оверлее
  `$DSH_HOME/mcp-manager/servers.json`; 29.10.

- [web-search-account](wiki/plugins/web-search-account.md) — провайдер веб-поиска на токене
  аккаунта DeepSeek: работает на любой модели, выбор через `web.searchProvider`; 29.10.

- [subagent-routes](wiki/plugins/subagent-routes.md) — выбор провайдера и модели для субагентов:
  политика выдаётся любой сессии, вкладка группирует маршруты по провайдеру; усилие живёт отдельно,
  в строке инструмента; 29.10.

- [host-metrics](wiki/plugins/host-metrics.md) — CPU, память, корневой диск машины с DSH живой
  строкой в списке панелей левого сайдбара (`sidebar.panellist`) и страницей в `main` с рейтингом
  процессов по CPU, памяти и блочному I/O; Host читает `node_exporter` на loopback, при его
  отказе — `/proc`, рейтинг считает по запросу страницы (`?procs=1`); 12.11.

- [autocompact](wiki/plugins/autocompact.md) — жёсткий потолок контекста в абсолютных токенах
  (`thresholdTokens`, по умолчанию 400 000) для всех сессий процесса: на простое — встроенная
  команда `/compact`, внутри хода — тот же движок `compaction.compactRegion` с сохранённым хвостом;
  в веб-профиле движок изолирован в пресете, поэтому там работает только путь на простое; 01.12.

- [dsh-sessions](wiki/plugins/dsh-sessions.md) — MCP-сервер для чужой агентской платформы: поиск,
  создание и отправка сообщений в живые сессии DSH через Remote API процесса, журналы читает с
  диска; сессии видны владельцу в веб-интерфейсе; 09.12. 

## DSH mechanics

- [Composer dock slot](wiki/harness/composer-dock.md) — `conversation.composer.dock`: the list of
  entries under the composer card, who renders it, and how to take a place beside the shipped
  pills; 2026-10-29.
