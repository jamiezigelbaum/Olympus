# Olympus brand assets

| Asset | Size | Use |
| --- | --- | --- |
| [Banner](banner.png) | 2157 × 729 PNG | Approved panoramic mountain artwork, also used in the repository README. |
| [Square mountain](mountain-square.png) | 1254 × 1254 PNG | Approved detailed mountain portrait with the gold-lit face, snowy summit, and Olympus palace. |
| [Mountain emoji](mountain-emoji.png) | 512 × 512 RGBA PNG | Transparent mountain emoji, an earlier plugin icon. |

The banner and square mountain are the approved generated artwork. The plugin
icon is the crowned mountain: `assets/icon.png` (what OpenClaw and ClawHub show)
is a copy of `assets/app-icon.png` (the desktop app and ChatGPT listing icon),
and [`test/plugin-icon.test.ts`](https://github.com/jamiezigelbaum/Olympus/blob/v1-archive/test/plugin-icon.test.ts) keeps them identical. The runtime assets remain at
`assets/icon.png` and `assets/app-icon.png`. `assets/olympus-banner.png` stays in
the repository for the README header, which loads it by URL, but is left out of
the release package (3 MB that nothing at runtime reads). This folder collects
the brand artwork for reuse.

## Banner

![Olympus banner](banner.png)

## Square mountain

<img src="mountain-square.png" alt="Olympus mountain with a glowing summit palace" width="384">

## Mountain emoji

<img src="mountain-emoji.png" alt="Snow-capped mountain emoji" width="128">
