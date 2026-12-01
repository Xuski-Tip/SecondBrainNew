const SUPABASE_HOST = "zfrtaexjofgxkzhqgrmz.supabase.co";

// Next.js вставляет небольшие встроенные скрипты для запуска страницы, поэтому
// script-src разрешает 'unsafe-inline'. Данные пользователей в разметку попадают только
// через React, который экранирует текст.
const csp = [
  "default-src 'self'",
  // В режиме разработки Next.js обновляет страницу через eval; в рабочей сборке он запрещён.
  `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === "production" ? "" : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  // googleapis.com — прямая загрузка файлов на общий диск по одноразовой заявке (вкладка Google Drive).
  // Последние два адреса — связь страницы с приложением SBRezat, когда сайт открыт в его окне.
  `connect-src 'self' https://${SUPABASE_HOST} wss://${SUPABASE_HOST} https://www.googleapis.com http://ipc.localhost ipc://localhost`,
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "Content-Security-Policy", value: csp },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "no-referrer" },
        ],
      },
    ];
  },
};

export default nextConfig;
