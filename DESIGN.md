# Weft design system

Direction: calm, technical, premium. Linear/Vercel density with a warm near-black palette, hairline borders and one signal accent. Reference studied: the Weave Router site (Geist + Geist Mono, #111 background, #F4F3F0 text, hairline 1px borders, orange signal). Not a copy: own logo, own accent value, own components. UXKIN was not connected, so no other sites were compared.

## Color (CSS variables in web/app.css)
| Token | Dark | Light | Role |
|---|---|---|---|
| --bg / --bg2 | #111110 / #161614 | #fcfcfb / #f6f6f3 | page / sidebar |
| --panel / --panel2 | #1a1a18 / #212120 | #fff / #f3f3ef | cards / nested rows |
| --line / --line2 | #2a2a27 / #3a3a36 | #e4e3de / #d2d1ca | hairlines / hover borders |
| --tx / --mut / --dim | #f4f3f0 / #9a9990 / #6f6e67 | #1a1a18 / #6a6962 / #908f87 | text, secondary, tertiary |
| --acc | #ff5b2e | #e8431a | current nav item, focus ring, attention counts only |
| --ok --warn --bad --info | #4cc38a #f0b429 #ef5350 #6ea8ff | darker equivalents | state only (never decoration) |

Primary buttons are text-colored (white on dark), not accent. The accent stays rare so it means "look here".

## Type
Geist (400/500/600) for UI, Geist Mono for paths, branches, ids and the ledger. Base 14px/1.5. Stat numbers 26px. Section labels 12px uppercase with .06em tracking. Fonts are vendored in web/vendor/fonts (SIL OFL).

## Shape and space
4px grid. Radius 8 (controls), 12 (cards), 14 (dialogs). No shadows on cards; one shadow for overlays. Motion 120-200ms ease-out; disabled under prefers-reduced-motion.

## Components
Buttons: primary (inverse), default (outlined), ghost, danger, small. Chips for state (k=info, un=ok, warn, wait=bad). State dots pulse only for working and needs-you. Cards, stat tiles, attention rows with a 3px state rail, task rows with a state rail, terminal panes with accent ring when focused. Icons: one 16px 1.6px-stroke line set, inline SVG.

## Anti-slop rules (from the "20 signs" list the user shared)
No arrows on buttons, no dot separators between words (use "/"), no eyebrow labels (section titles are sentence case), no cream backgrounds (light theme is neutral gray), no sparkle icons or emoji, cards only for people and dialogs (everything else is flat with hairlines), no numbered sections, no pulsing dots, no glows or blurs, no colored left borders, no three-card icon rows, no pills (tags are 5px-radius neutral chips; color appears only as a 6px dot), no serif display type, no fade-on-scroll, no made-up stats. State colors are muted niche tones: terracotta (active, attention), sage (done, healthy), madder (blocked), slate-lilac (ready, review). No yellow.

## v2 direction (research-backed)
Sources: NN/G animation duration (100-300ms typical, ease-out on enter, shorter exit, respect reduced motion, frequent motion stays subtle), NN/G F-pattern eye-tracking (232 users: lead each row with the information-carrying word, strong left edge), Laws of UX (Von Restorff: only one element per screen differs; Hick/Miller: short groups; Goal-gradient: show progress; Zeigarnik: surface unfinished work; Proximity/Common region: group by spacing, not boxes; Doherty: respond under 400ms).
- Palette 60/30/10: graphite neutrals (60), indigo dye #8f9bea (30, done/ready/selection), madder #e5586f (10, only what needs a human). Light theme: #3b4bb0 / #c23a56.
- State is shape-coded, not color-coded: ring idle/ready, half-disc working (the only spinning glyph), diamond needs you, ring+dot review, square done, cross blocked. Readable by color-blind users and with fewer hues.
- Type: Schibsted Grotesk (UI) + Martian Mono (ids, states, numbers). Rare pair, mono kept for scannable tokens only.
- Hero: one plain sentence summarising the project plus a segmented "thread" bar of every task (goal gradient). No stat boxes.
- Grid ground: faint 28px lattice fading down; empty states are hatched cells instead of blank space.
- Motion: view change staggers rows in (220ms, 24ms step, ease-out); thread segments grow on load; hovering a task dims everything except what it waits on or unblocks; phase headers are sticky; top bar rule fades in only after scrolling (CSS scroll timeline). All off under prefers-reduced-motion.
