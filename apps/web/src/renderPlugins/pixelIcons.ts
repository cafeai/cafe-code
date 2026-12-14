// Host-owned 16-unit glyphs. Use the icon as a mask so its size, foreground,
// name, state, hit area and any transforms still belong to the native control.
// Coordinates describe the centre of each stroke. Share the outlines between
// related actions so their silhouettes stay consistent even at small sizes.
const square = "M2 1H14V2H15V14H14V15H2V14H1V2H2Z";
const circle = "M5 1H11V2H13V3H14V5H15V11H14V13H13V14H11V15H5V14H3V13H2V11H1V5H2V3H3V2H5Z";
const check = "M5 8H6V9H7V10H8V9H9V8H10V7H11V6";
const exclamation = "M8 4V8M8 11V11.5";
const heart = "M6 6H7V7H9V6H10V8H9V9H8V10H8V9H7V8H6Z";
const folder = "M1 3H6V4H8V5H14V6H15V13H14V14H2V13H1Z";
const file = "M3 1H10V2H11V3H12V4H13V15H3ZM9 2V5H12";
const monitor = "M1 2H15V12H1ZM6 15H10M8 13V15";
const chat = "M1 2H14V3H15V11H14V12H6V13H5V14H4V15H2V12H1Z";
const shield = "M8 1H10V2H12V3H14V10H13V12H11V13H10V14H8V15H7V14H6V13H4V12H3V10H2V3H4V2H6V1Z";
const clock = circle + "M8 4V8H11";
const search = "M4 1H9V2H11V4H12V9H11V11H9V12H4V11H2V9H1V4H2V2H4ZM11 11V12H12V13H13V14H14V15H15";
const bin = "M2 4H14M6 3V1H10V3M3 5V14H4V15H12V14H13V5M6 7V12M10 7V12";
const panelLeft = square + "M6 2V14";
const panelRight = square + "M10 2V14";
const arrowUp = "M8 14V2M3 7H4V6H5V5H6V4H7V3H9V4H10V5H11V6H12V7H13";
const archive = "M1 2H15V5H1ZM2 6V14H14V6";
const fork = "M1 1H5V5H1ZM11 1H15V5H11ZM3 6V8H13V6M8 8V11M6 11H10V15H6Z";

const strokes = {
  // Navigation and keyboard actions
  "chevron-down": "M3 6H4V7H5V8H6V9H7V10H9V9H10V8H11V7H12V6H13",
  "chevron-up": "M3 10H4V9H5V8H6V7H7V6H9V7H10V8H11V9H12V10H13",
  "chevron-right": "M6 3V4H7V5H8V6H9V7H10V9H9V10H8V11H7V12H6V13",
  "chevron-left": "M10 3V4H9V5H8V6H7V7H6V9H7V10H8V11H9V12H10V13",
  "chevrons-up-down": "M5 6V5H6V4H7V3H9V4H10V5H11V6M5 10V11H6V12H7V13H9V12H10V11H11V10",
  "arrow-up": arrowUp,
  "arrow-down": "M8 2V14M3 9H4V10H5V11H6V12H7V13H9V12H10V11H11V10H12V9H13",
  "arrow-left": "M14 8H2M7 3V4H6V5H5V6H4V7H3V9H4V10H5V11H6V12H7V13",
  "arrow-right": "M2 8H14M9 3V4H10V5H11V6H12V7H13V9H12V10H11V11H10V12H9V13",
  "arrow-up-down": "M4 13V2M1 5H2V4H3V3H5V4H6V5H7M12 3V14M9 11H10V12H11V13H13V12H14V11H15",
  "arrow-right-left": "M2 5H14V4H13V3H12V2H11M14 11H2V12H3V13H4V14H5",
  "arrow-up-right": "M4 12L12 4M5 4H12V11",
  "corner-down-left": "M14 3V9H2M5 6L2 9L5 12",
  "corner-left-up": "M13 13H6V2M2 6L6 2L10 6",
  "external-link": "M6 3H2V14H13V10M9 1H15V7M7 9L14 2",
  "undo-2": "M5 2L1 6L5 10M2 6H11V7H13V9H14V12H13V14H10",
  "log-in": "M9 2H14V14H9M1 8H10M7 5L10 8L7 11",
  "log-out": "M7 2H2V14H7M6 8H15M12 5L15 8L12 11",
  "maximize-2": "M9 1H15V7M14 2L10 6M1 9V15H7M2 14L6 10",
  "minimize-2": "M9 1V7H15M14 2L10 6M1 9H7V15M2 14L6 10",
  x: "M3 3H4V4H5V5H6V6H7V7H8V9H9V10H10V11H11V12H12V13H13M13 3H12V4H11V5H10V6H9V7H8V9H7V10H6V11H5V12H4V13H3",
  plus: "M2 8H14M8 2V14",
  minus: "M2 8H14",
  check: "M2 8H3V9H4V10H5V11H6V12H7V11H8V10H9V9H10V8H11V7H12V6H13V5H14V4",
  ellipsis: "M2 8H3M7.5 8H8.5M13 8H14",
  "grip-vertical": "M6 3H6.5M10 3H10.5M6 8H6.5M10 8H10.5M6 13H6.5M10 13H10.5",
  // Thread list, composer and tool cards
  folder,
  "folder-closed": folder + "M2 7H14",
  "folder-open": "M1 13V3H6V4H8V5H14M1 14H13V12H14V10H15V8H4V9H3V11H2V13H1",
  "folder-plus": folder + "M6 9.5H10M8 7.5V11.5",
  "folder-input": folder + "M5 9H11M9 7L11 9L9 11",
  "folder-git": folder + "M6 11V7M6 10H10V8",
  "folder-git-2": folder + "M5 8V10H11V8M8 10V12",
  "square-pen": "M7 2H2V3H1V14H2V15H13V14H14V9M5 11V8L12 1H13V2H14V3H15V4L8 11ZM10 4L12 6",
  "square-plus": square + "M5 8H11M8 5V11",
  pencil: "M2 14V10L11 1H12V2H13V3H14V4H15L5 14ZM9 4L12 7M3 10L6 13",
  copy: "M5 5H14V6H15V14H14V15H5ZM2 11H1V2H2V1H11V2",
  clipboard: "M5 3H2V15H14V3H11M5 1H11V5H5Z",
  paperclip: "M15 8L8 15H4L1 12V9L9 1H12L14 3V5L7 12H5L4 11V10L10 4",
  terminal: "M2 3H3V4H4V5H5V6H6V7H7V9H6V10H5V11H4V12H3V13H2M9 13H14",
  mic: "M6 1H10V2H11V8H10V9H6V8H5V2H6ZM2 7V10H3V11H5V12H11V11H13V10H14V7M8 12V15M6 15H10",
  "message-square": chat,
  "message-square-text": chat + "M4 5H11M4 8H8",
  "messages-square": "M1 1H11V9H5V10H4V11H2V9H1ZM14 5H15V15H13V14H12V13H8V12",
  pin: "M4 1H12V3H11V7H12V8H13V10H3V8H4V7H5V3H4ZM8 10V15",
  search,
  archive: archive + "M6 8H10",
  "archive-restore": archive + "M8 12V8M6 10L8 8L10 10",
  trash: bin,
  // Tasks and status
  circle,
  square,
  "circle-check": circle + check,
  "circle-x": circle + "M6 6L10 10M10 6L6 10",
  "circle-alert": circle + exclamation,
  "circle-question-mark": circle + "M6 6V5H10V8H8V9M8 11V11.5",
  "circle-pause": circle + "M6 6V10M10 6V10",
  "circle-play": circle + "M7 5V11L11 8Z",
  "circle-arrow-up": circle + "M5 8L8 5L11 8M8 6V11",
  info: circle + "M8 4.5V5M7 8H8V11M7 11H9",
  clock,
  "clock-3": clock,
  "triangle-alert":
    "M1 14V12H2V10H3V8H4V6H5V4H6V2H10V4H11V6H12V8H13V10H14V12H15V14ZM8 6V9M8 11.5V12",
  "shield-alert": shield + exclamation,
  "shield-check": shield + check,
  "list-todo": "M1 2H5V6H1ZM1 10H5V14H1ZM8 4H15M8 12H15",
  "list-checks": "M1 4L3 6L6 2M1 12L3 14L6 10M9 4H15M9 12H15",
  play: "M4 2V14H6V13H8V12H10V11H12V10H14V6H12V5H10V4H8V3H6V2Z",
  "rotate-ccw": "M1 2V6H5M2 5H3V3H5V2H11V3H13V5H14V11H13V13H11V14H5V13H3V11",
  "rotate-cw": "M15 2V6H11M14 5H13V3H11V2H5V3H3V5H2V11H3V13H5V14H11V13H13V11",
  "refresh-ccw": "M1 2V6H5M2 5L5 2H11V3H13V5H14M15 14V10H11M14 11L11 14H5V13H3V11H2",
  "refresh-cw": "M15 2V6H11M14 5L11 2H5V3H3V5H2M1 14V10H5M2 11L5 14H11V13H13V11H14",
  "loader-circle": "M14 8V11H13V13H11V14H5V13H3V11H2V5H3V3H5V2H8",
  target: circle + "M5 5H11V11H5ZM8 8V8.1",
  "chart-column": "M1 1V15H15M5 6V11M9 2V11M13 8V11",
  "chart-no-axes-combined": "M1 9H3V7H5V5H7V7H10V5H12V3H14V1M3 13V14M7 11V14M11 10V14M15 7V14",
  // Preferences and tools
  settings:
    "M6 1H10V3H12V2H14V5H13V6H15V10H13V11H14V14H11V13H10V15H6V13H5V14H2V11H3V10H1V6H3V5H2V2H4V3H6Z" +
    heart,
  "settings-2": "M1 4H3M3 2H7V6H3ZM8 4H15M1 12H9M9 10H13V14H9ZM14 12H15",
  palette:
    "M5 1H11V2H13V3H14V5H15V9H14V10H10V12H11V14H10V15H6V14H4V13H3V12H2V10H1V5H2V3H3V2H5ZM5 6V6.5M8 4V4.5M11 6V6.5M5 10V10.5",
  puzzle: "M1 4H6V2H7V1H9V2H10V4H13V7H15V10H13V14H9V12H6V14H1V11H3V8H1Z",
  bell: "M6 3H10V4H12V6H13V10H14V12H2V10H3V6H4V4H6ZM8 1V2M7 15H9",
  keyboard: "M1 3H15V13H1ZM4 6H4.2M8 6H8.2M12 6H12.2M5 10H11",
  bot: "M3 5H13V6H14V13H13V14H3V13H2V6H3ZM7 1H9V2H8V4M5 8V10M11 8V10M1 8V11M15 8V11",
  plug: "M3 6H13V10H12V11H11V12H5V11H4V10H3ZM5 1V6M11 1V6M8 12V15",
  unplug: "M6 2V6H12V2M9 6V7M3 10H13V12H11V13H5V12H3ZM8 13V15",
  "git-branch": "M1 1H5V5H1ZM1 11H5V15H1ZM3 5V11M10 3H14V7H10ZM12 8V9H10V10H7V11H5",
  "git-fork": fork,
  "git-pull-request":
    "M1 1H5V5H1ZM1 11H5V15H1ZM3 6V10M11 11H15V15H11ZM13 10V5H12V3H8M10 1L8 3L10 5",
  globe: circle + "M1 8H15M7 2V4H6V12H7V14M9 2V4H10V12H9V14",
  star: "M7 1H9V3H10V5H15V7H14V8H13V9H12V12H13V15H11V14H9V13H7V14H5V15H3V12H4V9H3V8H2V7H1V5H6V3H7Z",
  sparkles:
    "M6 3H7V6H8V7H9V8H12V9H9V10H8V11H7V14H6V11H5V10H4V9H1V8H4V7H5V6H6ZM13 1V5M11 3H15M13 13H14",
  moon: "M7 1H5V2H3V4H2V6H1V10H2V12H3V13H4V14H6V15H10V14H12V13H13V11H14V10H10V9H8V8H7V6H6V3H7Z",
  sun: "M6 5H10V6H11V10H10V11H6V10H5V6H6ZM8 1V2M8 14V15M1 8H2M14 8H15M3 3H3.2M13 3H13.2M3 13H3.2M13 13H13.2",
  zap: "M9 1H12L9 7H14L6 15H4L7 9H2Z",
  "key-round": "M9 1H13V2H15V7H14V9H9L4 14H1V11L7 5V3H9ZM11 4V5",
  "user-plus": "M3 2H8V7H3ZM1 14V11H3V10H8V11H10V14M13 4V8M11 6H15",
  wrench: "M11 1H9V2H7V4H6V7L1 12V14H3V15L9 9H12V8H14V6H15V4L12 6H10L9 4Z",
  hammer: "M4 3H6V2H9V3H10V4H11V5H12V6H14V8H13V9H11L8 6L6 8L3 5ZM8 7L1 14H4L10 8",
  brain:
    "M6 1H10V2H12V4H14V6H15V10H14V12H12V14H10V15H6V14H4V12H2V10H1V6H2V4H4V2H6ZM8 2V14M4 6H5V8M11 9V11H12",
  bug: "M5 5H11V6H12V13H11V15H5V13H4V6H5ZM5 1L8 4L11 1M1 5L4 8M1 10H4M1 14L4 11M15 5L12 8M15 10H12M15 14L12 11M8 9V14",
  "flask-conical": "M5 1H11M6 2V7L1 14V15H15V14L10 7V2M4 10H12",
  // Windows and devices
  "panel-left": panelLeft,
  "panel-right": panelRight,
  "panel-bottom": square + "M2 10H14",
  "panel-left-close": panelLeft + "M12 5L9 8L12 11",
  "panel-right-close": panelRight + "M4 5L7 8L4 11",
  "square-split-horizontal": square + "M8 1V15",
  "square-split-vertical": square + "M1 8H15",
  "layout-panel-left": "M1 2H6V14H1ZM9 2H15V6H9ZM9 10H15V14H9Z",
  "layout-template": square + "M1 6H15M6 6V15",
  "panels-top-left": panelLeft + "M1 6H15",
  monitor,
  "monitor-cog": monitor + "M6 5H10V9H6ZM8 4V5M8 9V10M5 7H6M10 7H11",
  "monitor-smartphone": "M8 12H1V2H14V4M5 12V14M3 14H7M10 6H15V15H10Z",
  smartphone: "M4 1H12V15H4ZM7 12H9",
  tablet: "M2 1H14V15H2ZM7 12H9",
  "wifi-off": "M1 1L15 15M1 6L4 3M7 3H11V4H13V5H15M4 9L6 7H8M8 12V13",
  // Files and transfers
  file,
  "file-up": file + "M8 12V7M6 9L8 7L10 9",
  "file-down": file + "M8 7V12M6 10L8 12L10 10",
  "file-text": file + "M6 8H10M6 11H9",
  "file-braces": file + "M6 7V9H5V10H6V12M10 7V9H11V10H10V12",
  "file-pen-line": "M13 5V4L10 1H2V15H6M7 13L13 7L15 9L9 15H7ZM5 5H8",
  "file-search": "M13 8V4L10 1H2V15H7M7 7H12V12H7ZM12 12L15 15",
  download: "M8 1V10M4 6L8 10L12 6M1 11V14H15V11",
  upload: "M8 10V1M4 5L8 1L12 5M1 11V14H15V11",
  image: square + "M4 5H6V7H4ZM2 12L5 9L8 12L12 8L14 10",
  link: "M7 5L11 1H14V2H15V5L11 9M9 11L5 15H2V14H1V11L5 7M5 11L11 5",
  cloud: "M4 13H13V12H15V8H14V7H12V5H11V4H10V3H6V4H5V5H4V8H2V9H1V12H3V13Z",
  eye: "M1 7H2V6H3V5H5V4H11V5H13V6H14V7H15V9H14V10H13V11H11V12H5V11H3V10H2V9H1ZM7 7H9V9H7Z",
  "eye-off": "M1 1L15 15M4 5L1 8L5 12H10M7 4H11L15 8L13 10",
};

// Reserve filled hearts for completed task rows. Other success indicators
// retain the standard check silhouette so adjacent statuses stay distinct.
const done =
  "M1 3H3V2H6V3H7V4H9V3H10V2H13V3H15V8H14V9H13V10H12V11H11V12H10V13H9V14H7V13H6V12H5V11H4V10H3V9H2V8H1Z" +
  "M4 7H6V8H7V9H8V8H9V7H10V6H11V5H12V7H11V8H10V9H9V10H8V11H7V10H6V9H5V8H4Z";

function maskRule(selector: string, drawing: string) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" shape-rendering="crispEdges">${drawing}</svg>`;
  return `:root.dark ${selector} {
    mask: url("data:image/svg+xml,${encodeURIComponent(svg)}") center / contain no-repeat;
    background-color: currentColor;
    stroke: none;
    fill: none;
  }`;
}

export function pixelIconStyles() {
  const rules = Object.entries(strokes).map(([name, path]) =>
    maskRule(
      `svg.lucide.lucide-${name}`,
      `<path d="${path}" stroke="black" stroke-width="${name === "paperclip" ? 1.35 : 1.6}" stroke-linecap="square" fill="none"/>`,
    ),
  );
  // A favorite star and the dictation Stop square use fill to communicate
  // state. Preserve that distinction even when both states share a tint.
  for (const name of ["star", "square"] as const) {
    rules.push(
      maskRule(
        `svg.lucide.lucide-${name}:is(.fill-current,[fill="currentColor"])`,
        `<path d="${strokes[name]}" fill="black" stroke="black" stroke-width="1.6"/>`,
      ),
    );
  }
  rules.push(
    maskRule(
      '[data-task-status="completed"] svg.lucide-circle-check',
      `<path fill-rule="evenodd" d="${done}"/>`,
    ),
  );
  return rules.join("\n");
}
