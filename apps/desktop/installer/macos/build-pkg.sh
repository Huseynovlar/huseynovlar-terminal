#!/usr/bin/env bash
set -euo pipefail

# Builds the branded Huseynovlar Terminal macOS .pkg wizard installer
# with Welcome -> EULA (RU/EN/AZ) -> Disk Select -> Install -> Finish.
# Usage: ./apps/desktop/installer/macos/build-pkg.sh <path/to/Huseynovlar Terminal.app> <version> <output.pkg>

APP_BUNDLE="${1:?Usage: build-pkg.sh <app_bundle> <version> <output_pkg>}"
VERSION="${2:?Usage: build-pkg.sh <app_bundle> <version> <output_pkg>}"
OUT_PKG="${3:?Usage: build-pkg.sh <app_bundle> <version> <output_pkg>}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DESKTOP_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

RES_DIR="$WORK_DIR/resources"
mkdir -p "$RES_DIR/ru.lproj" "$RES_DIR/en.lproj" "$RES_DIR/az.lproj"

cp "$DESKTOP_DIR/icons/128x128.png" "$RES_DIR/logo.png"
cp "$DESKTOP_DIR/installer/eula/ru.rtf" "$RES_DIR/ru.lproj/eula.rtf"
cp "$DESKTOP_DIR/installer/eula/en.rtf" "$RES_DIR/en.lproj/eula.rtf"
cp "$DESKTOP_DIR/installer/eula/az.rtf" "$RES_DIR/az.lproj/eula.rtf"

cat > "$RES_DIR/ru.lproj/welcome.html" <<HTML
<!doctype html><html lang="ru"><body style="font-family:-apple-system,sans-serif;font-size:13px;line-height:1.5;">
<h2>Добро пожаловать — Huseynovlar Terminal v${VERSION}</h2>
<p>Мастер автоматически установит нативное десктопное приложение Huseynovlar Terminal в папку <b>/Applications («Программы»)</b> без ручного перетаскивания.</p>
<p>Включает поддержку Touch ID, Apple Touch Bar, Force Touch Haptics, мультиоконного режима (до 4 мониторов) и защищённых автообновлений (Ed25519).</p>
</body></html>
HTML

cat > "$RES_DIR/en.lproj/welcome.html" <<HTML
<!doctype html><html lang="en"><body style="font-family:-apple-system,sans-serif;font-size:13px;line-height:1.5;">
<h2>Welcome — Huseynovlar Terminal v${VERSION}</h2>
<p>This wizard will automatically install the native Huseynovlar Terminal desktop client into <b>/Applications</b>.</p>
<p>Includes Touch ID, Apple Touch Bar, Force Touch Haptics, multi-monitor workspaces (up to 4 windows), and Ed25519 signed updates.</p>
</body></html>
HTML

cat > "$RES_DIR/az.lproj/welcome.html" <<HTML
<!doctype html><html lang="az"><body style="font-family:-apple-system,sans-serif;font-size:13px;line-height:1.5;">
<h2>Xoş gəlmisiniz — Huseynovlar Terminal v${VERSION}</h2>
<p>Bu quraşdırıcı Huseynovlar Terminal masaüstü tətbiqini avtomatik olaraq <b>/Applications (Proqramlar)</b> qovluğuna quraşdıracaq.</p>
<p>Touch ID, Apple Touch Bar, Force Touch Haptics, 4 monitor rejimi və Ed25519 yenilənmələrini dəstəkləyir.</p>
</body></html>
HTML

cat > "$RES_DIR/ru.lproj/conclusion.html" <<HTML
<!doctype html><html lang="ru"><body style="font-family:-apple-system,sans-serif;font-size:13px;line-height:1.5;">
<h2>Готово — Установка завершена</h2>
<p>Huseynovlar Terminal v${VERSION} установлен в <b>/Applications</b> и запускается автоматически.</p>
<p>При необходимости вы всегда можете открыть его из папки «Программы» или Spotlight.</p>
</body></html>
HTML

cat > "$RES_DIR/en.lproj/conclusion.html" <<HTML
<!doctype html><html lang="en"><body style="font-family:-apple-system,sans-serif;font-size:13px;line-height:1.5;">
<h2>Done — Installation Complete</h2>
<p>Huseynovlar Terminal v${VERSION} has been installed to <b>/Applications</b> and is launching automatically.</p>
<p>You can also open it anytime from Applications or Spotlight.</p>
</body></html>
HTML

cat > "$RES_DIR/az.lproj/conclusion.html" <<HTML
<!doctype html><html lang="az"><body style="font-family:-apple-system,sans-serif;font-size:13px;line-height:1.5;">
<h2>Hazırdır — Quraşdırma tamamlandı</h2>
<p>Huseynovlar Terminal v${VERSION} <b>/Applications</b> qovluğuna quraşdırıldı və avtomatik açılır.</p>
</body></html>
HTML

SCRIPTS_DIR="$WORK_DIR/scripts"
mkdir -p "$SCRIPTS_DIR"

cat > "$SCRIPTS_DIR/postinstall" <<'POSTINSTALL'
#!/usr/bin/env bash
set -euo pipefail

APP_PATH="/Applications/Huseynovlar Terminal.app"

if [ -d "$APP_PATH" ]; then
  /usr/bin/xattr -cr "$APP_PATH" 2>/dev/null || true

  CONSOLE_USER="$(/usr/bin/stat -f '%Su' /dev/console 2>/dev/null || true)"
  if [ -n "$CONSOLE_USER" ] && [ "$CONSOLE_USER" != "root" ] && [ "$CONSOLE_USER" != "loginwindow" ]; then
    CONSOLE_UID="$(/usr/bin/id -u "$CONSOLE_USER" 2>/dev/null || true)"
    if [ -n "$CONSOLE_UID" ]; then
      /bin/launchctl asuser "$CONSOLE_UID" /usr/bin/sudo -u "$CONSOLE_USER" /usr/bin/open -a "$APP_PATH" >/dev/null 2>&1 || \
        /usr/bin/sudo -u "$CONSOLE_USER" /usr/bin/open -a "$APP_PATH" >/dev/null 2>&1 || true
    else
      /usr/bin/sudo -u "$CONSOLE_USER" /usr/bin/open -a "$APP_PATH" >/dev/null 2>&1 || true
    fi
  fi
fi

exit 0
POSTINSTALL

chmod +x "$SCRIPTS_DIR/postinstall"

sed "s/__VERSION__/${VERSION}/g" "$SCRIPT_DIR/distribution.xml" > "$WORK_DIR/distribution.xml"

pkgbuild \
  --component "$APP_BUNDLE" \
  --install-location "/Applications" \
  --scripts "$SCRIPTS_DIR" \
  --identifier "com.huseynovlar.terminal.app" \
  --version "$VERSION" \
  "$WORK_DIR/HuseynovlarTerminalComponent.pkg"

productbuild \
  --distribution "$WORK_DIR/distribution.xml" \
  --resources "$RES_DIR" \
  --package-path "$WORK_DIR" \
  "$OUT_PKG"

echo "Built macOS 4-screen wizard installer with postinstall: $OUT_PKG"
