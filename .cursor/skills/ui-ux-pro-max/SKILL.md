---
name: ui-ux-pro-max
description: >-
  Designs and rebuilds product UIs at max visual energy — animated, graphic,
  playful, sequenced tabs, and plain-language copy. Use when the user says
  UI UX pro max, crazy/fun redesign, friendlier language, tab sequence, or
  not more professional.
---

# UI UX Pro Max

Max-energy product UI. Not corporate. Not Salesforce Lightning.

## When to use / not to use

**Use** for web app shells, dashboards, wizards, empty states, nav IA, motion, and user-facing copy.

**Do not**
- Apply Salesforce SLDS / LWC patterns to a React + Tailwind app.
- Add an animation library unless the user asks.
- Hide the task behind decoration. Contrast, labels, keyboard, and reduced motion stay required.

## Workflow (must follow in order)

1. Map the real user journey. Reorder nav to match that sequence. Group related items.
2. Rewrite every user-facing string in 8th-grade English. Keep domain nouns users already know (Profile, Permission Set, Object).
3. Lock a loud visual system (palette, type, radius, graphics, motion) before painting pages.
4. Rebuild shell + shared primitives first, then pages.
5. Add CSS motion. Honor `prefers-reduced-motion`.
6. Browser-verify flows end to end, not a single screenshot.

## Visual max rules

- No default slate-on-white dashboard.
- Gradient mesh + floating SVG blobs.
- Chunky pill buttons, rounded-3xl cards.
- Lucide (or equivalent) icons in bright circular badges.
- Palette: indigo + magenta + sky + lime + coral.
- Friendly round font (Nunito or equivalent).
- Home is graphic tiles for the next action, not an “operational overview.”
- Numbered steps on every multi-step flow.
- Illustrated empty states: big icon + one-sentence next action.
- Personality must not hide the task.

## Copy rules

- Labels name the job (“Pull permissions”), not the mechanism (“New Extraction”).
- Subtitles say what happens and what does **not** happen.
- Buttons start with a verb.

## Visual system lock (this product)

| Token | Value |
| --- | --- |
| Font | Nunito |
| Radius | `1.5rem` cards, `9999px` pills |
| Accents | indigo `#4f46e5`, magenta `#d946ef`, sky `#38bdf8`, lime `#84cc16`, coral `#fb7185` |
| Motion | 180–400ms ease-out; blobs 18–28s; honor reduced motion |
| Graphics | CSS blobs + lucide badges; no extra npm motion libs |

## Verification loop

After UI work:

- Exercise the changed flow in the browser the way a user would.
- Check related routes that share state.
- Probe empty and error states.
- Check desktop sidebar and mobile nav.
- A single screenshot is not verification.
