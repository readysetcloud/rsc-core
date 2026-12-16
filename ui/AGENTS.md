# @readysetcloud/ui — Agent Guide

Instructions for AI agents (and humans) consuming or migrating apps onto the shared Ready, Set, Cloud design system. This is the complete API surface and the rules that keep the three surfaces converged.

## What this package is

The single source of truth for brand, components, and auth across:

| Surface | Repo | Consumes via |
| --- | --- | --- |
| Newsletter dashboard | `readysetcloud/newsletter-service` → `dashboard-ui/` | npm |
| Concurrency bootcamp platform | `concurrency-bootcamp` → `platform/` | npm |
| Bootcamp course pages (vanilla JS) | `concurrency-bootcamp` → `js/` | hosted `auth.global.js` |
| readysetcloud.io (Hugo) | `readysetcloud/ready-set-cloud` | hosted `styles/*.css` |

Source lives in `rsc-core/ui`. **Never fork or copy this code into an app — change it here, version it, consume it.**

## Hard rules (violating these defeats the package's purpose)

1. **Never hardcode brand colors** in an app. Use token variables (`rgb(var(--primary-600))`), the Tailwind preset scales (`bg-primary-600`), or the shipped classes (`.btn-primary`).
2. **Raleway is the wordmark face only.** It exists as `--font-logo` for text-rendered logo lockups. Never set UI text in Raleway. Headings = Sora (`--font-display`), body = Manrope (`--font-sans`), data/code = JetBrains Mono (`--font-mono`).
3. **Don't re-implement components that exist here.** If an app needs a variant, add it to this package first.
4. **Respect the responsive contract.** Components ship with 44px touch targets, ≥16px mobile inputs, fluid type, and safe-area handling. Don't override these down. The base layer does not clip `html`/`body` horizontally (clipping made `body` a scroll container and broke `position: sticky`), so an element wider than a phone shows up as horizontal scroll — fix the element, don't clip the page.
5. **Don't change the `rsc:auth` session contract** (`{idToken, refreshToken, expiresAt}` in localStorage under key `rsc:auth`). The vanilla course pages and the platform share sessions through it. Change it only deliberately, on both sides, in this package.
6. **Dark mode** is system-preference by default with `<html data-theme="dark|light">` override. `AppNav` applies and remembers the visitor's choice (localStorage `rsc:theme`). Never implement a separate theming mechanism.
7. **Never stack `dark:` variants on token colors.** The token scales AUTO-INVERT in dark mode (`--success-100` flips dark, `--success-900` flips light), so a single token class (`bg-success-100 text-success-800`) is already correct in both themes. Adding a Tailwind `dark:` override on top double-inverts and washes out contrast. If a component looks wrong in dark mode, fix the token usage — don't add `dark:`.

## Install (React apps)

```bash
npm install @readysetcloud/ui        # public npm
```

```ts
// main.tsx — ALWAYS import the stylesheet once, before app styles
import '@readysetcloud/ui/styles.css';
// only if the app doesn't already load brand fonts in index.html:
import '@readysetcloud/ui/fonts.css';
```

```js
// tailwind.config.js
module.exports = {
  presets: [require('@readysetcloud/ui/tailwind-preset')],
  content: [
    './index.html',
    './src/**/*.{ts,tsx}',
    './node_modules/@readysetcloud/ui/dist/**/*.js'  // REQUIRED — components use token classes
  ]
};
```

The preset aliases `blue`→primary, `green`/`teal`→success, `red`/`rose`→error, `orange`/`amber`/`yellow`→warning, `gray`/`slate`→secondary, so existing utility classes stay on-brand during migration without a rename sweep.

**Headings.** The package sizes `h1`–`h4` (fluid size + weight). Tailwind's
preflight resets headings, so the preset puts the scale back in the `base`
layer; a utility (`text-lg`, `font-medium`) or your own heading rule still wins.
Without the preset, Tailwind v3 apps have to size headings themselves.

**Favicon.** Use the shipped brand mark instead of drawing one. In a Vite
`index.html`: `<link rel="icon" type="image/svg+xml" href="/node_modules/@readysetcloud/ui/assets/favicon.svg">`
(the build copies and hashes it). From code, import `@readysetcloud/ui/favicon.svg`.
The bare single-color cloud, for masks, is `@readysetcloud/ui/cloud-logo.svg`.

## Components — `import { ... } from '@readysetcloud/ui'`

All components are typed, accept `className`, and forward standard HTML props.

| Component | Key props | Notes |
| --- | --- | --- |
| `Button` | `variant: 'primary'\|'secondary'\|'success'\|'warning'\|'error'\|'ghost'`, `size: 'sm'\|'md'\|'lg'`, `block`, `loading`, `loadingLabel` | `loading` disables + spinner + optional label swap. Default `type="button"`. |
| `Input` | `label` (required), `error`, `hint` + all input props | Label/aria wiring automatic. `error` renders red border + `role="alert"` message. |
| `PasswordInput` | same as Input, no `type` | Show/hide toggle built in. |
| `CodeInput` | `label?`, `error`, `length` (default 6) | Numeric, `autoComplete="one-time-code"`, monospace centered. |
| `TextArea` / `Select` | `label`, `error`, `hint` | Same Field wiring. Select takes `<option>` children. |
| `Field` | `label`, `error`, `hint`, `children: (props) => ReactNode` | Render-prop for wiring custom controls. |
| `Card`, `CardHeader`, `CardTitle`, `CardDescription`, `CardBody`, `CardFooter` | div props | Compound card. |
| `Badge` | `variant: 'primary'\|'success'\|'warning'\|'error'\|'neutral'` | Status pill (uppercase mono). |
| `StatusBadge` | `tone: 'success'\|'warning'\|'error'\|'primary'\|'neutral'`, `icon?` | Sentence-case health/state pill (icon + label, tone-100 bg / tone-800 text). Use for health readouts and threshold flags; use `Badge` for uppercase mono tags. Not a live region; pass `role="status"` only on a badge whose changes should be announced. |
| `TrendPill` | `delta`, `invert?`, `precision?`, `suffix?` | Colored delta chip (`+6.3% ↗`). Color = is the change an improvement; pass `invert` when down is good (bounce, unsubscribes). Zero delta = neutral, no arrow. Screen readers hear "Trend improving/declining" before the value; like `StatusBadge`, not a live region unless you pass `role="status"`. |
| `TrendSparkline` | `values: number[]` | Decorative aria-hidden trend line with the last point emphasized. Renders null with <2 points. Vanilla: `renderSparkline(el, values)` (also on `window.rscUi`). |
| `SegmentedControl` | `options: {value,label,disabled?,title?}[]`, `value`, `onChange`, `aria-label` (required) | Compact multi-option toggle (`aria-pressed` buttons on a muted track). For comparison baselines, view switches, filter tabs. Give a disabled option a `title` saying why; touch and keyboard users don't get tooltips, so also show an essential reason on the page. |
| `StatTile` | `label`, `value`, `delta?`, `invertDelta?`, `status?: {tone,label}`, `meta?`, `icon?`, `sparkline?` | Dashboard metric tile: uppercase label, display-font value, delta `TrendPill`, threshold `StatusBadge`, caption, and footer sparkline. |
| `PageHero` (+`PageHeroTitle`, `PageHeroSubtitle`, `PageHeroChips`, `PageHeroChip`) | chip: `tone: 'neutral'\|'primary'\|'success'\|'warning'\|'error'`, `icon?` | Gradient hero band that opens a page (surface→primary wash + blurred accent blob, drawn in CSS) with pill meta chips. |
| `Alert` | `variant: 'error'\|'success'\|'info'` | `role="alert"` for errors. |
| `Modal` | `open`, `onClose`, `aria-label` | Native `<dialog>`: Esc/backdrop close, focus trap free. Bottom sheet on ≤640px. |
| `Drawer` | `side: 'left'\|'right'\|'top'\|'bottom'`, `align: 'start'\|'center'\|'end'`, `tabLabel`, `tabIcon`, `tabTone: 'primary'\|'neutral'`, `size`, `open`/`defaultOpen`/`onOpenChange`, `modal`, `title`, `titleAs`, `hideTab`, `panelClassName`/`bodyClassName`/`tabClassName` | Edge panel with an always-visible tab that rides with it. Uncontrolled unless `open` is passed. Esc closes (page-wide when `modal`, which also dims, locks scroll, and keeps Tab inside); focus moves into the panel on open and back to the tab on close. Children render in a scrollable body. Vanilla equivalent: `enhanceDrawers()`. |
| `ToastProvider` / `useToast()` | `toast(message, { variant?, duration? })` | Mount provider once at app root. Errors default to 8s, others 5s. With a fixed bottom bar, set `--toast-offset-bottom` on `:root` (a length with a unit, default `1rem`; the safe-area inset is added) so toasts clear it. |
| `Spinner` | span props | Inherits `currentColor`. |
| `Skeleton` | `width`, `height` | Shimmer placeholder. |
| `EmptyState` | `title`, `description?`, `icon?`, `action?` | |
| `Loading`, `LoadingSpinner`, `LoadingPage`, `LoadingOverlay`, `InlineLoading`, `SkeletonLoader` | shared loading/placeholder props | Composed loading states built on `Spinner` and `Skeleton`; use these instead of app-local loaders. |
| `ProgressIndicator` | `steps: { id, label, status, description? }[]` | Step status list for setup/verification flows. Status: `pending`, `in-progress`, `completed`, `failed`. |
| `ErrorState` | `heading?`, `message`, `action?` | Standard retryable error block built on `Alert`. |
| `Container` | div props | max 72rem, fluid padding. |
| `AppNav` | `appName`, `navItems`, `layout`, `currentServiceId`, `authState`, `services`, auth actions | Shared navbar: hardcoded ReadySetCloud cloud mark, configurable Raleway app name, Manrope nav labels, theme toggle, authenticated-only 9-box app launcher, optional auth controls. `layout="side"` renders a vertical rail (per-item `icon` + grouped `section` headings); default `top` is the horizontal bar. Per-item `badge` (+ `badgeLabel`, `badgeTone`) shows a count after the label. |
| `BadgeChest` | `points`, `level`, `levelName`, `levelMinPoints`, `nextLevel`, `badges`, `inProgress`, `loading`, `showInProgress`, `emptyState` | Cross-app trophy case: level + points header with progress bar, earned badge grid, and in-progress tiles. Presentational — fetch with `createBadgeClient` and pass the data in. |
| `cx(...parts)` | | Classname join helper (replaces clsx for simple cases). |

## Shared navbar and app registry

Use `AppNav` from `@readysetcloud/ui` for every app-level navbar. Do not
recreate a local navbar unless this package is missing a needed variant.

```tsx
import { AppNav, readySetCloudServices } from '@readysetcloud/ui';

<AppNav
  appName="Booked"
  currentServiceId="booked"
  authState={signedIn ? 'authenticated' : 'anonymous'}
  navItems={[
    { id: 'dashboard', label: 'Dashboard', href: '/dashboard', active: true },
    { id: 'campaigns', label: 'Campaigns', href: '/campaigns' }
  ]}
  services={readySetCloudServices}
  user={signedIn ? { name: user.name, email: user.email, avatarUrl: user.picture } : undefined}
/>;
```

Navbar rules:
- The logo mark is not configurable. It uses `assets/cloud-logo.svg` as a CSS
  mask inside the branded azure square. The app name is configurable and renders
  in `--font-logo` (Raleway).
- `navItems` are app-specific. Use `visible: false` for simple gating and
  `active: true` for the current route. The shared app launcher active state is
  driven by `currentServiceId`.
- `layout="side"` renders a vertical 16rem rail instead of the top bar; it
  reads the same `navItems` plus per-item `icon` (a node; an HTML/SVG string for
  the vanilla build) and `section` (heading — consecutive same-section items are
  grouped; ungrouped items stay in place). Sections are ignored in `top`. The
  rail collapses to the shared hamburger drawer on mobile.
- `badge` puts a count or short tag after an item's label in either layout
  (offers waiting, unread messages); `0`, `''` and `undefined` show nothing.
  Give it a `badgeLabel` ("2 offers waiting") so screen readers hear what the
  number means, and a `badgeTone` (`primary` default, `neutral`, `success`,
  `warning`, `error`). While the phone menu is closed, the menu button carries
  a dot when any visible item has a badge. Same options in the vanilla build.
- Following a nav link closes the phone menu (a client-side route change keeps
  the nav mounted, so it would otherwise stay open over the new page).
- `closeMenuOnOutsideClick` (default `false`) also closes the phone menu when
  the user taps anywhere outside the nav. Same option in the vanilla build.
- `linkComponent` (React only) routes in-app links (brand, nav items, primary
  action, auth actions) through your router's link for client-side navigation —
  `({ href, ...props }) => <Link to={href} {...props} />`. External items always
  fall back to a plain anchor. The vanilla build always emits anchors.
- Theme: with no `theme` prop the nav follows the system (or `defaultTheme`)
  until the visitor uses the toggle, then saves the choice in localStorage under
  `rsc:theme` and restores it on later visits, over `defaultTheme`. Passing
  `theme`, or `applyThemeToDocument={false}`, means the app owns it: nothing is
  read or saved, so persist it from `onThemeChange`. The nav applies a saved
  theme when it mounts; to avoid a flash before that, add to `<head>`:
  `<script>try{const t=localStorage.getItem('rsc:theme');if(t==='light'||t==='dark')document.documentElement.dataset.theme=t}catch{}</script>`.
  Same behavior in the vanilla build, where `setTheme()` also saves.
- `authState="none"` hides all auth controls. `authState="anonymous"` shows
  sign-in/sign-up controls. `authState="authenticated"` shows the profile menu.
- Auth URLs default to `/login`, `/signup`, and `/logout`; override with
  `signInAction`, `signUpAction`, or `signOutAction`. Use `onSignOut` only when
  sign-out must run in JavaScript.
- The 9-box launcher is shown only for authenticated users and only when at
  least one service is visible.

Default `readySetCloudServices` manifest:

| id | App | URL |
| --- | --- | --- |
| `readysetcloud` | Ready, Set, Cloud | `https://readysetcloud.io` |
| `booked` | Booked | `https://booked.readysetcloud.io` |
| `outboxed` | Outboxed | `https://newsletter.readysetcloud.io` |
| `bootcamp` | Bootcamp | `https://bootcamp.readysetcloud.io` |
| `olivias-garden-foundation` | Olivia's Garden Foundation | `https://oliviasgarden.org` |

## Drawer

Edge-docked panel for secondary surfaces an app wants within reach but not in
the way — filters, activity feeds, help, debug tools. The tab is part of the
component: it stays on screen when the panel is parked, and the two slide
together.

```tsx
import { Drawer } from '@readysetcloud/ui';

<Drawer side="right" tabLabel="Filters" tabIcon="⚙" title="Filters">
  <FilterForm />
</Drawer>
```

- **Side and placement.** `side` docks it to any edge; `align` (`start`,
  `center`, `end`) slides the tab along that edge so several drawers can share
  one side without colliding. `size` is the panel's width (left/right) or
  height (top/bottom) — it clamps to the viewport so the tab is never pushed
  off screen.
- **State.** Uncontrolled by default (`defaultOpen`). Pass `open` +
  `onOpenChange` to drive it from app state — e.g. to close it on route
  change, or to open it from a toolbar button with `hideTab`.
- **`modal`.** Adds a scrim, locks body scroll, keeps Tab inside the drawer,
  and lets Esc close from anywhere. Without it the drawer is a peer of the
  page: Tab walks out normally and Esc only closes while focus is inside, so
  it can't swallow an app's own Esc handling.
- **Contents.** Children render inside `.drawer-body`, which is padded and
  scrollable. Because it scrolls, a popover or dropdown rendered in it gets
  clipped — portal those to the body, or pass `bodyClassName` to drop the
  padding / set `overflow: visible` when the contents don't scroll.
- **Tab and title.** `tabLabel` is optional: omit it with `tabIcon` for an
  icon-only tab (it takes its name from `aria-label` or a string `title`), or
  with `hideTab` when a toolbar button drives `open`. `title` adds the header
  and close button; `titleAs` sets its heading level to match the page outline
  (default `h2`).
- **Plain HTML.** Same classes, no React — write the markup and call the
  shipped helper for the behavior:

  ```html
  <div class="drawer" data-side="right" data-align="center" data-state="closed">
    <button class="drawer-tab drawer-tab-primary" aria-expanded="false" aria-controls="filters">
      <span class="drawer-tab-label">Filters</span>
    </button>
    <div class="drawer-panel" id="filters" role="dialog" aria-label="Filters" tabindex="-1">
      <div class="drawer-body">…</div>
    </div>
  </div>
  <script>rscUi.enhanceDrawers();</script>   <!-- ui.global.js -->
  ```

  `enhanceDrawers(root?)` wires every `.drawer[data-side]` under `root` and
  returns controllers (`open`, `close`, `toggle`, `isOpen`, `destroy`); it's
  idempotent, so call it again after injecting markup. Add `data-modal` for
  the scrim, scroll lock, and Tab containment. The same export is available
  to React apps that server-render drawer markup.
- **Class-name collision.** Every root rule is qualified as
  `.drawer[data-side]`, because `.drawer` is a name other CSS (DaisyUI) also
  claims. Keep the data attributes on the element or none of the styles apply.

## Badges / gamification — `import { BadgeChest, createBadgeClient } from '@readysetcloud/ui'`

One badge chest spans every app (keyed on the shared Cognito `sub`). The
rules engine, catalog, and API live in `rsc-core`; this package ships the read
client and the presentational component so every app renders the chest
identically.

```tsx
import { BadgeChest, createBadgeClient } from '@readysetcloud/ui';
import { useAuth } from '@readysetcloud/ui/auth';

const badges = createBadgeClient({
  baseUrl: import.meta.env.VITE_CORE_API_URL, // rsc-core SSM /readysetcloud/api-url
                                              // (prod: https://api.readysetcloud.io/core)
  getToken                                    // from useAuth()
});

const data = await badges.getChest();           // GET /badges/me
<BadgeChest {...data} loading={loading} />;

// record activity from the client (the rules engine decides if it earns a badge):
await badges.recordActivity({ action: 'lesson.completed', service: 'bootcamp' });
```

- `createBadgeClient({ baseUrl, getToken?, fetch? })` → `getChest()`,
  `getCatalog()`, `recordActivity()`. Framework-agnostic (just `fetch`), so the
  vanilla course pages and server code can use it too.
- `BadgeChest` is data-in/render-out — spread the `getChest()` response onto it.
  Pass `loading` for skeletons, `emptyState` to override the "no badges" copy,
  and `showInProgress={false}` to hide locked badges.
- Backend contract, catalog format, and how to add a badge live in the
  `rsc-core` root README.

## Auth — `import { ... } from '@readysetcloud/ui/auth'`

One Cognito user pool for all apps (rsc-core SSM: `/readysetcloud/auth/user-pool-id`, `.../user-pool-client-id`); each app brings its own app client id.

**Setup (required before any auth call):**
```ts
configureAuth({ region: 'us-east-1', clientId: '<app client id>' });
// or an async loader:
configureAuth(async () => (await fetch('/auth-config.json')).json());
```

**React:**
```tsx
<AuthProvider>...</AuthProvider>                    // mount once at root
const { signedIn, user, getToken, signOut } = useAuth();
<RequireAuth fallback={<Navigate to="/login" />}>   // router-agnostic guard
```
- `user` = decoded id-token claims (`email`, `given_name`, `family_name`, `sub`, plus custom claims)
- `getToken()` returns a valid id token, auto-refreshing 60s before expiry — use for `Authorization: Bearer` headers
- Cross-tab sign-in/out sync is automatic (storage events)
- Cross-subdomain SSO across `*.readysetcloud.io` is automatic: the auth core
  mirrors `rsc:auth` into a JS-readable parent-domain cookie named `rsc_auth`
  with `Domain=.readysetcloud.io`, `SameSite=Lax`, `Secure`, and a 30-day max
  age. Do not configure this on `oliviasgarden.org` unless intentionally
  changing its auth boundary. A stronger HttpOnly model requires server-side
  broker/token-exchange support and is not what this package implements today.

**Prebuilt flows** (each renders a complete `AuthCard`; pass your router's links):
```tsx
<LoginForm onSuccess={} onNeedsConfirmation={(email, password?)=>} onPasswordResetRequired={(email)=>}
           logo={} forgotPasswordLink={} signUpPrompt={} />
<SignUpForm onSuccess={} logo={} signInPrompt={} initialConfirmEmail={} initialConfirmPassword={} />
<ForgotPasswordForm onSuccess={} logo={} signInLink={} initialEmail={} startAtReset autoSignIn />
```
Flow behaviors already handled: NEW_PASSWORD_REQUIRED challenge, unconfirmed-account → resend + confirm step (feed `onNeedsConfirmation`'s email/password to `SignUpForm`'s `initialConfirm*` so confirming finishes sign-in), PasswordResetRequiredException → reset code fired + `onPasswordResetRequired` (feed the email to `ForgotPasswordForm`'s `initialEmail` + `startAtReset`), 6-digit code entry with 60s resend cooldown on both confirm and reset steps, optional auto-sign-in after reset, friendly Cognito error copy. `ResendCodeButton` accepts `onResend` (default `resendConfirmationCode`; pass `forgotPassword` for reset codes).

**Core functions** (framework-agnostic, all promise-based): `signIn`, `signUp(firstName, lastName, email, password)` — the pool REQUIRES given/family name — `confirmSignUp`, `resendConfirmationCode`, `forgotPassword`, `confirmForgotPassword`, `respondNewPassword`, `getFreshIdToken`, `signOut`, `readSession`, `isSignedIn`, `claims`, `onAuthChange`.

**Validation** (matches the ACTUAL pool policy — 8+ chars, upper, lower, number, **symbols NOT required**): `validateEmail`, `validatePassword`, `validateName`, `validateCode`, `PASSWORD_REQUIREMENTS`.

## Chat — `import { ... } from '@readysetcloud/ui/chat'`

Streaming chat surface for the AgentCore agent (`@readysetcloud/agent`). On its
own subpath (like `./auth`) so apps that don't render chat don't pull in
`react-markdown` & friends. The app owns auth: it supplies a `getConnectionUrl`
that returns the `wss://` URL plus the bearer subprotocol (AgentCore Inbound
Auth), and the components never import app auth.

```tsx
import { Chat } from '@readysetcloud/ui/chat';
import { useAuth } from '@readysetcloud/ui/auth';

const { user, getToken } = useAuth();
const authed = async (path, body) =>
  (await fetch(`${CORE_API_URL}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await getToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })).json();

// base64url without padding — how AgentCore expects the bearer in the subprotocol.
const b64url = (s) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// 1. Create a session once (optionally set prompt/model), keep the id in state.
const { sessionId } = await authed('/agent/sessions', { systemPrompt, modelId });

// 2. Per (re)connect, return the URL + the Cognito ID token as an OAuth bearer
//    subprotocol. The runtime's inbound JWT authorizer validates it and the
//    runtime reads the verified sub — never pass a user id from the client.
const getConnectionUrl = async (sid?: string) => {
  const { wsUrl } = await authed('/agent/connect', { sessionId: sid });
  const token = await getToken();
  return {
    url: wsUrl,
    protocols: [`base64UrlBearerAuthorization.${b64url(token)}`, 'base64UrlBearerAuthorization'],
  };
};

<Chat sessionId={sessionId} userId={user.sub} getConnectionUrl={getConnectionUrl} title="Assistant" />;
```

`CORE_API_URL` is the rsc-core SSM `/readysetcloud/api-url` value. Creating a
session is where prompt/model are chosen; the deployed runtime is generic and
loads that config by `sessionId`, so behavior changes need no redeploy.

| Export | Purpose |
| --- | --- |
| `Chat` | Drop-in chat surface. Props = `useAgentChat` options + `title?`, `initialQuery?`. |
| `useAgentChat({ sessionId, userId?, getConnectionUrl, autoConnect? })` | Owns connection lifecycle (reconnect/backoff) + streaming state. Build your own UI on it. Returns `suggestions` and `sendReply(reply)` for quick replies. |
| `WebSocketChatClient` | Framework-agnostic transport; takes the injected `getConnectionUrl`. |
| `ChatMessage` | Presentational bubble. Takes `suggestions?`, `onReply?`, `replyDisabled?` to show quick-reply chips. |
| types | `ChatProps`, `UseAgentChat`, `UseAgentChatOptions`, `ChatMessageData`, `ChatMessageProps`, `QuickReply`, `ClientMessage`, `ServerMessage`, `AgentStreamEventBody`, `ConnectionStatus`, `ServerMessageListener`. |

- **Quick replies** need no setup in `Chat`: when the agent sends suggestions they
  appear as buttons under its latest message once the turn completes, and clear
  when the user sends anything. Free text always still works. Tapping one sends
  its `label` as the message, with the whole reply attached as `reply`. They are
  only ever offered in the session, and to the user, they were sent to. On your
  own UI, render `suggestions` under the last agent message and call
  `sendReply(reply)` with one of those items itself; a copy, or one kept from
  before, is ignored. A turn with quick replies alone is a message with empty
  `text`.
- **Changing `userId` reconnects**, since the server takes identity from the
  connection. The transcript, any unsent draft in `Chat`, and any turn in progress
  are cleared, so one user never sees another's conversation. `getConnectionUrl`
  must return the new user's credentials. Changing only `sessionId` keeps the
  transcript and connection.
- Components use the token classes (`card`, `btn-primary`, `btn-ghost`, `input`,
  `text-foreground`, `text-muted-foreground`, `border-border`, `bg-primary-600`,
  `bg-error-100`) — no restyling needed, theme follows the host.
- Markdown bubbles use `prose` classes; they render fine without
  `@tailwindcss/typography`, but add that plugin in the app for richer
  formatting.
- The wire protocol (`chat/protocol.ts`) mirrors `@readysetcloud/agent`'s
  `protocol.ts` (the source of truth) — kept as a local copy so this package
  stays frontend-only with no backend dependency.

## Non-React consumers (hosted assets)

Published to the assets bucket on every rsc-core deploy:

```html
<link rel="stylesheet" href="https://<assets-host>/ui/<version>/styles/index.css">
<script src="https://<assets-host>/ui/<version>/auth.global.js"></script>
<script>
  rscAuth.configureAuth({ region: 'us-east-1', clientId: '...' });
</script>
```
- `ui/<version>/` is immutable (1y cache); `ui/latest/` is a 5-minute pointer
- `styles/tokens.css` alone = variables only (for a site keeping its own components but adopting the palette)
- `auth.global.js` exposes the full core as `window.rscAuth` — same `rsc:auth` contract, so it shares sessions with npm-consuming SPAs on the same origin
- `ui.global.js` exposes the helpers that need JS as `window.rscUi` — `renderSparkline(el, values)` for trend lines and `enhanceDrawers(root?)` to wire drawer markup; everything else in the analytics kit (stat tiles, trend pills, segmented controls, page heroes, status badges) is pure CSS — just use the shipped classes

## Migration playbooks

### concurrency-bootcamp `platform/` (smallest — its code IS this package's ancestor)
1. `npm i @readysetcloud/ui`; import `styles.css`; adopt the Tailwind preset; delete the token blocks from `src/index.css` and color/font config from `tailwind.config.js`.
2. Delete `src/lib/auth.ts`, `src/lib/validate.ts` → import from `@readysetcloud/ui/auth`. Keep `configureAuth(async () => ...)` pointed at `/auth-config.json`.
3. Replace `src/context/AuthContext.tsx` with the package's `AuthProvider`/`useAuth`/`RequireAuth` (RequireAuth here takes a `fallback` node instead of rendering a redirect itself).
4. Replace `src/components/forms.tsx` usage: `AuthCard`→`AuthCard`, `Field`→`Input`, `PasswordField`→`PasswordInput`, `CodeField`→`CodeInput`, `FormAlert`→`Alert variant="error"`, `SubmitButton`→`Button type="submit" loading`, `ResendCodeButton`→same name. Or replace whole pages with `LoginForm`/`SignUpForm`/`ForgotPasswordForm`.
5. Course pages (`js/account.js`): replace its embedded auth logic with the hosted `auth.global.js` when touched — the session contract is identical, so this can be incremental.

### newsletter-service `dashboard-ui/` (biggest win — drops aws-amplify)
1. Install + styles + preset as above. The shipped `.btn-*`/`.card`/`.input` classes intentionally match the app's existing `@layer components` definitions — delete those layers from `src/index.css`, keep app-specific utilities.
2. Replace `src/components/ui/*` equivalents (Button, Input, Card, Modal, Toast, Badge, Loading/Skeleton, EmptyState, Container) with package imports; keep app-specific components (charts, analytics, issues) local.
3. Auth migration OFF amplify: remove `aws-amplify` dep and `src/config/amplify.ts`; rewrite `src/contexts/AuthContext.tsx` on top of `@readysetcloud/ui/auth` (`configureAuth` with the app's client id via env). Derived flags (`isAdmin`, `tenantId`, role checks) come from `claims()`/`useAuth().user` — the same JWT claims amplify was parsing.
4. NOTE: users stay signed in only if the amplify → `rsc:auth` migration reads the existing Cognito tokens; simplest accepted behavior is a one-time re-login. Flag this in the PR.
5. Fix the password copy: the app currently claims special characters are required — the pool does not (`RequireSymbols: false`). Use `PASSWORD_REQUIREMENTS`.

### ready-set-cloud (Hugo)
1. Link `tokens.css` (or full `index.css`) from the hosted assets in `layouts/partials/head.html`.
2. Map theme SCSS variables to the tokens where practical (`$primary-color: rgb(var(--primary-500))` equivalents). Subtle changes only — this site's look is the brand anchor.
3. No auth on this site today; if added, use the hosted `auth.global.js`.

## Developing this package

```bash
cd ui
npm install
npm test          # vitest — auth core + registry + validation
npm run build     # tsup → dist/ (npm ESM+dts) + dist/browser/ (ESM+IIFE)
npm run typecheck
```

Checklist for changes: keep class names stable (apps depend on them) · both light AND dark values for any new token · mobile-first (44px targets, ≥16px inputs) · new colors go through the ramp convention (50–950 + dark inversion) · bump `version` in package.json (deploy publishes hosted assets under it; CI publishes to npm when the version is new).
