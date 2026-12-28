import type { AiBinding } from "./ai.ts";

/** Всё, что бот получает от Cloudflare. Секреты задаются в панели Cloudflare, в коде их нет. */
export interface Env {
  DB: D1Database;
  AI?: AiBinding;
  WHATSAPP_TOKEN?: string;    // токен доступа Meta
  APP_SECRET?: string;        // секрет приложения Meta, им проверяем подпись
  VERIFY_TOKEN?: string;      // придуманное слово для проверки webhook
  PHONE_NUMBER_ID?: string;   // id номера в Meta
  D360_API_KEY?: string;      // запасной путь: ключ песочницы 360dialog, если номер Meta недоступен
  D360_API_KEY_2?: string;    // ключ второго телефона: песочница отвечает только тому номеру, который получил ключ
  SECOND?: boolean;           // не секрет: пометка, что гость пишет со второго телефона
  VONAGE_API_KEY?: string;    // второй запасной путь: ключ и секрет песочницы Vonage
  VONAGE_API_SECRET?: string;
  VONAGE_NUMBER?: string;     // номер песочницы, если он не 14157386102
  MANAGER_PHONE?: string;     // номер менеджера
  PANEL_KEY?: string;         // пароль панели менеджера
}
