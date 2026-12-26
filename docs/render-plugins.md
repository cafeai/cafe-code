# Visual plugins

Cafe imports visual plugins from ZIP archives or, on supported desktops,
from Git. Each package contains a manifest, the visual rules it names and
any artwork and preview cards they need.

For prompt rules, command palette actions and chat panels, use the separate
[server plugin format](behavior-plugins.md) and **Import server ZIP**.
See the [implementation handoff](plugin-behavior-handoff.md) for future
executable extensions and provider integrations.

## Try a plugin

1. Download [Lookout](examples/lookout.cafe-plugin.zip) for a mirrored workspace with live views and animated artwork, [Folio](examples/folio.cafe-plugin.zip) for scoped colors and typography, [Beacon](examples/beacon.cafe-plugin.zip) for reactive chat states, [Harbor](examples/harbor.cafe-plugin.zip) for light and dark palettes, [Signal](examples/signal.cafe-plugin.zip) for a composer pulse, or [Slime](examples/slime.cafe-plugin.zip) for animated meters. Keep the ZIP intact.
2. Open **Settings → Plugins → Import plugin ZIP** and select the ZIP. Try the sample controls. **Play** simulates the selected card's state without sending a message. Plugins without cards get a sample slider at 88%.
3. Choose **Install**, then turn on the switch to apply the effect across the app.

Cafe keeps the validated render data on this device. You can move or delete
the ZIP. To update a plugin, import a new ZIP with the same ID and choose
**Replace**. The replacement keeps its place in the list and starts off.
**Cancel** keeps the installed version and its switch unchanged. Previously
installed plugins continue to work.

Combine a theme with independent effects or use just one tweak. Cafe applies
one enabled dark preset first, then visual rules in library order. For the
same target and state, later declarations take precedence. Layers stack in
order. Palettes follow **Appearance** and leave saved preferences intact.
Progress layers work independently in either mode.

**Reset this page** disables all plugins and keeps the installed copies.
To remove a copy, select the trash icon and confirm **Remove**. Workspaces
on this device share the selection. Other devices need their own import.

## Recover the desktop from a terminal

If a theme hides Settings or breaks the layout, start the **same Cafe build
and profile** with one recovery flag. From a built source checkout, turn
off Lookout with the first command or disable every visual plugin with the
second.

```sh
corepack yarn workspace @cafecode/desktop start --cafe-disable-plugin=lookout
corepack yarn workspace @cafecode/desktop start --cafe-disable-plugins
```

The `cafe-code` desktop launcher and desktop executable take the same flags.
Use a graphical session. Source launches target Debug. A running owner receives
the request over its single-instance channel and updates connected windows.
On cold start Cafe applies recovery before the first renderer loads. Both paths
keep installed packages, other preferences and provider sessions intact.

Use one flag per invocation. A secondary launch has no save acknowledgement.
Check the switches in **Settings → Plugins** on the affected desktop.
Recovery can disable an unreadable plugin snapshot. A corrupt preferences
file itself requires separate repair. Browser-only clients store their own
selection and do not receive desktop changes.

## Manage plugins from a chat

When **Settings → Agents → Let agents manage Cafe** is on, give a Cafe
agent the plugin ZIP and ask it to install or replace the theme on the host
desktop. For example, “Install the supplied ZIP and turn it on. Leave my
other plugins alone.” Each change checks the installed revision. See the
[desktop plugin tools](cafe-mcp.md#manage-desktop-visual-plugins).

## Write a stylesheet

Start with [Lookout’s editable source](examples/lookout/) or put just these
two files together in a ZIP. Save the manifest as `manifest.json`.

```json
{
  "format": 2,
  "visualApi": 1,
  "id": "northern-lights",
  "version": "1.0.0",
  "name": "Northern lights",
  "contributes": { "stylesheet": "theme.css" }
}
```

Save this as `theme.css`. The sidebar and Tasks rail swap sides. A running
turn lights up the composer. On small screens the message corners shrink.

```css
@layout {
  sidebar: right;
  rail: left;
  composer: top;
}

app {
  --local-aurora: #11705d;
  --radius: 0.85rem;
}
@dark {
  app {
    --local-aurora: #86efd4;
  }
  @syntax {
    keyword: #ffa476;
    comment: #96b8b0;
  }
  @atrium {
    tint: #75c8bd;
  }
}

chat sentMessage {
  border-radius: 1rem 1rem 0.25rem 1rem;
  background: color-mix(in srgb, var(--local-aurora) 10%, var(--card));
}
composer:running {
  border-color: var(--local-aurora);
  animation: breathe 2s ease-in-out infinite alternate;
}
@keyframes breathe {
  from {
    box-shadow: 0 0 0 transparent;
  }
  to {
    box-shadow: 0 0 12px var(--local-aurora);
  }
}
@media (max-width: 480px) {
  chat sentMessage {
    border-radius: 0.5rem;
  }
}
```

```sh
zip ../northern-lights.cafe-plugin.zip manifest.json theme.css
```

### Selectors and the cascade

- Write a [public target](#visual-rules), optionally preceded by one [container](#theme-tokens-and-scope). `app` and `:root` mean the current surface. Add a [state](#reactive-states) such as `:focus`, `:running`, `:approval` or `:selected`. Group selectors with commas. Use `::before` and `::after` for pointer-transparent decoration. Cafe supplies empty content and absolute positioning. Give the host `position: relative` when it needs to anchor these decorations.
- Use `@light` and `@dark` or `@media (prefers-color-scheme: dark)` to follow Cafe's selected scheme. You can nest one `min-width` or `max-width` query in integer `px` or `rem` with one scheme. Width is measured against the viewport.
- Use ordinary CSS declarations for color, gradients, shadows, type, spacing, grid, flex, order, sizing, transforms, masks, filters and transitions. Set semantic variables such as `--primary` and `--font-mono` using [the token list](#theme-tokens-and-scope). Give private variables a `--local-` prefix. Cafe scopes them, artwork, view IDs and keyframe names to the plugin and preview. The [parser](../packages/shared/src/renderPluginStylesheet.ts) lists supported properties and functions.
- A package may also contribute `visuals.json`. The stylesheet follows that package’s palette and JSON styles. Normal CSS specificity applies. Later plugins win equal-specificity ties. The host owns DOM selectors and resolves artwork locally. Unknown targets, unrecognized properties, missing assets, arbitrary selectors, imports, URLs, escapes and `!important` fail validation. The browser handles the final CSS value grammar. Check computed results in both schemes.
- A sheet allows 48 KiB of UTF-8, 256 expanded selectors, 16 selectors per group, 64 declarations per block, 512 characters per value and 1,536 expanded declarations. A Git update changing the set of scopes, CSS properties, layout, view shapes or adapter roles requires review.

### Layout and rendering adapters

| Rule      | What it controls                                                                                                                                                                                                                                                                                                                                            |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@layout` | Place `sidebar` and `rail` at `left` or `right`, and `composer` at `top` or `bottom`. Each field is optional. Later plugins override only the fields they supply. The desktop moves existing controls and mirrors their resize handles. Narrow navigation keeps its left drawer. Touch keyboards keep the bottom composer. File preview stays on the right. |
| `@syntax` | Change Pierre/Shiki syntax colors for Markdown fences and source previews. Use six-digit hex for `background`, `text`, `comment`, `string`, `number`, `constant`, `namespace`, `keyword`, `variable`, `punctuation`, `parameter`, `function`, `type`, `operator`, `decorator`, `special`, `attribute`, `regexp`, `escape`, `inserted` and `deleted`.        |
| `@atrium` | Set `tint` to a six-digit hex color for the Task Atrium canvas. Disabling the override returns to the saved accent.                                                                                                                                                                                                                                         |
| `app`     | Set `--chart-1` through `--chart-6` to relay chart colors to visualization frames.                                                                                                                                                                                                                                                                          |

Keep `@layout` at the top level. Put `@syntax` and `@atrium` at the top level
or in a scheme. Syntax colors follow Pierre's existing color groups so
cached content updates in place. Light parameters share punctuation.
Diff fences use `inserted` and `deleted` for the string and special groups.

### Artwork and motion

Use `art(id)` in backgrounds, masks and keyframes on any target. Reference
a vector from `visuals.art` or add a manifest contribution such as
`"images": [{ "id": "cloud", "file": "art/cloud.webp" }]` beside `stylesheet`.
Both forms share the same ID space. Use up to 16 single-frame VP8 WebP files,
each at most 48 KiB and 1024 × 1024. A vector can set `"stretch": true`
to fill a panoramic surface without preserving its original proportions.
The legacy dark preset keeps its own smaller title strip limit.

```css
sidebar {
  background: art(cloud) center / cover no-repeat;
}
composer {
  position: relative;
}
composer::after {
  top: 0.3rem;
  right: 0.5rem;
  width: 2rem;
  height: 1rem;
  background: art(cloud) center / contain no-repeat;
  animation: drift 6s ease-in-out infinite alternate;
}
@keyframes drift {
  from {
    transform: translateX(-4px);
  }
  to {
    transform: translateX(4px);
  }
}
```

Use one animation per declaration with the keyframe name first, up to
32 sequences and 256 frame blocks. Specify `from`, `to` or percentages.
Declare the resting pose outside keyframes. Cafe skips authored transitions
and animations under reduced motion, pauses animations according to its
background setting and omits the stylesheet under forced colors.

### Custom views

Define `views` in the file named by `contributes.visuals`. Each view
mounts in the navigation `sidebar`, at the head of a `chat`, in the
`composer` dock or inside the Tasks `rail`. A title makes a collapsible
group. Omit it to render the parts directly. Each placement has a bounded
scroll region. Use a grid or flexbox on `view#id` to lay out its parts.

```json
{
  "views": [
    {
      "id": "watch",
      "placement": "chat",
      "parts": [
        { "id": "clock", "type": "time" },
        { "id": "status", "type": "activity", "idle": "Ready", "running": "Working" }
      ]
    }
  ]
}
```

```css
view#watch {
  display: flex;
  align-items: center;
  gap: 1rem;
}
view#watch .clock {
  font-variant-numeric: tabular-nums;
}
view#watch .status:running {
  color: var(--primary);
}
```

A plugin can supply eight views with 1–24 parts each. Use distinct IDs in
each scope, following the artwork ID convention. Set `collapsed` to
`true` to start a titled view closed. Checkmarks and disclosure state
belong to the mounted view. They reset when it unmounts.

| Part type                  | Fields and behavior                                                                                                                    |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `heading`, `text`, `check` | Plain `text` of up to 100 characters. A check toggles locally. Use a selector like `view#kit .test:checked` to style a completed item. |
| `date`, `time`             | Local calendar date or clock in the interface locale. All clocks share one minute tick.                                                |
| `activity`                 | `idle` and `running` labels up to 40 characters each. Available in chat, composer and rail. The sidebar has no enclosing turn.         |
| `art`                      | Drawing or image ID in `art` and optional `alt` text.                                                                                  |
| `meter`                    | A short `label` and a fixed `value` from 0 to 100.                                                                                     |

To show your view in a [preview card](#author-a-preview), include
`{"type":"view","id":"watch"}` in its blocks and set `simulate` to
`"prompt"` for an activity label. Lookout shows a complete
[view definition](examples/lookout/visuals.json),
[stylesheet](examples/lookout/theme.css) and
[preview](examples/lookout/preview.json).

## Make a JSON plugin

Start with a folder containing two files. This example squares the corners
of sent messages in both light and dark mode.

Save the following as `manifest.json` at the root of the folder.

```json
{
  "format": 2,
  "visualApi": 1,
  "id": "square-messages",
  "version": "1.0.0",
  "name": "Square messages",
  "contributes": { "visuals": "visuals.json" }
}
```

Save the rules in `visuals.json` alongside the manifest.

```json
{ "styles": [{ "target": "sentMessage", "radius": 3 }] }
```

From that folder, create a new ZIP and import it in Settings.

```sh
zip ../square-messages.cafe-plugin.zip manifest.json visuals.json
```

For a Git repository dedicated to one plugin, you can package the committed
files with `git archive --format=zip --output=../theme.cafe-plugin.zip HEAD`.
Cafe also accepts one enclosing directory, as in a GitHub source ZIP.

### Package rules

- Use package `format` 2, `visualApi` 1 and a numeric `major.minor.patch` version. Keep the same ID across versions. IDs start with a lowercase letter and contain up to 64 lowercase letters, digits or hyphens. Keep the name and optional description on one line, up to 64 and 240 characters respectively.
- Under `contributes`, point at one or more files using `visuals`, `stylesheet`, `images`, `progressFill` and `darkTheme`. Add an optional `preview` path beside `contributes`. All paths start at the package root. Use each data file exactly once. See the editable [Harbor](examples/harbor/), [Signal](examples/signal/) and [Slime](examples/slime/) folders.
- Use lowercase letters, digits, hyphens and underscores in names, starting with a letter or digit. Use UTF-8 `.json` for data, UTF-8 `.css` for stylesheets and `.webp` for images. Root documentation may include `README.md`, `LICENSE`, `CHANGELOG.md` and `.gitignore`. Omit OS metadata, links, scripts and unused files. Cafe checks paths and reads entries in memory.
- Use a single unencrypted classic ZIP with stored or Deflate entries. The archive and expanded contents each have a **128 MiB** limit. Include at most 256 entries counting directories, 8 MiB per file, and 16 KiB each for the manifest and preview. The compact render data must fit in 1 MiB. MCP also has a separate request limit.

### Visual rules

Cafe maps the following names to components. The names are the public
contract. A change to a React component or CSS class needs only a host
mapping update. The [schema](../packages/shared/src/renderPluginVisuals.ts)
checks all contributions before Cafe renders them.

| Area         | Targets                                                                                                                                                                                                                 |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace    | `app`, `sidebar`, `sidebarContent`, `sidebarHeader`, `sidebarFooter`, `sidebarGroup`, `sidebarItem`, `titleBar`, `deskTab`, `chat`, `filePreview`                                                                       |
| Conversation | `messages`, `composerDock`, `timeline`, `sentMessage`, `attachment` (images), `assistantMessage`, `toolCard`, `composer`, `activity`                                                                                    |
| Markdown     | `heading`, `link`, `blockquote`, `code`, `inlineCode`, `table`, `tableHeader`                                                                                                                                           |
| Tasks        | `rail`, `railSpace`, `task`, `usage`                                                                                                                                                                                    |
| Settings     | `settings`, `settingsCard`, `settingsNavIndicator`                                                                                                                                                                      |
| Controls     | `field`, `button`, `primaryButton`, `outlineButton`, `ghostButton`, `badge`, `switch`, `switchThumb`, `checkbox`, `radio`, `toggle`, `keycap`, `segment`, `slider`, `sliderThumb`, `scrollThumb`, `progress`, `spinner` |
| Overlays     | `menu`, `menuItem`, `dialog`, `drawer`, `commandPalette`, `commandItem`, `popover`, `tooltip`, `toast`                                                                                                                  |

In the file named by `contributes.visuals`, use any combination of the following contributions.

- **palettes** takes one entry per supported `scheme`, either `light` or `dark`. The `colors` object contains `canvas`, `panel`, `card`, optional `sidebar`, `text`, `muted`, `accent` and `highlight`. Use opaque six-digit hex colors. Every text and accent color needs 4.5 to 1 contrast against every surface in the declared direction. See [Harbor](examples/harbor/).
- **styles** accepts up to 64 rules. Each needs a `target` and a property to change. Set `background` to a paint (see below), `foreground` to an opaque hex color, `border` or `glow` to a hex color, and `radius` to 0–32 CSS pixels. Use `edge` with a `side`, `size` of 1–6 and `color` for an inset stripe. Available `font` values are `rounded`, `system`, `sans`, `mono` and `serif`. A `pattern` names `art`, a tile `size` of 8–1024 pixels and optional `repeat` of `tile`, `once`, `horizontal` or `vertical`. Test custom styles for readability in each supported mode.
- **art** accepts up to 64 drawings. Each has a unique `id`, `width` and `height` of 1–1024, optional `pixel` for crisp edges and 1–64 `paths`. Use the two- or four-element path tuples in [Drawing symbols](#drawing-symbols). Only flat paths are accepted here. The total drawing budget is 131,072 units, charging 96 plus path length per path. Drawing IDs and icon names start with a lowercase letter and contain up to 48 lowercase letters, digits or hyphens.
- **icons** accepts up to 96 replacements. For example, `{"name":"paperclip","art":"leaf"}` paints the attachment icon using the drawing's alpha mask. The existing button keeps its color, label and action.
- **layers** places up to 16 inert drawings. Each specifies a `target`, `art` ID, and `size` in pixels. Use `sentMessage`, `toolCard`, `composer`, `settingsCard` or `titleBar` with a size of 4–64 and `x` and `y` offsets of up to ±32. The task list's unused `railSpace` permits 4–256 and offsets up to ±128. Set `anchor` to `center`, a side, or a corner such as `top-right`. Offsets move the center of the art right and down. Set `opacity` from 0 to 1. Cafe clips overflow and leaves input handling to the host.

Styles, layers and icons may specify `scheme`. Omit it for both modes.

### Theme tokens and scope

Use `tokens` inside a style to change the values Cafe components use for
their own paint. Set them on `app` for the whole interface or on a smaller
target for its subtree. A style can also reuse the current value of a
color role without knowing which palette supplied it. Here the composer
gets a separate accent and only its primary buttons use the square shape.
See [Folio's editable files](examples/folio/) for a full two-mode example.

```json
{
  "styles": [
    { "target": "app", "tokens": { "radius": 6, "font-sans": "rounded" } },
    {
      "target": "composer",
      "scheme": "light",
      "tokens": { "primary": "#195c67", "primary-foreground": "#ffffff" }
    },
    { "target": "primaryButton", "within": "composer", "radius": 0 },
    { "target": "deskTab", "state": "selected", "foreground": { "token": "primary" } }
  ]
}
```

Choose one optional `within` container per style. Supported containers are
`sidebar`, `titleBar`, `chat`, `timeline`, `sentMessage`, `assistantMessage`,
`toolCard`, `composer`, `filePreview`, `rail`, `settings`, `settingsCard`, `menu`,
`dialog`, `popover`, `drawer` and `commandPalette`. The target must be a
descendant. A menu drawn in an overlay has its own surface even if a chat
button opened it. A rule with no matching elements has no effect.
The button and menu item targets exclude destructive variants.

The [token schema](../packages/shared/src/renderPluginTokens.ts) accepts
up to 256 assignments across the 64 styles. Use the following names exactly.

| Purpose              | Tokens                                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Surfaces             | `background`, `app-chrome-background`, `sunken`, `card`, `raised`, `popover`, `cafe-sidebar-surface`                                                            |
| Reading              | `foreground`, `chat-foreground`, `card-foreground`, `popover-foreground`, `muted-foreground`, `subtle-foreground`, `disabled-foreground`                        |
| Controls             | `primary`, `primary-foreground`, `secondary-foreground`, `accent-foreground`, `ring`, `cafe-sidebar-accent`                                                     |
| Indicators           | `info`, `success`, `warning`, `status-attention`, `status-done`, `status-error` and each one's `-foreground` companion, plus `status-running` and `status-idle` |
| Tints                | `secondary`, `muted`, `accent`, `input`, `border`, `border-subtle`, `border-strong`, `sidebar-accent-surface`                                                   |
| Charts               | `chart-1` through `chart-6`                                                                                                                                     |
| Typography and shape | `font-sans`, `font-mono`, `radius`                                                                                                                              |

- Colors take `#RRGGBB`. Tints also take `#RRGGBBAA`. Set `background`, `border`, `glow` or `edge.color` on a style to `{ "token": "primary" }` or any other color role. The style's `foreground` accepts opaque roles only. References read the value at the target, including overrides from other enabled themes. Token definitions themselves take literal values.
- Use any of the five font presets or a local family and a fallback, such as `{ "family": "IBM Plex Mono", "fallback": "mono" }`. Use up to 64 letters, numbers, spaces, periods, underscores or hyphens, starting with a letter or number. Cafe downloads no fonts.
- The `radius` token sets the base radius at 100% interface size (0–32). Cafe scales it with the interface and adjusts individual corners by component size. A direct style `radius` sets that target's exact CSS pixel value.
- A palette supplies defaults first, followed by that plugin's styles. More specific scopes and states take precedence. For equal specificity the last matching declaration wins. Test the resulting combinations in both modes. Palette contrast validation cannot predict every scoped combination.
- A Git update that changes the set of styled targets, containers, states, schemes or token names requires a new review. Older Cafe builds reject rules with unknown keys. Existing packages keep their original format.

### Reactive states

Set `state` on a style or layer. The existing `hover`, `focus` (including
descendants), `running` and `idle` rules work unchanged. Keep `visualApi` at `1`.
Existing plugins need no edits. Older Cafe versions reject packages that
name states they do not recognize.

Control states include `selected` (active sidebar rows and selected tabs),
`checked` (switches and checkboxes), `pressed` (held buttons and toggles),
`disabled` and `highlighted` (the current menu or command item). These
follow the control's own state and need no chat subscription.

Try [Beacon](examples/beacon.cafe-plugin.zip) or edit its [source](examples/beacon/).
These two rules add an amber edge while an approval is pending and a green
border when work finishes.

```json
{
  "styles": [
    {
      "target": "composer",
      "state": "approval",
      "edge": { "side": "top", "size": 3, "color": "#ffab40" }
    },
    { "target": "composer", "state": "completed", "border": "#22c58b" }
  ]
}
```

| State          | When it applies in the current chat                                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `focus-mode`   | Desk is showing this one chat in Focus. This can overlap turn activity. The original `focus` state still follows keyboard or pointer focus within a control.  |
| `connecting`   | Cafe is connecting to the provider for this chat.                                                                                                             |
| `responding`   | The current turn is streaming an assistant reply.                                                                                                             |
| `compacting`   | Context compaction is in progress. Providers that only announce completion can trigger a short pulse.                                                         |
| `resting`      | The active turn is waiting on a provider sleep operation.                                                                                                     |
| `steering`     | A message is pending delivery to the running turn.                                                                                                            |
| `subagents`    | This chat has active subagents.                                                                                                                               |
| `background`   | A provider task is running in the background, even if the foreground reply has ended.                                                                         |
| `stopped`      | The latest turn was interrupted without an error.                                                                                                             |
| `approval`     | An approval request is still open.                                                                                                                            |
| `question`     | A user question is pending, including a nonblocking one.                                                                                                      |
| `reasoning`    | The provider reports a public reasoning summary in progress on the active turn.                                                                               |
| `tool`         | A foreground tool is active on that turn. A rest, compaction or detached background job does not count.                                                       |
| `completed`    | The latest turn finished successfully and no more work, approval or question is pending. For `target: "task"`, each finished plan step matches independently. |
| `error`        | The latest turn failed or the chat has an error. An ordinary Stop does not count. Starting a new turn clears the previous result.                             |
| `quotaWarning` | A current account allowance has 10% or less remaining. This excludes the context window, credits and spend limits.                                            |

These states can overlap. For example, `running`, `tool` and `approval` can
all match at once. Put specific overrides after general rules. Each pane
and its Tasks rail follow their own chat. Global targets such as the sidebar
and Settings cannot use chat states. Cafe exposes only the state names,
never prompts, summary text, tool arguments or account details.

Quota warnings use existing readings only. Stale or disconnected readings
do not trigger a warning. Warnings expire at reset or after five minutes
without a refresh. Gemini uses the selected model's allowance group. Claude
uses its scoped quota report while the rail or usage popover is open.

Layers accept `transition` (0–3 seconds to fade between states) and
`animation`. Supply `seconds` from 0.25 to 120 and 2–64 equally spaced
`frames`. Each frame can override `art`, `x` and `y` (±128 pixels), `rotate`
(±360 degrees), `opacity` or `scale` (0.1–3). The default loop returns to
the initial frame. Use `repeat: false` to hold the last frame. Choose `ease`,
`linear` or `steps` for `easing`. The total is capped at 256 frames per
plugin. Reduced motion uses the base drawing and switches states directly.
Forced colors skips the visual rules. [Signal](examples/signal/)
is a complete example.

### Author a preview

Set `preview` in the manifest to a path such as `preview.json`. This file uses `format` 1, an optional six-digit
`accent` and 1–4 `cards`. Give each card a unique `id`, `title`, `surface`
(`chat`, `rail` or `panel`) and 1–6 `blocks`. Use `simulate` set to `prompt`
to add Play and Stop controls for a reactive card. To preview a specific
state, set `simulate` to one of the state names above, such as
`"approval"`. Include a matching style or layer and a block that shows its
target. Play also turns on `running` except for connection, detached
background work, stop, completion, error and quota previews. The activity
block shows its `running` label while playing. Each card owns its simulated
state and slider values. Play never sends a prompt or checks an account.

| Block `type`         | Content                                                                           |
| -------------------- | --------------------------------------------------------------------------------- |
| `view`               | A view `id` from this plugin                                                      |
| `heading`, `caption` | Plain `text`                                                                      |
| `activity`           | `idle` and `running` labels for a simulated prompt                                |
| `frame`              | `title`, `text` and a `style` of `sent`, `tools`, `composer` or `settings`        |
| `palette`            | Color samples from the supplied palette                                           |
| `companion`          | A single instance of the supplied companion or `railSpace` artwork on a rail card |
| `meter`              | `label`, integer `value` from 0 to 100 and optional `adjustable`                  |

A progress-only plugin uses panel cards containing at least one meter,
with optional headings and captions. See the two complete preview definitions
in [Harbor](examples/harbor/) and [Signal](examples/signal/).

### Progress layers

The file named by `contributes.progressFill` contains an array of 1–16 layers. Cafe paints them in
array order, with later layers on top. Multiple enabled plugins follow
installation order. A device can hold 16 plugins. The combined budget across
enabled plugins is 32 progress and visual layers. A short or empty fill clips its artwork to the available space.

| Field             | Meaning                                                                                                                                                                                                                |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paint`           | Required. Use a hex color (`#RRGGBB` or `#RRGGBBAA`) or a gradient.                                                                                                                                                    |
| `darkPaint`       | Optional paint for dark mode. Defaults to `paint`.                                                                                                                                                                     |
| `shape`           | `"pill"` (default), `"rect"`, `"ellipse"`, or a polygon of 3–64 `[x, y]` points in percentages of the layer.                                                                                                           |
| `area`            | `"bar"` (default) uses the filled rectangle. `"edge"` uses the space below it, for example for drips.                                                                                                                  |
| `x`, `y`          | Horizontal center and top edge, in percentages from 0 to 100. Defaults are 50 and 0.                                                                                                                                   |
| `width`, `height` | Width from 1 to 400 and height from 1 to 100. Both default to 100. Bar dimensions are percentages of the filled rectangle. Edge dimensions are percentages of the reserved depth, with width capped at the fill width. |
| `minWidth`        | Hide this layer below a filled width of 0–200 rem. Defaults to 0.                                                                                                                                                      |
| `animation`       | Optional looping movement, described below.                                                                                                                                                                            |

Gradients take 2–8 evenly spaced `colors`. Use `"kind": "linear"` with
`angle` in degrees from −360 to 360, or `"kind": "radial"` with center
coordinates `x` and `y` in percentages.

### Animation

Use an integer `seconds` from 1 to 60 and an array of 2, 3, 4, 6, 8 or 12
`frames`. Cafe gives each interval the same duration and returns to the first
frame at the end. An optional `offset` from 0 to 60 seconds starts the
animation partway through the loop. Motion follows Cafe's shared 24 Hz beat.

Each frame can set `x` and `y` (−200 to 200 percent of the layer's own size),
`scaleX` and `scaleY` (0–3), `rotate` (−360 to 360 degrees), and `opacity`
(0–1). Omitted frame fields use zero movement, unit scale and full opacity.
Bar layers pivot around their center. Edge layers pivot at the top.
Reduced motion keeps the first frame still. **Animate while unfocused** in
Appearance also applies to plugins.

### Dark theme preset

Set `contributes.darkTheme` to a file such as `theme.json`. This example
uses one drawing for the spinner and corners.

```json
{
  "palette": "palette.json",
  "symbols": ["stars.json"],
  "wallpaper": "diamond-grid",
  "toolCorners": ["star", "star", "star", "star"],
  "composerCorners": ["star", "star", "star", "star"],
  "spinner": "star"
}
```

Save the colors in `palette.json`.

```json
{
  "canvas": "#0d0b17",
  "panel": "#161320",
  "card": "#201c2f",
  "text": "#faf9ff",
  "muted": "#bcb6d3",
  "accent": "#bfafff",
  "highlight": "#ffc3ed"
}
```

Save the named symbol sheet in `stars.json`. Each pair gives a unique
name and an array of drawing marks. Sheets load in the order listed.

```json
[["star", [["#cabaff", "M12 0Q13 11 24 12Q13 13 12 24Q11 13 0 12Q11 11 12 0Z"]]]]
```

Each corner list gives the top left, top right, bottom left and bottom right
symbols in order. Corners and the running indicator use a 24 × 24 surface.
Wallpaper accepts `"grid"`, `"diamond-grid"` (45 degrees), or a symbol and
drawing dimensions such as `["star", 160, 128]` (24–2048 units per side).
Cafe puts a solid surface behind Markdown tables.

The following theme options are available.

- Adding `"sidebar": "#040408"` in the palette file gives the left sidebar its own surface color. It defaults to the panel color.
- `"sidebarStars": ["stars", 320, 448]` uses a drawing named `stars` as a repeating star field with a 320 × 448 drawing surface. The existing Off, Still, Drift and battery preferences apply. On phones the drawer uses a stationary tile when stars are enabled.
- `"cornerSparkle": "glint"` uses a drawing named `glint` for a staggered glint over each 24 × 24 corner. The host controls the timing, pauses background decoration with the window preference and hides glints when reduced motion is requested.
- `"railCompanion": { "body": "rest", "foreground": "paws", "dream": "dream", "badge": "badge" }` decorates the Tasks sidebar. Draw the breathing body and stationary foreground on matching 44 × 30 canvases, with paws near the bottom edge. The 8 × 8 dream symbol floats above the right side. Cafe reuses the 24 × 24 badge beside the Tasks heading and as staggered sparkles around the companion. The sparkles and drifting `sidebarStars` field follow the Sidebar stars setting, including Pause on battery. The companion stays above the usage panel while the tasks scroll. Background animation and reduced motion preferences apply.
- `"titleBar": "art/title.webp"` loads a single opaque lossy WebP image. Use a simple RIFF container with one VP8 chunk, no animation or metadata, up to 1024 × 256 pixels and 9,216 bytes. Cafe scales this strip to the chat header height, repeats it horizontally and shades the title and controls.
- `"chrome": "pixel"` draws symbols with crisp edges and applies Cafe's pixel icons, buttons and frames. Provider logos keep their own artwork.
- `"typeface": "rounded"` asks for a local rounded font. `"typeface": "system"` uses the system UI font. Availability varies by device. Both keep the separate monospace font for code.
- `"spinnerMotion": "sweep"` uses the spinner symbol as a stationary alpha mask. A highlight moves behind it on Cafe's shared beat. Draw opaque dots around a transparent center for a ring. With reduced motion the highlight stays still. By default Cafe rotates the entire symbol on active chats, tasks and composer status.

### Reacting to a running turn

Set `railCompanion.running` to an object with three paths. Each file contains
an array of drawings on 52 × 52 surfaces. Place the 44 × 30 resting body at
(4, 22) and keep the stationary foreground separate. Cafe follows the local
chat's running state. The plugin receives no messages or provider events.

| Key     | Drawings | Use                                                                               |
| ------- | -------- | --------------------------------------------------------------------------------- |
| `wake`  | 13       | Move from resting to fully awake over one second.                                 |
| `awake` | 4        | Add a glance, partially closed eyes, a blink and a twitch during the active loop. |
| `sleep` | 4        | Replace wake frames 5–8 on the way back, in order from sleepier to more alert.    |

The transition can reverse in place. Reduced motion uses the first or last
wake pose immediately. The poses and their strip count as 22 symbols.

### Keeping the companion visible

The task cards and the companion share one continuous `sidebarStars` background.
Scrolling or adding tasks leaves the star field in place. A full task list
leaves room for a compact companion above the usage meters.
To give it a different expression, set `railCompanion.pressed` to three symbol
names such as `["hold", "glance", "blink"]`. Draw each 52 units wide. The
height defaults to 36. Use `railCompanion.pressedHeight` to choose an integer
from 24 to 42 for all three frames. The task list can extend to the top edge
of the drawing. The 44 × 30 foreground stays centered along the bottom, so
paws can stay on the ledge across poses. The compact drawing overrides
sleep and running while space is tight. Reduced motion shows only
the first frame. When the list recedes, Cafe resumes the current turn's pose.
Omit `pressed` to keep the usual companion in a taller strip.

### Drawing symbols

Each of the 1–64 symbols has 1–64 marks painted in order. A mark can be

- `[fill, path]` or `[fill, path, stroke, width]`. Paints use six or eight hex digits after `#`. Use `"none"` for an unfilled outline. Line width ranges from 0.1 to 24.
- `[earlierSymbolName, x, y, scale, degrees]`. Cafe scales, rotates around the symbol's origin, then places it. Use offsets from −2048 to 2048, scale from 0.01 to 4 and rotation from −360 to 360.

Path data starts with `M`. Use one explicit SVG command per segment, with
spaces between numbers. The supported commands are `M L H V Q C A Z` and
their lowercase forms. Keep values within ±4096, with up to four decimal
places and a maximum of 2048 characters per path. Reuse can nest six symbols
deep. To bound expansion, each placement costs 80 plus the referenced
symbol's cost and each path costs 100 plus its length. A single symbol can
cost 98,304 and all output references together can cost 131,072.

Use opaque six-digit palette colors. The maximum relative luminance of each
surface, including the optional sidebar, is 0.04. Text, muted text and both accents need at least 4.5
to 1 contrast against each of those surfaces. Cafe supplies the styling for
message readability, task states, the composer, tool cards and meter fills.

### Scope

The host draws inert, clipped layers on horizontal quota and context meters,
usage cost bars, repair and model refresh indicators, and sliders. Cafe owns
the value, thumb, labels and input. Cafe creates the vector images locally from validated numbers, paths and colors.
The stylesheet uses the public grammar above. Files cannot provide scripts, arbitrary DOM selectors, SVG markup, HTML, external resources or executable hooks. The renderer exposes the documented visual states without passing conversation contents or credentials to a plugin.
The example plugins are standalone ZIP archives and ship outside the application bundle.
