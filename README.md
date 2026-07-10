# Telegram AI Bot

Telegram-бот на TypeScript для общения с AI-моделями через OpenRouter и DeepSeek. Бот работает как Vercel Serverless Function по webhook-адресу `/api/telegram`, хранит выбранную модель и историю пользователя в Upstash Redis/Vercel KV.

## Требования

- Node.js 22+
- Yarn 1.x
- Vercel CLI, если нужен деплой: `npm install -g vercel`
- Telegram bot token от BotFather
- OpenRouter API key для встроенной модели или пользовательские API-ключи в настройках бота
- Upstash Redis или Vercel KV REST credentials

## Установка

```bash
yarn install
```

Создай `.env` из примера:

```bash
cp .env.example .env
```

Заполни переменные в `.env`.

## Переменные окружения

Обязательные:

```env
TELEGRAM_BOT_TOKEN=
TELEGRAM_WEBHOOK_SECRET=
TELEGRAM_WEBHOOK_URL=
TELEGRAM_ALLOWED_USER_IDS=
OPENROUTER_API_KEY=
```

Для Redis нужен один из двух наборов:

```env
UPSTASH_REDIS_REST_URL=
UPSTASH_REDIS_REST_TOKEN=
```

или:

```env
KV_REST_API_URL=
KV_REST_API_TOKEN=
```

`TELEGRAM_ALLOWED_USER_IDS` указывается через запятую:

```env
TELEGRAM_ALLOWED_USER_IDS=123456789,987654321
```

`TELEGRAM_WEBHOOK_URL` должен вести на Vercel endpoint:

```env
TELEGRAM_WEBHOOK_URL=https://your-project.vercel.app/api/telegram
```

## Проверка проекта

Проверить TypeScript:

```bash
yarn typecheck
```

Собрать проект:

```bash
yarn build
```

Скомпилированные файлы создаются в `dist/`.

## Локальные AI-запуски

Проверить OpenRouter-запрос к модели по умолчанию и сохранить ответ в `bot_answer.txt`:

```bash
yarn openrouter
```

Проверить DeepSeek-запрос и сохранить ответ в `deepseek_answer.txt`:

```bash
yarn deepseek deepseek-v4-pro <api_key>
```

Проверить конкретную DeepSeek-модель:

```bash
yarn deepseek deepseek-chat <api_key>
yarn deepseek deepseek-v4-pro <api_key>
```

## Модели

Модель по умолчанию для всех пользователей — `openai/gpt-oss-20b:free` через OpenRouter.

Остальные API-ключи и модели пользователи добавляют сами через меню **Мои модели** или команду:

```text
/add_model <base_url> <api_key> <model> [название]
```

Например:

```text
/add_model https://openrouter.ai/api/v1 sk-or-... openai/gpt-oss-120b:free GPT OSS 120B
```

Добавленные API-ключи и модели сохраняются отдельно для каждого Telegram user id и доступны только этому пользователю. Модели для Smart и Smart PDF выбираются в настройках бота: **Настройки** → **Smart модели**.

Для Vercel PDF генерируется через `puppeteer-core` и `@sparticuz/chromium-min`. По умолчанию используется официальный pack URL для Chromium 143, но для более быстрых cold start его лучше перенести в Vercel Blob/S3 и указать свой URL:

```env
SPARTICUZ_CHROMIUM_PACK_URL=https://github.com/Sparticuz/chromium/releases/download/v143.0.4/chromium-v143.0.4-pack.x64.tar
```

Если Chromium/Chrome установлен отдельно локально, путь можно указать в `PUPPETEER_EXECUTABLE_PATH`.

## Vercel

Перед первым деплоем авторизуйся и привяжи проект:

```bash
vercel login
vercel link
```

Синхронизировать `.env` в production окружение Vercel:

```bash
yarn sync:env
```

Синхронизировать `.env` в preview окружение Vercel:

```bash
yarn sync:env:preview
```

## Деплой одной командой

Preview deploy:

```bash
yarn deploy
```

Команда:

- собирает проект;
- синхронизирует заполненные переменные из `.env` в Vercel preview;
- делает preview deployment;
- не меняет Telegram webhook.

Production deploy:

```bash
yarn deploy:prod
```

Команда:

- собирает проект;
- синхронизирует заполненные переменные из `.env` в Vercel production;
- делает production deployment;
- обновляет Telegram webhook.

Если нужно задать webhook вручную после деплоя:

```bash
yarn set:webhook
```

Или передать URL явно:

```bash
yarn build
node dist/scripts/setWebhook.js https://your-project.vercel.app/api/telegram
```

## Управление ботом

Основное управление сделано через inline-кнопки. `/start` открывает меню с выбором модели, smart-ответом, smart PDF, балансом, лимитами, очисткой истории и остановкой активного запроса.

Обычный AI-вопрос можно отправлять простым текстом. Для Smart и Smart PDF нажмите кнопку в меню, затем отправьте вопрос следующим сообщением. Старые slash-команды (`/model`, `/balance`, `/limits`, `/reset`, `/stop`, `/smart`, `/smart_pdf`) оставлены как совместимый fallback.

## Smart PDF и Vercel timeout

Smart PDF по умолчанию работает в быстром режиме (`SMART_PDF_FAST_MODE=true`): три модели отвечают параллельно, а модель сравнения сразу возвращает сравнение и финальный ответ. Это уменьшает риск упереться в лимит Vercel Function.

Если нужен старый подробный режим с отдельной проверкой противоречий и отдельной финальной редактурой, выставь `SMART_PDF_FAST_MODE=false`. Такой режим качественнее для сложных вопросов, но может не уложиться в `maxDuration` Vercel.

Для полного режима на Hobby включён worker-пайплайн (`SMART_PDF_WORKFLOW_MODE=true`). Telegram webhook быстро создаёт Redis job, а `/api/smart-pdf-worker` выполняет этапы отчёта отдельными invocation: ответы моделей, сравнение, проверка противоречий, финальная редактура, PDF и отправка документа в Telegram. `SMART_PDF_WORKER_BASE_URL` можно не задавать, если `TELEGRAM_WEBHOOK_URL` указывает на текущий Vercel deployment. `SMART_PDF_WORKER_SECRET` по умолчанию берётся из `TELEGRAM_WEBHOOK_SECRET`.

## Структура

```text
api/
  telegram.ts          Vercel function для Telegram webhook
  smart-pdf-worker.ts  worker-цепочка полного Smart PDF для Vercel Hobby
src/
  ai/
    index.ts           публичные экспорты AI-модуля
    models.ts          выбор моделей, free/paid группы и aliases
    openRouter.ts      OpenRouter client и лимиты ключа
    deepseek.ts        DeepSeek client и баланс
    helpers.ts         AI helper-функции для токенов и локальных запусков
    smartPdf.ts        независимые smart-запросы, HTML и Puppeteer PDF для /smart_pdf
    messages.ts        системное сообщение и сборка истории
    result.ts          нормализация ответа провайдера
    types.ts           AI-типы
  telegramBot.ts       команды и обработчики Telegram-бота
  storage.ts           Redis/KV-хранилище истории, моделей и smart-настроек
  functions.ts         общие helper-функции
scripts/
  deploy.ts            sync env + Vercel deploy + webhook для production
  syncVercelEnv.ts     синхронизация .env в Vercel
  setWebhook.ts        установка Telegram webhook
  openRouter.ts        тестовый OpenRouter-запуск
  deepseek.ts          тестовый DeepSeek-запуск
```
