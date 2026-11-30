admin-only = Эта команда только для администраторов чата.
settings-button = Настройки
optout-done = Вы отключили отправку своих новых сообщений ИИ в этом чате.
optin-done = Вы снова включили отправку своих сообщений в этом чате.
budget-not-configured = не ограничен
budget-status = Остаток недельного лимита:
    Вы: { $user }
    Чат: { $chat }
budget-user-exhausted = Ваш недельный лимит исчерпан. Проверьте остаток командой /budget.
budget-chat-exhausted = Недельный лимит этого чата исчерпан. Проверьте остаток командой /budget.
character-unavailable = Выбор персонажа недоступен.
character-none-found = Персонажи не найдены.
character-search-error = Не удалось выполнить поиск на Chub.ai.
character-default-active = Включён персонаж по умолчанию.
character-set-usage = Используйте /character set <id>.
character-selected = Выбран персонаж: { $name }
character-select-error = Не удалось выбрать этого персонажа.
character-current = Персонаж: { $name }
    Найдите персонажа на Chub.ai.
character-search-button = Поиск
character-return-default = Вернуть по умолчанию
character-restore-button = Вернуть { $name }
character-inline-help-title = Откройте поиск персонажа из чата
character-inline-help-text = Используйте /character для поиска.
character-inline-header-title = Поиск на Chub.ai
character-inline-header-text = Поиск персонажей на Chub.ai. Добавьте /nsfw, чтобы включить NSFW.
character-inline-header-desc = Добавьте /nsfw для NSFW-результатов
character-inline-error-title = Ошибка поиска
character-inline-empty-title = Ничего не найдено
character-inline-empty-text = Попробуйте другой запрос.
character-inline-next-title = Следующая страница
character-inline-next-text = Продолжить поиск на Chub.ai.
character-set-button = Выбрать персонажа
character-invalid-action = Недопустимое действие.
character-chat-not-found = Чат не найден.
character-admin-only = Менять персонажа могут только администраторы чата.
character-default-selected = Выбран персонаж по умолчанию.
character-user-restored-default = { $user } вернул(а) персонажа по умолчанию.
character-user-selected = { $user } выбрал(а) { $name }.
character-change-failed = Не удалось сменить персонажа.
language-usage = Используйте /language ru, en, uk, pt, hi или id.
language-set = Язык: { $locale }
shell-admin-only = Менять настройки shell могут только администраторы Слюши.
shell-usage = Используйте /shell on или /shell off.
shell-set = Shell: { $mode }.
hatemode-on = Хейтмод включён.
hatemode-off = Хейтмод выключен.
lobotomy-confirm = Отправьте /lobotomy confirm, чтобы сбросить сессию и удалить файлы чата.
lobotomy-reset-failed = Не удалось удалить файлы чата; сессия не сброшена.
session-reset = Сессия сброшена.
image-model-unsupported = Выбранная модель не поддерживает изображения. Выберите модель с поддержкой изображений в настройках.
image-history-unsupported = В истории есть изображения, которые выбранная модель не поддерживает. Выберите другую модель или используйте /forget.
image-session-unsupported = В этой сессии есть изображения, которые выбранная модель не поддерживает. Выберите другую модель или используйте /forget.
image-unavailable = Изображение больше недоступно или превышает лимит 20 МБ.
reply-failed = Не удалось сгенерировать ответ. Попробуйте ещё раз.
reply-training-denied = OpenCode Go заблокировал эту модель, потому что она обучается на данных запросов. Выберите в настройках модель без отметки об обучении.
trace-usage = Отправьте /trace в ответ на одно из моих сообщений.
trace-missing = Для этого ответа трассировка не записана.
trace-unavailable = Ссылка на Langfuse сейчас недоступна.
trace-pending = Жду, пока трассировка появится в Langfuse…
trace-timeout = Трассировка ещё не появилась в Langfuse. Попробуйте /trace позже.
help = Команды:
    /start — приветствие и настройки (в личном чате)
    /help — показать эту справку
    /character — посмотреть, найти или сменить персонажа
    /budget — проверить остаток недельного лимита
    /optout — не отправлять ваши новые сообщения ИИ в этом чате
    /optin — снова разрешить обработку ваших сообщений

    Для администраторов:
    /language <ru|en|uk|pt|hi|id> — язык чата
    /hatemode — переключить хейтмод
    /shell <on|off> — включить или выключить shell (только для администраторов Слюши)
    /forget — начать контекст разговора с чистого листа
    /lobotomy confirm — сбросить контекст и удалить файлы чата
