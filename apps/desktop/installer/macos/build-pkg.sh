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
<h2>Huseynovlar Terminal v${VERSION}</h2>
<p>Мастер установит нативное десктопное приложение Huseynovlar Terminal в папку <b>Программы</b>.</p>
<p>Включает поддержку Touch ID, Apple Touch Bar, Force Touch Haptics, мультиоконного режима (до 4 мониторов) и защищённых автообновлений (Ed25519).</p>
</body></html>
HTML

cat > "$RES_DIR/en.lproj/welcome.html" <<HTML
<!doctype html><html lang="en"><body style="font-family:-apple-system,sans-serif;font-size:13px;line-height:1.5;">
<h2>Huseynovlar Terminal v${VERSION}</h2>
<p>This installer will install the native Huseynovlar Terminal desktop client into <b>Applications</b>.</p>
<p>Includes Touch ID, Apple Touch Bar, Force Touch Haptics, multi-monitor workspaces (up to 4 windows), and Ed25519 signed updates.</p>
</body></html>
HTML

cat > "$RES_DIR/az.lproj/welcome.html" <<HTML
<!doctype html><html lang="az"><body style="font-family:-apple-system,sans-serif;font-size:13px;line-height:1.5;">
<h2>Huseynovlar Terminal v${VERSION}</h2>
<p>Bu quraşdırıcı Huseynovlar Terminal masaüstü tətbiqini <b>Proqramlar</b> qovluğuna quraşdıracaq.</p>
<p>Touch ID, Apple Touch Bar, Force Touch Haptics, 4 monitor rejimi və Ed25519 yenilənmələrini dəstəkləyir.</p>
</body></html>
HTML

cat > "$RES_DIR/ru.lproj/conclusion.html" <<HTML
<!doctype html><html lang="ru"><body style="font-family:-apple-system,sans-serif;font-size:13px;line-height:1.5;">
<h2>Установка завершена</h2>
<p>Huseynovlar Terminal v${VERSION} готов к работе. Откройте его из папки «Программы» или Launchpad.</p>
</body></html>
HTML

cat > "$RES_DIR/en.lproj/conclusion.html" <<HTML
<!doctype html><html lang="en"><body style="font-family:-apple-system,sans-serif;font-size:13px;line-height:1.5;">
<h2>Installation Complete</h2>
<p>Huseynovlar Terminal v${VERSION} is ready. Launch it from Applications or Spotlight.</p>
</body></html>
HTML

cat > "$RES_DIR/az.lproj/conclusion.html" <<HTML
<!doctype html><html lang="az"><body style="font-family:-apple-system,sans-serif;font-size:13px;line-height:1.5;">
<h2>Quraşdırma tamamlandı</h2>
<p>Huseynovlar Terminal v${VERSION} istifadəyə hazırdır.</p>
</body></html>
HTML

sed "s/__VERSION__/${VERSION}/g" "$SCRIPT_DIR/distribution.xml" > "$WORK_DIR/distribution.xml"

pkgbuild \
  --component "$APP_BUNDLE" \
  --install-location "/Applications" \
  --identifier "com.huseynovlar.terminal.app" \
  --version "$VERSION" \
  "$WORK_DIR/HuseynovlarTerminalComponent.pkg"

productbuild \
  --distribution "$WORK_DIR/distribution.xml" \
  --resources "$RES_DIR" \
  --package-path "$WORK_DIR" \
  "$OUT_PKG"

echo "Built macOS wizard installer: $OUT_PKG"
