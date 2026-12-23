#!/bin/bash
# Tanbur na komputer (macOS / Linux): instalacja i aktualizacja.
#   curl -fsSL https://raw.githubusercontent.com/vptbgk4wpw-del/Metronome/main/tanbur/instaluj.sh | bash
# Zapisuje tylko w ~/Tanbur (program) i ~/.tanbur (yt-dlp).
set -euo pipefail
main() {
  local dir="$HOME/Tanbur" ref="${TANBUR_REF:-main}" tmp
  if ! python3 -c 'import sys; sys.exit(sys.version_info < (3, 8))' 2>/dev/null; then
    echo "Potrzebny jest Python 3. Jeśli macOS pokazał okno z instalacją narzędzi, zgódź się i po niej uruchom to polecenie jeszcze raz."
    exit 1
  fi
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  echo "Pobieram program…"
  curl -fsSL "https://codeload.github.com/vptbgk4wpw-del/Metronome/tar.gz/refs/heads/$ref" | tar -xz -C "$tmp" --strip-components 1
  if [ ! -f "$tmp/tanbur/pomocnik.py" ]; then echo "W gałęzi $ref nie ma jeszcze pomocnika. Najpierw scal zmiany."; exit 1; fi
  if [ -e "$dir/program" ] && [ ! -f "$dir/program/tanbur/index.html" ]; then echo "Folder $dir/program zawiera coś innego. Nie ruszam go."; exit 1; fi
  mkdir -p "$dir"
  rm -rf "$dir/program"
  mkdir "$dir/program"
  cp -R "$tmp/." "$dir/program/"
  printf '#!/bin/bash\nexec python3 "$(dirname "$0")/program/tanbur/pomocnik.py"\n' > "$dir/Tanbur.command"
  chmod +x "$dir/Tanbur.command"
  rm -rf "$tmp"; trap - EXIT
  echo "Gotowe. Następnym razem kliknij dwukrotnie: $dir/Tanbur.command"
  if [ "${TANBUR_START:-1}" = 1 ]; then exec "$dir/Tanbur.command"; fi
}
main
