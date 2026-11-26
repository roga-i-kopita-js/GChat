# Карта документации GChat

Начните с строки нужной задачи. Не требуется читать все документы перед каждой правкой.

| Задача                                 | Читать по порядку                                                                                                                                                                                               |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Подготовить окружение                  | [Разработка](development.md) → [Запуск backend](../applications/backend/README.md)                                                                                                                              |
| Проектировать веб-бэк-офис             | [Бизнес-требования бэк-офиса](product/backoffice.md) → [Дизайн](design/README.md) → [Auth](backend/modules/auth.md) и [Groups](backend/modules/groups.md) → [Технический проект](backend/modules/backoffice.md) |
| Понять продукт                         | [Требования](product/requirements.md) → [Сценарии](product/overview.md) → [Дизайн](design/README.md)                                                                                                            |
| Проектировать чаты 1х1                 | [Диалоги: требования и модель безопасности](product/dialogs.md) → [DialogsModule](backend/modules/dialogs/README.md) → [Диалоги Web](web/dialogs.md) → [Bootstrap Web](web/bootstrap.md) → [Auth](backend/modules/auth.md) → [Groups](backend/modules/groups.md) → [Signaling](backend/modules/signaling.md) |
| Проектировать действия над сообщениями | [Требования действий](product/message-actions.md) → [Технический проект](backend/modules/dialogs/message-actions.md) → [Редактирование](product/message-editing.md) → [Диалоги Web](web/dialogs.md) |
| Проектировать ответы на сообщения | [Ответы на сообщения](backend/modules/dialogs/message-replies.md) → [Действия](backend/modules/dialogs/message-actions.md) → [Диалоги Web](web/dialogs.md) |
| Внедрять Motion в Web/PWA | [Границы и порядок внедрения Motion](web/motion.md) → [Действующее оформление](design/winter-theme-task.md) → профильный контракт выбранного взаимодействия |
| Изменить архитектуру                   | [Система](architecture/system.md) → [Решения](architecture/decisions/README.md) → контракт владельца                                                                                                            |
| Добавить HTTP endpoint                 | [Соглашения](backend/conventions.md) → [OpenAPI](backend/openapi.md) → [Error](backend/modules/errors.md) → контракт модуля                                                                                     |
| Проектировать внутренний JS-клиент API | [OpenAPI](backend/openapi.md) → [Проект пакета backend-api](packages/backend-api.md)                                                                                                                            |
| Реализовать Auth                       | [Auth](backend/modules/auth.md) → [Redis](backend/modules/redis.md) → [RedLock](backend/modules/redlock.md) → [Error](backend/modules/errors.md)                                                                |
| Работать с группами                    | [Groups](backend/modules/groups.md) → [Требования](product/requirements.md)                                                                                                                                     |
| Проектировать DirectCalls              | [DirectCallsModule](backend/modules/direct-calls/README.md) → [Solution record и диаграммы C1–C3](backend/modules/direct-calls/D003-direct-calls-transport.md)                                                  |
| Проектировать историю звонков          | [Продуктовые правила истории](product/requirements.md#история-звонков--проект-расширения) → [Дизайн истории](design/calls-history.md) → [Проект API истории DirectCalls](backend/modules/direct-calls/history-api.md) |
| Работать с WS и SDP / ICE              | [Signaling](backend/modules/signaling.md) → [DirectCalls](backend/modules/direct-calls/README.md) → [Auth](backend/modules/auth.md#websocket)                                                                   |
| Работать с устройствами и VoIP push    | [Devices](backend/modules/devices.md) → [Push](backend/modules/push.md) → [DirectCalls](backend/modules/direct-calls/README.md)                                                                                 |
| Изменить PostgreSQL или схему          | [Database](backend/modules/database.md) → [Миграции](backend/operations/migrations.md) → схема бизнес-модуля                                                                                                    |
| Изменить Redis или блокировки          | [Redis](backend/modules/redis.md) → [RedLock](backend/modules/redlock.md) → [Восстановление](backend/operations/recovery.md)                                                                                    |
| Проектировать файловое хранилище | [StorageModule](backend/modules/storage.md) → контракт бизнес-модуля, использующего файлы |
| Проектировать загрузку вложений в диалогах | [Проект API вложений](backend/modules/dialogs/attachments.md) → [DialogsModule](backend/modules/dialogs/README.md) → [StorageModule](backend/modules/storage.md) |
| Изменить логирование                   | [Logger](backend/modules/logger.md) → его исходники и тесты                                                                                                                                                     |
| Изменить проверки готовности           | [Healthcheck](backend/modules/healthcheck.md) → [Database](backend/modules/database.md) и [Redis](backend/modules/redis.md)                                                                                     |
| Восстановить доступ после сбоя         | [Ограничения восстановления](backend/operations/recovery.md) → контракт владельца данных                                                                                                                        |
| Работать над веб-клиентом              | [Веб-клиент](web/README.md) → [D005](architecture/decisions/D005-web-client.md) → контракты Auth, Groups и Signaling                                                                                            |
| Продолжить проверку UI-багов Web/PWA    | [Реестр UI-багов](web/ui-bugs.md) → [Веб-клиент](web/README.md) → [Диалоги Web](web/dialogs.md) |
| Понять паттерн архитектуры Web | [Архитектурный паттерн](web/architecture-pattern.md) → профильные контракты по ссылкам в документе |
| Проектировать общий API device для Web | [Спецификация device](web/device-api.md) → [Веб-клиент](web/README.md) → [Bootstrap](web/bootstrap.md) → [Device bridge](web/device-bridge.md) |
| Проектировать поток данных и роутер Web | [Поток данных](web/data-flow.md) → [API device](web/device-api.md) → [D007](architecture/decisions/D007-web-routing.md) → [Bootstrap](web/bootstrap.md) |
| Планировать Capacitor bridge           | [D008: Capacitor bridge и нативные звонки](architecture/decisions/D008-capacitor-bridge.md) → [Web](web/README.md) → [iOS](../applications/ios/README.md)                                                       |
| Открывать native из PWA | [Проект общего перехода PWA → native](web/native-launch.md) → [Прежний эксперимент Web Push → native](../applications/ios/web-push-launch-spike.md) → [Основное iOS-приложение](ios/native-app.md) |
| Проверить систему целиком              | [E2E-пакет и стенд](../tests/e2e/README.md) → [DirectCalls](backend/modules/direct-calls/README.md) → [Signaling](backend/modules/signaling.md)                                                                 |
| Работать над настройками устройства    | [Settings](web/settings.md) → [Device bridge](web/device-bridge.md) → [D011](architecture/decisions/D011-native-device-settings.md)                                                                             |
| Работать над iOS                       | [Каталог iOS](../applications/ios/README.md) → [Требования](product/requirements.md) → [HTML-прототип](design/index.html)                                                                                       |
| Продолжить отладку аудио iOS            | [Баги и передача между сессиями](ios/audio-bugs.md) → [Native Calls](ios/native-calls.md) → [CallHarness](../applications/ios/CallHarness/README.md) |
| Планировать деплой GChat               | [Развёртывание](operations/deployment.md) → [D009](architecture/decisions/D009-manual-deployment.md) → [Миграции](backend/operations/migrations.md)                                                             |
| Обслуживать Mattermost                 | [Legacy-инструкция](legacy/mattermost.md)                                                                                                                                                                       |

## Источники истины

| Вопрос                              | Источник                                                                                      |
| ----------------------------------- | --------------------------------------------------------------------------------------------- |
| Что должен уметь продукт            | Требования продукта                                                                           |
| Какой контракт принят               | Профильный документ модуля со статусом accepted                                               |
| Что реально работает                | Код и относящиеся тесты; implementation_status — указатель для навигации                      |
| Версии, команды, значения окружения | Манифесты, lock-файл, .env.example и конфигурация                                             |
| Реализованный HTTP-контракт         | Генерируемый OpenAPI и контроллеры; описание будущих маршрутов не означает наличия реализации |
| Почему принято решение              | Записи решений, ссылающиеся на действующие контракты                                          |

При противоречии сообщить о расхождении. Не считать незавершённый код автоматическим согласованием контракта и не считать принятый будущий контракт существующей реализацией.

## Поддержка документации

- Одна связная тема имеет один основной документ. Из других документов ставятся ссылки, а не копии алгоритмов, команд и настроек.
- Контракт фичи и относящиеся записи решений можно хранить вместе в `backend/modules/<feature>/`: контракт — в `README.md`, решения — в отдельных файлах с метаданными `doc_type: decision` и `decision_status: draft/accepted/deprecated`. Общий каталог архитектурных решений ссылается на эти записи.
- Контракты backend-модулей используют [единый шаблон](backend/module-template.md). Метаданные: decision_status = draft/accepted/deprecated, implementation_status = absent/partial/implemented. Эти статусы независимы.
- source и tests содержат существующие пути от корня репозитория. Для будущего модуля source = null, tests = [], ожидаемый каталог можно указать в planned_source.
- Критерии приёмки — требования, не отчёт о выполненных проверках. В отчёте задачи указывается, что реально запускалось; текущие числа успешных тестов не закрепляются в документах.
- Открытые вопросы хранятся в контракте владельца. Общепродуктовые — в требованиях, системные — в архитектуре. Индекс не дублирует их и статусы реализации.
- Новые архитектурные решения сначала обсуждаются. Запись решения хранит мотивацию и ссылку на контракт; сам контракт описывает действующее правило без истории переписки.
- После переноса документа обновляйте ссылки, включая README приложений и дизайн. Запускайте `pnpm docs:check` из корня: проверяются ссылки, якоря, метаданные модулей и пути. Проверка не доказывает смысловую согласованность с кодом.
