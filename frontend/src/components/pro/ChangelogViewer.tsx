import { useEffect, useState } from "react";

import { ChevronDown, ChevronRight, Shield, Sparkles, Wrench, Zap } from "lucide-react";

import { useI18n } from "@/framework/i18n";

export type ChangelogLang = "ru" | "en" | "az";

export interface ChangelogLocaleBlock {
  features: string[];
  improvements: string[];
  fixes: string[];
  security: string[];
}

export interface ChangelogRelease {
  version: string;
  build?: number;
  date: string;
  locales: Record<ChangelogLang, ChangelogLocaleBlock>;
}

export interface ChangelogPayload {
  current_version: string;
  releases: ChangelogRelease[];
}

const SECTION_LABELS: Record<
  ChangelogLang,
  { features: string; improvements: string; fixes: string; security: string; previous: string }
> = {
  ru: {
    features: "Новые возможности",
    improvements: "Улучшения",
    fixes: "Исправления",
    security: "Безопасность",
    previous: "История прошлых версий",
  },
  en: {
    features: "New Features",
    improvements: "Improvements",
    fixes: "Fixes",
    security: "Security",
    previous: "Previous Releases",
  },
  az: {
    features: "Yeni imkanlar",
    improvements: "Təkmilləşdirmələr",
    fixes: "Düzəlişlər",
    security: "Təhlükəsizlik",
    previous: "Əvvəlki versiyalar",
  },
};

const FALLBACK_CHANGELOG: ChangelogPayload = {
  current_version: "2.1.7",
  releases: [
    {
      version: "2.1.7",
      build: 216,
      date: "2026-12-06",
      locales: {
        ru: {
          features: [
            "Единая система «Архив» для счетов, внешних счетов, кошельков, роботов, мостов и контейнеров с полным исключением из балансов, Watchdog и уведомлений.",
            "Полноразмерный правый инспектор, пагинация 25/50/100 и живые WSS-счётчики в AssetTerminalView.",
          ],
          improvements: [
            "На /robots кнопка «Столбцы» перенесена в шапку моста; добавлены «В архив» и «Удалить мост».",
            "Увеличен правый отступ графика, компактные плашки зон/позиций и обновлённый стиль «Деривативы / COT».",
          ],
          fixes: [
            "Починен тиковый график на закрытом рынке (250 тиков), стартовый скачок свечи и спам Telegram «робот офлайн».",
            "Цветовая синхронизация тикеров между окнами и динамический macOS Touch Bar в главном потоке.",
          ],
          security: [
            "Десктоп: при холодном запуске с сохранённой сессией сразу открывается Lock Screen (Touch ID / пароль).",
          ],
        },
        en: {
          features: [
            "Unified Archive across accounts, external portfolios, wallets, robots, bridges, and containers.",
            "Full-height right-column inspector, 25/50/100 pagination, and live WSS tab counts in AssetTerminalView.",
          ],
          improvements: [
            "Moved Columns button into bridge header on /robots; added Archive and Delete Bridge actions.",
            "Increased chart right offset, compact zone pills, and strict Anti-AI Pro Derivatives / COT styling.",
          ],
          fixes: [
            "Fixed closed-market tick chart (250 ticks), initial candle jump, and Telegram offline spam.",
            "Fixed cross-window color ticker linking and main-thread dynamic macOS Touch Bar.",
          ],
          security: [
            "Desktop: cold-start Lock Screen (Touch ID / password) on restored Keychain session.",
          ],
        },
        az: {
          features: [
            "Hesablar, xarici portfellər, cüzdanlar, robotlar, körpülər və konteynerlər üçün vahid Arxiv.",
            "AssetTerminalView-da tam hündürlüklü sağ inspektor, 25/50/100 səhifələmə və canlı WSS sayğaclar.",
          ],
          improvements: [
            "/robots səhifəsində «Sütunlar» düyməsi körpü başlığına köçürüldü.",
            "Qrafikin sağ boşluğu artırıldı və Derivativlər/COT üslubu yeniləndi.",
          ],
          fixes: [
            "Bağlı bazarda tik qrafiki (250 tik), başlanğıc şam sıçrayışı və Telegram oflayn spamı düzəldildi.",
            "Pəncərələr arası rəngli tiker sinxronizasiyası və dinamik macOS Touch Bar düzəldildi.",
          ],
          security: [
            "Masaüstü: başlanğıcda Lock Screen (Touch ID / şifrə) açılır.",
          ],
        },
      },
    },
    {
      version: "2.1.5",
      build: 215,
      date: "2026-12-05",
      locales: {
        ru: {
          features: [
            "Централизованный DesktopTransportCoordinator: только главное окно держит живые WebSocket-потоки и без потерь ретранслирует живые MT5-метрики и батчи котировок во вторичные окна, PiP и Popover.",
            "Полностью пересобранное мини-окно Always-on-Top PiP (институциональный Anti-AI Pro UI, Dark ↔ Light, FullScreenAuxiliary, безопасные границы экрана).",
          ],
          improvements: [
            "Коалесинг обновлений цены Apple Touch Bar до IPC (~300 мс) и асинхронный ограниченный NDJSON-логгер диагностики.",
            "Вынесены синхронные Keychain-команды в spawn_blocking; единый управляемый reqwest::Client с single-flight.",
            "Синхронизирована единая версия v2.1.5 во всех компонентах (Desktop, Frontend, Backend, установщик macOS .pkg и /download).",
          ],
          fixes: [
            "Исправлено состояние нативного меню macOS после Lock / Unlock через атомарную команду set_app_lock_state (пароль и Touch ID).",
            "Восстановление сессии при холодном запуске из macOS Keychain с переходом на Lock Screen (Touch ID) и удаление дублирующих WS из Popover.",
          ],
          security: [
            "Проверка авторизации и блокировки в Rust перед ретрансляцией чувствительных WS-фреймов.",
          ],
        },
        en: {
          features: [
            "Centralized DesktopTransportCoordinator: only the active owner window maintains live WebSocket streams and losslessly relays real-time MT5 metrics to secondary windows, PiP, and Popover.",
            "Rebuilt Always-on-Top PiP window with institutional Anti-AI Pro UI, Dark ↔ Light sync, FullScreenAuxiliary, and safe screen bounds.",
          ],
          improvements: [
            "Pre-IPC Apple Touch Bar coalescing (~300ms) and async bounded NDJSON diagnostics logger with rotation.",
            "Moved Keychain commands to spawn_blocking and added a shared managed reqwest::Client with single-flight health checks.",
            "Synchronized unified version v2.1.5 across Desktop, Frontend, Backend, macOS .pkg installer, and /download.",
          ],
          fixes: [
            "Fixed native macOS Menu Bar items staying disabled after Lock / Unlock via atomic set_app_lock_state (password and Touch ID).",
            "Fixed cold-start Keychain session restoration to Lock Screen (Touch ID) and removed duplicate WS streams from Popover.",
          ],
          security: [
            "Enforced Rust auth/lock gating before relaying sensitive WebSocket frames to secondary windows.",
          ],
        },
        az: {
          features: [
            "Mərkəzləşdirilmiş DesktopTransportCoordinator: yalnız sahib pəncərə canlı WebSocket axınlarını saxlayır və canlı MT5 metrikalarını itkisiz ötürür.",
            "Tam yenidən qurulmuş Always-on-Top PiP pəncərəsi (Anti-AI Pro UI, Dark ↔ Light, FullScreenAuxiliary).",
          ],
          improvements: [
            "Apple Touch Bar pre-IPC koalesinqi (~300 ms) və asinxron NDJSON diaqnostika loggeri.",
            "Keychain əməliyyatları spawn_blocking-ə köçürüldü və single-flight ilə vahid reqwest::Client əlavə edildi.",
            "Bütün komponentlərdə vahid v2.1.5 versiyası sinxronlaşdırıldı.",
          ],
          fixes: [
            "Lock / Unlock-dan sonra macOS menyu bəndlərinin deaktiv qalması set_app_lock_state ilə həll edildi.",
            "Soyuq başlanğıcda Keychain sessiya bərpası (Lock Screen / Touch ID) və Popover-də dublikat WS bağlantılarının silinməsi.",
          ],
          security: [
            "Həssas WS məlumatları ötürülməzdən əvvəl Rust tərəfində autentifikasiya və kilid yoxlaması.",
          ],
        },
      },
    },
    {
      version: "2.1.4",
      build: 214,
      date: "2026-12-02",
      locales: {
        ru: {
          features: [
            "Полная интеграция нового фирменного логотипа Huseynovlar Terminal (иконки Tauri Desktop, macOS Menu Bar Template Icon, PWA, OpenGraph, UI-знак без фона).",
          ],
          improvements: [
            "Увеличен фирменный знак в левом сайдбаре терминала (28px) с ровным вертикальным выравниванием.",
            "Синхронизирована единая версия v2.1.4 во всех компонентах (Desktop, Frontend, Backend, установщик macOS .pkg и /download).",
          ],
          fixes: [
            "В macOS .pkg-установщике (welcome.html и conclusion.html) логотип встроен напрямую как адаптивный inline SVG (светлая/тёмная тема) без сломанных картинок.",
            "Убран обрезанный чёрный квадрат на фоне macOS .pkg-установщика: используется прозрачный знак для светлой и тёмной темы (background / background-darkAqua).",
          ],
          security: [],
        },
        en: {
          features: [
            "Complete integration of the new Huseynovlar Terminal brand mark across Tauri Desktop icons, macOS Menu Bar Template Icon, PWA, OpenGraph, and background-free UI components.",
          ],
          improvements: [
            "Enlarged the brand mark in the left sidebar (28px) with clean vertical alignment.",
            "Synchronized unified version v2.1.4 across Desktop, Frontend, Backend, macOS .pkg installer, and /download.",
          ],
          fixes: [
            "Embedded the brand logo directly as a theme-adaptive inline SVG in macOS .pkg welcome.html and conclusion.html screens.",
            "Replaced the clipped black square background in macOS .pkg distribution.xml with crisp transparent light/dark brand marks.",
          ],
          security: [],
        },
        az: {
          features: [
            "Yeni Huseynovlar Terminal brend loqosunun tam inteqrasiyası (Tauri Desktop ikonkaları, macOS Menu Bar Template Icon, PWA, OpenGraph və fonsuz UI nişanı).",
          ],
          improvements: [
            "Sol yan paneldəki brend nişanı böyüdüldü (28px) və mətnlə şaquli hizalandı.",
            "Bütün komponentlərdə (Desktop, Frontend, Backend, macOS .pkg quraşdırıcı və /download) vahid v2.1.4 versiyası sinxronlaşdırıldı.",
          ],
          fixes: [
            "macOS .pkg quraşdırıcısının welcome.html və conclusion.html ekranlarında loqo birbaşa adaptiv inline SVG kimi əlavə edildi.",
            "macOS .pkg distribution.xml fonundakı kəsilmiş qara kvadrat şəffaf işıqlı/tünd brend nişanı ilə əvəz olundu.",
          ],
          security: [],
        },
      },
    },
    {
      version: "2.1.2",
      build: 212,
      date: "2026-12-02",
      locales: {
        ru: {
          features: [],
          improvements: [
            "Включены нативные бэкенды системного хранилища ключей (apple-native, windows-native, sync-secret-service) в keyring v3.",
          ],
          fixes: [
            "Исправлена ошибка «Touch ID не подключён на этом устройстве» при вызове biometric_sign_challenge после перезапуска приложения: Ed25519-ключ и device_id теперь сохраняются в macOS Keychain, а не в оперативной памяти.",
            "Исправлено сохранение секретов в secure_store между перезапусками десктоп-клиента.",
          ],
          security: [
            "Постоянное аппаратно-защищённое хранение ключей устройства (Ed25519) в macOS Keychain.",
          ],
        },
        en: {
          features: [],
          improvements: [
            "Enabled native OS credential store backends (apple-native, windows-native, sync-secret-service) for keyring v3.",
          ],
          fixes: [
            "Fixed biometric_sign_challenge failing after app restart: Ed25519 device keys and device_id are now persisted in macOS Keychain instead of the in-memory mock store.",
            "Fixed secure_store persistence across desktop client restarts.",
          ],
          security: ["Persistent Ed25519 device key storage in macOS Keychain."],
        },
        az: {
          features: [],
          improvements: [
            "keyring v3 üçün nativ OS açar anbarı bəkendləri (apple-native, windows-native, sync-secret-service) aktiv edildi.",
          ],
          fixes: [
            "Tətbiq yenidən başladıldıqdan sonra biometric_sign_challenge xətası düzəldildi: Ed25519 açarı və device_id artıq RAM-da deyil, macOS Keychain-də saxlanılır.",
            "Masaüstü tətbiqin yenidən başladılması zamanı secure_store məlumatlarının qorunması düzəldildi.",
          ],
          security: ["Ed25519 cihaz açarlarının macOS Keychain-də daimi saxlanması."],
        },
      },
    },
    {
      version: "2.1.1",
      build: 211,
      date: "2026-12-02",
      locales: {
        ru: {
          features: [
            "Нативный Touch ID (LAContext), живой Apple Touch Bar, Web Audio UI-звуки.",
            "Dukascopy Public Datafeed для сырья/индексов/FX/ETF, вкладка «Состав ETF (Holdings)», динамическая точность цены.",
            "Глобальное сохранение фильтров по кнопке «Назад» и серверные пресеты калькуляторов (PostgreSQL).",
          ],
          improvements: [
            "Единый минималистичный /login и Lock Screen + Apple Passwords / 2FA AutoFill.",
            "Автоматическое обнаружение веб-обновлений интерфейса (version.json + плашка «Применить сейчас»).",
          ],
          fixes: [
            "Исправлены Tauri v2 ACL/Capabilities (0 ошибок Tauri Rust) и кодировка EULA (UTF-8 HTML).",
            "Скрытие рабочих пунктов трея/меню до входа, Keep Awake и завершение по X для последнего окна.",
          ],
          security: ["Apple Associated Domains (/.well-known/apple-app-site-association)."],
        },
        en: {
          features: [
            "Native Touch ID (LAContext), native Apple Touch Bar, Web Audio UI sounds.",
            "Dukascopy Public Datafeed for commodities/indices/FX/ETFs, ETF Holdings tab, dynamic price precision.",
            "Persisted route filters on Back navigation and PostgreSQL calculator presets.",
          ],
          improvements: [
            "Unified minimalist /login & Lock Screen with Apple Passwords / 2FA AutoFill.",
            "Automatic web UI update detection (version.json + Apply Now banner).",
          ],
          fixes: [
            "Fixed Tauri v2 ACL/Capabilities (0 Tauri Rust errors) and UTF-8 HTML EULA encoding.",
            "Auth-gated tray/menu items before login, Keep Awake sync, exit on last window close.",
          ],
          security: ["Apple Associated Domains (/.well-known/apple-app-site-association)."],
        },
        az: {
          features: [
            "Nativ Touch ID (LAContext), Apple Touch Bar, Web Audio UI səsləri.",
            "Dukascopy Public Datafeed, ETF Tərkibi bölməsi, dinamik qiymət dəqiqliyi.",
            "«Geri» düyməsi ilə filtrlərin qorunması və PostgreSQL kalkulyator presetləri.",
          ],
          improvements: [
            "Vahid minimal /login və Lock Screen + Apple Passwords / 2FA AutoFill.",
            "Avtomatik UI yeniləmə aşkarlanması (version.json + «İndi tətbiq et»).",
          ],
          fixes: [
            "Tauri v2 ACL/Capabilities və UTF-8 HTML EULA kodlaşdırması düzəldildi.",
            "Girişə qədər menyu/trey bloklanması, Keep Awake və son pəncərə bağlandıqda çıxış.",
          ],
          security: ["Apple Associated Domains (/.well-known/apple-app-site-association)."],
        },
      },
    },
    {
      version: "2.1.0",
      build: 210,
      date: "2026-12-01",
      locales: {
        ru: {
          features: [
            "Нативный вход и подтверждение 2FA по Touch ID / Windows Hello (Ed25519 в OS Keychain) + Lock Screen (⌘⇧L).",
            "Apple Touch Bar (живая котировка, ТФ M1–D1, быстрые действия) и Force Touch Haptic Feedback.",
            "Живой Menu Bar Popover (320×380), синхронизированный трей (tray:state-sync), Always-on-Top PiP и 8-раздельное меню macOS.",
            "Мультиоконный режим (до 4 мониторов), цветовая линковка тикеров и авто-смена темы вслед за ОС.",
            "Глобальный журнал ошибок и диагностика (Настройки → Журнал ошибок, ERRORS/LOGS, «Копировать полную ошибку»).",
          ],
          improvements: [
            "Instant Cold Boot (~50 мс из локального кэша без стартового скелетона).",
            "Zero-Reload и полное отключение стандартного контекстного меню WebView.",
          ],
          fixes: [
            "Нативное сохранение файлов (UTF-16LE .set, PDF, CSV, JSON) и Wake-from-Sleep переподключение 6 WSS.",
          ],
          security: [
            "Подпись клиента X-App-Signature + X-Client-Platform: tauri-desktop и санитизация токенов в логах.",
          ],
        },
        en: {
          features: [
            "Native Touch ID / Windows Hello login & 2FA confirmation (Ed25519 in OS Keychain) + Lock Screen (⌘⇧L).",
            "Apple Touch Bar (live quote, M1–D1 timeframes, quick actions) and Force Touch Haptic Feedback.",
            "Live Menu Bar Popover (320×380), synced System Tray (tray:state-sync), Always-on-Top PiP, and 8-section macOS menu.",
            "Multi-window mode (up to 4 monitors), color ticker linking, and live OS theme sync.",
            "Global Error & Diagnostics Logger (Settings → Error Log, ERRORS/LOGS, Copy Full Error button).",
          ],
          improvements: [
            "Instant Cold Boot (~50ms from local cache without startup skeleton).",
            "Zero-Reload architecture with default WebView context menu completely disabled.",
          ],
          fixes: [
            "Native file export dialog (UTF-16LE .set, PDF, CSV, JSON) and Wake-from-Sleep 6-WSS reconnect.",
          ],
          security: [
            "Client request signing (X-App-Signature + X-Client-Platform: tauri-desktop) and automatic secret redaction in logs.",
          ],
        },
        az: {
          features: [
            "Touch ID / Windows Hello ilə nativ giriş və 2FA təsdiqi (OS Keychain-də Ed25519) + Lock Screen (⌘⇧L).",
            "Apple Touch Bar (canlı kotirovka, M1–D1 taymfreym, sürətli düymələr) və Force Touch Haptic Feedback.",
            "Canlı Menu Bar Popover (320×380), sinxronlaşdırılmış trey (tray:state-sync), Always-on-Top PiP və 8 bölməli macOS menyusu.",
            "Çoxpəncərəli rejim (4 monitor), rəngli tiker bağlantısı və OS teması sinxronizasiyası.",
            "Qlobal Xəta Jurnalı və Diaqnostika (Ayarlar → Xəta jurnalı, ERRORS/LOGS, «Tam xətanı kopyala»).",
          ],
          improvements: [
            "Instant Cold Boot (başlanğıc skeleti olmadan ~50ms render).",
            "Zero-Reload arxitekturası və standart WebView kontekst menyusunun söndürülməsi.",
          ],
          fixes: [
            "Nativ fayl saxlanması (UTF-16LE .set, PDF, CSV, JSON) və Wake-from-Sleep 6 WSS bərpası.",
          ],
          security: [
            "X-App-Signature + X-Client-Platform: tauri-desktop imzası və loqlarda tokenlərin maskalanması.",
          ],
        },
      },
    },
  ],
};

function normalizeLang(lang: string | undefined): ChangelogLang {
  if (lang === "en" || lang === "az") return lang;
  return "ru";
}

function ReleaseBlock({
  release,
  lang,
}: {
  release: ChangelogRelease;
  lang: ChangelogLang;
}) {
  const [showTech, setShowTech] = useState(false);
  const labels = SECTION_LABELS[lang];
  const loc = release.locales[lang] ?? release.locales.ru;
  const userSections: Array<{ key: keyof ChangelogLocaleBlock; title: string; items: string[]; icon: typeof Sparkles; tone: string }> = [
    { key: "features", title: labels.features, items: loc.features, icon: Sparkles, tone: "text-[var(--color-primary)]" },
    { key: "improvements", title: labels.improvements, items: loc.improvements, icon: Zap, tone: "text-[var(--color-profit)]" },
  ];
  const techSections: Array<{ key: keyof ChangelogLocaleBlock; title: string; items: string[]; icon: typeof Sparkles; tone: string }> = [
    { key: "fixes", title: labels.fixes, items: loc.fixes, icon: Wrench, tone: "text-[var(--color-warning)]" },
    { key: "security", title: labels.security, items: loc.security, icon: Shield, tone: "text-[var(--color-loss)]" },
  ];
  const techCount = (loc.fixes?.length ?? 0) + (loc.security?.length ?? 0);
  const techLabel =
    lang === "en"
      ? `Technical details & fixes (${techCount})`
      : lang === "az"
        ? `Texniki detallar və düzəlişlər (${techCount})`
        : `Технические детали и исправления (${techCount})`;

  return (
    <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3">
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
        <div className="flex items-center gap-2">
          <span className="font-mono text-[13px] font-semibold text-[var(--color-primary)]">v{release.version}</span>
          {release.build ? (
            <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
              сборка {release.build}
            </span>
          ) : null}
        </div>
        <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">{release.date}</span>
      </div>

      <div className="space-y-2.5">
        {userSections.map((sec) => {
          if (!sec.items?.length) return null;
          const Icon = sec.icon;
          return (
            <div key={sec.key} className="space-y-1">
              <div className={`flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider ${sec.tone}`}>
                <Icon className="size-3.5" />
                <span>{sec.title}</span>
              </div>
              <ul className="list-disc space-y-1 pl-5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                {sec.items.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </div>
          );
        })}

        {techCount > 0 ? (
          <div className="border-t border-[var(--border-subtle)] pt-2">
            <button
              type="button"
              onClick={() => setShowTech((v) => !v)}
              className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {showTech ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              <span>{techLabel}</span>
            </button>
            {showTech ? (
              <div className="mt-2 space-y-2.5">
                {techSections.map((sec) => {
                  if (!sec.items?.length) return null;
                  const Icon = sec.icon;
                  return (
                    <div key={sec.key} className="space-y-1">
                      <div className={`flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider ${sec.tone}`}>
                        <Icon className="size-3.5" />
                        <span>{sec.title}</span>
                      </div>
                      <ul className="list-disc space-y-1 pl-5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                        {sec.items.map((item, idx) => (
                          <li key={idx}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function ChangelogViewer({ compact = false }: { compact?: boolean }) {
  const { language } = useI18n();
  const [lang, setLang] = useState<ChangelogLang>(() => normalizeLang(language));
  const [data, setData] = useState<ChangelogPayload>(FALLBACK_CHANGELOG);
  const [showHistory, setShowHistory] = useState(false);

  useEffect(() => {
    setLang(normalizeLang(language));
  }, [language]);

  useEffect(() => {
    let cancelled = false;
    fetch("/downloads/changelog.json", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : fetch("/api/v1/pro/releases/changelog.json").then((r) => (r.ok ? r.json() : null))))
      .then((payload) => {
        if (!cancelled && payload && Array.isArray(payload.releases) && payload.releases.length > 0) {
          setData(payload as ChangelogPayload);
        }
      })
      .catch(() => {
        // use built-in fallback
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const latest = data.releases[0];
  const previous = data.releases.slice(1);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
          Changelog (RU / EN / AZ)
        </span>
        <div className="inline-flex overflow-hidden rounded-[4px] border border-[var(--border-subtle)]">
          {(["ru", "en", "az"] as const).map((l) => (
            <button
              key={l}
              type="button"
              onClick={() => setLang(l)}
              className={`px-2.5 py-1 font-mono text-[10px] font-semibold uppercase ${
                lang === l
                  ? "bg-[var(--color-primary)] text-white"
                  : "bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {l}
            </button>
          ))}
        </div>
      </div>

      {latest ? <ReleaseBlock release={latest} lang={lang} /> : null}

      {!compact && previous.length > 0 ? (
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => setShowHistory((s) => !s)}
            className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            {showHistory ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            <span>
              {SECTION_LABELS[lang].previous} ({previous.length})
            </span>
          </button>
          {showHistory ? (
            <div className="space-y-2">
              {previous.map((rel) => (
                <ReleaseBlock key={rel.version} release={rel} lang={lang} />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
