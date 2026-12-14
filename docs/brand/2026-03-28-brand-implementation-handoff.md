# Brand Implementation Handoff
**Designed by:** UI/UX Designer
**Date:** 2026-03-28
**Implements:** ONE-23 approved brand system ("The Archive" — Deep Navy + Warm Amber)
**For:** CTO — implement these changes across `one-brain-web`

---

## Overview of Changes

The approved brand replaces:
- **Background**: `#000000` → `#090E1A` (deep navy)
- **Accent**: `#00FF94` (neon green) → `#F5A623` (warm amber)
- **Text**: `#FFFFFF` (pure white) → `#F0EFED` (warm white)
- **Display font**: System heavy condensed sans → `Instrument Serif`
- **Body font**: Inter/system → `Plus Jakarta Sans`
- **Display class treatment**: Uppercase, weight 900 → Mixed case, weight 400 (serif)

This is a complete brand identity replacement. Every green reference, every pure black, every system-font display usage must be updated.

---

## Step 1 — Self-Host Fonts

The board approved self-hosting (no Google CDN). Download these font families and place at `public/fonts/`:

### Files to download and host

**Instrument Serif** (display/hero only):
- `InstrumentSerif-Regular.woff2`
- `InstrumentSerif-Italic.woff2`
- Source: https://fonts.google.com/specimen/Instrument+Serif → Download family → extract woff2 files

**Plus Jakarta Sans** (all UI text):
- `PlusJakartaSans-Regular.woff2` (400)
- `PlusJakartaSans-Medium.woff2` (500)
- `PlusJakartaSans-SemiBold.woff2` (600)
- `PlusJakartaSans-Bold.woff2` (700)
- Source: https://fonts.google.com/specimen/Plus+Jakarta+Sans

**JetBrains Mono** (code/mono — already used, keep):
- `JetBrainsMono-Regular.woff2` (400)
- `JetBrainsMono-Medium.woff2` (500)

### @font-face declarations to add at the top of `src/index.css`

```css
@font-face {
  font-family: 'Instrument Serif';
  font-style: normal;
  font-weight: 400;
  font-display: swap;
  src: url('/fonts/InstrumentSerif-Regular.woff2') format('woff2');
}

@font-face {
  font-family: 'Instrument Serif';
  font-style: italic;
  font-weight: 400;
  font-display: swap;
  src: url('/fonts/InstrumentSerif-Italic.woff2') format('woff2');
}

@font-face {
  font-family: 'Plus Jakarta Sans';
  font-style: normal;
  font-weight: 400;
  font-display: swap;
  src: url('/fonts/PlusJakartaSans-Regular.woff2') format('woff2');
}

@font-face {
  font-family: 'Plus Jakarta Sans';
  font-style: normal;
  font-weight: 500;
  font-display: swap;
  src: url('/fonts/PlusJakartaSans-Medium.woff2') format('woff2');
}

@font-face {
  font-family: 'Plus Jakarta Sans';
  font-style: normal;
  font-weight: 600;
  font-display: swap;
  src: url('/fonts/PlusJakartaSans-SemiBold.woff2') format('woff2');
}

@font-face {
  font-family: 'Plus Jakarta Sans';
  font-style: normal;
  font-weight: 700;
  font-display: swap;
  src: url('/fonts/PlusJakartaSans-Bold.woff2') format('woff2');
}

@font-face {
  font-family: 'JetBrains Mono';
  font-style: normal;
  font-weight: 400;
  font-display: swap;
  src: url('/fonts/JetBrainsMono-Regular.woff2') format('woff2');
}

@font-face {
  font-family: 'JetBrains Mono';
  font-style: normal;
  font-weight: 500;
  font-display: swap;
  src: url('/fonts/JetBrainsMono-Medium.woff2') format('woff2');
}
```

---

## Step 2 — Replace `:root` CSS Variables

**File:** `src/index.css`

Replace the entire `:root` block with:

```css
:root {
    /* === BACKGROUNDS === */
    --bg: #090E1A;
    --bg-panel: rgba(15, 24, 41, 0.65);
    --bg-surface: #0F1829;
    --bg-elevated: #172035;
    --bg-subtle: #1A2540;
    --bg-overlay: rgba(9, 14, 26, 0.85);

    /* === BORDERS === */
    --border: #1E2D45;
    --border-strong: #2A3F5F;
    --border-hover: rgba(245, 166, 35, 0.5);

    /* === TEXT === */
    --fg: #F0EFED;
    --fg-muted: #8B9FC4;
    --fg-tertiary: #566880;
    --fg-dark: #1A2540;

    /* === ACCENT — Warm Amber === */
    --accent: #F5A623;
    --accent-hover: #E8941A;
    --accent-subtle: rgba(245, 166, 35, 0.12);
    --accent-text: #FFC966;
    --accent-glow: rgba(245, 166, 35, 0.35);

    /* === FONTS === */
    --font-display: 'Instrument Serif', Georgia, 'Times New Roman', serif;
    --font-body: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    --font-mono: 'JetBrains Mono', 'Fira Code', Consolas, monospace;

    /* === LAYOUT === */
    --grid-gap: 1px;
}
```

---

## Step 3 — Replace `.t-display` Class

**File:** `src/index.css`

The current `.t-display` class uses `font-weight: 900`, `text-transform: uppercase`, and a condensed system font. Replace with Instrument Serif, mixed case.

```css
/* BEFORE */
.t-display {
    font-family: var(--font-display);
    font-weight: 900;
    text-transform: uppercase;
    letter-spacing: -0.05em;
    line-height: 0.85;
}

/* AFTER */
.t-display {
    font-family: var(--font-display);
    font-weight: 400;
    text-transform: none;
    letter-spacing: -0.02em;
    line-height: 1.05;
}
```

**Important downstream effects:** Every element using `.t-display` will now render in Instrument Serif, mixed case, at regular weight. Review each usage listed in Step 7 below.

---

## Step 4 — Update Inline Green References in `index.css`

Search and replace all `rgba(0, 255, 148, ...)` occurrences:

| Find | Replace |
|---|---|
| `rgba(0, 255, 148, 0.02)` | `rgba(245, 166, 35, 0.02)` |
| `rgba(0, 255, 148, 0.04)` | `rgba(245, 166, 35, 0.04)` |
| `rgba(0, 255, 148, 0.16)` | `rgba(245, 166, 35, 0.16)` |
| `rgba(0, 255, 148, 0.4)` | `rgba(245, 166, 35, 0.4)` |
| `rgba(0, 255, 148, 0.9)` | `rgba(245, 166, 35, 0.9)` |
| `rgba(0, 255, 148, 0)` | `rgba(245, 166, 35, 0)` |
| `rgba(0, 0, 0, 0.65)` (sidebar bg) | `rgba(15, 24, 41, 0.65)` |
| `rgba(0, 0, 0, 0.85)` (field input bg) | `rgba(9, 14, 26, 0.85)` |
| `rgba(0, 0, 0, 0.92)` (mobile drawer bg) | `rgba(9, 14, 26, 0.92)` |
| `rgba(10, 10, 10, 0.6)` | `rgba(15, 24, 41, 0.6)` |
| `rgba(4, 7, 15, 0.98)` | `rgba(9, 14, 26, 0.98)` |

Also update these specific rules:

```css
/* app-main gradient — replace dark black gradient with navy */
.app-main {
    background: linear-gradient(
        180deg,
        rgba(9, 14, 26, 0.9) 0%,
        rgba(9, 14, 26, 0.98) 35%,
        rgba(9, 14, 26, 0.98) 100%
    );
}

/* active nav item — amber glow instead of green */
.app-nav-item.is-active {
    border-color: var(--accent);
    background: radial-gradient(circle at left, rgba(245, 166, 35, 0.14), rgba(9, 14, 26, 0.9));
    color: var(--accent-text);
}

.app-nav-item.is-active .app-nav-item-indicator {
    background: var(--accent);
    box-shadow: 0 0 8px rgba(245, 166, 35, 0.7);
}

/* topbar gradient */
.app-topbar {
    border-bottom: 1px solid var(--border);
    background: radial-gradient(circle at top left, rgba(245, 166, 35, 0.04), transparent 60%);
}
```

---

## Step 5 — Update WebGL Background

**File:** `src/shared/ui/webgl-background.tsx`

Two changes required:

**5a. GLSL shader — change glow color:**
```tsx
// BEFORE (line ~107)
vec3 colorGlow = vec3(0.0, 1.0, 0.58); // --accent (#00FF94)

// AFTER — amber #F5A623 → RGB normalized: 0.961, 0.651, 0.137
vec3 colorGlow = vec3(0.961, 0.651, 0.137); // --accent (#F5A623)
```

**5b. Three.js mesh color:**
```tsx
// BEFORE (line ~154)
color: 0x00FF94,

// AFTER
color: 0xF5A623,
```

---

## Step 6 — Update Hardcoded Tailwind Classes in Components

### `src/features/landing/ui/landing-feature.tsx`

| Find | Replace | Context |
|---|---|---|
| `bg-emerald-400` | `bg-amber-400` | Status dot in connectivity section |
| `hover:bg-[rgba(0,255,148,0.05)]` | `hover:bg-[rgba(245,166,35,0.05)]` | Table row hover |
| `border-[rgba(255,255,255,0.05)]` | `border-[rgba(30,45,69,1)]` | Table row border |

### `src/features/knowledge-base/model/folder-types.ts`

```tsx
// BEFORE
conventions: 'text-emerald-400',

// AFTER
conventions: 'text-amber-400',
```

### `src/pages/connect-agents.tsx`

```tsx
// BEFORE (inline style)
border: '1px solid rgba(var(--accent-rgb, 99,102,241), 0.4)',
background: 'rgba(var(--accent-rgb, 99,102,241), 0.06)',

// AFTER — use amber directly
border: '1px solid rgba(245, 166, 35, 0.4)',
background: 'rgba(245, 166, 35, 0.06)',
```

---

## Step 7 — Text Case Changes for `.t-display` Usages

With `.t-display` now rendering in Instrument Serif (mixed case, not uppercase), the text content inside these elements must change from ALLCAPS to Title/Sentence case. The CSS no longer handles the uppercase transform.

**File: `src/features/landing/ui/landing-feature.tsx`**

| Current text content | New text content |
|---|---|
| `YOUR WORK NEVER HAS TO START OVER.` | `Your work never has to start over.` |
| `THE PROBLEM` | `The problem` |
| `EVERY NEW AI SESSION STARTS FROM SCRATCH.` | `Every new AI session starts from scratch.` |
| `CONNECT ONCE. EVERY SESSION CONTINUES.` | `Connect once. Every session continues.` |
| `THE SAME PROBLEM AT EVERY SCALE` | `The same problem at every scale` |
| `WORKS WITH THE TOOLS YOU USE` | `Works with the tools you use` |
| `START FREE. SCALE WITH YOUR TEAM.` | `Start free. Scale with your team.` |
| `YOUR NEXT SESSION SHOULD CONTINUE.` | `Your next session should continue.` |
| `COPY / DOWNLOAD` | `Copy / Download` |

**File: `src/pages/signin-page.tsx`**
```tsx
// BEFORE
<h1 className="t-display mt-6 text-[2.75rem]">WELCOME BACK</h1>

// AFTER
<h1 className="t-display mt-6 text-[2.75rem]">Welcome back.</h1>
```

**File: `src/pages/signup-page.tsx`**
```tsx
// BEFORE
<h1 className="t-display mt-6 text-[2.75rem]">START WITH CONTINUITY</h1>

// AFTER
<h1 className="t-display mt-6 text-[2.75rem]">Start with continuity.</h1>
```

**Nav items and sidebar labels:** Elements using `.t-display` that are navigation items (section labels, pricing tier names, etc.) should switch from `t-display` to `font-mono` or `font-body` with appropriate weight. Navigation is a UI element, not a display/marketing moment — it should not use Instrument Serif.

Specifically, audit `.t-display` usage in:
- Pricing tier names → switch to `font-body font-semibold`
- Section metadata labels like `[ SIGN_IN ]`, `[ REVIEW ]` → keep as mono, remove t-display

---

## Step 8 — Logo Implementation

### New Logo: Three Arcs Symbol + "OneBrain" Wordmark

Replace all current logo instances with the new logo system.

**Logo SVG symbol (copy-pasteable):**
```svg
<svg viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg">
  <!-- Outer arc: largest, lightest opacity -->
  <path d="M4 14 C4 8 8 5 14 5 C20 5 24 8 24 14"
        stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>
  <!-- Middle arc -->
  <path d="M7 17 C7 12.5 10 10 14 10 C18 10 21 12.5 21 17"
        stroke="currentColor" stroke-width="2" stroke-linecap="round" opacity="0.7"/>
  <!-- Inner arc: smallest, most interior -->
  <path d="M10 19.5 C10 17 11.8 15.5 14 15.5 C16.2 15.5 18 17 18 19.5"
        stroke="currentColor" stroke-width="1.5" stroke-linecap="round" opacity="0.45"/>
</svg>
```

**Logo usage — dark surfaces:** `color: var(--accent)` → renders amber
**Logo usage — light surfaces:** `color: #C47B0E` → amber darkened for light bg

**Wordmark:** `"OneBrain"` in `font-body` (Plus Jakarta Sans), `font-weight: 600`, `letter-spacing: -0.01em`

**Logo component spec:**
```tsx
// NavBar logo (horizontal: symbol + wordmark)
<div className="flex items-center gap-2.5">
  <svg className="w-7 h-7 text-[--accent]" viewBox="0 0 28 28" fill="none">
    <path d="M4 14 C4 8 8 5 14 5 C20 5 24 8 24 14"
          stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"/>
    <path d="M7 17 C7 12.5 10 10 14 10 C18 10 21 12.5 21 17"
          stroke="currentColor" strokeWidth="2" strokeLinecap="round" opacity="0.7"/>
    <path d="M10 19.5 C10 17 11.8 15.5 14 15.5 C16.2 15.5 18 17 18 19.5"
          stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" opacity="0.45"/>
  </svg>
  <span style={{
    fontFamily: 'var(--font-body)',
    fontWeight: 600,
    fontSize: '15px',
    letterSpacing: '-0.01em',
    color: 'var(--fg)'
  }}>OneBrain</span>
</div>
```

**Where to replace:**
1. `src/features/landing/ui/landing-feature.tsx` — hero logo block (currently `<h1 className="t-display logo-text">ONE<br/>BRAIN</h1>`)
2. `src/features/app-shell/ui/app-sidebar-nav.tsx` — sidebar header logo
3. `src/features/app-shell/ui/app-top-bar.tsx` — top bar logo
4. Footer wordmark in landing-feature.tsx

---

## Step 9 — Pulse Animation Update

**File:** `src/index.css`

```css
/* BEFORE */
@keyframes pulse {
    0% { box-shadow: 0 0 0 0 rgba(0, 255, 148, 0.4); }
    70% { box-shadow: 0 0 0 6px rgba(0, 255, 148, 0); }
    100% { box-shadow: 0 0 0 0 rgba(0, 255, 148, 0); }
}

/* AFTER */
@keyframes pulse {
    0% { box-shadow: 0 0 0 0 rgba(245, 166, 35, 0.4); }
    70% { box-shadow: 0 0 0 6px rgba(245, 166, 35, 0); }
    100% { box-shadow: 0 0 0 0 rgba(245, 166, 35, 0); }
}
```

---

## Step 10 — Selection Color

**File:** `src/index.css`

```css
/* BEFORE */
::selection {
    background: var(--accent);
    color: var(--bg);
}

/* AFTER — no change needed; --accent is now amber, --bg is now navy. ✓ */
/* This line stays as-is; it will automatically use the new token values. */
```

---

## Visual Reference

Before and after screenshots are attached to this issue. The before state shows:
- Pure black background (`#000000`)
- Neon green accent (`#00FF94`)
- Heavy uppercase display font
- Aggressive, techy aesthetic

The after state should show:
- Deep navy (`#090E1A`) — has warmth and depth, distinct from black
- Warm amber accent (`#F5A623`) — earned, warm, permanent
- Instrument Serif for display moments — editorial quality
- Settled, confident, archival feel

---

## Verification Checklist (for final sign-off)

After implementation, the designer will visually verify:

- [ ] Background reads as deep navy (not black, not grey) on all pages
- [ ] Amber accent visible: buttons, active nav, highlights, dots
- [ ] Instrument Serif renders on: hero headline, all section headings, final CTA
- [ ] Plus Jakarta Sans renders on: nav links, body text, buttons, labels
- [ ] No green (#00FF94 or #22c55e) visible anywhere
- [ ] No pure black (#000000) visible (only deep navy)
- [ ] Logo: Three Arcs symbol + "OneBrain" in nav, sidebar, footer
- [ ] WebGL background glow is amber, not green
- [ ] Active sidebar item shows amber highlight
- [ ] Input fields show amber focus ring
- [ ] All text that was UPPERCASE via CSS is now mixed-case in Instrument Serif
- [ ] Mobile view: hamburger nav triggers, logo renders at small size
- [ ] Light mode (if applicable at this stage): warm cream background, amber accent in correct darker value

---

## Files Changed (summary)

| File | Change Type |
|---|---|
| `src/index.css` | Full token replacement, font declarations, animation update |
| `public/fonts/` | New directory — add all 8 font woff2 files |
| `src/shared/ui/webgl-background.tsx` | Amber GLSL color + Three.js color |
| `src/features/landing/ui/landing-feature.tsx` | Tailwind class updates, text case changes |
| `src/features/knowledge-base/model/folder-types.ts` | Emerald → amber class |
| `src/pages/connect-agents.tsx` | Inline style accent color update |
| `src/pages/signin-page.tsx` | Text case update |
| `src/pages/signup-page.tsx` | Text case update |
| Logo component (all logo instances) | Replace with new Three Arcs SVG + wordmark |

---

## Notes

- **Do not create a light mode toggle** at this stage. The approved brand has both light and dark modes defined, but the app currently has no mode-switching mechanism. The dark mode is the priority. Light mode tokens are defined in the brand system for when it's implemented.
- **The WebGL background**: if the amber glow looks too warm/distracting, reduce the glow intensity (lower the opacity coefficient in the GLSL) rather than changing the color.
- **JetBrains Mono**: if already self-hosted from the previous implementation, keep it. If it was loaded from Google CDN, switch to the self-hosted version.
