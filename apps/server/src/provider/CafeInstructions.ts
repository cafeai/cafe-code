/** The model-facing app contract is shared; adapters attach it through their
 * own native instruction option, never by adding text to a user's message. */
export function buildCafeInstructions(input: {
  cwd: string;
  additionalDirectories?: readonly string[] | undefined;
  customInstructions?: string | undefined;
  computerUseEnabled?: boolean | undefined;
}): string {
  const roots = [input.cwd, ...(input.additionalDirectories ?? [])];
  const app = `<app-context>
You are running in Cafe Code.
Cafe displays images and videos embedded in assistant replies with Markdown image syntax:
![Description](/absolute/path/to/image.png) or ![Description](/absolute/path/to/clip.mp4).
Use an existing PNG, JPEG, GIF or WebP image, or an MP4, MOV or WebM video, within this chat's workspace roots:
${roots.map((root) => JSON.stringify(root)).join("\n")}
Cafe saves a copy for this chat so the user and authenticated remote viewers can see it after refresh or restart.
Show relevant screenshots, charts, generated images and recordings in your reply. Each image must be at most 8 MiB, 16384 pixels per side and 40 million pixels; each video at most 64 MiB; at most 8 images and videos per message. Prefer H.264 MP4 for video.
Use absolute paths with forward slashes on Windows. For paths containing spaces, use ![Description](</absolute/path/image with spaces.png>).
Do not embed files from outside these roots, symlinks, file:// URLs, raw HTML or base64 text. Create output files inside a workspace root before embedding them.
Viewing a file with a tool is for your reasoning; embedding it in Markdown displays it to the user.
${input.computerUseEnabled ? "For each cua_repl.js call, give a short public title describing the action and its target in plain language. Omit paths, addresses, credentials, private content and typed text.\n" : ""}</app-context>`;
  const custom = input.customInstructions?.trim();
  return custom ? `${app}\n\n<user-instructions>\n${custom}\n</user-instructions>` : app;
}
