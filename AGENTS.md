# AGENTS.md — Telegram AI Bot

> Этот файл предназначен для AI-агентов, которые работают с проектом. Вся основная документация и комментарии в коде написаны на русском языке, поэтому файл тоже составлен на русском.

## Обзор проекта

Telegram-бот на TypeScript для общения с AI-моделями. Бот работает как **Vercel Serverless Function** по webhook-адресу `/api/telegram`. Поддерживает обычный чат, «Smart-ответ» через цепочку автор→критик→редактор, а также генерацию PDF-отчётов (`Smart PDF`) на основе ответов трёх независимых моделей.

Основные возможности:

- Модель по умолчанию — `openai/gpt-oss-20b:free` через OpenRouter.
- Пользователи могут добавлять собственные OpenAI-compatible API и модели через UI бота или команду `/add_model`.
- История диалога, выбранная модель, пользовательские API и Smart-настройки хранятся в **Upstash Redis / Vercel KV** (по `user_id`).
- Доступ ограничен whitelist `TELEGRAM_ALLOWED_USER_IDS`.
- PDF генерируется через **Puppeteer** + `@sparticuz/chromium-min`.
- Для тяжёлых Smart PDF-отчётов используется worker-пайплайн (`/api/smart-pdf-worker`), который разбивает процесс на этапы и держит job в Redis.

## Технологический стек

- **Язык / runtime:** TypeScript 5, Node.js 22+, ESM.
- **Пакетный менеджер:** Yarn 1.x (`packageManager: yarn@1.22.22`).
- **Фреймворк бота:** `telegraf` (^4.16.3).
- **AI-клиент:** `openai` (^6.34.0) используется как универсальный клиент для OpenRouter, DeepSeek и пользовательских OpenAI-compatible API.
- **Хранилище:** `@upstash/redis` (^1.37.0).
- **PDF / браузер:** `puppeteer-core` (24.31.0) + `@sparticuz/chromium-min` (143.0.4).
- **Платформа деплоя:** Vercel (Serverless Functions).
- **Управление env:** Vercel CLI + собственный скрипт синхронизации.

## Структура проекта

```text
api/
  telegram.ts              # Vercel function: обработка Telegram webhook
  smart-pdf-worker.ts      # Vercel function: этапы worker-пайплайна Smart PDF

src/
  telegramBot.ts           # Логика бота: команды, inline-кнопки, меню, обработка сообщений
  storage.ts               # Работа с Redis/KV: история, модели, API-ключи, pending actions, jobs
  functions.ts             # Общие утилиты (requireEnv)
  smartPdfWorkflow.ts      # Оркестрация Smart PDF worker (ответы → сравнение → проверка → финал → PDF)
  ai/
    index.ts               # Публичные экспорты AI-модуля
    models.ts              # Встроенные модели, aliases, выбор/создание ModelConfig
    openRouter.ts          # OpenRouter client, combinedAsk (author/critic/editor), лимиты ключа
    openAICompatible.ts    # Универсальный OpenAI-compatible клиент для пользовательских API
    deepseek.ts            # DeepSeek client + баланс
    smartPdf.ts            # Smart PDF: запросы к моделям, сравнение, ремонт JSON, генерация HTML/PDF
    smartPdfWithTimeout.ts # In-memory job-обёртка с таймаутом для Smart PDF
    messages.ts            # Системное сообщение и сборка истории
    result.ts              # Нормализация ответа провайдера
    types.ts               # AI-типы
  api/
    smart-pdf.ts           # Программный API для Smart PDF (CORS, job status, фоновая обработка)
    smart-pdf/route.ts     # Route-обёртка для Vercel-style route handler

scripts/
  deploy.ts                # Сборка + синхронизация env + Vercel deploy + webhook
  syncVercelEnv.ts         # Синхронизация .env в Vercel (production/preview/development)
  setWebhook.ts            # Установка Telegram webhook
  openRouter.ts            # Локальный тестовый запрос к модели по умолчанию
  deepseek.ts              # Локальный тестовый запуск DeepSeek

dist/                      # Скомпилированный вывод TypeScript
package.json
tsconfig.json
vercel.json
.env.example
.gitignore
```

## Сборка и проверка

```bash
# Установка зависимостей
yarn install

# Type-check без эмита
yarn typecheck

# Сборка проекта (вывод в dist/)
yarn build
```

- `tsconfig.json` настроен на `target: ES2022`, `module: NodeNext`, `strict: true`.
- Все импорты TypeScript-файлов используют расширение `.js` (требование NodeNext).
- В `dist/` попадают файлы из `api/`, `scripts/` и `src/`.

## Переменные окружения

Копируй `.env.example` в `.env` и заполни:

**Обязательные:**

- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET`
- `TELEGRAM_WEBHOOK_URL`
- `TELEGRAM_ALLOWED_USER_IDS` (через запятую)
- `OPENROUTER_API_KEY`

**Для Redis нужен один из наборов:**

- `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`
- или `KV_REST_API_URL` + `KV_REST_API_TOKEN`

**Опциональные (см. `.env.example`):**

- `MAX_TOKENS`, `PDF_MAX_TOKENS`, `PDF_COMPARE_MAX_TOKENS`, `PDF_CONTRADICTION_REVIEW_MAX_TOKENS`
- `TEMPERATURE_AUTHOR`, `TEMPERATURE_CRITIC`, `TEMPERATURE_EDITOR`
- `SMART_PDF_FAST_MODE` (default `true`)
- `SMART_PDF_WORKFLOW_MODE` (default `true`) — включать worker-пайплайн
- `SMART_PDF_WORKER_BASE_URL`, `SMART_PDF_WORKER_SECRET`
- `PUPPETEER_EXECUTABLE_PATH`, `SPARTICUZ_CHROMIUM_PACK_URL`
- `AI_REQUEST_TIMEOUT_MS`, `TELEGRAM_HANDLER_TIMEOUT_MS`
- `SYSTEM_MODEL_DAILY_REQUEST_LIMIT`
- `OPENROUTER_SITE_URL`, `OPENROUTER_APP_NAME`

## Локальные запуски и скрипты

```bash
# Проверить OpenRouter-запрос к модели по умолчанию (ответ в bot_answer.txt)
yarn openrouter

# Проверить DeepSeek
yarn deepseek deepseek-v4-pro <api_key>

# Установить webhook
yarn set:webhook

# Синхронизировать env в Vercel production / preview
yarn sync:env
yarn sync:env:preview

# Деплой
yarn deploy          # preview deploy, webhook не обновляется
yarn deploy:prod     # production deploy + обновление webhook
```

## Архитектура runtime

- Telegram шлёт webhook на `/api/telegram`.
- `api/telegram.ts` проверяет `x-telegram-bot-api-secret-token` и вызывает `bot.webhookCallback(...)`.
- `src/telegramBot.ts` создаёт экземпляр `Telegraf`, регистрирует обработчики команд и inline-кнопок.
- Обычный текстовый вопрос обрабатывается через `askModel` с сохранением истории в Redis.
- Smart-ответ использует `combinedAsk` (author/critic/editor) из `src/ai/openRouter.ts`.
- Smart PDF:
  - В быстром режиме (`SMART_PDF_FAST_MODE=true`) три модели отвечают параллельно, модель-сравниватель сразу возвращает JSON с `finalAnswer`.
  - В полном режиме (`SMART_PDF_FAST_MODE=false`) добавляется отдельная проверка противоречий и финальная редактура.
  - Worker-режим (`SMART_PDF_WORKFLOW_MODE=true`, рекомендуется для Hobby) создаёт Redis job и запускает `/api/smart-pdf-worker` поэтапно.
- Все AI-запросы оборачиваются в `AbortController`; пользователь может остановить запрос кнопкой/командой `/stop`.

## Соглашения и стиль кода

- **ESM** + NodeNext resolution.
- **Строгий TypeScript**: `strict: true`, `forceConsistentCasingInFileNames: true`.
- Импорты локальных файлов с `.js`.
- Константы и helper-функции объявляются в верхней части модулей.
- Пользовательские сообщения и комментарии — на русском языке.
- Ошибки логируются через `console.error`, пользователю возвращаются понятные сообщения.
- Env-переменные читаются через `process.env` с fallback-helpers; `requireEnv` выбрасывает, если переменная не задана.
- В Redis хранятся сериализованные объекты; при чтении выполняется нормализация/валидация (см. `storage.ts`).

## Тестирование

В проекте **нет автоматических тестов** (ни unit, ни integration). Для проверки используются:

- `yarn typecheck` — проверка типов.
- `yarn openrouter` / `yarn deepseek ...` — ручные запуски для проверки AI-запросов.
- Деплой preview и ручное тестирование через Telegram.

## Деплой

1. Авторизоваться и привязать проект:

   ```bash
   vercel login
   vercel link
   ```

2. Заполнить `.env`.
3. Запустить `yarn deploy` (preview) или `yarn deploy:prod`.

Скрипт `scripts/deploy.ts`:

- Собирает проект.
- Синхронизирует переменные из `.env` в Vercel через `scripts/syncVercelEnv.ts`.
- Запускает `vercel deploy`.
- Для production обновляет Telegram webhook (`TELEGRAM_WEBHOOK_URL`).
- Для preview webhook не обновляет, если не передан флаг `--set-webhook`.

## Безопасность

- Доступ к боту ограничен `TELEGRAM_ALLOWED_USER_IDS`.
- Telegram webhook защищён `secret_token` (`TELEGRAM_WEBHOOK_SECRET`).
- Worker-эндпоинт `/api/smart-pdf-worker` защищён заголовком `x-smart-pdf-worker-secret` (берётся из `SMART_PDF_WORKER_SECRET` или `TELEGRAM_WEBHOOK_SECRET`).
- Пользовательские API-ключи хранятся в Redis и привязаны к Telegram `user_id`; системный `OPENROUTER_API_KEY` не возвращается пользователю.
- Синхронизация env в Vercel использует `vercel env add ... --sensitive --yes`.
- Секреты не коммитятся (`.gitignore` игнорирует `.env`, `dist`, `.vercel`).

## Примечания для агентов

- Перед изменениями кода запускай `yarn typecheck`.
- Если добавляешь новую env-переменную, добавь её в `.env.example`, иначе `syncVercelEnv.ts` не перенесёт её в Vercel.
- При изменении путей к API/Vercel functions помни, что `vercel.json` указывает `outputDirectory: "."`, а исходники функций — в `api/`.
- Smart PDF чувствителен к таймаутам Vercel; длинные операции должны идти через worker-пайплайн, а не внутри основного webhook-handler.
