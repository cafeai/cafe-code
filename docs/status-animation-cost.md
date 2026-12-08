# Status animation cost

Spinners, pulsing dots and the drifting sidebar stars run for as long as a chat
works, which can be many hours. This page records what they cost, the three
rules that keep them cheap, and how the numbers were measured.

## Rules

1. **Rotate an HTML element, never an svg.** On a display with a device pixel
   ratio other than 1, Chromium will not run a transform animation on an `<svg>`
   element, or on anything inside one, on the GPU. It runs on the main thread
   and recalculates styles on every display refresh for as long as it is
   visible. Use `Spinner`, or wrap any other icon in `Spin`
   (`apps/web/src/components/ui/spinner.tsx`). Loop `opacity` or `transform`
   rather than colour or background position, which have the same problem.
2. **One shared beat.** Every looping status animation steps on the 24 Hz beat
   (`--animate-*` tokens in `apps/web/src/index.css`), and
   `apps/web/src/lib/statusAnimationBeat.ts` moves each animation's start back
   to the previous beat so they all step at the same instants. Without that,
   loops that started a few milliseconds apart each force a frame of their own.
   A custom duration needs a step count that keeps each step a whole number of
   beats (1/24 s). A new looping keyframe must be added to
   `STATUS_BEAT_ANIMATION_NAMES`.
   At default speed the star drift uses only every sixth beat (4 steps/s).
   Its full cycle, travel, and end fades stay the same. Faster speeds use
   6, 8 or 12 steps/s as needed to keep vertical travel at about half a CSS
   pixel or less per step. The fades still advance on every beat while fading.
3. **Stars can stand still.** Settings → Appearance → Sidebar stars
   (`sidebarStarMotion`) is Drift, Drift when plugged in (the default) or
   Still. With still stars an idle window draws nothing. "Plugged in" comes
   from the renderer's Battery Status API (`apps/web/src/lib/powerSource.ts`);
   a device that cannot report its power source counts as plugged in.

The skeleton shimmer animates a background position, so it still runs on the
main thread. It is left as it is because skeletons are only on screen while
something loads.

## Measurements

Measured on an Apple M5 MacBook Pro (120 Hz, device pixel ratio 2) with a
synthetic page that loads Cafe's built stylesheet: a 345px star sidebar, three
spinners and the three "working" dots. CPU is the page's renderer, GPU and
browser processes together, as a share of one core, in an on-screen window.

Before the change:

| State                                   | Frames/s   | CPU   |
| --------------------------------------- | ---------- | ----- |
| Nothing animating                       | 0          | 1.1%  |
| Idle, stars drifting                    | 15         | 6.9%  |
| Chat working                            | 100 to 120 | 31.8% |
| Chat working, spinners on HTML wrappers | 100 to 120 | 20.5% |

The working state drew 100 to 120 frames a second although no single animation
changed more than 60 times a second.

After the original alignment change (before the later drift-step reduction),
with the built stylesheet, the markup the components render and the real
aligner:

| State                                              | Frames/s | CPU   |
| -------------------------------------------------- | -------- | ----- |
| Idle, stars drifting (plugged in)                  | 12       | 5.9%  |
| Idle, stars still (on battery, default setting)    | 0        | 0.6%  |
| Chat working, stars drifting (plugged in)          | 24       | 8.8%  |
| Chat working, stars still (on battery)             | 24       | 4.8%  |
| Chat working, stars drifting, aligner switched off | 84       | 16.9% |

Every loop started on the beat, and the page recalculated styles less than
once a second. The last row is the same page without `statusAnimationBeat.ts`:
the step counts alone do not bound the frame rate.

In Cafe's Electron 43.8.4 a rotation on an svg caused 120 style
recalculations a second. The spinner wrapper, the scheduled-chat clock (its
hands were lines inside an svg), the chat-group icon (it animated a colour) and
the stars now cause none.

These are CPU shares of a synthetic page, not watts and not live Cafe. A chat
that is working also streams text and updates timers, so its real numbers are
higher. The measurements say nothing about WindowServer, which did not change
with the test window's contents.

### Lower-rate drift in Electron on Linux

Electron 43.8.4 on the AMD graphics driver, with hardware compositing and
rasterization enabled, displayed a synthetic idle chat in a visible 1200 × 821
CSS-pixel window (device pixel ratio 1) on a private KWin virtual Wayland
output. The page used the built stylesheet and real status beat aligner.
Alternating the old and new step counts in the same window, two 18-second
samples per count gave these means:

| Default-speed drift | Total Electron CPU | Graphics-process CPU |
| ------------------- | ------------------ | -------------------- |
| 12 steps/s          | 1.61% of one core  | 0.97% of one core    |
| 4 steps/s           | 1.03% of one core  | 0.53% of one core    |

The reduction is about 36% for the Electron fixture and 46% for its graphics
process. CPU includes no provider or backend work, compositor CPU, or power
measurement. The higher device-pixel-ratio measurements above concern the
earlier alignment change, not this Linux cadence comparison.

## Checking a change

`document.getAnimations()` in a real window, with DevTools' Performance panel,
shows whether an animation is composited. A quick check without DevTools is the
style recalculation count: a composited loop adds none between steps, a
main-thread loop adds one per display refresh.
