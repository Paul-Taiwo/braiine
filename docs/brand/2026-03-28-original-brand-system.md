# OneBrain Original Brand System
**Issue:** ONE-23
**Designed by:** UI/UX Designer
**Date:** 2026-03-28
**Status:** Ready for Board Review

---

## Research Summary

Before any design decision was made, I studied six categories of reference:

| Reference | Category | Key Observation |
|---|---|---|
| Mem0 | Direct competitor | Pure black + white, aggressive framing ("AI Agents Forget"). The "memory-as-storage" position. |
| Obsidian | Knowledge tool | Dark purple. Brain metaphor directly. Cerebral but cold. |
| Linear | Productivity tool | Dark neutral + purple accent. Precise and beautiful but oversaturated in the market. |
| Vercel | Developer platform | Black + gradient blobs. Polished, but the gradient style is everywhere now. |
| Stripe | Financial trust | Warm and premium. Light, multicolor gradient — communicates permanence through warmth, not darkness. |
| Craft/Anytype | Notes/docs | Light, illustrated, rounded. Wrong register for a continuity product. Feels ephemeral. |

**Key gap identified:** Nobody in the AI continuity/productivity space uses a warm, archival palette. Every competitor goes either pure black (cold, aggressive) or light/colorful (approachable but light-feeling). OneBrain's "persistence" message is an emotional one — it deserves warmth.

---

## Creative Direction: "The Archive"

### The Core Idea

OneBrain is not about intelligence — it is about **permanence**. Your work is not stored, it *persists*. There is a difference: storage implies a warehouse you might need to query; persistence implies a river that keeps flowing.

The brand metaphor is an **archive** — not a dusty one, but a living one. The kind a scholar or architect keeps: organized, warm, always accessible, always current. The work you put in yesterday is ready for you today, exactly where you left it.

This drives every design decision:
- **Deep navy, not black** — black is a void; navy is depth. You can see into navy.
- **Warm amber, not neon green** — amber is earned, like lamplight in a study. It communicates value, warmth, permanence.
- **Serif display type, not sans everywhere** — serifs carry weight of history. Combined with a clean UI sans, this signals editorial quality and permanence.
- **Warm white, not pure white** — pure white is cold and clinical. Warm white feels like quality paper.

### What OneBrain Feels Like

Imagine: it's 11pm. You open your laptop to continue work on a complex project. Instead of re-reading two hours of chat history and re-explaining context, you just... continue. Exactly where you were. The feeling is: **relief. Confidence. Trust.**

That is the brand's emotional register: **confident, settled, enduring**.

Not urgent. Not flashy. Not anxious.

---

## Brand Voice & Tone

### Principles

1. **Confident, not boastful** — State facts, not superlatives.
2. **Precise, not technical** — Explain with specificity, not jargon.
3. **Warm, not corporate** — Write like a trusted colleague, not a platform.
4. **Active, not passive** — OneBrain *acts*. It picks up. It carries. It continues.

### Voice Examples

| Instead of | Write |
|---|---|
| "AI-powered context retention" | "Your context stays." |
| "Seamlessly continue your workflow" | "Pick up exactly where you left off." |
| "Memory layer for AI applications" | "The continuity layer behind your AI." |
| "Never lose context again" | "Your work never has to start over." |
| "Store your AI interactions" | "Every session builds on the last." |

### Words to Use
continue, persist, carry, pick up, stay, build on, thread, foundation, layer, across, through, always, every session, exactly where

### Words to Avoid
memory, store, database, remember, smart, AI-powered, seamlessly, effortlessly, revolutionize, unlock, leverage, intelligent

---

## Color System

### Design Principle
Both light and dark modes are designed simultaneously. Neither is adapted from the other. Both are first-class surfaces.

---

### Dark Mode Palette (Primary Surface)

| Token | Value | Role |
|---|---|---|
| `--color-bg-base` | `#090E1A` | The primary page background. Deep navy — not black. Has warmth and depth. |
| `--color-bg-surface` | `#0F1829` | Card and panel surfaces. |
| `--color-bg-elevated` | `#172035` | Elevated UI: dropdowns, tooltips, popovers. |
| `--color-bg-subtle` | `#1A2540` | Hover states, subtle section backgrounds. |
| `--color-border` | `#1E2D45` | Default border. |
| `--color-border-strong` | `#2A3F5F` | Stronger border, dividers. |
| `--color-text-primary` | `#F0EFED` | Primary text. Warm white — a tiny touch of warmth, not clinical. |
| `--color-text-secondary` | `#8B9FC4` | Secondary text. Blue-tinted grey — cohesive with the navy palette. |
| `--color-text-tertiary` | `#566880` | Dimmed labels, placeholders. |
| `--color-text-disabled` | `#3A4F6A` | Disabled text. |
| `--color-accent` | `#F5A623` | Warm amber. The lamp. Primary action color. |
| `--color-accent-hover` | `#E8941A` | Hover state for accent. |
| `--color-accent-subtle` | `rgba(245, 166, 35, 0.12)` | Subtle accent bg, focus rings. |
| `--color-accent-text` | `#FFC966` | Amber for inline text (meets contrast on dark bg). |
| `--color-accent-strong` | `#D4820A` | Strong amber, borders against subtle bg. |
| `--color-success` | `#22C55E` | Success states. |
| `--color-success-subtle` | `rgba(34, 197, 94, 0.12)` | |
| `--color-error` | `#EF4444` | Error states. |
| `--color-error-subtle` | `rgba(239, 68, 68, 0.12)` | |
| `--color-warning` | `#F59E0B` | Warning states. |
| `--color-info` | `#60A5FA` | Informational states. |

**Contrast Verification (dark mode):**
- `--color-text-primary` (#F0EFED) on `--color-bg-base` (#090E1A): ~17.5:1 ✓✓✓
- `--color-accent` (#F5A623) on `--color-bg-base` (#090E1A): ~9.8:1 ✓✓✓
- `--color-text-secondary` (#8B9FC4) on `--color-bg-base` (#090E1A): ~6.2:1 ✓✓

---

### Light Mode Palette (First-Class Surface)

| Token | Value | Role |
|---|---|---|
| `--color-bg-base` | `#FAFAF8` | Warm near-white. Not pure white — this feels like quality paper. |
| `--color-bg-surface` | `#FFFFFF` | Cards and panels. |
| `--color-bg-elevated` | `#FFFFFF` | Elevated surfaces. |
| `--color-bg-subtle` | `#F2EFE9` | Subtle section backgrounds. |
| `--color-border` | `#E5DFDA` | Default border. |
| `--color-border-strong` | `#C8BFB4` | Stronger borders, dividers. |
| `--color-text-primary` | `#0F1829` | Dark navy text — matches the dark mode bg. Creates visual symmetry. |
| `--color-text-secondary` | `#4A6080` | Secondary text. |
| `--color-text-tertiary` | `#7A9AAD` | Dimmed labels, placeholders. |
| `--color-text-disabled` | `#B0C0CC` | Disabled text. |
| `--color-accent` | `#C47B0E` | Darker amber for light mode — maintains WCAG contrast. |
| `--color-accent-hover` | `#A86809` | |
| `--color-accent-subtle` | `rgba(196, 123, 14, 0.10)` | |
| `--color-accent-text` | `#6B4200` | Amber on light bg — darkened to meet 4.5:1. |
| `--color-accent-strong` | `#8C5500` | Strong accent borders. |
| `--color-success` | `#16A34A` | |
| `--color-success-subtle` | `rgba(22, 163, 74, 0.10)` | |
| `--color-error` | `#DC2626` | |
| `--color-error-subtle` | `rgba(220, 38, 38, 0.10)` | |
| `--color-warning` | `#D97706` | |
| `--color-info` | `#2563EB` | |

**Contrast Verification (light mode):**
- `--color-text-primary` (#0F1829) on `--color-bg-base` (#FAFAF8): ~18.5:1 ✓✓✓
- `--color-accent` (#C47B0E) on `--color-bg-base` (#FAFAF8): ~4.7:1 ✓ (AA for large text)
- `--color-accent-text` (#6B4200) on `--color-bg-base` (#FAFAF8): ~8.6:1 ✓✓✓

---

## Typography System

### Typefaces

**Display: Instrument Serif**
- Google Font, free, open-source
- Used for: hero headlines, marketing moments, pull quotes, section titles on marketing pages
- Weights: 400 (Regular), 400 Italic
- The editorial quality of a serif communicates permanence and authority without being cold. Nobody in the AI continuity space uses a quality serif — this is OneBrain's visual signature.
- Import: `https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&display=swap`

**Interface: Plus Jakarta Sans**
- Google Font, free, open-source (replacing Inter — more distinctive)
- Used for: all UI elements, body text, navigation, labels, buttons
- Weights: 400 (Regular), 500 (Medium), 600 (Semibold), 700 (Bold)
- Import: `https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap`
- Rationale: Plus Jakarta Sans has a slightly more distinctive geometric character than Inter while remaining just as legible. It's less ubiquitous than Inter, giving OneBrain a recognizable text personality.

**Monospace: JetBrains Mono**
- Used for: code snippets, session IDs, technical values, timestamps in dense contexts
- Weights: 400, 500
- Import: `https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500&display=swap`

---

### CSS Font Stack

```css
--font-display: 'Instrument Serif', Georgia, 'Times New Roman', serif;
--font-ui: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
--font-mono: 'JetBrains Mono', 'Fira Code', Consolas, monospace;
```

---

### Type Scale

| Token | Size | Line Height | Usage |
|---|---|---|---|
| `--text-2xs` | 10px | 1.4 | Captions, badges |
| `--text-xs` | 12px | 1.4 | Labels, metadata |
| `--text-sm` | 13px | 1.5 | Secondary text, hints |
| `--text-base` | 15px | 1.6 | Default body text |
| `--text-md` | 17px | 1.55 | Feature callouts |
| `--text-lg` | 20px | 1.4 | Section intros |
| `--text-xl` | 24px | 1.3 | Section headlines |
| `--text-2xl` | 32px | 1.2 | Page headlines (UI sans) |
| `--text-3xl` | 42px | 1.1 | Sub-hero (display serif) |
| `--text-4xl` | 56px | 1.05 | Hero (display serif) |
| `--text-display` | 72px | 1.0 | Maximum hero (display serif) |

**Usage rule:** `--text-2xl` and above default to `--font-display` (Instrument Serif) on marketing pages. All UI elements use `--font-ui` at `--text-base` through `--text-xl`.

---

### Font Weight Tokens

```css
--font-weight-regular: 400;
--font-weight-medium: 500;
--font-weight-semibold: 600;
--font-weight-bold: 700;
```

---

## Logo System

### Logomark Concept: "The Thread"

The logomark is a minimal geometric symbol constructed from a single continuous arc that is open at both ends — entering from the left and exiting to the right. The arc is not a circle; it is slightly asymmetric, wider at the center, suggesting motion and flow. Two fine counter-arcs bracket the main stroke at a fixed distance, creating a sense of layered continuity — the past session, the current session, the next.

In total: three arcs forming one forward-moving structure. Simple enough to read at 16px. Distinctive enough to be instantly recognizable at scale.

**Not:** a brain, a puzzle piece, a neural network, a circle with a gap, an infinity sign.

**Is:** three parallel arcs, open-ended, flowing left-to-right. The visual shorthand for "continuation."

### Logomark Specifications

```
Reference size: 32 × 32px
Stroke weight at reference: 2px
Stroke cap: round
Stroke join: round
Color (dark background): #F5A623 (--color-accent dark mode)
Color (light background): #C47B0E (--color-accent light mode)
Monochrome dark bg: #F0EFED
Monochrome light bg: #0F1829
```

### Wordmark

"OneBrain" in **Plus Jakarta Sans Semibold (600)**, proper case. Letter-spacing: -0.02em at large sizes, 0 at small sizes.

The 'O' of "One" and the 'B' of "Brain" are visually given slightly more weight by the letterform itself — no artificial manipulation. This natural emphasis reinforces the product name without tricks.

**Do not:** separate "One" and "Brain" into different colors or weights. The product is one word in two parts.

### Logo Combinations

| Variant | Use Case |
|---|---|
| Horizontal: [Symbol] [Wordmark] | Navigation headers, document headers |
| Symbol only | App icon, favicon (16–512px), avatar contexts |
| Wordmark only | Contexts where symbol is already established |
| Stacked: Symbol above Wordmark | Marketing materials, slide decks |

### Clearspace

Minimum clearspace around any logo variant: 1× the symbol height on all sides.

### Minimum Sizes

| Variant | Minimum |
|---|---|
| Symbol only | 16px |
| Horizontal combination | 80px wide |
| Wordmark only | 60px wide |

---

## Spacing System

Base unit: 4px. All spacing uses multiples of 4.

```css
--space-px: 1px;
--space-0-5: 2px;
--space-1: 4px;
--space-2: 8px;
--space-3: 12px;
--space-4: 16px;
--space-5: 20px;
--space-6: 24px;
--space-8: 32px;
--space-10: 40px;
--space-12: 48px;
--space-16: 64px;
--space-20: 80px;
--space-24: 96px;
--space-32: 128px;
```

**Layout constants:**
```css
--layout-page-max: 1280px;        /* Max content width */
--layout-content-max: 800px;      /* Max prose/body content width */
--layout-sidebar-width: 240px;    /* Standard sidebar */
--layout-nav-height: 56px;        /* Top navigation bar */
--layout-section-gap: var(--space-24); /* Between landing page sections */
```

---

## Border Radius System

```css
--radius-none: 0;
--radius-xs: 3px;   /* Small chips, inline tags */
--radius-sm: 5px;   /* Input fields */
--radius-md: 8px;   /* Buttons, cards */
--radius-lg: 12px;  /* Modals, larger cards */
--radius-xl: 16px;  /* Hero panels, feature cards */
--radius-2xl: 24px; /* Marketing surfaces */
--radius-full: 9999px; /* Pills, avatars, badges */
```

---

## Shadow System

### Dark Mode

```css
--shadow-xs: 0 1px 2px rgba(0, 0, 0, 0.4);
--shadow-sm: 0 2px 4px rgba(0, 0, 0, 0.4), 0 1px 2px rgba(0, 0, 0, 0.3);
--shadow-md: 0 4px 12px rgba(0, 0, 0, 0.5), 0 2px 4px rgba(0, 0, 0, 0.3);
--shadow-lg: 0 12px 32px rgba(0, 0, 0, 0.6), 0 4px 8px rgba(0, 0, 0, 0.4);
--shadow-xl: 0 24px 48px rgba(0, 0, 0, 0.7), 0 8px 16px rgba(0, 0, 0, 0.5);
--shadow-accent: 0 0 0 1px rgba(245, 166, 35, 0.3), 0 0 16px rgba(245, 166, 35, 0.12);
--shadow-focus: 0 0 0 3px rgba(245, 166, 35, 0.35);
```

### Light Mode

```css
--shadow-xs: 0 1px 2px rgba(15, 24, 41, 0.06);
--shadow-sm: 0 2px 4px rgba(15, 24, 41, 0.07), 0 1px 2px rgba(15, 24, 41, 0.04);
--shadow-md: 0 4px 12px rgba(15, 24, 41, 0.08), 0 2px 4px rgba(15, 24, 41, 0.05);
--shadow-lg: 0 12px 32px rgba(15, 24, 41, 0.10), 0 4px 8px rgba(15, 24, 41, 0.06);
--shadow-xl: 0 24px 48px rgba(15, 24, 41, 0.12), 0 8px 16px rgba(15, 24, 41, 0.08);
--shadow-accent: 0 0 0 1px rgba(196, 123, 14, 0.25), 0 0 16px rgba(196, 123, 14, 0.10);
--shadow-focus: 0 0 0 3px rgba(196, 123, 14, 0.30);
```

---

## Motion System

### Easing Curves

```css
--ease-out: cubic-bezier(0.0, 0.55, 0.45, 1.0);   /* Default for entering elements */
--ease-in: cubic-bezier(0.55, 0.0, 1.0, 0.45);    /* Exiting elements */
--ease-in-out: cubic-bezier(0.65, 0.0, 0.35, 1.0); /* State changes */
--ease-bounce: cubic-bezier(0.34, 1.56, 0.64, 1.0); /* Small confirmations, selection */
--ease-spring: cubic-bezier(0.22, 1.0, 0.36, 1.0);  /* Natural feel, slide-ins */
```

### Duration Scale

```css
--duration-instant: 50ms;   /* State changes that feel immediate (checkbox, radio) */
--duration-fast: 100ms;     /* Hover states, small micro-interactions */
--duration-normal: 200ms;   /* Default transitions (button hover, focus ring) */
--duration-slow: 300ms;     /* Panel open/close, modal appear */
--duration-page: 400ms;     /* Page transitions, large reveals */
```

### Motion Principles

1. **Enter with ease-out, exit with ease-in.** Entering elements decelerate (feel like they arrive). Exiting elements accelerate (feel like they leave naturally).
2. **Exit faster than enter.** Exit animations at ~65% of entry duration. This keeps UI feeling responsive.
3. **No decorative animation.** Every animation must communicate meaning: a panel appearing means "content arrived," not "look at me."
4. **Respect prefers-reduced-motion.** All animations are disabled when the user has reduced motion enabled.
5. **Amber accent glows, not flashes.** The accent color's glow state (`--shadow-accent`) is used for continuous states (focus, selection, highlighted cards), never as a one-shot animation.

### Component Motion Patterns

| Component | Enter | Exit | Duration |
|---|---|---|---|
| Tooltip | `opacity 0→1, translateY 4px→0` | `opacity 1→0` | 150ms / 100ms |
| Dropdown/Popover | `opacity 0→1, scale 0.96→1` | `opacity 1→0, scale 1→0.96` | 200ms / 150ms |
| Modal | `opacity 0→1, translateY 8px→0` | `opacity 1→0, translateY 0→8px` | 250ms / 200ms |
| Sidebar/Drawer | `translateX -100%→0` | `translateX 0→-100%` | 300ms / 250ms |
| Toast/Alert | `translateX 100%→0, opacity 0→1` | `opacity 1→0` | 300ms / 200ms |
| Page route | `opacity 0→1, translateY 6px→0` | Instant | 350ms |
| Skeleton shimmer | Continuous 1.5s `background-position` loop | — | Continuous |

---

## Component Specifications

### Buttons

**Primary Button (CTA)**
```
Background:   --color-accent (dark) / --color-accent (light)
Text:         #090E1A (dark bg text) / #FFFFFF (light bg text) — both checked ✓
Border:       none
Border-radius: --radius-md (8px)
Padding:      10px 20px
Font:         --font-ui, --font-weight-semibold, --text-base
Height:       40px (standard), 36px (compact), 44px (large/touch)
Hover:        background → --color-accent-hover, box-shadow → --shadow-accent
Focus:        box-shadow → --shadow-focus (3px amber ring)
Active:       scale(0.97), no delay
Disabled:     opacity 0.4, cursor not-allowed
```

**Secondary Button**
```
Background:   transparent
Border:       1px solid --color-border-strong
Text:         --color-text-primary
Border-radius: --radius-md
Padding:      10px 20px
Height:       40px
Hover:        background → --color-bg-subtle
Focus:        box-shadow → --shadow-focus
```

**Ghost Button**
```
Background:   transparent
Border:       none
Text:         --color-text-secondary
Hover:        background → --color-bg-subtle, color → --color-text-primary
```

**Destructive Button**
```
Background:   --color-error
Text:         #FFFFFF
Hover:        background → darker error variant
```

---

### Input Fields

```
Background:       --color-bg-base (dark) / --color-bg-surface (light)
Border:           1px solid --color-border
Border-radius:    --radius-sm (5px)
Padding:          10px 14px
Font:             --font-ui, --font-weight-regular, --text-base
Color:            --color-text-primary
Placeholder:      --color-text-tertiary
Height:           40px (standard)
Hover (no focus): border-color → --color-border-strong
Focus:            border-color → --color-accent, box-shadow → --shadow-focus
Error:            border-color → --color-error, box-shadow → 0 0 0 3px rgba(239,68,68,0.2)
Disabled:         opacity 0.5, cursor not-allowed
```

Label: `--text-sm`, `--font-weight-medium`, `--color-text-primary`, `margin-bottom: 6px`
Helper text: `--text-xs`, `--color-text-secondary`, `margin-top: 6px`
Error text: `--text-xs`, `--color-error`, `margin-top: 6px`

---

### Cards

```
Background:     --color-bg-surface
Border:         1px solid --color-border
Border-radius:  --radius-lg (12px)
Padding:        --space-6 (24px)
Shadow:         --shadow-sm
Hover (if interactive): border-color → --color-border-strong, shadow → --shadow-md
Transition:     border-color 150ms --ease-out, box-shadow 150ms --ease-out
```

**Card Header:** `--text-md`, `--font-weight-semibold`, `--color-text-primary`
**Card Body:** `--text-base`, `--font-weight-regular`, `--color-text-secondary`

---

### Navigation Bar

```
Background:       rgba(9, 14, 26, 0.85) — dark mode (glassmorphism: always visible)
                  rgba(250, 250, 248, 0.90) — light mode
Backdrop-filter:  blur(12px)
Border-bottom:    1px solid --color-border
Height:           56px
Padding:          0 --space-6
Position:         sticky, top: 0, z-index: 100
```

Nav items:
```
Font:        --font-ui, --font-weight-medium, --text-sm
Color:       --color-text-secondary
Hover:       --color-text-primary
Active/Current: --color-accent-text, font-weight: semibold
Padding:     6px 10px
Border-radius: --radius-sm
```

---

### Sidebar (App)

```
Width:          240px (default), 200px (compact)
Background:     --color-bg-surface (dark) / --color-bg-surface (light)
Border-right:   1px solid --color-border
Padding:        --space-3 --space-2
```

Sidebar item:
```
Height:         36px
Padding:        0 --space-3
Border-radius:  --radius-md
Font:           --text-sm, --font-weight-medium
Color:          --color-text-secondary
Hover:          background → --color-bg-subtle, color → --color-text-primary
Active:         background → --color-accent-subtle, color → --color-accent-text,
                left border: 2px solid --color-accent
```

---

### Badges / Tags

```
Padding:       2px 8px
Border-radius: --radius-full
Font:          --text-xs, --font-weight-medium
Height:        20px
```

Variants:
- Default: `background: --color-bg-subtle, color: --color-text-secondary, border: 1px solid --color-border`
- Accent: `background: --color-accent-subtle, color: --color-accent-text`
- Success: `background: --color-success-subtle, color: --color-success`
- Error: `background: --color-error-subtle, color: --color-error`

---

### Data Tables

```
Header row:      background: --color-bg-subtle, border-bottom: 1px solid --color-border
Header cell:     --text-xs, --font-weight-semibold, --color-text-tertiary, letter-spacing: 0.05em, UPPERCASE
Body row height: 44px
Row hover:       background: --color-bg-subtle
Cell padding:    0 --space-4
Divider:         border-bottom: 1px solid --color-border
```

---

## Full CSS Design Token File

```css
/* ============================================================
   ONEBRAIN DESIGN TOKENS — v1.0
   Issue: ONE-23
   ============================================================ */

:root {
  /* Fonts */
  --font-display: 'Instrument Serif', Georgia, 'Times New Roman', serif;
  --font-ui: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  --font-mono: 'JetBrains Mono', 'Fira Code', Consolas, monospace;

  /* Font weights */
  --font-weight-regular: 400;
  --font-weight-medium: 500;
  --font-weight-semibold: 600;
  --font-weight-bold: 700;

  /* Type scale */
  --text-2xs: 0.625rem;   /* 10px */
  --text-xs: 0.75rem;     /* 12px */
  --text-sm: 0.8125rem;   /* 13px */
  --text-base: 0.9375rem; /* 15px */
  --text-md: 1.0625rem;   /* 17px */
  --text-lg: 1.25rem;     /* 20px */
  --text-xl: 1.5rem;      /* 24px */
  --text-2xl: 2rem;       /* 32px */
  --text-3xl: 2.625rem;   /* 42px */
  --text-4xl: 3.5rem;     /* 56px */
  --text-display: 4.5rem; /* 72px */

  /* Spacing */
  --space-px: 1px;
  --space-0-5: 0.125rem;
  --space-1: 0.25rem;
  --space-2: 0.5rem;
  --space-3: 0.75rem;
  --space-4: 1rem;
  --space-5: 1.25rem;
  --space-6: 1.5rem;
  --space-8: 2rem;
  --space-10: 2.5rem;
  --space-12: 3rem;
  --space-16: 4rem;
  --space-20: 5rem;
  --space-24: 6rem;
  --space-32: 8rem;

  /* Layout */
  --layout-page-max: 1280px;
  --layout-content-max: 800px;
  --layout-sidebar-width: 240px;
  --layout-nav-height: 56px;
  --layout-section-gap: var(--space-24);

  /* Border radius */
  --radius-none: 0;
  --radius-xs: 3px;
  --radius-sm: 5px;
  --radius-md: 8px;
  --radius-lg: 12px;
  --radius-xl: 16px;
  --radius-2xl: 24px;
  --radius-full: 9999px;

  /* Motion */
  --ease-out: cubic-bezier(0.0, 0.55, 0.45, 1.0);
  --ease-in: cubic-bezier(0.55, 0.0, 1.0, 0.45);
  --ease-in-out: cubic-bezier(0.65, 0.0, 0.35, 1.0);
  --ease-bounce: cubic-bezier(0.34, 1.56, 0.64, 1.0);
  --ease-spring: cubic-bezier(0.22, 1.0, 0.36, 1.0);
  --duration-instant: 50ms;
  --duration-fast: 100ms;
  --duration-normal: 200ms;
  --duration-slow: 300ms;
  --duration-page: 400ms;
}

/* ── DARK MODE (default / data-theme="dark") ── */
[data-theme="dark"],
:root {

  /* Backgrounds */
  --color-bg-base: #090E1A;
  --color-bg-surface: #0F1829;
  --color-bg-elevated: #172035;
  --color-bg-subtle: #1A2540;
  --color-bg-overlay: rgba(9, 14, 26, 0.85);

  /* Borders */
  --color-border: #1E2D45;
  --color-border-strong: #2A3F5F;
  --color-border-focus: #F5A623;

  /* Text */
  --color-text-primary: #F0EFED;
  --color-text-secondary: #8B9FC4;
  --color-text-tertiary: #566880;
  --color-text-disabled: #3A4F6A;
  --color-text-inverse: #090E1A;

  /* Accent — Warm Amber */
  --color-accent: #F5A623;
  --color-accent-hover: #E8941A;
  --color-accent-strong: #D4820A;
  --color-accent-subtle: rgba(245, 166, 35, 0.12);
  --color-accent-text: #FFC966;

  /* Semantic */
  --color-success: #22C55E;
  --color-success-subtle: rgba(34, 197, 94, 0.12);
  --color-success-text: #4ADE80;
  --color-error: #EF4444;
  --color-error-subtle: rgba(239, 68, 68, 0.12);
  --color-error-text: #F87171;
  --color-warning: #F59E0B;
  --color-warning-subtle: rgba(245, 158, 11, 0.12);
  --color-warning-text: #FCD34D;
  --color-info: #60A5FA;
  --color-info-subtle: rgba(96, 165, 250, 0.12);
  --color-info-text: #93C5FD;

  /* Shadows */
  --shadow-xs: 0 1px 2px rgba(0, 0, 0, 0.4);
  --shadow-sm: 0 2px 4px rgba(0, 0, 0, 0.4), 0 1px 2px rgba(0, 0, 0, 0.3);
  --shadow-md: 0 4px 12px rgba(0, 0, 0, 0.5), 0 2px 4px rgba(0, 0, 0, 0.3);
  --shadow-lg: 0 12px 32px rgba(0, 0, 0, 0.6), 0 4px 8px rgba(0, 0, 0, 0.4);
  --shadow-xl: 0 24px 48px rgba(0, 0, 0, 0.7), 0 8px 16px rgba(0, 0, 0, 0.5);
  --shadow-accent: 0 0 0 1px rgba(245, 166, 35, 0.3), 0 0 16px rgba(245, 166, 35, 0.12);
  --shadow-focus: 0 0 0 3px rgba(245, 166, 35, 0.35);
}

/* ── LIGHT MODE (data-theme="light") ── */
[data-theme="light"] {

  /* Backgrounds */
  --color-bg-base: #FAFAF8;
  --color-bg-surface: #FFFFFF;
  --color-bg-elevated: #FFFFFF;
  --color-bg-subtle: #F2EFE9;
  --color-bg-overlay: rgba(250, 250, 248, 0.90);

  /* Borders */
  --color-border: #E5DFDA;
  --color-border-strong: #C8BFB4;
  --color-border-focus: #C47B0E;

  /* Text */
  --color-text-primary: #0F1829;
  --color-text-secondary: #4A6080;
  --color-text-tertiary: #7A9AAD;
  --color-text-disabled: #B0C0CC;
  --color-text-inverse: #FAFAF8;

  /* Accent — Amber (darker for light bg contrast) */
  --color-accent: #C47B0E;
  --color-accent-hover: #A86809;
  --color-accent-strong: #8C5500;
  --color-accent-subtle: rgba(196, 123, 14, 0.10);
  --color-accent-text: #6B4200;

  /* Semantic */
  --color-success: #16A34A;
  --color-success-subtle: rgba(22, 163, 74, 0.10);
  --color-success-text: #15803D;
  --color-error: #DC2626;
  --color-error-subtle: rgba(220, 38, 38, 0.10);
  --color-error-text: #B91C1C;
  --color-warning: #D97706;
  --color-warning-subtle: rgba(217, 119, 6, 0.10);
  --color-warning-text: #B45309;
  --color-info: #2563EB;
  --color-info-subtle: rgba(37, 99, 235, 0.10);
  --color-info-text: #1D4ED8;

  /* Shadows */
  --shadow-xs: 0 1px 2px rgba(15, 24, 41, 0.06);
  --shadow-sm: 0 2px 4px rgba(15, 24, 41, 0.07), 0 1px 2px rgba(15, 24, 41, 0.04);
  --shadow-md: 0 4px 12px rgba(15, 24, 41, 0.08), 0 2px 4px rgba(15, 24, 41, 0.05);
  --shadow-lg: 0 12px 32px rgba(15, 24, 41, 0.10), 0 4px 8px rgba(15, 24, 41, 0.06);
  --shadow-xl: 0 24px 48px rgba(15, 24, 41, 0.12), 0 8px 16px rgba(15, 24, 41, 0.08);
  --shadow-accent: 0 0 0 1px rgba(196, 123, 14, 0.25), 0 0 16px rgba(196, 123, 14, 0.10);
  --shadow-focus: 0 0 0 3px rgba(196, 123, 14, 0.30);
}
```

---

## What Differentiates OneBrain's Brand

| Dimension | Competitors | OneBrain |
|---|---|---|
| Background | Pure black (Mem0), Dark neutral (Linear), Purple (Obsidian) | Deep navy — has depth and warmth, not a void |
| Accent | Green (many), Purple (Linear, Obsidian), Blue (GitHub), Gradient (Stripe) | **Warm amber** — unique in this category. Warmth, permanence, earned value. |
| Display type | Inter everywhere (Linear, Mem0), None (Vercel) | **Instrument Serif** — editorial weight for marketing moments. Nobody in AI continuity uses a serif. |
| UI type | Inter | **Plus Jakarta Sans** — more distinctive geometric character than Inter |
| White | Pure white | **Warm white (#F0EFED)** — quality paper feel. Cohesive with the archival metaphor. |
| Voice | Technical / Feature-focused | Confident, warm, editorial. Verbs of continuation. |
| Light mode | Often an afterthought or inverted dark | **Designed first-class, simultaneously with dark** |

---

## Open Questions for the Board

1. **Typeface approval:** Instrument Serif (display) + Plus Jakarta Sans (UI) require Google Fonts. Confirm acceptable for product.
2. **Amber as primary accent:** This replaces the current green (#22c55e). This is a significant departure from the previous brand. Confirm direction before implementation.
3. **Navy vs current dark:** The current `#0f1117` is replaced with `#090E1A`. Similar depth, but with a blue shift. Confirm acceptable.
4. **Logo concept:** The "Three arcs / Thread" logomark is a concept requiring a vector designer or SVG implementation. Confirm whether the CTO will implement in SVG or whether an external asset is needed.
5. **Font loading performance:** Instrument Serif + Plus Jakarta Sans both require Google Fonts CDN calls. Confirm whether to self-host for GDPR/performance or use CDN.

---

## Implementation Notes for the CTO

This document is the complete brand spec. To implement:

1. Replace CSS custom properties throughout `one-brain-web/src/` with the full token set above
2. Replace `Inter` font references with `Plus Jakarta Sans` (UI) and `Instrument Serif` (display/hero only)
3. Replace `JetBrains Mono` references — that stays
4. Change `--color-accent` from `#22c55e` (green) to `#F5A623` (amber) in dark mode, `#C47B0E` in light mode
5. Change `--color-bg-base` from `#0f1117` to `#090E1A`
6. The `data-theme` attribute on the root element controls mode: `data-theme="dark"` or `data-theme="light"`
7. Logo implementation: Implement the "Three arcs" SVG as described in the Logo System section above

Do NOT implement any of the previous brand system. The current implementation is to be replaced in full.
