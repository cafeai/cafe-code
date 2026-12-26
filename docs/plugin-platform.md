# Cafe Code plugins

Choose the scope in Settings → Plugins. You can use both on the same machine.

- [On this device](render-plugins.md) installs themes, artwork, motion and declarative layout from a visual ZIP or Git repository.
- [On this server](behavior-plugins.md) installs prompt rules, palette actions, panels, turn observers, isolated programs and provider definitions. The active owner on the server machine controls activation.

## Pick an example

| Goal                                 | Installable ZIP                                       | How it works                                                                            |
| ------------------------------------ | ----------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Check quota before a prompt          | [Quota guard](examples/quota-guard.cafe-plugin.zip)   | [Admission rules](behavior-plugins.md#prompt-admission)                                 |
| Display live chat facts              | [Compass](examples/compass.cafe-plugin.zip)           | [Commands and panels](behavior-plugins.md#commands-and-panels)                          |
| Share a list of chats to review      | [Review inbox](examples/review-inbox.cafe-plugin.zip) | [Collections](behavior-plugins.md#share-a-workspace-list)                               |
| Write a custom reducer               | [Turn counter](examples/turn-counter.cafe-plugin.zip) | [WebAssembly handlers](plugin-handlers.md)                                              |
| Open an owner-controlled local shell | [Hatch](examples/hatch.cafe-plugin.zip)               | [Terminal panels](plugin-terminal.md)                                                   |
| Add an installed ACP agent           | [Lantern template](examples/lantern.cafe-plugin.zip)  | [Provider drivers](plugin-providers.md). Set the executable path and models before use. |

Every example is optional. Installing a ZIP leaves it disabled. Terminal and
provider contributions need separate approval for native access. Review
their operating system permissions before enabling them.

See the [runtime spec](behavior-plugin-runtime.md) for committed event
delivery, state, recovery and compatibility. The [design notes](plugin-behavior-handoff.md)
explain the boundaries between the server, renderer and provider runtime.
