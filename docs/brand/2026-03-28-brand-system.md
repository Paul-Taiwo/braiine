# OneBrain Brand System
**Version:** 1.0
**Date:** 2026-03-28
**Author:** UI/UX Designer
**Status:** Ready for board review

---

## Brand Foundation

### What OneBrain Is

OneBrain is not a memory product. It is not a database. It is not storage.

OneBrain is a **continuity product**. It is the layer that ensures your work with AI never has to start over. Every session picks up exactly where you left off — the context, the conventions, the decisions, the knowledge — all of it is there, without you re-briefing.

### The Single Brand Statement

> **"Your work never has to start over."**

This is not a tagline. It is the product in one sentence. Every visual, every word, every interaction decision should make this statement more true or more felt. If it doesn't, it doesn't belong in the product.

### What the Brand Must Feel Like

**Trustworthy.** You are handing OneBrain your working memory. It must feel like something that won't drop it. Solid, grounded, reliable.

**Intentional.** Nothing is accidental. The spacing, the words, the colors — all of it has a reason. Premium products feel designed, not assembled.

**Continuous.** The brand itself should feel unbroken. Smooth transitions, connected elements, nothing that stops the eye abruptly.

**Not a dev tool.** OneBrain is for the ops manager, the recruiter, the support team lead — people who use AI every day but are not engineers. The brand must welcome them, not signal "this is for people who use terminals."

---

## 1. Logo

### Mark Concept

The OneBrain mark is a single, continuous loop — an O that doesn't close completely, leaving a deliberate break that implies flow and continuation. The break is intentional: it represents the moment one session ends and the next begins, seamlessly. The loop itself is the continuity.

The mark is formed from a circle with a smooth inward tail — evoking both a brain sulcus (fold) and an unbroken thread of thought. It is not literally a brain. It is not a circuit. It is a loop that keeps going.

```
Mark concept: ◌ with a continuous flowing tail
Not: ⚡ (electrical) ❌
Not: 🔗 (chain links) ❌
Not: 🧠 (literal brain) ❌
Yes: a single stroke that curves back into itself ✓
```

### Wordmark

**"OneBrain"** — camel case, set in Inter, weight 600 (SemiBold). The capital B is the only visual break. The word reads as one thing: not "One Brain" (two concepts) but "OneBrain" (a unified system).

Optionally in contexts where all-caps feels appropriate (nav, footers): **"ONEBRAIN"** in Inter weight 500, tracked at +20.

### Logo Lockup

- **Mark + Wordmark**: Primary lockup. Mark sits to the left of wordmark, vertically centered. Gap between mark and wordmark = mark height × 0.5.
- **Wordmark only**: Use when the mark has already been established in context (e.g., within the product, after the first appearance on a page).
- **Mark only**: Use only when the product context is unambiguous (favicon, app icon, loading screen).

### Logo Color

- **On light backgrounds**: Mark and wordmark in `#111827` (near-black)
- **On dark backgrounds**: Mark and wordmark in `#F8F6F1` (warm off-white)
- **Brand accent version**: Mark in `#16a34a` (brand green), wordmark in `#111827` or `#F8F6F1` depending on background

### Do / Do Not

| Do | Do Not |
|---|---|
| Use the wordmark on white, off-white, dark surfaces | Place the logo on busy photo backgrounds |
| Maintain the aspect ratio — never stretch | Rotate, skew, or distort any part |
| Use `#16a34a` for the mark in branded contexts | Use the neon green `#00FF94` in the app or marketing |
| Give the logo clear space equal to the mark height on all sides | Shrink below 80px wide (wordmark) or 20px (mark only) |
| Use the mark-only version for favicons at 32×32 and below | Recreate the logo — use the approved files only |

---

## 2. Color

### Design Philosophy

The palette has two modes:

**Marketing (light)**: Warm off-white grounds the brand. Green is the single accent — deliberate, not decorative. This palette conveys groundedness and premium quality. It signals: this is a serious product made for serious people.

**App (dark)**: Deep near-black surfaces with the same green family elevated for visibility on dark. This palette conveys focus and authority. It signals: this is a working environment that respects your attention.

The two palettes share the same green DNA. The brand is always recognizable whether you're on the landing page or inside the dashboard.

### Foundation Palette (Marketing — Light Mode)

```css
/* Core backgrounds */
--brand-bg:          #FAFAF8;   /* Warm off-white — primary page background */
--brand-bg-raised:   #F2F0EB;   /* Slightly warmer — section alternates, sidebars */
--brand-bg-subtle:   #E8E5DE;   /* Borders, dividers, subtle separators */

/* Text */
--brand-text-1:      #111827;   /* Near-black — headlines, primary body */
--brand-text-2:      #374151;   /* Dark gray — secondary body, descriptions */
--brand-text-muted:  #6B7280;   /* Muted — captions, metadata, fine print */
--brand-text-light:  #9CA3AF;   /* Placeholder text, disabled states */

/* Accent — Brand Green */
--brand-accent:      #16a34a;   /* Green-700 — CTAs, active states, links, marks */
--brand-accent-h:    #15803d;   /* Green-800 — hover state on brand-accent */
--brand-accent-soft: #dcfce7;   /* Green-100 — soft badge backgrounds, tints */
--brand-accent-text: #14532d;   /* Green-950 — text on brand-accent-soft */
```

### Foundation Palette (App — Dark Mode)

```css
/* Core backgrounds */
--app-bg:            #0f1117;   /* Near-black — page background */
--app-surface:       #1a1d2e;   /* Cards, panels, elevated surfaces */
--app-surface-2:     #252840;   /* Modals, hover states */
--app-border:        #2d3148;   /* Borders, dividers */
--app-border-soft:   #1e2135;   /* Very subtle borders */

/* Text */
--app-text-1:        #f1f5f9;   /* slate-100 — primary text */
--app-text-2:        #94a3b8;   /* slate-400 — secondary text */
--app-text-muted:    #64748b;   /* slate-500 — muted */
--app-text-disabled: #475569;   /* slate-600 — disabled */

/* Accent — Brand Green (elevated for dark) */
--app-accent:        #22c55e;   /* green-500 — CTAs, active states, badges */
--app-accent-h:      #16a34a;   /* green-600 — hover */
--app-accent-soft:   rgba(34, 197, 94, 0.10);   /* soft tint */
--app-accent-text:   #4ade80;   /* green-400 — text on dark, links */

/* Status */
--app-danger:        #ef4444;   /* red-500 */
--app-warning:       #eab308;   /* yellow-500 */
--app-success:       #22c55e;   /* Same as accent */
--app-info:          #3b82f6;   /* blue-500 */
```

### Color Usage Rules

1. **One accent color per surface.** Do not introduce purple, orange, or other accents. Green is the only brand color. Status colors (red, yellow, blue) are functional only — never used decoratively.
2. **The neon green `#00FF94` is retired from the app.** It exists on the current landing page only because of a legacy implementation. The brand accent is `#16a34a` on light, `#22c55e` on dark.
3. **Warm backgrounds, not pure white.** `#FAFAF8` reads slightly warmer than white. This matters. Do not substitute `#FFFFFF` for marketing surfaces.
4. **Text contrast is non-negotiable.** `--brand-text-1` on `--brand-bg` = 13.5:1 contrast ratio. Never use `--brand-text-muted` for primary reading text.

---

## 3. Typography

### Typeface Decisions

**Three typefaces. Each with a clear job.**

| Typeface | Job | Where |
|---|---|---|
| **Helvetica Neue** | Editorial weight | Landing hero headlines, feature section headings, pull quotes |
| **Inter** | Interface text | Everything in the app, nav, body copy, buttons, labels, metadata |
| **JetBrains Mono** | Code and terminal | Landing page hero monospace effect only; code snippets; API key display |

**Why Helvetica Neue for marketing headings?**
The reference brands (Pace, Mantle, Daylit) use editorial typography to signal confidence and permanence. A serif headline says: this has been thought through. It also creates contrast with the clean sans-serif body — the hierarchy is immediately legible. Helvetica Neue specifically is warm and slightly literary — it has presence without being stiff.

**Why Inter for the app?**
Inter was built for screen readability. It is neutral, consistent, and reads well at every weight from 12px to 64px. It does not call attention to itself — it gets out of the way of the content.

**Why retain JetBrains Mono on the landing hero?**
The current hero uses a monospace typewriter effect that has become part of the visual identity for technical audiences. It is contained, controlled, and purposeful — it stays. It does not bleed into the rest of the product.

### Type Scale

```
/* Marketing scale (Helvetica Neue + Inter) */
--t-display:    72px / 1.05  / weight 400  — Helvetica Neue — Hero headline
--t-h1:         48px / 1.1   / weight 400  — Helvetica Neue — Section headings
--t-h2:         32px / 1.2   / weight 600  — Inter — Sub-section headings
--t-h3:         22px / 1.3   / weight 600  — Inter — Card headings, labels
--t-body-lg:    18px / 1.65  / weight 400  — Inter — Lead body paragraphs
--t-body:       16px / 1.6   / weight 400  — Inter — Standard body
--t-small:      14px / 1.5   / weight 400  — Inter — Captions, metadata
--t-xs:         12px / 1.4   / weight 500  — Inter — Labels, badges (uppercase +40 tracking)
--t-mono:       15px / 1.55  / weight 400  — JetBrains Mono — Code, hero effect

/* App scale (Inter only) */
--t-page-title: 24px / 1.2   / weight 700  — Page headings
--t-section:    13px / 1.4   / weight 600  — uppercase, +40 tracking — Section labels
--t-body:       14px / 1.55  / weight 400  — Standard body
--t-label:      13px / 1.4   / weight 500  — Form labels, metadata keys
--t-caption:    12px / 1.35  / weight 400  — Timestamps, secondary info
--t-code:       13px / 1.5   / weight 400  — JetBrains Mono — Code, API keys
```

### Weight Rules

- **Inter 400** — body, descriptions, secondary content
- **Inter 500** — labels, metadata, emphasized body
- **Inter 600** — sub-headings (h2/h3), button labels, nav items
- **Inter 700** — page titles, numbers in stat cards
- **Helvetica Neue 400** — editorial headings (do not use bold weights)

### Spacing Rules

- Heading bottom margin = heading font-size × 0.5
- Paragraph bottom margin = 1em
- Section vertical padding = 80–120px on desktop, 60–80px on mobile
- Never use line-height below 1.3 for any text block longer than one line

---

## 4. Voice & Tone

### What OneBrain Sounds Like

**Confident without boasting.** OneBrain makes a specific promise and keeps it. The copy doesn't need to sell hard — it explains clearly.

**Direct.** Users are busy. Get to the point. No preamble. No "we're excited to announce."

**Precise.** Not vague. Not "powerful AI features." Specific: "Every session picks up where the last one left off."

**Human.** Not robotic, not clinical. This is a product about continuity of thought — the copy should feel like a person explaining something clearly, not a product marketing deck.

**Serious but not stiff.** The product solves a real frustration. Acknowledge that frustration plainly. Don't be cute about it.

### What OneBrain Avoids

- **Jargon**: "Leverage synergies," "AI-powered knowledge graph," "context window management" — no. Say what it does.
- **Hype**: "Revolutionary," "game-changing," "the future of AI" — no. The product speaks for itself.
- **Anxiety-inducing**: "Never lose context again!" (implies fear). Better: "Pick up exactly where you left off." (implies confidence).
- **Over-promising**: Don't claim the product solves everything. It solves one thing really well.

### Examples: Sounds Right ✓

> "Your AI already knows what you worked on last week."

> "Connect once. Every session picks up where you left off."

> "Stop re-briefing. Start where you were."

> "You shouldn't have to explain your conventions every time you open a new chat."

> "OneBrain remembers so you don't have to."

### Examples: Sounds Wrong ✗

> "Harness the power of persistent AI memory with our revolutionary knowledge graph platform!"

> "We're reimagining what AI continuity means for modern teams."

> "Never lose context again with OneBrain's cutting-edge session persistence technology."

> "Unlock the full potential of your AI workflows today."

> "AI, but smarter — because your work matters."

### Tone by Surface

| Surface | Tone |
|---|---|
| Landing page hero | Direct, confident, bold — one strong statement |
| Feature descriptions | Plain English, outcome-first ("You get X") |
| Empty states | Warm, practical, helpful — not cute |
| Error messages | Honest and action-oriented — what happened, what to do |
| Success states | Brief confirmation — don't over-celebrate |
| Onboarding | Direct steps, no fluff — users want to get started |

---

## 5. Components

All measurements use the 4px base unit. Border-radius uses a consistent scale.

### Radius Scale

```css
--radius-sm:   4px;   /* Inputs, small badges */
--radius-md:   8px;   /* Buttons, small cards */
--radius-lg:  12px;   /* Cards, panels */
--radius-xl:  16px;   /* Modal dialogs, feature cards */
--radius-full: 9999px; /* Pills, avatar, toggle */
```

### Buttons

**Primary (CTA)**

```css
/* Light surfaces */
background:    #16a34a;
color:         #ffffff;
border:        none;
border-radius: var(--radius-md);   /* 8px */
padding:       10px 20px;
font:          Inter 500 15px;
transition:    background 150ms ease;

&:hover { background: #15803d; }
&:active { background: #166534; }
&:disabled { background: #D1D5DB; color: #9CA3AF; cursor: not-allowed; }

/* Dark surfaces */
background:    #22c55e;
color:         #0f1117;
/* same sizing/radius, hover → #16a34a */
```

**Secondary**

```css
/* Light surfaces */
background:    transparent;
color:         #111827;
border:        1.5px solid #D1D5DB;
border-radius: var(--radius-md);
padding:       10px 20px;
font:          Inter 500 15px;
transition:    border-color 150ms ease, background 150ms ease;

&:hover { border-color: #9CA3AF; background: #F9FAFB; }

/* Dark surfaces */
color:         #f1f5f9;
border:        1.5px solid #2d3148;
&:hover { border-color: #3d4158; background: #1a1d2e; }
```

**Ghost (text link style)**

```css
background:    transparent;
color:         #16a34a;   /* or #22c55e on dark */
border:        none;
padding:       0;
font:          Inter 500 15px;
text-decoration: none;
&:hover { color: #15803d; text-decoration: underline; }
```

**Danger (destructive)**

```css
/* Always a text link, never a full button — do not draw attention to destructive actions */
background: transparent;
color:      #ef4444;
border:     none;
font:       Inter 500 14px;
&:hover { color: #dc2626; }
```

**Size variants**

```css
/* Small */
padding:   6px 12px;
font-size: 13px;

/* Medium (default) */
padding:   10px 20px;
font-size: 15px;

/* Large */
padding:   14px 28px;
font-size: 16px;
```

### Cards

**Standard card (app)**

```css
background:    var(--app-surface);      /* #1a1d2e */
border:        1px solid var(--app-border);  /* #2d3148 */
border-radius: var(--radius-lg);        /* 12px */
padding:       20px 24px;

/* Interactive card (clickable) */
cursor: pointer;
transition: border-color 150ms ease;
&:hover { border-color: #3d4158; }
```

**Feature card (marketing)**

```css
background:    var(--brand-bg-raised);  /* #F2F0EB */
border:        1px solid var(--brand-bg-subtle);  /* #E8E5DE */
border-radius: var(--radius-xl);        /* 16px */
padding:       28px 32px;

/* Accent card (highlighted feature) */
border-color: var(--brand-accent);      /* #16a34a */
```

### Badges

```css
/* Base */
display:       inline-flex;
align-items:   center;
gap:           4px;
border-radius: var(--radius-full);
padding:       3px 10px;
font:          Inter 500 12px;
letter-spacing: 0.01em;

/* Green — active, connected, success */
background: #dcfce7;  color: #14532d;

/* Slate — neutral, default */
background: #F3F4F6;  color: #374151;

/* Red — error, danger */
background: #FEE2E2;  color: #991B1B;

/* Yellow — warning, attention */
background: #FEF9C3;  color: #713F12;

/* Dark mode equivalents */
/* Green */  background: rgba(34,197,94,0.10); color: #4ade80;
/* Slate */  background: rgba(148,163,184,0.10); color: #94a3b8;
/* Red */    background: rgba(239,68,68,0.10); color: #fca5a5;
/* Yellow */ background: rgba(234,179,8,0.10); color: #fde047;
```

### Input Fields

```css
/* Light surface */
background:    #ffffff;
border:        1.5px solid #D1D5DB;
border-radius: var(--radius-md);   /* 8px */
padding:       10px 14px;
font:          Inter 400 15px;
color:         #111827;
transition:    border-color 150ms ease, box-shadow 150ms ease;

&::placeholder { color: #9CA3AF; }
&:focus {
  border-color: #16a34a;
  box-shadow: 0 0 0 3px rgba(22, 163, 74, 0.12);
  outline: none;
}
&:invalid, &.error { border-color: #ef4444; }

/* Dark surface */
background:    #0f1117;
border:        1.5px solid #2d3148;
color:         #f1f5f9;
&::placeholder { color: #64748b; }
&:focus {
  border-color: #22c55e;
  box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.10);
}
```

### Navigation

**Top nav (app)**

```css
/* Container */
height:          56px;
background:      #0f1117;
border-bottom:   1px solid #2d3148;
position:        fixed;
top:             0;
width:           100%;
z-index:         100;

/* Nav links */
font:            Inter 500 14px;
color:           #94a3b8;
padding:         0 14px;
height:          100%;
display:         flex;
align-items:     center;
transition:      color 150ms ease;
position:        relative;

/* Active link */
color:           #f1f5f9;
&::after {
  content: '';
  position: absolute;
  bottom: 0;
  left: 14px; right: 14px;
  height: 2px;
  background: #22c55e;
  border-radius: 2px 2px 0 0;
}

/* Hover */
&:hover { color: #f1f5f9; }
```

**Marketing nav**

```css
/* Container */
height:          60px;
background:      transparent;   /* over the page background */
border-bottom:   none;          /* no border — blends with page */

/* Links */
font:            Inter 500 14px;
color:           #374151;
&:hover { color: #111827; }

/* Sticky behavior */
/* After scrolling 80px, add background: rgba(250,250,248,0.92) and backdrop-filter: blur(8px) */
```

---

## 6. Spacing & Layout

### Base Unit

**4px**. All spacing values are multiples of 4.

### Spacing Scale

```css
--space-1:   4px
--space-2:   8px
--space-3:   12px
--space-4:   16px
--space-5:   20px
--space-6:   24px
--space-8:   32px
--space-10:  40px
--space-12:  48px
--space-16:  64px
--space-20:  80px
--space-24:  96px
--space-32:  128px
```

### Container System

```css
/* Marketing pages */
--container-max:    1120px;   /* Max content width */
--container-pad:    24px;     /* Side padding on mobile */
--container-pad-md: 40px;     /* Side padding on tablet */
--container-pad-lg: 0px;      /* No padding needed — max-width handles it */

/* App pages */
--app-container:    1280px;   /* Max width in app shell */
--app-pad:          24px;     /* Side padding — py-8 px-6 */
```

### Breakpoints

```css
sm:   640px    /* Single column, mobile nav */
md:   768px    /* 2-col grids */
lg:   1024px   /* 3-col grids, full nav */
xl:   1280px   /* Wider containers */
```

### Section Spacing (Marketing)

- **Hero section**: `padding-top: 120px; padding-bottom: 80px`
- **Feature sections**: `padding-top: 80px; padding-bottom: 80px`
- **CTA sections**: `padding-top: 64px; padding-bottom: 64px`
- **Alternating sections**: Odd sections use `--brand-bg` (#FAFAF8), even use `--brand-bg-raised` (#F2F0EB)

---

## 7. Motion

### Philosophy

Motion in OneBrain serves one purpose: **continuity**. Transitions should feel smooth and connected — one state flowing into the next, never abrupt. If a transition calls attention to itself, it's wrong.

### Timing Tokens

```css
--ease-standard: cubic-bezier(0.4, 0.0, 0.2, 1);   /* Material ease — most UI transitions */
--ease-enter:    cubic-bezier(0.0, 0.0, 0.2, 1);    /* Enter — decelerate in */
--ease-exit:     cubic-bezier(0.4, 0.0, 1.0, 1);    /* Exit — accelerate out */

--duration-fast:   100ms;   /* Hover state color changes, button presses */
--duration-base:   150ms;   /* Standard transitions: border, background, color */
--duration-slow:   200ms;   /* Content reveals, panel slides */
--duration-enter:  250ms;   /* Modal/overlay appear */
--duration-exit:   200ms;   /* Modal/overlay disappear — slightly faster */
```

### What Animates

| Element | Animation | Duration |
|---|---|---|
| Button hover (color/bg) | `background-color`, `border-color`, `color` | 150ms, ease-standard |
| Input focus ring | `box-shadow` | 150ms, ease-standard |
| Card hover (border) | `border-color` | 150ms, ease-standard |
| Knowledge slide-over | `transform: translateX(100% → 0)` | 200ms, ease-enter |
| Modal appear | `opacity: 0 → 1` + `transform: scale(0.97 → 1)` | 250ms, ease-enter |
| Modal disappear | `opacity: 1 → 0` + `transform: scale(1 → 0.97)` | 200ms, ease-exit |
| Toast appear | `transform: translateY(8px → 0)` + `opacity: 0 → 1` | 200ms, ease-enter |
| Dropdown open | `opacity: 0 → 1` + `transform: translateY(-4px → 0)` | 150ms, ease-enter |
| Skeleton shimmer | `background-position: -200% → 200%` | 1.5s, linear, infinite |
| Page content | No transition — instant render | — |
| Nav link active state | No transition — instant on page change | — |

### What Never Animates

- Page navigation (route changes are instant — no page transitions)
- Data loading states (skeleton appears immediately, no fade-in of the skeleton itself)
- Text content (text does not animate in except in explicitly designed hero moments)
- Form validation errors (errors appear immediately on submit)
- Critical status indicators (health dot color changes instantly)

### Accessibility

All motion respects `prefers-reduced-motion`:

```css
@media (prefers-reduced-motion: reduce) {
  * {
    animation-duration: 0.01ms !important;
    transition-duration: 0.01ms !important;
  }
}
```

---

## 8. Design Tokens — CSS Custom Properties

Complete set ready to paste into `:root` in `globals.css`.

```css
:root {
  /* === BRAND (Marketing / Light) === */

  /* Backgrounds */
  --brand-bg:           #FAFAF8;
  --brand-bg-raised:    #F2F0EB;
  --brand-bg-subtle:    #E8E5DE;

  /* Text */
  --brand-text-1:       #111827;
  --brand-text-2:       #374151;
  --brand-text-muted:   #6B7280;
  --brand-text-light:   #9CA3AF;

  /* Accent */
  --brand-accent:       #16a34a;
  --brand-accent-h:     #15803d;
  --brand-accent-soft:  #dcfce7;
  --brand-accent-text:  #14532d;

  /* === APP (Dashboard / Dark) === */

  /* Backgrounds */
  --app-bg:             #0f1117;
  --app-surface:        #1a1d2e;
  --app-surface-2:      #252840;
  --app-border:         #2d3148;
  --app-border-soft:    #1e2135;

  /* Text */
  --app-text-1:         #f1f5f9;
  --app-text-2:         #94a3b8;
  --app-text-muted:     #64748b;
  --app-text-disabled:  #475569;

  /* Accent */
  --app-accent:         #22c55e;
  --app-accent-h:       #16a34a;
  --app-accent-soft:    rgba(34, 197, 94, 0.10);
  --app-accent-text:    #4ade80;

  /* Status */
  --status-danger:      #ef4444;
  --status-warning:     #eab308;
  --status-success:     #22c55e;
  --status-info:        #3b82f6;

  /* === SPACING === */
  --space-1:   4px;
  --space-2:   8px;
  --space-3:   12px;
  --space-4:   16px;
  --space-5:   20px;
  --space-6:   24px;
  --space-8:   32px;
  --space-10:  40px;
  --space-12:  48px;
  --space-16:  64px;
  --space-20:  80px;
  --space-24:  96px;
  --space-32:  128px;

  /* === BORDER RADIUS === */
  --radius-sm:   4px;
  --radius-md:   8px;
  --radius-lg:   12px;
  --radius-xl:   16px;
  --radius-full: 9999px;

  /* === TYPOGRAPHY === */
  --font-sans: 'Inter', system-ui, -apple-system, sans-serif;
  --font-serif: 'Helvetica Neue', Georgia, serif;
  --font-mono: 'JetBrains Mono', 'Fira Code', monospace;

  /* === MOTION === */
  --ease-standard: cubic-bezier(0.4, 0.0, 0.2, 1);
  --ease-enter:    cubic-bezier(0.0, 0.0, 0.2, 1);
  --ease-exit:     cubic-bezier(0.4, 0.0, 1.0, 1);
  --duration-fast:   100ms;
  --duration-base:   150ms;
  --duration-slow:   200ms;
  --duration-enter:  250ms;
  --duration-exit:   200ms;

  /* === CONTAINER === */
  --container-max:  1120px;
  --app-container:  1280px;
}
```

---

## Design Note: Departure from Previous Terminal Aesthetic

The existing landing page uses pure black (`#000000`) background with neon green (`#00FF94`) and JetBrains Mono throughout — a full terminal aesthetic.

This brand system **does not carry that aesthetic into new work**. It retains the monospace hero effect on the landing page as a deliberate contained element — not as the design language of the product.

**Why this matters:** The terminal aesthetic signals "developer tool" at first glance. The brief for this brand system is explicit: "trustworthy, intentional, and premium — not a dev tool." Retaining the neon/terminal language in the broader brand would undermine that positioning.

**What changes with this brand system:**
- Marketing surfaces use `#FAFAF8` (warm off-white), not `#000000`
- The accent is `#16a34a` (refined green), not `#00FF94` (neon)
- Typography uses Helvetica Neue for editorial headings and Inter for body
- JetBrains Mono is scoped to hero + code contexts only

**What does NOT change:**
- The hero on the landing page may retain the monospace/typewriter effect as a distinctive brand moment — but on the warm off-white background, not black. This is a design decision that should be validated with the board.
- The app (authenticated pages) remains dark — this is appropriate and intentional for a focused knowledge tool.

This is flagged as a **board decision**: does the landing page hero keep the black background with the typewriter effect, or does it move to the warm off-white foundation? Both are defensible. The brand system is written to support the warm-off-white direction, but the hero can be treated as an exception.

---

## Reference Screenshots

Visual research conducted via agent-browser (2026-03-28):

- **Paperclip brand page** (`paperclip.ing/brand/`): Light illustrated aesthetic, sky/cloud motif, warm playful personality — shows what a B2B AI tool brand can look like at a premium tier
- **Pace** (`withpace.com`): Warm greige `#B8A98A`-range background, editorial uppercase labels, clean product-in-context sections. Key lesson: warm backgrounds + confident type = premium
- **Mantle** (`withmantle.com`): Cream off-white, warm golden logo accent, real product screenshots in device mockups, minimal navigation. Key lesson: restraint is premium; don't use multiple accent colors
- **Daylit** (`daylit.com`): Warm off-white, brand mark with single color spot, illustrated product in hero. Key lesson: a distinctive mark + warm ground + one accent color = immediately recognizable brand
