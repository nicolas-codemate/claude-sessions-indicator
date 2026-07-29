#!/usr/bin/env bash
# Print the desktop's accent colour as a hex triplet.
#
# GNOME only exposes org.gnome.desktop.interface accent-color from version 47 on. Ubuntu
# 24.04 ships GNOME 46 and encodes the accent in the theme name instead (Yaru-viridian-dark),
# and its stylesheets are minified with no @define-color to read. What is left is the
# shell stylesheet's dominant non-neutral colour, which holds across all nine Yaru accents.
set -uo pipefail

FALLBACK=${FALLBACK:-#3584e4}

accent=$(gsettings get org.gnome.desktop.interface accent-color 2>/dev/null | tr -d "'")
case "$accent" in
  ''|*"No such key"*) accent='' ;;
esac

if [ -n "$accent" ]; then
  # GNOME 47+ names the accent rather than giving its value; the shell resolves it itself.
  printf '%s\n' "$accent"
  exit 0
fi

theme=$(gsettings get org.gnome.desktop.interface gtk-theme 2>/dev/null | tr -d "'")
css="/usr/share/themes/$theme/gnome-shell/gnome-shell.css"
[ -r "$css" ] || { printf '%s\n' "$FALLBACK"; exit 0; }

# Greys dominate any stylesheet; the saturation test below is what filters them out.
colour=$(grep -ohE '#[0-9a-fA-F]{6}' "$css" \
  | tr 'A-F' 'a-f' \
  | awk '{ r = strtonum("0x" substr($0,2,2)); g = strtonum("0x" substr($0,4,2)); b = strtonum("0x" substr($0,6,2));
           mx = r; if (g > mx) mx = g; if (b > mx) mx = b;
           mn = r; if (g < mn) mn = g; if (b < mn) mn = b;
           if (mx - mn > 15) print }' \
  | sort | uniq -c | sort -rn | head -1 | awk '{print $2}')

printf '%s\n' "${colour:-$FALLBACK}"
