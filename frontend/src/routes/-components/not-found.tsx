import { Link } from "@tanstack/react-router";

export function NotFound() {
  return (
    <main className="flex h-full min-h-dvh flex-col items-center justify-center bg-[var(--bg-workspace)] px-4 text-center text-[var(--text-primary)]">
      <div className="w-full max-w-sm space-y-3 rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-5">
        <div className="text-[11px] font-semibold tracking-wider text-[var(--text-secondary)] uppercase">404</div>
        <h1 className="text-[16px] font-semibold text-[var(--text-primary)]">Страница не найдена</h1>
        <p className="text-[12px] text-[var(--text-secondary)]">Запрошенный маршрут отсутствует.</p>
        <div className="pt-1">
          <Link
            to="/dashboard"
            replace
            className="inline-flex h-[var(--control-md)] items-center justify-center rounded-[var(--radius-control)] border border-[var(--color-primary)] bg-[var(--color-primary)] px-4 text-[13px] font-medium text-[var(--text-on-primary)] transition-colors duration-[var(--motion-micro)] hover:bg-[var(--color-primary-hover)]"
          >
            На главную
          </Link>
        </div>
      </div>
    </main>
  );
}
