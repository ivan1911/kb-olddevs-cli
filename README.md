# kb-olddevs-cli

Команда `kb-cli` отправляет документы, ассеты и историю коммитов из локального Git-репозитория в **Contour** kb-olddevs. Для работы нужны Node.js 22 или новее, Git 2.38 или новее и полный клон репозитория.

## Установка

```sh
npm install --global kb-olddevs-cli
kb-cli --help
```

Для разового запуска используйте `npx --yes kb-olddevs-cli --help`.

## Синхронизация из локального checkout

Подготовьте URL API **Contour**, токен **Actor** со scope `write` и идентификаторы **Project** и **Repository**. Для **Repository** должен быть настроен режим `push`.

```sh
kb-cli login --api-url https://kb.example.com --profile work --default
kb-cli whoami
kb-cli init --project example --repository docs
kb-cli sync --wait
```

`login` запросит токен со скрытым вводом. `init` сохранит привязку в общем Git-каталоге checkout, откуда её увидят связанные worktree. `sync` по умолчанию читает зафиксированное состояние локальной ветки, указанной в **Contour** для этого **Repository**.

| Опция `sync` | Что делает |
| --- | --- |
| `--profile <name>` | Имя профиля **Contour**. |
| `--api-url <url>` | Базовый URL API **Contour**. |
| `--token <token>` | Токен **Actor**; в shell-скриптах лучше передавать его через `KB_TOKEN`. |
| `--project <slug>` | Slug **Project**. |
| `--repository <slug>` | Slug **Repository** в режиме `push`. |
| `--ref <ref>` | Локальный Git ref для синхронизации. |
| `--wait` | Дождаться результата индексации. |

`kb-cli whoami --json` печатает одной строкой JSON активный **Contour** (`profile`, `api_url`) и **Actor** (`id`, `actor_name`, `actor_type`, `scope`), а для checkout после `init` — ещё и привязку в поле `binding`. Так скрипт может проверить профиль перед `sync`, не разбирая текстовый вывод.

## Запуск в CI

Передайте `KB_API_URL` и `KB_TOKEN` через переменные CI и укажите локальный ref в полном checkout. Флаг `--wait` дожидается результата индексации.

```sh
npx --yes kb-olddevs-cli@0.2.0 sync --project example --repository docs --ref HEAD --wait
```

## Совместимость с Contour

Начиная с версии 0.2.0 `kb-cli` распознаёт код отказа в обеих формах тела ответа: прежней вложенной `{detail: {code, …}}` и новой плоской `{code, detail, …}`. Версии ниже 0.2.0 на Contour, перешедшем на плоскую форму, вместо точного сообщения (секрет, неверный манифест, нехватка ассетов) показывают общее: «Contour rejected the sync snapshot». Обновите CLI до 0.2.0 или новее.

## Разработка

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm build
node bin/kb-cli.js --help
```

`pnpm check` запускает проверку типов `tsc --noEmit` и тесты `vitest run`. `pnpm build` собирает `dist/` по `tsconfig.build.json`; после сборки CLI можно запустить через `node bin/kb-cli.js`.

### Контракт HTTP

Типы HTTP API **Contour** в `src/api-schema.gen.ts` генерируются из `openapi.json` соседнего checkout backend `../kb-olddevs-app/`. Файл не правится вручную.

```sh
pnpm contract
pnpm contract:check
```

`pnpm contract` перегенерирует `src/api-schema.gen.ts` из `../kb-olddevs-app/openapi.json`. `pnpm contract:check` ничего не пишет и завершается с ошибкой, если файл устарел относительно `openapi.json`. Контракт для всего workspace обновляет `make contract` в его корне.
