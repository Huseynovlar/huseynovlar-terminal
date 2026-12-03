#!/usr/bin/env bash
set -euo pipefail

# Builds the branded Huseynovlar Terminal macOS .pkg wizard installer
# with Welcome -> EULA (UTF-8 HTML RU/EN/AZ) -> Disk Select -> Install -> Finish.
# Usage: ./apps/desktop/installer/macos/build-pkg.sh <path/to/Huseynovlar Terminal.app> <version> <output.pkg>

APP_BUNDLE="${1:?Usage: build-pkg.sh <app_bundle> <version> <output_pkg>}"
VERSION="${2:?Usage: build-pkg.sh <app_bundle> <version> <output_pkg>}"
OUT_PKG="${3:?Usage: build-pkg.sh <app_bundle> <version> <output_pkg>}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DESKTOP_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

RES_DIR="$WORK_DIR/resources"
mkdir -p "$RES_DIR/ru.lproj" "$RES_DIR/en.lproj" "$RES_DIR/az.lproj" "$RES_DIR/Base.lproj"

cp "$DESKTOP_DIR/installer/installer-mark-light.png" "$RES_DIR/installer-mark-light.png"
cp "$DESKTOP_DIR/installer/installer-logo-dark.png" "$RES_DIR/installer-logo-dark.png"
for lproj in ru.lproj en.lproj az.lproj Base.lproj; do
  cp "$DESKTOP_DIR/installer/installer-mark-light.png" "$RES_DIR/$lproj/installer-mark-light.png"
  cp "$DESKTOP_DIR/installer/installer-logo-dark.png" "$RES_DIR/$lproj/installer-logo-dark.png"
done
cp "$DESKTOP_DIR/installer/eula/ru.html" "$RES_DIR/ru.lproj/eula.html"
cp "$DESKTOP_DIR/installer/eula/en.html" "$RES_DIR/en.lproj/eula.html"
cp "$DESKTOP_DIR/installer/eula/az.html" "$RES_DIR/az.lproj/eula.html"

INSTALLER_HEAD='<meta charset="UTF-8"><meta http-equiv="Content-Type" content="text/html; charset=UTF-8"><style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:13px;line-height:1.5;margin:0;padding:4px 2px;}.brand-header{display:flex;align-items:center;gap:12px;margin-bottom:14px;}.brand-logo-light{display:block;width:44px;height:auto;}.brand-logo-dark{display:none;width:44px;height:44px;border-radius:10px;}@media (prefers-color-scheme:dark){.brand-logo-light{display:none;}.brand-logo-dark{display:block;}}.brand-header h2{margin:0;font-size:18px;line-height:1.25;}</style>'

cat > "$RES_DIR/ru.lproj/welcome.html" <<HTML
<!doctype html><html lang="ru"><head>${INSTALLER_HEAD}</head><body>
<div class="brand-header">
  <img class="brand-logo-light" src="installer-mark-light.png" alt="Huseynovlar Terminal" />
  <img class="brand-logo-dark" src="installer-logo-dark.png" alt="Huseynovlar Terminal" />
  <h2>Добро пожаловать в Huseynovlar Terminal v${VERSION}</h2>
</div>
<p>Мастер автоматически установит нативное десктопное приложение Huseynovlar Terminal в папку <b>/Applications («Программы»)</b> без ручного перетаскивания.</p>
<p>Включает поддержку Touch ID, Apple Touch Bar, Force Touch Haptics, мультиоконного режима (до 4 мониторов) и защищённых автообновлений (Ed25519).</p>
</body></html>
HTML

cat > "$RES_DIR/en.lproj/welcome.html" <<HTML
<!doctype html><html lang="en"><head>${INSTALLER_HEAD}</head><body>
<div class="brand-header">
  <img class="brand-logo-light" src="installer-mark-light.png" alt="Huseynovlar Terminal" />
  <img class="brand-logo-dark" src="installer-logo-dark.png" alt="Huseynovlar Terminal" />
  <h2>Welcome to Huseynovlar Terminal v${VERSION}</h2>
</div>
<p>This wizard will automatically install the native Huseynovlar Terminal desktop client into <b>/Applications</b>.</p>
<p>Includes Touch ID, Apple Touch Bar, Force Touch Haptics, multi-monitor workspaces (up to 4 windows), and Ed25519 signed updates.</p>
</body></html>
HTML

cat > "$RES_DIR/az.lproj/welcome.html" <<HTML
<!doctype html><html lang="az"><head>${INSTALLER_HEAD}</head><body>
<div class="brand-header">
  <img class="brand-logo-light" src="installer-mark-light.png" alt="Huseynovlar Terminal" />
  <img class="brand-logo-dark" src="installer-logo-dark.png" alt="Huseynovlar Terminal" />
  <h2>Huseynovlar Terminal v${VERSION} tətbiqinə xoş gəlmisiniz</h2>
</div>
<p>Bu quraşdırıcı Huseynovlar Terminal masaüstü tətbiqini avtomatik olaraq <b>/Applications (Proqramlar)</b> qovluğuna quraşdıracaq.</p>
<p>Touch ID, Apple Touch Bar, Force Touch Haptics, 4 monitor rejimi və Ed25519 yenilənmələrini dəstəkləyir.</p>
</body></html>
HTML

cat > "$RES_DIR/ru.lproj/conclusion.html" <<HTML
<!doctype html><html lang="ru"><head>${INSTALLER_HEAD}</head><body>
<div class="brand-header">
  <img class="brand-logo-light" src="installer-mark-light.png" alt="Huseynovlar Terminal" />
  <img class="brand-logo-dark" src="installer-logo-dark.png" alt="Huseynovlar Terminal" />
  <h2>Установка завершена</h2>
</div>
<p>Huseynovlar Terminal v${VERSION} установлен в <b>/Applications</b> и запускается автоматически.</p>
<p>При необходимости вы всегда можете открыть его из папки «Программы» или Spotlight.</p>
</body></html>
HTML

cat > "$RES_DIR/en.lproj/conclusion.html" <<HTML
<!doctype html><html lang="en"><head>${INSTALLER_HEAD}</head><body>
<div class="brand-header">
  <img class="brand-logo-light" src="installer-mark-light.png" alt="Huseynovlar Terminal" />
  <img class="brand-logo-dark" src="installer-logo-dark.png" alt="Huseynovlar Terminal" />
  <h2>Installation Complete</h2>
</div>
<p>Huseynovlar Terminal v${VERSION} has been installed to <b>/Applications</b> and is launching automatically.</p>
<p>You can also open it anytime from Applications or Spotlight.</p>
</body></html>
HTML

cat > "$RES_DIR/az.lproj/conclusion.html" <<HTML
<!doctype html><html lang="az"><head>${INSTALLER_HEAD}</head><body>
<div class="brand-header">
  <img class="brand-logo-light" src="installer-mark-light.png" alt="Huseynovlar Terminal" />
  <img class="brand-logo-dark" src="installer-logo-dark.png" alt="Huseynovlar Terminal" />
  <h2>Quraşdırma tamamlandı</h2>
</div>
<p>Huseynovlar Terminal v${VERSION} <b>/Applications</b> qovluğuna quraşdırıldı və avtomatik açılır.</p>
</body></html>
HTML

# Fallback resources for Base.lproj and root resources dir so Installer.app always resolves HTML files
for page in welcome.html eula.html conclusion.html; do
  cp "$RES_DIR/en.lproj/$page" "$RES_DIR/Base.lproj/$page"
  cp "$RES_DIR/en.lproj/$page" "$RES_DIR/$page"
done

SCRIPTS_DIR="$WORK_DIR/scripts"
mkdir -p "$SCRIPTS_DIR"
cp "$DESKTOP_DIR/installer/scripts/postinstall" "$SCRIPTS_DIR/postinstall"
chmod +x "$SCRIPTS_DIR/postinstall"

sed "s/__VERSION__/${VERSION}/g" "$SCRIPT_DIR/distribution.xml" > "$WORK_DIR/distribution.xml"

# Stage .app into a payload root and disable BundleIsRelocatable so macOS Installer
# ALWAYS installs directly into /Applications/Huseynovlar Terminal.app
PAYLOAD_DIR="$WORK_DIR/payload"
mkdir -p "$PAYLOAD_DIR"
ditto "$APP_BUNDLE" "$PAYLOAD_DIR/$(basename "$APP_BUNDLE")"

pkgbuild --analyze --root "$PAYLOAD_DIR" "$WORK_DIR/components.plist"
/usr/libexec/PlistBuddy -c "Set :0:BundleIsRelocatable false" "$WORK_DIR/components.plist"

pkgbuild \
  --root "$PAYLOAD_DIR" \
  --component-plist "$WORK_DIR/components.plist" \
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

echo "Built macOS 4-screen wizard installer with UTF-8 HTML EULA and postinstall: $OUT_PKG"
