#!/bin/sh
# Rebuild the macOS bundle icon from the Dock artwork on macOS.
set -eu
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
icons="$work/Browzer.iconset"
mkdir "$icons"
for size in 16 32 128 256 512; do
  for scale in 1 2; do
    pixels=$((size * scale))
    suffix=""
    if [ "$scale" = 2 ]; then suffix="@2x"; fi
    file="$icons/icon_${size}x${size}${suffix}.png"
    if [ "$pixels" = 1024 ]; then
      cp Browzer.png "$file"
    else
      sips --resampleHeightWidth "$pixels" "$pixels" Browzer.png --out "$file" >/dev/null
    fi
  done
done
iconutil -c icns "$icons" -o Browzer.icns
