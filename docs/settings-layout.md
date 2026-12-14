# Settings layout

The Settings sidebar groups pages by what they control.

| Group  | Page (route)                            | Controls                                                                                                |
| ------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| App    | General (`/settings/general`)           | Language & region, new-chat defaults (start in, project folder, file links), This computer, About       |
| App    | Appearance (`/settings/appearance`)     | Theme, accent, interface size, sidebar (image, name, search, app icon), effects, stars                  |
| App    | Plugins (`/settings/plugins`)           | Import, preview, enable, replace and remove device-local visual plugins                                 |
| App    | Chats & tabs (`/settings/chat-threads`) | Desk, tab bar, clicking a chat, Atrium button, reply streaming, plan panel, selection copy              |
| App    | Chat history (`/settings/archived`)     | Archive and Trash tabs; Trash keeps its own `/settings/recently-deleted` route                          |
| App    | Notifications, Keyboard                 | Unchanged pages; Keyboard is the former Keybindings page                                                |
| Agents | Agents (`/settings/providers`)          | Defaults (custom instructions, chat & branch names), accounts, Agent access (Let agents manage Cafe)    |
| Agents | MCP servers (`/settings/mcp`)           | Global local (`stdio`) and remote (`http` / OAuth 2.1) MCP servers shared across supported providers    |
| Agents | Voice (`/settings/dictation`)           | Former Dictation page                                                                                   |
| Agents | Git (`/settings/source-control`)        | Former Source control page                                                                              |
| Access | Remote access (`/settings/connections`) | Servers you connect to (first), This computer (network, relay, HTTPS), sign-in security, paired devices |

Usage (`/settings/stats`) sits below the groups and keeps its own page,
including the Activity heatmap. About & diagnostics is in the Settings sidebar
footer. Archive and Trash are two tabs of the Chat history page; their routes
(`/settings/archived`, `/settings/recently-deleted`) are unchanged.
`/settings/ambiance`, `/settings/files` and `/settings/system`
redirect to their current owning page.

Archiving a chat or moving it to Trash acts immediately on desktop and mobile.
The toast offers Undo for the affected chats. Permanent deletion still asks first.

Select an account under Agents to open its Defaults, Models and Advanced tabs.
Add account opens an inline form with an optional name and an automatically
generated account ID. Advanced contains the provider home and runtime options.

`Reset this page` enumerates only changed, defaultable controls on the current
page. It does not reset provider accounts, credentials, connection
configuration, instructions or history. Language stays a local client
preference even when a remote workspace is selected. Keep-awake controls and
reset entries require the native desktop capability.

On macOS, General → This computer includes **Keep awake** with a closed-lid
option, off by default. It follows work on this Mac's primary backend,
including current background agents after a root turn completes, independently
of the selected workspace or visible window. Its native request lets the
display sleep, releases when work ends or Cafe exits, and pauses on low battery
or serious thermal pressure. The setting and page reset always target the
primary machine, including while viewing a remote environment. Linux, Windows
and browser clients do not offer the closed-lid option. See
[macOS closed-lid work](decisions/macos-closed-lid-work.md) for recovery
ownership and native qualification limits.

The sidebar image is off for a missing/new preference, including setup. An
explicit saved value survives. Off, Match color and Custom are one segmented
choice; the picker and credit switch appear nested under it.

Effects: one Strength slider sets both effect intensity and opacity (below the
default strength the layer also fades). Effect colors follow the accent color;
the separate weather and Atrium color pickers and the star speed control were
removed. Saved legacy values still decode, and an older saved star speed still
applies until Sidebar stars is reset.

[Plugins](render-plugins.md) accepts local ZIP archives for themes and visual effects. Installation
and replacement start with the plugin off. Resetting this page disables all
plugins and keeps their files. Appearance reset leaves plugins alone.

Source-owned labels remain translated in English, Japanese and Korean. The
existing Settings browser suite covers the shared layout and capability gates on
macOS/Windows and Linux; synthetic browser/platform evidence does not qualify
native OS behavior or live provider capacity.
