# Запуск бота: шаг за шагом

Токены и пароли вставляйте только в Cloudflare. В чат, в код и на скриншоты они попадать не должны.

## 1. Сайт и веб-чат

1. Откройте [dash.cloudflare.com](https://dash.cloudflare.com) → **Workers & Pages** → **Create application** → **GitHub**.
2. Разрешите доступ к репозиторию `mk-family-guide` и выберите его.
3. Имя оставьте `mk-family-guide`: оно должно совпадать с именем в `wrangler.jsonc`. Команда сборки пустая, команда публикации `npx wrangler deploy`.
4. Нажмите **Save and Deploy** и подождите.

**Проверка:** откройте адрес вида `https://mk-family-guide.….workers.dev`. Появится чат. Напишите «плов на двоих до 8 000». Адрес с `/api/health` на конце должен показать `"база D1": true`.

Если публикация ругается на базу D1: в Cloudflare откройте **Storage & databases** → **D1** → **Create database**, имя `mk-family-guide`, скопируйте **Database ID** и допишите его в `wrangler.jsonc`: `"database_id": "ваш id"`. Это не секрет.

## 2. Секреты

В Cloudflare откройте проект → **Settings** → **Variables and Secrets** → **Add**, тип **Secret**:

| Имя | Что вставить | Где взять |
| --- | --- | --- |
| `PANEL_KEY` | свой пароль от 8 знаков | придумайте |
| `VERIFY_TOKEN` | любое своё слово | придумайте |
| `APP_SECRET` | секрет приложения | Meta: App settings → Basic → App secret |
| `PHONE_NUMBER_ID` | id тестового номера | Meta: WhatsApp → API Setup |
| `WHATSAPP_TOKEN` | токен доступа | Meta: WhatsApp → API Setup, потом заменить постоянным |
| `MANAGER_PHONE` | номер менеджера, например 77011234567 | ваш номер |

Нажмите **Deploy**.

**Проверка:** в `/api/health` у каждого имени стоит `true`. Сами значения там не показываются.

## 3. WhatsApp

1. В Meta откройте приложение → WhatsApp → **Configuration** → **Webhook**.
2. **Callback URL:** адрес сайта и `/webhook` на конце. **Verify token:** то же слово, что в `VERIFY_TOKEN`. Нажмите **Verify and save**.
3. Ниже в списке полей включите **messages**.
4. В **API Setup** добавьте свой телефон в список получателей.
5. Напишите тестовому номеру «Привет».

**Проверка:** бот ответил с кнопками. Если молчит, проверьте `/api/health`, поле **messages** и журнал в Cloudflare: проект → **Observability**.

## 4. Постоянный токен

Токен из API Setup временный. Постоянный: [Настройки компании](https://business.facebook.com/settings) → **Пользователи** → **Системные пользователи** → добавить → назначить приложение и аккаунт WhatsApp с полным доступом → **Создать токен** с разрешениями `whatsapp_business_messaging` и `whatsapp_business_management`. Вставьте его в `WHATSAPP_TOKEN`.

## Как изменить меню или тексты

- Цены и блюда: замените `data/MK_Family_menu_database.json`, выполните `npm run menu`.
- Правила доставки, оплата, лимиты: `src/config.ts`.
- Фразы бота: `src/texts.ts`.

После изменения в GitHub Cloudflare публикует новую версию сам.
