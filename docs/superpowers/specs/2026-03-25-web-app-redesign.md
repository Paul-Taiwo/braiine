# One Brain Web App Redesign Spec

**Date:** 2026-03-25
**Owner:** Paul
**Status:** Approved

---

## Purpose

Redesign the One Brain web app (`one-brain-web`) to serve B2B non-technical users — support teams, recruiters, sales leads, ops managers — who use multiple AI tools and want continuity without re-briefing. The current terminal/monospace aesthetic alienates this audience.

---

## Design Decisions

| Decision | Choice |
|----------|--------|
| Landing page | Keep current terminal/monospace aesthetic (brand identity) |
| App (signed-in) | Dark mode, clean sans-serif (Inter/system), green accent (#22c55e) |
| Empty state | Guided setup checklist on first login |
| Knowledge Base | Scope first (My Knowledge / Team / Company), type within each |
| Navigation | Top nav bar (replaces sidebar) |
| Styling | Tailwind CSS throughout |
| Buttons | Standard rounded buttons with icons, no `[ BRACKET_STYLE ]` in the app |

---

## Color System (Tailwind)

```
Background:     #0f1117 (gray-950 equivalent)
Card/Surface:   #1a1d2e (subtle elevation)
Border:         #2d3148 (subtle, not harsh)
Text Primary:   #f1f5f9 (slate-100)
Text Secondary: #94a3b8 (slate-400)
Text Muted:     #64748b (slate-500)
Accent:         #22c55e (green-500)
Accent Hover:   #16a34a (green-600)
Danger:         #ef4444 (red-500)
Warning:        #eab308 (yellow-500)
```

---

## Page Designs

### 1. Signin / Signup

**Layout:** Two-panel split.

**Left panel (60%):**
- Dark background matching landing page
- One Brain logo centered
- Product screenshot below showing the Knowledge Base with real content
- Tagline: "Your AI remembers everything."

**Right panel (40%):**
- Centered auth card with subtle border (#2d3148)
- One Brain logo small at top of card
- Heading: "Welcome back" (signin) / "Get started" (signup)
- Subtext: "Pick up exactly where you left off." / "Create your workspace and stop re-briefing AI every time a new session starts."
- Google OAuth button (full width, with Google icon)
- GitHub OAuth button (full width, with GitHub icon)
- Toggle link at bottom: "Don't have an account? Create one" / "Already have an account? Sign in"

**Buttons:** Standard rounded, white/light background, dark text, provider icon left-aligned. Not bracket-style.

### 2. Dashboard

**Top nav:** (see Global Navigation section)

**First-time user (empty state):**
- Welcome banner card: "Welcome, [Name]. Let's get your AI working for you."
- 3-step setup checklist inside the card:
  1. "Connect your first AI tool" — link to Connect page. Green checkmark when at least 1 API key exists.
  2. "Add your first skill or knowledge" — link to Knowledge Base. Green checkmark when at least 1 item exists.
  3. "Run a session" — explanatory text: "Use your AI tool as normal. One Brain captures context automatically." Green checkmark when first event is logged.
- Progress indicator: "1 of 3 complete" with progress bar.

**Active user (has data):**

**Health summary card** (top):
- Status dot (green/yellow/red) + plain text status:
  - Green: "Everything running smoothly"
  - Yellow: "[N] items need attention"
  - Red: "[N] issues detected"
- Status is computed from: stale facts count + failed projections + open commitments without recent activity.

**Quick actions row** (below health, only shown when items need attention):
- Horizontal row of small clickable cards.
- Each card: icon + label + count. Examples:
  - "Stale facts need review — 3" → links to `/knowledge?filter=stale`
  - "Open handoffs — 2" → links to `/knowledge?filter=handoffs`
  - "Failed syncs — 1" → links to `/knowledge?filter=errors`
- If nothing needs attention, this row is hidden.

**Activity feed** (main content):
- Clean vertical list, not a data table.
- Each item: icon (by event type) + description in plain English + relative time.
- Examples:
  - "Code Review skill was used by Claude — 2 min ago"
  - "Sarah shared a new convention with the team — 1 hour ago"
  - "Writing Style template was updated — 3 hours ago"
- Event descriptions are derived from `eventType` + `actorId` + payload. The service maps technical event types to friendly descriptions.
- Shows last 20 events. No pagination needed in V1.

**Stats row** (bottom):
- 3 small metric cards in a horizontal row:
  - "Skills active: [N]" — count of non-archived artifacts with type=skill
  - "Sessions this week: [N]" — count of distinct sessions in event_log in last 7 days
  - "Team members: [N]" — count of UserTenantMembership records

### 3. Knowledge Base

**Layout:** Full-width content area.

**Scope tabs** at top:
- Three tabs: "My Knowledge ([N])", "Team ([N])", "Company ([N])"
- Counts are totals across all types within that scope.
- Default selection: "My Knowledge"

**Within each scope tab:**

**Type filter bar:**
- Horizontal pill/chip filters: All, Skills, Templates, Conventions, Facts, Decisions, Tasks
- Each shows count in that scope. "All" selected by default.
- Clicking a filter updates the list below.

**Search bar:**
- Full-width search input: "Search your knowledge..."
- Filters items by title/key as user types (debounced).

**"+ Add" button:**
- Top-right, green accent. Opens a creation modal.
- Modal: type selector (What are you adding?) → Skill / Template / Convention / Fact
- Simple form: title + content/value textarea + optional metadata.
- Scope defaults to the currently active tab (My Knowledge / Team / Company).

**Item list:**
- Card-based grid (2-3 columns on desktop, 1 on mobile).
- Each card shows:
  - Type icon (lightbulb = skill, file-text = template, bookmark = convention, database = fact, check-circle = decision, list-todo = task)
  - Title (bold)
  - Description/preview (first ~100 chars, muted text)
  - Type badge (small, colored pill)
  - Timestamp: "Last used 2h ago" or "Added 3 days ago"
  - Three-dot menu icon → dropdown: Edit, Archive, Duplicate, Move to Team/Company
- Clicking the card opens a detail view/modal with full content.

**Empty states per scope:**
- "My Knowledge" empty: "Add your first skill or convention. These are personal to your agents." + green CTA "Add knowledge"
- "Team" empty: "No team knowledge yet. Share skills and conventions with your project team."
- "Company" empty: "No company-wide knowledge yet. Admins can promote items here so every agent in your organization knows them."

**Move action confirmation:**
- "Move to Company" from three-dot menu → modal: "This will make [item name] available to all agents in your organization. Continue?"

### 4. Connect Page

**Page title:** "Connect Your AI Tools"
**Subtitle:** "One Brain works behind the scenes with your AI tools. Connect once, and every session picks up where you left off."

**Tool cards:**
- Grid of supported tool cards (Claude, ChatGPT, Cursor, Windsurf, etc.)
- Each card:
  - Tool logo/icon
  - Tool name
  - "Connected" green badge OR "Set up" button
  - Expandable section on click/expand with setup instructions

**Expanded setup instructions (per tool):**
1. Plain-English instruction: "Copy this configuration and paste it into your [Tool] settings file"
2. Config snippet (minimal, tool-specific). "Copy" button.
3. Help link: "Where do I find my settings file?" with tool-specific guidance.

**API Keys section** (below tool cards):
- Heading: "Your API Keys"
- Key list: name, prefix (`ob_live_xxxx...`), created date, last used date, "Revoke" button (red text)
- "+ Create new key" button → modal with name field → generates key → shows plaintext once with warning: "Copy this key now. You won't be able to see it again."
- Empty state: "No API keys yet. Create one to connect your AI tools."

**Power user escape hatch:**
- "Show raw MCP config" link at bottom → expands to show full JSON (collapsed by default).

### 5. Settings Page

**Layout:** Single column, max-width ~640px, centered. Organized in card sections.

**Profile card:**
- User avatar (from OAuth provider)
- Name field (editable input)
- Email (displayed, grayed out — "Managed by [Google/GitHub]")
- "Linked accounts" — icons for connected OAuth providers. "Connect [GitHub/Google]" button for unlinked provider.
- "Save changes" button.

**Workspace card:**
- Workspace name (read-only in V1)
- Member count
- Plan badge ("Free", "Personal", "Team")
- Member preview: first 3 members with avatars + roles
- "Manage members" link — disabled with "Coming soon" tooltip in V1.

**Subscription card:**
- Current plan name + badge
- Usage bar: "[N] / [limit] operations this month" with visual progress bar. Green < 80%, yellow 80-100%, red at limit.
- "Upgrade plan" button → Lemon Squeezy checkout
- "Manage subscription" link → Lemon Squeezy portal
- Free tier: shows "500 operations/month" limit. Paid tiers: shows "Unlimited" or tier-specific limit.

**Data & Account card:**
- "Export your data" — button + description: "Download all your knowledge, facts, and session history as JSON."
- "Delete account" — red text link (not a prominent button). Click opens confirmation modal: "This will deactivate your account and revoke all API keys. Your data will be retained for 30 days." + email confirmation input + "Delete my account" red button.

### 6. Global Navigation (Top Nav)

**Layout:** Fixed top bar, full width.

**Left:** One Brain logo (links to /dashboard)

**Center-left:** Nav links — Dashboard, Knowledge, Connect, Settings. Active page has subtle background highlight with green accent color or underline.

**Right:**
- Usage pill (free tier only): "142/500 ops" — small, unobtrusive
- User avatar dropdown → Profile, Billing, Sign out

**Mobile:** Collapses to hamburger menu. Logo left, hamburger right. Tap opens full-screen nav overlay.

---

## What Changes vs Current Code

**Files to rewrite (in `one-brain-web`):**
- All page components (signin, signup, dashboard, knowledge, connect, settings)
- Global layout/navigation component
- All existing DTOs/types to match new Platform API contracts

**Files to keep:**
- Landing page (keep terminal aesthetic, only minor copy tweaks)
- WebGL background animation (stays on landing + auth pages)
- Router configuration (same routes)

**Backend changes required:**
- Update `GET /dashboard/overview` to include `stats` and `onboarding` fields
- Update `GET /knowledge/items` to support `type=all`
- Update `DELETE /settings/account` to cancel Lemon Squeezy subscription
- Update `SessionDtoSchema` to include `usage` field

**New components to create:**
- TopNav (replaces sidebar)
- SetupChecklist (dashboard empty state)
- HealthSummary (dashboard status card)
- ActivityFeed (dashboard event list)
- KnowledgeScopeTabs
- KnowledgeItemCard
- KnowledgeCreateModal
- ToolSetupCard (connect page)
- ApiKeyManager (connect page)
- ConfirmationModal (shared)
- UsageBar (settings/nav)

## API Changes Required

The following additions are needed to the Platform API to support this redesign:

### Dashboard stats + onboarding status

Add to `GET /dashboard/overview` response:

```typescript
stats: {
  activeSkills: number;      // COUNT artifacts WHERE artifactType='skill' AND visibility!='archived'
  sessionsThisWeek: number;  // COUNT DISTINCT actorId+date combos in event_log last 7 days
  teamMembers: number;       // COUNT UserTenantMembership
};
onboarding: {
  hasApiKey: boolean;         // at least 1 non-revoked API key exists
  hasKnowledge: boolean;      // at least 1 fact, convention, or artifact exists
  hasFirstEvent: boolean;     // at least 1 event in event_log
};
```

### Knowledge `type=all` query

Update `GET /knowledge/items` to accept `type=all` (or omit `type`). When type is "all", query across facts, decisions, tasks, conventions, and artifacts, merge results, sort by updatedAt desc, and paginate the merged set. This is needed for the "All" filter tab.

### Activity feed friendly descriptions

Add a frontend-side mapping from event types to friendly strings. This is NOT an API change — the frontend maps `eventType` values:

| eventType pattern | Display text |
|---|---|
| `tool_call.brain.*` | "[tool name] was used — [time]" |
| `fact` / `fact.*` | "A fact was recorded — [time]" |
| `convention` / `convention.*` | "A convention was updated — [time]" |
| `task` / `task.*` | "A task was created/updated — [time]" |
| `decision` / `decision.*` | "A decision was recorded — [time]" |
| `error.*` | "An error occurred — [time]" |
| Default | Humanize the eventType string |

### Settings: account deletion must cancel subscription

Update `DELETE /settings/account` to call `BillingService.cancelSubscription(tenantId)` which calls Lemon Squeezy API to cancel. Currently only marks user inactive + revokes keys.

### Usage data in session response

Add `usage: { current: number, limit: number | null }` to `SessionDtoSchema` so the nav bar usage pill doesn't require a separate API call per page load.

### Scope label mapping

The API returns `individual / team / org` scope identifiers. The frontend maps these to display labels: "My Knowledge" / "Team" / "Company". This is a frontend-only concern, not an API change.

---

## UX Patterns (Global)

### Loading States

All pages use **skeleton loaders** matching the final layout shape while data is fetching. Specifically:
- Dashboard: skeleton cards for health summary, placeholder lines for activity feed
- Knowledge Base: skeleton cards in the item grid, shimmer on scope tab counts
- Connect: skeleton cards for tools, placeholder rows for API keys
- Settings: skeleton blocks for each card section

Pattern: use Tailwind's `animate-pulse` on `bg-slate-800` rectangles matching the shape of the real content.

### Error States

**Network/API errors:** Show a toast notification (bottom-right) with the error message and a "Retry" button. The page content stays visible (stale data is better than no data).

**Form errors:** Inline red text below the failed field. For modals, errors appear at the top of the modal body.

**OAuth errors** (user denies consent, provider error): Redirect back to signin page with a banner: "Sign in was cancelled. Please try again."

**404/empty:** Each page has its own empty state (already described). For true 404s (invalid route), show a centered "Page not found" with a link back to Dashboard.

### Pagination (Knowledge Base)

Use **"Load more" button** at the bottom of the item grid. Initial load: 20 items. Each "Load more" adds 20 more. Shows "Showing [N] of [total] items" above the grid. No infinite scroll (too aggressive for a knowledge management tool where users want to feel in control).

### Confirmation Modals (Destructive Actions)

All destructive actions use a confirmation modal:
- **Revoke API key:** "Revoke [key name]? Any agents using this key will immediately lose access."
- **Archive knowledge item:** "Archive [item name]? It will no longer be used by your agents. You can restore it later."
- **Delete account:** (already described — requires email input)
- **Move to Company:** (already described — explains visibility change)

### Responsive Breakpoints

Use Tailwind defaults:
- `sm` (640px): single column layouts
- `md` (768px): 2-column knowledge grid
- `lg` (1024px): 3-column knowledge grid, full nav visible
- `xl` (1280px): max-width container

Mobile: hamburger nav, single-column everything, full-width cards.

---

## Knowledge Item Detail View

When a user clicks a knowledge item card, a **slide-over panel** (right side, 50% width on desktop, full width on mobile) opens showing:

- Type icon + type badge
- Title (editable inline — click to edit, press Enter to save)
- Full content/value (rendered as markdown for skills/templates, key-value for facts, plain text for conventions)
- Metadata section: scope, created date, last used, stored by
- Action buttons at bottom: Edit (opens edit mode), Archive, Duplicate, Move
- Close button (X) top-right

Edit mode: title and content become editable fields. "Save" and "Cancel" buttons replace the action buttons.

---

## Connect Page: Supported Tools

V1 tool list (content is static, stored in the frontend):

| Tool | Logo | Setup instruction |
|---|---|---|
| Claude (Anthropic) | Claude logo | "Add to your claude_desktop_config.json or MCP settings" |
| Claude Code | Claude Code logo | "Add to your .claude/settings.json MCP servers" |
| Cursor | Cursor logo | "Add to Cursor Settings → MCP Servers" |
| Windsurf | Windsurf logo | "Add to Windsurf MCP configuration" |
| ChatGPT | OpenAI logo | "Add to ChatGPT's MCP configuration" |
| Custom / Other | Gear icon | "Use the MCP config below with any MCP-compatible tool" |

"Connected" badge logic: shown if at least 1 non-revoked API key exists (tool-agnostic — we can't detect per-tool connections).

---

## Health Summary Status Thresholds

| Condition | Status |
|---|---|
| staleFacts = 0 AND failedProjections = 0 | Green: "Everything running smoothly" |
| staleFacts > 0 OR failedProjections > 0 (total < 5) | Yellow: "[N] items need attention" |
| staleFacts + failedProjections >= 5 | Red: "[N] issues detected" |

---

## Dashboard Quick Action Filter Links

Quick action links navigate to Knowledge Base with special filters. These are not type filters — they are pre-built queries:

| Quick action | URL | Knowledge Base behavior |
|---|---|---|
| Stale facts | `/knowledge?status=stale` | Shows facts where validUntil is approaching or confidence < 0.5 |
| Open handoffs | `/knowledge?status=open-handoffs` | Shows commitments with status='open' |
| Failed syncs | `/knowledge?status=errors` | Shows recent failed projection jobs (read-only list) |

The Knowledge Base page reads `status` query param and, if present, overrides the normal scope/type view with a special filtered view. These are simple predefined queries, not a general filter system.

---

## Settings: Export & Member Preview (V1 Scope)

- **Export:** The button exists and calls `POST /settings/export`. In V1, it returns `{ jobId, status: 'accepted' }` and shows a toast: "Export started. We'll email you the download link when it's ready." (Email delivery is a future feature — for now the toast sets the right expectation.)
- **Member preview:** Deferred to post-V1. The Workspace card shows workspace name, member count, and plan badge only. No member list or avatars.

---

## What Does NOT Change

- Landing page design and copy (terminal aesthetic is the brand)
- Route structure (/dashboard, /knowledge, /connect, /settings, /signin, /signup)
- OAuth flow (backend handles it)
- WebGL animation on landing/auth pages
