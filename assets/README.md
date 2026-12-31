# Board and piece assets

The twelve SVG files in `pieces/` are the **Merida** chess-piece set by **Armando Hernandez Marroquin**, obtained unchanged from the Lichess repository at commit `afb84c4aa5a4133f671e19d6849b166e9284bd32` (`public/piece/merida/`).

- Upstream license: **GNU General Public License v2 or later**. The full GPL-2 text is included at `../vendor/MERIDA-GPL-2.txt`.
- Upstream license table: https://github.com/lichess-org/lila/blob/afb84c4aa5a4133f671e19d6849b166e9284bd32/COPYING.md
- Source directory: https://github.com/lichess-org/lila/tree/afb84c4aa5a4133f671e19d6849b166e9284bd32/public/piece/merida

The wooden textures are original, deterministic images generated for Postmortem; they do not copy a Lichess or Chess.com texture. `board-assets.js` is generated from these local files and embeds them as data URLs so the modular and standalone builds do not make image requests at runtime.

The visual reference supplied by the user guided the wooden-board/classic-piece direction. No Chess.com or Lichess image is fetched by the app.
