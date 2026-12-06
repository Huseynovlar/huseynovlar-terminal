use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Emitter, Manager, State, Wry,
};

use crate::keep_awake::KeepAwakeState;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct TraySyncState {
    pub is_authenticated: bool,
    pub keep_awake: bool,
    pub sound_enabled: bool,
    pub privacy_mode: bool,
    pub theme_mode: String, // "system" | "dark" | "light"
    pub env_mode: String,   // "real" | "demo" | "all"
    pub pip_open: bool,
}

impl Default for TraySyncState {
    fn default() -> Self {
        Self {
            is_authenticated: false,
            keep_awake: false,
            sound_enabled: true,
            privacy_mode: false,
            theme_mode: "system".to_string(),
            env_mode: "real".to_string(),
            pip_open: false,
        }
    }
}

pub struct TrayMenuHandles {
    pub state: Mutex<TraySyncState>,
    pub tray: Mutex<Option<TrayIcon<Wry>>>,
    pub awake_item: Mutex<Option<CheckMenuItem<Wry>>>,
    pub sound_item: Mutex<Option<CheckMenuItem<Wry>>>,
    pub privacy_item: Mutex<Option<CheckMenuItem<Wry>>>,
    pub pip_item: Mutex<Option<CheckMenuItem<Wry>>>,
    pub theme_system: Mutex<Option<CheckMenuItem<Wry>>>,
    pub theme_dark: Mutex<Option<CheckMenuItem<Wry>>>,
    pub theme_light: Mutex<Option<CheckMenuItem<Wry>>>,
    pub env_real: Mutex<Option<CheckMenuItem<Wry>>>,
    pub env_demo: Mutex<Option<CheckMenuItem<Wry>>>,
    pub env_all: Mutex<Option<CheckMenuItem<Wry>>>,
    // Top macOS menu synchronized check items
    pub app_awake_item: Mutex<Option<CheckMenuItem<Wry>>>,
    pub app_sound_item: Mutex<Option<CheckMenuItem<Wry>>>,
    pub app_privacy_item: Mutex<Option<CheckMenuItem<Wry>>>,
    pub app_pip_item: Mutex<Option<CheckMenuItem<Wry>>>,
    // Auth-gated items & submenus (disabled while is_authenticated == false)
    pub auth_gated_items: Mutex<Vec<MenuItem<Wry>>>,
    pub auth_gated_checks: Mutex<Vec<CheckMenuItem<Wry>>>,
    pub auth_gated_submenus: Mutex<Vec<Submenu<Wry>>>,
}

impl Default for TrayMenuHandles {
    fn default() -> Self {
        Self {
            state: Mutex::new(TraySyncState::default()),
            tray: Mutex::new(None),
            awake_item: Mutex::new(None),
            sound_item: Mutex::new(None),
            privacy_item: Mutex::new(None),
            pip_item: Mutex::new(None),
            theme_system: Mutex::new(None),
            theme_dark: Mutex::new(None),
            theme_light: Mutex::new(None),
            env_real: Mutex::new(None),
            env_demo: Mutex::new(None),
            env_all: Mutex::new(None),
            app_awake_item: Mutex::new(None),
            app_sound_item: Mutex::new(None),
            app_privacy_item: Mutex::new(None),
            app_pip_item: Mutex::new(None),
            auth_gated_items: Mutex::new(Vec::new()),
            auth_gated_checks: Mutex::new(Vec::new()),
            auth_gated_submenus: Mutex::new(Vec::new()),
        }
    }
}

impl TrayMenuHandles {
    pub fn apply_checkmarks(&self, next: &TraySyncState) {
        if let Ok(mut s) = self.state.lock() {
            *s = next.clone();
        }
        let set_chk = |slot: &Mutex<Option<CheckMenuItem<Wry>>>, val: bool| {
            if let Ok(guard) = slot.lock() {
                if let Some(item) = guard.as_ref() {
                    let _ = item.set_checked(val);
                }
            }
        };

        set_chk(&self.awake_item, next.keep_awake);
        set_chk(&self.sound_item, next.sound_enabled);
        set_chk(&self.privacy_item, next.privacy_mode);
        set_chk(&self.pip_item, next.pip_open);
        set_chk(&self.theme_system, next.theme_mode == "system");
        set_chk(&self.theme_dark, next.theme_mode == "dark");
        set_chk(&self.theme_light, next.theme_mode == "light");
        set_chk(&self.env_real, next.env_mode == "real");
        set_chk(&self.env_demo, next.env_mode == "demo");
        set_chk(&self.env_all, next.env_mode == "all");

        set_chk(&self.app_awake_item, next.keep_awake);
        set_chk(&self.app_sound_item, next.sound_enabled);
        set_chk(&self.app_privacy_item, next.privacy_mode);
        set_chk(&self.app_pip_item, next.pip_open);

        self.apply_auth_gating(next.is_authenticated);
    }

    pub fn apply_auth_gating(&self, enabled: bool) {
        if let Ok(mut s) = self.state.lock() {
            s.is_authenticated = enabled;
        }
        // Enable parent submenus before child items so macOS NSMenu re-enables every item reliably.
        if let Ok(subs) = self.auth_gated_submenus.lock() {
            for sub in subs.iter() {
                let _ = sub.set_enabled(enabled);
            }
        }
        if let Ok(items) = self.auth_gated_items.lock() {
            for item in items.iter() {
                let _ = item.set_enabled(enabled);
            }
        }
        if let Ok(checks) = self.auth_gated_checks.lock() {
            for chk in checks.iter() {
                let _ = chk.set_enabled(enabled);
            }
        }
    }

    pub fn set_pip_open(&self, app: &AppHandle, open: bool) {
        let mut st = self.current();
        st.pip_open = open;
        self.apply_checkmarks(&st);
        let _ = app.emit("tray:state-sync", &st);
    }

    pub fn current(&self) -> TraySyncState {
        self.state.lock().map(|g| g.clone()).unwrap_or_default()
    }
}

#[tauri::command]
pub fn sync_tray_state(
    app: AppHandle,
    state: TraySyncState,
    handles: State<'_, TrayMenuHandles>,
    awake: State<'_, KeepAwakeState>,
) -> Result<TraySyncState, String> {
    // AppState is the single source of truth for auth/lock gating of native menus.
    let unlocked = crate::is_session_unlocked(&app);
    let target_awake = if unlocked { state.keep_awake } else { false };
    let actual_awake = awake
        .set(target_awake)
        .unwrap_or_else(|_| awake.is_enabled());
    let mut synced = state;
    synced.is_authenticated = unlocked;
    synced.keep_awake = actual_awake;
    handles.apply_checkmarks(&synced);
    let _ = app.emit("tray:state-sync", &synced);
    Ok(synced)
}

#[tauri::command]
pub fn get_tray_state(handles: State<'_, TrayMenuHandles>) -> TraySyncState {
    handles.current()
}

/// Updates the live macOS menu bar title next to the tray icon (e.g. `XAU 2642.5`).
#[tauri::command]
pub fn update_menubar_ticker(
    title: String,
    handles: State<'_, TrayMenuHandles>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if let Ok(guard) = handles.tray.lock() {
            if let Some(tray) = guard.as_ref() {
                let authed = handles.current().is_authenticated;
                let cleaned = if !authed || title.trim().is_empty() {
                    None
                } else {
                    Some(title.trim().to_string())
                };
                let _ = tray.set_title(cleaned.as_deref());
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (&title, &handles);
    }
    Ok(())
}

pub fn build_app_menu(app: &App) -> tauri::Result<Menu<Wry>> {
    let handles = app.state::<TrayMenuHandles>();
    let mut gated_items: Vec<MenuItem<Wry>> = Vec::new();
    let mut gated_checks: Vec<CheckMenuItem<Wry>> = Vec::new();
    let mut gated_subs: Vec<Submenu<Wry>> = Vec::new();

    // 1. Huseynovlar Terminal
    // Always enabled even before login: О приложении, Проверить обновления, Скрыть, Выход
    let app_about = MenuItem::with_id(
        app,
        "menu:nav:/settings/about",
        "О приложении",
        true,
        None::<&str>,
    )?;
    let app_updates = MenuItem::with_id(
        app,
        "menu:check_updates",
        "Проверить обновления...",
        true,
        None::<&str>,
    )?;
    let app_settings = MenuItem::with_id(
        app,
        "menu:nav:/settings",
        "Настройки...",
        false,
        Some("CmdOrCtrl+,"),
    )?;
    let app_hotkeys = MenuItem::with_id(
        app,
        "menu:open_hotkeys",
        "Горячие клавиши...",
        false,
        None::<&str>,
    )?;
    let app_lock = MenuItem::with_id(
        app,
        "menu:lock_screen",
        "Заблокировать терминал",
        false,
        Some("CmdOrCtrl+Shift+L"),
    )?;
    let app_hide = PredefinedMenuItem::hide(app, Some("Скрыть"))?;
    let app_quit = MenuItem::with_id(
        app,
        "menu:quit",
        "Выйти из Huseynovlar Terminal",
        true,
        Some("CmdOrCtrl+Q"),
    )?;

    gated_items.push(app_settings.clone());
    gated_items.push(app_hotkeys.clone());
    gated_items.push(app_lock.clone());

    let app_sub = Submenu::with_items(
        app,
        "Huseynovlar Terminal",
        true,
        &[
            &app_about,
            &app_updates,
            &PredefinedMenuItem::separator(app)?,
            &app_settings,
            &app_hotkeys,
            &PredefinedMenuItem::separator(app)?,
            &app_lock,
            &app_hide,
            &app_quit,
        ],
    )?;

    // 2. Файл (auth-gated)
    let file_alert = MenuItem::with_id(
        app,
        "menu:action:new_alert",
        "Новый алерт",
        false,
        Some("Alt+A"),
    )?;
    let file_note = MenuItem::with_id(
        app,
        "menu:action:new_note",
        "Новая исследовательская заметка",
        false,
        None::<&str>,
    )?;
    let file_new = MenuItem::with_id(
        app,
        "menu:action:create_context",
        "Создать... в контексте страницы",
        false,
        Some("CmdOrCtrl+N"),
    )?;
    let file_import = MenuItem::with_id(
        app,
        "menu:action:import_file",
        "Импорт CSV / .set / отчёта тестера MT5...",
        false,
        None::<&str>,
    )?;
    let file_export_pdf = MenuItem::with_id(
        app,
        "menu:action:export_pdf",
        "Экспорт PDF-отчёта текущей страницы",
        false,
        Some("CmdOrCtrl+P"),
    )?;
    let file_snapshot = MenuItem::with_id(
        app,
        "menu:action:snapshot",
        "Снимок графика (Snapshot)",
        false,
        Some("Alt+S"),
    )?;

    for it in [
        &file_alert,
        &file_note,
        &file_new,
        &file_import,
        &file_export_pdf,
        &file_snapshot,
    ] {
        gated_items.push(it.clone());
    }

    let file_sub = Submenu::with_items(
        app,
        "Файл",
        false,
        &[
            &file_alert,
            &file_note,
            &file_new,
            &PredefinedMenuItem::separator(app)?,
            &file_import,
            &file_export_pdf,
            &file_snapshot,
        ],
    )?;
    gated_subs.push(file_sub.clone());

    // 3. Правка (Cut/Copy/Paste stay enabled so login inputs work; terminal actions are auth-gated)
    let edit_undo = MenuItem::with_id(
        app,
        "menu:action:undo",
        "Отменить",
        false,
        Some("CmdOrCtrl+Z"),
    )?;
    let edit_redo = MenuItem::with_id(
        app,
        "menu:action:redo",
        "Повторить",
        false,
        Some("CmdOrCtrl+Shift+Z"),
    )?;
    let edit_cut = PredefinedMenuItem::cut(app, Some("Вырезать"))?;
    let edit_copy = PredefinedMenuItem::copy(app, Some("Копировать"))?;
    let edit_paste = PredefinedMenuItem::paste(app, Some("Вставить"))?;
    let edit_select_all = PredefinedMenuItem::select_all(app, Some("Выделить всё"))?;
    let edit_select_all_rows = MenuItem::with_id(
        app,
        "menu:action:select_all_rows",
        "Выделить все строки таблицы",
        false,
        None::<&str>,
    )?;
    let edit_find = MenuItem::with_id(
        app,
        "menu:action:find_page",
        "Поиск на странице",
        false,
        Some("CmdOrCtrl+F"),
    )?;
    let edit_cmd = MenuItem::with_id(
        app,
        "menu:action:command_bar",
        "Командная строка",
        false,
        Some("CmdOrCtrl+K"),
    )?;

    for it in [
        &edit_undo,
        &edit_redo,
        &edit_select_all_rows,
        &edit_find,
        &edit_cmd,
    ] {
        gated_items.push(it.clone());
    }

    let edit_sub = Submenu::with_items(
        app,
        "Правка",
        true,
        &[
            &edit_undo,
            &edit_redo,
            &PredefinedMenuItem::separator(app)?,
            &edit_cut,
            &edit_copy,
            &edit_paste,
            &edit_select_all,
            &edit_select_all_rows,
            &PredefinedMenuItem::separator(app)?,
            &edit_find,
            &edit_cmd,
        ],
    )?;

    // 4. Вид (STRICTLY NO RELOAD ITEM — Zero-Reload architecture)
    let view_sidebar = MenuItem::with_id(
        app,
        "menu:action:toggle_sidebar",
        "Свернуть / Развернуть сайдбар",
        false,
        Some("CmdOrCtrl+\\"),
    )?;
    let view_dock = MenuItem::with_id(
        app,
        "menu:action:toggle_dock",
        "Правый док Watchlist",
        false,
        Some("Alt+W"),
    )?;
    let view_focus = MenuItem::with_id(
        app,
        "menu:action:toggle_focus",
        "Режим фокуса",
        false,
        Some("Alt+Z"),
    )?;
    let view_widgets = MenuItem::with_id(
        app,
        "menu:action:customize_dashboard",
        "Настроить виджеты Dashboard",
        false,
        None::<&str>,
    )?;

    let view_theme_sys =
        MenuItem::with_id(app, "menu:theme:system", "Системная", true, None::<&str>)?;
    let view_theme_dark = MenuItem::with_id(app, "menu:theme:dark", "Тёмная", true, None::<&str>)?;
    let view_theme_light =
        MenuItem::with_id(app, "menu:theme:light", "Светлая", true, None::<&str>)?;
    let view_theme_sub = Submenu::with_items(
        app,
        "Тема",
        true,
        &[&view_theme_sys, &view_theme_dark, &view_theme_light],
    )?;

    let view_privacy = CheckMenuItem::with_id(
        app,
        "menu:toggle_privacy",
        "Режим приватности «Глаз»",
        false,
        false,
        Some("Alt+P"),
    )?;
    let view_sound = CheckMenuItem::with_id(
        app,
        "menu:toggle_sound",
        "Звук Вкл / Выкл",
        false,
        true,
        Some("Alt+M"),
    )?;

    let view_env_real = MenuItem::with_id(app, "menu:env:real", "Реальные", false, None::<&str>)?;
    let view_env_demo = MenuItem::with_id(app, "menu:env:demo", "Демо", false, None::<&str>)?;
    let view_env_all = MenuItem::with_id(app, "menu:env:all", "Все", false, None::<&str>)?;
    let view_env_sub = Submenu::with_items(
        app,
        "Среда счетов",
        false,
        &[&view_env_real, &view_env_demo, &view_env_all],
    )?;

    let view_zoom_in = MenuItem::with_id(
        app,
        "menu:action:zoom_in",
        "Увеличить",
        true,
        Some("CmdOrCtrl+="),
    )?;
    let view_zoom_out = MenuItem::with_id(
        app,
        "menu:action:zoom_out",
        "Уменьшить",
        true,
        Some("CmdOrCtrl+-"),
    )?;
    let view_zoom_reset = MenuItem::with_id(
        app,
        "menu:action:zoom_reset",
        "Сбросить масштаб",
        true,
        Some("CmdOrCtrl+0"),
    )?;
    let view_fullscreen = MenuItem::with_id(
        app,
        "menu:action:toggle_fullscreen",
        "На весь экран",
        true,
        Some("Ctrl+CmdOrCtrl+F"),
    )?;

    for it in [
        &view_sidebar,
        &view_dock,
        &view_focus,
        &view_widgets,
        &view_env_real,
        &view_env_demo,
        &view_env_all,
    ] {
        gated_items.push(it.clone());
    }
    gated_checks.push(view_privacy.clone());
    gated_checks.push(view_sound.clone());
    gated_subs.push(view_env_sub.clone());

    if let Ok(mut g) = handles.app_privacy_item.lock() {
        *g = Some(view_privacy.clone());
    }
    if let Ok(mut g) = handles.app_sound_item.lock() {
        *g = Some(view_sound.clone());
    }

    let view_sub = Submenu::with_items(
        app,
        "Вид",
        true,
        &[
            &view_sidebar,
            &view_dock,
            &view_focus,
            &view_widgets,
            &PredefinedMenuItem::separator(app)?,
            &view_theme_sub,
            &view_privacy,
            &view_sound,
            &view_env_sub,
            &PredefinedMenuItem::separator(app)?,
            &view_zoom_in,
            &view_zoom_out,
            &view_zoom_reset,
            &view_fullscreen,
        ],
    )?;

    // 5. Навигация (auth-gated)
    let nav_back = MenuItem::with_id(
        app,
        "menu:action:nav_back",
        "Назад",
        false,
        Some("CmdOrCtrl+["),
    )?;
    let nav_fwd = MenuItem::with_id(
        app,
        "menu:action:nav_forward",
        "Вперёд",
        false,
        Some("CmdOrCtrl+]"),
    )?;
    let nav_recent = MenuItem::with_id(
        app,
        "menu:action:recent_screens",
        "Последние экраны",
        false,
        Some("Ctrl+Tab"),
    )?;

    let nav_items: Vec<MenuItem<Wry>> = vec![
        MenuItem::with_id(
            app,
            "menu:nav:/dashboard",
            "Главная панель",
            false,
            None::<&str>,
        )?,
        MenuItem::with_id(
            app,
            "menu:nav:/portfolio",
            "Мой портфель",
            false,
            None::<&str>,
        )?,
        MenuItem::with_id(
            app,
            "menu:nav:/markets",
            "Обозреватель рынков",
            false,
            None::<&str>,
        )?,
        MenuItem::with_id(
            app,
            "menu:nav:/multichart",
            "Мультиграфик",
            false,
            None::<&str>,
        )?,
        MenuItem::with_id(
            app,
            "menu:nav:/robots",
            "Торговые роботы",
            false,
            None::<&str>,
        )?,
        MenuItem::with_id(
            app,
            "menu:nav:/accounts",
            "Счета и Брокеры",
            false,
            None::<&str>,
        )?,
        MenuItem::with_id(
            app,
            "menu:nav:/journal",
            "Журнал сделок",
            false,
            None::<&str>,
        )?,
        MenuItem::with_id(
            app,
            "menu:nav:/analytics",
            "Аналитика и риски",
            false,
            None::<&str>,
        )?,
        MenuItem::with_id(app, "menu:nav:/briefs", "Отчёты дня", false, None::<&str>)?,
    ];
    let nav_items_2: Vec<MenuItem<Wry>> = vec![
        MenuItem::with_id(
            app,
            "menu:nav:/diversification",
            "Диверсификация и ETF",
            false,
            None::<&str>,
        )?,
        MenuItem::with_id(app, "menu:nav:/dividends", "Дивиденды", false, None::<&str>)?,
        MenuItem::with_id(
            app,
            "menu:nav:/valuation",
            "Оценка акций и SEC",
            false,
            None::<&str>,
        )?,
        MenuItem::with_id(app, "menu:nav:/commodities", "Сырьё", false, None::<&str>)?,
        MenuItem::with_id(app, "menu:nav:/macro", "Макро и COT", false, None::<&str>)?,
        MenuItem::with_id(
            app,
            "menu:nav:/ownership",
            "Владение и Фонды",
            false,
            None::<&str>,
        )?,
        MenuItem::with_id(
            app,
            "menu:nav:/bmap",
            "Глобальная карта BMAP",
            false,
            None::<&str>,
        )?,
        MenuItem::with_id(app, "menu:nav:/news", "Новости", false, None::<&str>)?,
        MenuItem::with_id(app, "menu:nav:/calendars", "Календари", false, None::<&str>)?,
    ];

    gated_items.push(nav_back.clone());
    gated_items.push(nav_fwd.clone());
    gated_items.push(nav_recent.clone());
    for it in &nav_items {
        gated_items.push(it.clone());
    }
    for it in &nav_items_2 {
        gated_items.push(it.clone());
    }

    let sep_n1 = PredefinedMenuItem::separator(app)?;
    let sep_n2 = PredefinedMenuItem::separator(app)?;
    let mut nav_refs: Vec<&dyn tauri::menu::IsMenuItem<Wry>> =
        vec![&nav_back, &nav_fwd, &nav_recent, &sep_n1];
    for it in &nav_items {
        nav_refs.push(it);
    }
    nav_refs.push(&sep_n2);
    for it in &nav_items_2 {
        nav_refs.push(it);
    }
    let nav_sub = Submenu::with_items(app, "Навигация", false, &nav_refs)?;
    gated_subs.push(nav_sub.clone());

    // 6. Инструменты (auth-gated)
    let tool_calc = MenuItem::with_id(
        app,
        "menu:action:open_calc",
        "Центр калькуляторов",
        false,
        Some("Alt+C"),
    )?;
    let tool_console = MenuItem::with_id(
        app,
        "menu:nav:/console",
        "Командная консоль",
        false,
        None::<&str>,
    )?;
    let tool_ai = MenuItem::with_id(
        app,
        "menu:action:ai_summary",
        "AI Сводка текущей страницы (/ws/ai)",
        false,
        None::<&str>,
    )?;
    let tool_ai_hist = MenuItem::with_id(
        app,
        "menu:action:ai_history",
        "История ИИ",
        false,
        None::<&str>,
    )?;
    let tool_docker = MenuItem::with_id(
        app,
        "menu:nav:/infrastructure",
        "Huseynovlar Docker Drop / MT5 Watchdog",
        false,
        None::<&str>,
    )?;
    let tool_backup = MenuItem::with_id(
        app,
        "menu:action:backup_db",
        "Создать бэкап БД (2FA)",
        false,
        None::<&str>,
    )?;
    let tool_kill = MenuItem::with_id(
        app,
        "menu:action:kill_switch",
        "Аварийный Kill Switch (2FA)",
        false,
        None::<&str>,
    )?;

    for it in [
        &tool_calc,
        &tool_console,
        &tool_ai,
        &tool_ai_hist,
        &tool_docker,
        &tool_backup,
        &tool_kill,
    ] {
        gated_items.push(it.clone());
    }

    let tools_sub = Submenu::with_items(
        app,
        "Инструменты",
        false,
        &[
            &tool_calc,
            &tool_console,
            &tool_ai,
            &tool_ai_hist,
            &PredefinedMenuItem::separator(app)?,
            &tool_docker,
            &tool_backup,
            &PredefinedMenuItem::separator(app)?,
            &tool_kill,
        ],
    )?;
    gated_subs.push(tools_sub.clone());

    // 7. Окно (working actions auth-gated, Minimize stays enabled)
    let win_new = MenuItem::with_id(
        app,
        "menu:new_monitor_window",
        "Новое окно для монитора (до 4 окон)",
        false,
        Some("CmdOrCtrl+Shift+N"),
    )?;
    let win_pip = CheckMenuItem::with_id(
        app,
        "menu:toggle_pip",
        "Мини-окно поверх всех (Always on Top / PiP)",
        false,
        false,
        None::<&str>,
    )?;
    let grp_none = MenuItem::with_id(app, "menu:group:none", "Нет", false, None::<&str>)?;
    let grp_blue = MenuItem::with_id(app, "menu:group:blue", "Синий", false, None::<&str>)?;
    let grp_green = MenuItem::with_id(app, "menu:group:green", "Зелёный", false, None::<&str>)?;
    let grp_amber = MenuItem::with_id(app, "menu:group:amber", "Оранжевый", false, None::<&str>)?;
    let grp_purple =
        MenuItem::with_id(app, "menu:group:purple", "Фиолетовый", false, None::<&str>)?;
    let win_group_sub = Submenu::with_items(
        app,
        "Цветовая группа линковки",
        false,
        &[&grp_none, &grp_blue, &grp_green, &grp_amber, &grp_purple],
    )?;
    let win_save_ws = MenuItem::with_id(
        app,
        "menu:action:save_multimonitor_ws",
        "Сохранить мультимониторный воркспейс",
        false,
        None::<&str>,
    )?;
    let win_gather = MenuItem::with_id(
        app,
        "menu:gather_windows",
        "Собрать все окна на главный экран",
        false,
        None::<&str>,
    )?;
    let win_awake = CheckMenuItem::with_id(
        app,
        "menu:toggle_awake",
        "Не гасить экран (Keep Awake)",
        false,
        false,
        Some("Alt+L"),
    )?;
    let win_min = PredefinedMenuItem::minimize(app, Some("Свернуть"))?;

    for it in [
        &win_new,
        &grp_none,
        &grp_blue,
        &grp_green,
        &grp_amber,
        &grp_purple,
        &win_save_ws,
        &win_gather,
    ] {
        gated_items.push(it.clone());
    }
    gated_checks.push(win_pip.clone());
    gated_checks.push(win_awake.clone());
    gated_subs.push(win_group_sub.clone());

    if let Ok(mut g) = handles.app_pip_item.lock() {
        *g = Some(win_pip.clone());
    }
    if let Ok(mut g) = handles.app_awake_item.lock() {
        *g = Some(win_awake.clone());
    }

    let window_sub = Submenu::with_items(
        app,
        "Окно",
        true,
        &[
            &win_new,
            &win_pip,
            &win_group_sub,
            &win_save_ws,
            &win_gather,
            &PredefinedMenuItem::separator(app)?,
            &win_awake,
            &win_min,
        ],
    )?;

    // 8. Справка (working routes auth-gated, About/Updates in App menu always available)
    let help_hotkeys = MenuItem::with_id(
        app,
        "menu:open_hotkeys",
        "Шпаргалка команд и клавиш (?)",
        false,
        None::<&str>,
    )?;
    let help_console = MenuItem::with_id(
        app,
        "menu:nav:/console",
        "Открыть полную консоль команд (/console)",
        false,
        None::<&str>,
    )?;
    let help_changelog = MenuItem::with_id(
        app,
        "menu:nav:/settings/about",
        "История обновлений (Changelog RU / EN / AZ)",
        true,
        None::<&str>,
    )?;
    let help_errors = MenuItem::with_id(
        app,
        "menu:nav:/settings/errors",
        "Журнал ошибок и диагностика (ERRORS)",
        false,
        None::<&str>,
    )?;
    let help_wss = MenuItem::with_id(
        app,
        "menu:nav:/infrastructure",
        "Статус 6 WSS и серверов",
        false,
        None::<&str>,
    )?;

    for it in [&help_hotkeys, &help_console, &help_errors, &help_wss] {
        gated_items.push(it.clone());
    }

    let help_sub = Submenu::with_items(
        app,
        "Справка",
        true,
        &[
            &help_hotkeys,
            &help_console,
            &help_changelog,
            &help_errors,
            &help_wss,
        ],
    )?;

    if let Ok(mut g) = handles.auth_gated_items.lock() {
        g.extend(gated_items);
    }
    if let Ok(mut g) = handles.auth_gated_checks.lock() {
        g.extend(gated_checks);
    }
    if let Ok(mut g) = handles.auth_gated_submenus.lock() {
        g.extend(gated_subs);
    }

    Menu::with_items(
        app,
        &[
            &app_sub,
            &file_sub,
            &edit_sub,
            &view_sub,
            &nav_sub,
            &tools_sub,
            &window_sub,
            &help_sub,
        ],
    )
}

pub fn build_system_tray(app: &App) -> tauri::Result<()> {
    let handles = app.state::<TrayMenuHandles>();
    let mut gated_items: Vec<MenuItem<Wry>> = Vec::new();
    let mut gated_checks: Vec<CheckMenuItem<Wry>> = Vec::new();
    let mut gated_subs: Vec<Submenu<Wry>> = Vec::new();

    // Always enabled before login: Показать / Скрыть окно, Проверить обновления, Выход
    let show_item = MenuItem::with_id(
        app,
        "tray:toggle_show",
        "Показать / Скрыть окно",
        true,
        None::<&str>,
    )?;
    let new_win_item = MenuItem::with_id(
        app,
        "menu:new_monitor_window",
        "Новое окно для монитора (⌘⇧N)",
        false,
        None::<&str>,
    )?;
    let pip_item = CheckMenuItem::with_id(
        app,
        "menu:toggle_pip",
        "Мини-окно поверх всех (Always on Top / PiP)",
        false,
        false,
        None::<&str>,
    )?;

    let awake_item = CheckMenuItem::with_id(
        app,
        "menu:toggle_awake",
        "Не гасить экран (Keep Awake)",
        false,
        false,
        None::<&str>,
    )?;
    let sound_item = CheckMenuItem::with_id(
        app,
        "menu:toggle_sound",
        "Звук включён",
        false,
        true,
        None::<&str>,
    )?;
    let privacy_item = CheckMenuItem::with_id(
        app,
        "menu:toggle_privacy",
        "Режим приватности «Глаз»",
        false,
        false,
        None::<&str>,
    )?;

    let t_sys = CheckMenuItem::with_id(
        app,
        "menu:theme:system",
        "Системная",
        true,
        true,
        None::<&str>,
    )?;
    let t_dark =
        CheckMenuItem::with_id(app, "menu:theme:dark", "Тёмная", true, false, None::<&str>)?;
    let t_light = CheckMenuItem::with_id(
        app,
        "menu:theme:light",
        "Светлая",
        true,
        false,
        None::<&str>,
    )?;
    let theme_sub = Submenu::with_items(app, "Тема", true, &[&t_sys, &t_dark, &t_light])?;

    let e_real =
        CheckMenuItem::with_id(app, "menu:env:real", "Реальные", false, true, None::<&str>)?;
    let e_demo = CheckMenuItem::with_id(app, "menu:env:demo", "Демо", false, false, None::<&str>)?;
    let e_all = CheckMenuItem::with_id(app, "menu:env:all", "Все", false, false, None::<&str>)?;
    let env_sub = Submenu::with_items(app, "Среда счетов", false, &[&e_real, &e_demo, &e_all])?;

    let q_home = MenuItem::with_id(app, "menu:nav:/dashboard", "Главная", false, None::<&str>)?;
    let q_port = MenuItem::with_id(
        app,
        "menu:nav:/portfolio",
        "Мой портфель",
        false,
        None::<&str>,
    )?;
    let q_markets = MenuItem::with_id(
        app,
        "menu:nav:/markets",
        "Обозреватель рынков",
        false,
        None::<&str>,
    )?;
    let q_robots = MenuItem::with_id(app, "menu:nav:/robots", "Роботы", false, None::<&str>)?;
    let q_acc = MenuItem::with_id(app, "menu:nav:/accounts", "Счета", false, None::<&str>)?;
    let q_div = MenuItem::with_id(app, "menu:nav:/dividends", "Дивиденды", false, None::<&str>)?;
    let q_etf = MenuItem::with_id(
        app,
        "menu:nav:/diversification",
        "Диверсификация",
        false,
        None::<&str>,
    )?;
    let q_cons = MenuItem::with_id(app, "menu:nav:/console", "Консоль", false, None::<&str>)?;
    let quick_sub = Submenu::with_items(
        app,
        "Быстрый переход",
        false,
        &[
            &q_home, &q_port, &q_markets, &q_robots, &q_acc, &q_div, &q_etf, &q_cons,
        ],
    )?;

    let kill_item = MenuItem::with_id(
        app,
        "menu:action:kill_switch",
        "Аварийный Kill Switch (2FA)",
        false,
        None::<&str>,
    )?;
    let lock_item = MenuItem::with_id(
        app,
        "menu:lock_screen",
        "Заблокировать терминал (⌘⇧L)",
        false,
        None::<&str>,
    )?;
    let about_item = MenuItem::with_id(
        app,
        "menu:nav:/settings/about",
        "О программе",
        true,
        None::<&str>,
    )?;
    let upd_item = MenuItem::with_id(
        app,
        "menu:check_updates",
        "Проверить обновления...",
        true,
        None::<&str>,
    )?;
    let quit_item = MenuItem::with_id(
        app,
        "menu:quit",
        "Выйти из Huseynovlar Terminal (⌘Q)",
        true,
        None::<&str>,
    )?;

    for it in [
        &new_win_item,
        &q_home,
        &q_port,
        &q_markets,
        &q_robots,
        &q_acc,
        &q_div,
        &q_etf,
        &q_cons,
        &kill_item,
        &lock_item,
    ] {
        gated_items.push(it.clone());
    }
    for chk in [
        &pip_item,
        &awake_item,
        &sound_item,
        &privacy_item,
        &e_real,
        &e_demo,
        &e_all,
    ] {
        gated_checks.push(chk.clone());
    }
    gated_subs.push(env_sub.clone());
    gated_subs.push(quick_sub.clone());

    let tray_menu = Menu::with_items(
        app,
        &[
            &show_item,
            &new_win_item,
            &pip_item,
            &PredefinedMenuItem::separator(app)?,
            &awake_item,
            &sound_item,
            &privacy_item,
            &theme_sub,
            &env_sub,
            &PredefinedMenuItem::separator(app)?,
            &quick_sub,
            &kill_item,
            &PredefinedMenuItem::separator(app)?,
            &lock_item,
            &about_item,
            &upd_item,
            &quit_item,
        ],
    )?;

    if let Ok(mut g) = handles.awake_item.lock() {
        *g = Some(awake_item);
    }
    if let Ok(mut g) = handles.sound_item.lock() {
        *g = Some(sound_item);
    }
    if let Ok(mut g) = handles.privacy_item.lock() {
        *g = Some(privacy_item);
    }
    if let Ok(mut g) = handles.pip_item.lock() {
        *g = Some(pip_item);
    }
    if let Ok(mut g) = handles.theme_system.lock() {
        *g = Some(t_sys);
    }
    if let Ok(mut g) = handles.theme_dark.lock() {
        *g = Some(t_dark);
    }
    if let Ok(mut g) = handles.theme_light.lock() {
        *g = Some(t_light);
    }
    if let Ok(mut g) = handles.env_real.lock() {
        *g = Some(e_real);
    }
    if let Ok(mut g) = handles.env_demo.lock() {
        *g = Some(e_demo);
    }
    if let Ok(mut g) = handles.env_all.lock() {
        *g = Some(e_all);
    }
    if let Ok(mut g) = handles.auth_gated_items.lock() {
        g.extend(gated_items);
    }
    if let Ok(mut g) = handles.auth_gated_checks.lock() {
        g.extend(gated_checks);
    }
    if let Ok(mut g) = handles.auth_gated_submenus.lock() {
        g.extend(gated_subs);
    }

    let mut tray_builder = TrayIconBuilder::with_id("main-tray")
        .menu(&tray_menu)
        .show_menu_on_left_click(false)
        .tooltip("Huseynovlar Terminal")
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app_handle = tray.app_handle();
                let unlocked = crate::is_session_unlocked(app_handle);
                if unlocked {
                    let _ = crate::toggle_menubar_popover_impl(app_handle.clone());
                } else if let Some(win) = app_handle.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
            }
        });

    #[cfg(target_os = "macos")]
    {
        if let Ok(icon) =
            tauri::image::Image::from_bytes(include_bytes!("../icons/tray-icon-template@2x.png"))
                .or_else(|_| {
                    tauri::image::Image::from_bytes(include_bytes!(
                        "../icons/tray-icon-template.png"
                    ))
                })
        {
            tray_builder = tray_builder.icon(icon).icon_as_template(true);
        } else if let Some(icon) = app.default_window_icon() {
            tray_builder = tray_builder.icon(icon.clone());
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(icon) = app.default_window_icon() {
            tray_builder = tray_builder.icon(icon.clone());
        }
    }

    let tray_icon = tray_builder.build(app)?;
    if let Ok(mut g) = handles.tray.lock() {
        *g = Some(tray_icon);
    }
    Ok(())
}

pub fn handle_menu_event(app: &AppHandle, id: &str) {
    let handles = app.state::<TrayMenuHandles>();
    let is_unlocked = crate::is_session_unlocked(app);

    // Allowlisted items that work even when locked or unauthenticated
    let always_allowed = matches!(
        id,
        "tray:show"
            | "tray:toggle_show"
            | "menu:quit"
            | "menu:check_updates"
            | "menu:nav:/settings/about"
            | "menu:action:zoom_in"
            | "menu:action:zoom_out"
            | "menu:action:zoom_reset"
            | "menu:action:toggle_fullscreen"
    ) || id.starts_with("menu:theme:");

    if !is_unlocked && !always_allowed {
        return;
    }

    match id {
        "tray:show" => {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }
        "tray:toggle_show" => {
            if let Some(win) = app.get_webview_window("main") {
                if win.is_visible().unwrap_or(false) && win.is_focused().unwrap_or(false) {
                    let _ = win.hide();
                } else {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
            }
        }
        "menu:quit" => {
            crate::graceful_exit(app);
        }
        "menu:toggle_awake" => {
            let awake = app.state::<KeepAwakeState>();
            let next_val = !awake.is_enabled();
            let actual = awake.set(next_val).unwrap_or_else(|_| awake.is_enabled());
            let mut st = handles.current();
            st.is_authenticated = is_unlocked;
            st.keep_awake = actual;
            handles.apply_checkmarks(&st);
            let _ = app.emit("tray:state-sync", &st);
        }
        "menu:toggle_sound" => {
            let mut st = handles.current();
            st.is_authenticated = is_unlocked;
            st.sound_enabled = !st.sound_enabled;
            handles.apply_checkmarks(&st);
            let _ = app.emit("tray:state-sync", &st);
        }
        "menu:toggle_privacy" => {
            let mut st = handles.current();
            st.is_authenticated = is_unlocked;
            st.privacy_mode = !st.privacy_mode;
            handles.apply_checkmarks(&st);
            let _ = crate::set_desktop_privacy_mode(app.clone(), st.privacy_mode);
            let _ = app.emit("tray:state-sync", &st);
        }
        "menu:toggle_pip" => {
            let next_open = !handles.current().pip_open;
            let _ = crate::set_pip_window_visible_impl(app.clone(), next_open, None);
        }
        "menu:new_monitor_window" => {
            let _ = crate::open_monitor_window_impl(app.clone(), None);
        }
        "menu:gather_windows" => {
            let _ = crate::gather_windows_to_primary_impl(app.clone());
        }
        "menu:lock_screen" => {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }
            let _ = crate::apply_app_lock_state(app, true);
        }
        "menu:check_updates" => {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }
            let _ = app.emit(
                "desktop:menu-action",
                serde_json::json!({ "action": "check_updates" }),
            );
        }
        "menu:open_hotkeys" => {
            let _ = app.emit(
                "desktop:menu-action",
                serde_json::json!({ "action": "open_hotkeys" }),
            );
        }
        _ if id.starts_with("menu:theme:") => {
            let mode = id.trim_start_matches("menu:theme:").to_string();
            let mut st = handles.current();
            st.theme_mode = mode;
            handles.apply_checkmarks(&st);
            let _ = app.emit("tray:state-sync", &st);
        }
        _ if id.starts_with("menu:env:") => {
            let mode = id.trim_start_matches("menu:env:").to_string();
            let mut st = handles.current();
            st.env_mode = mode;
            handles.apply_checkmarks(&st);
            let _ = app.emit("tray:state-sync", &st);
        }
        _ if id.starts_with("menu:nav:") => {
            let route = id.trim_start_matches("menu:nav:");
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
            let _ = app.emit("desktop:menu-nav", serde_json::json!({ "route": route }));
        }
        _ if id.starts_with("menu:group:") => {
            let group = id.trim_start_matches("menu:group:");
            let _ = app.emit(
                "desktop:set-sync-group",
                serde_json::json!({ "group": group }),
            );
        }
        _ if id.starts_with("menu:action:") => {
            let action = id.trim_start_matches("menu:action:");
            let _ = app.emit(
                "desktop:menu-action",
                serde_json::json!({ "action": action }),
            );
        }
        _ => {}
    }
}
