# File attachments and editable message queues

Drop files into the composer, paste files, or use the attachment picker. Images keep their thumbnail previews; other files appear as compact filename/size pills in the composer, queue and conversation history. A message can contain files without any accompanying text.

## Files linked in assistant replies

Click a workspace file link to preview the current file beside the conversation. Drag the divider to resize the preview, expand it for more room, or press Escape while the preview has focus to return to the chat. On narrow screens the preview takes the whole chat pane. The Tasks rail returns when you close it.

File links open in Cafe Code by default, even if you previously picked a desktop editor. **Open externally** still uses that editor. To make ordinary clicks open an external app, choose it in **Settings → General → Open file links in**. Right-click a link for a one-time choice. The drawer toolbar also lets you copy the path, download the file, or reveal it on the local computer. A remote workspace never sends its path to a local application.

- Switch between **Preview** and **Source** for Markdown and HTML. In a Full access chat, opening a workspace HTML preview runs the file's inline JavaScript. Buttons, local form handlers and embedded assets work. Keep the prototype in one HTML file because the preview does not load neighboring files or external resources. Switching to **Source** stops the page, and returning to **Preview** starts it over.
- HTML runs in an isolated frame without access to Cafe's document or desktop bridge. Outside-workspace snapshots and files from servers that do not confirm Full access use a static HTML preview. Source code and SVG open as text.
- PDFs render locally in one continuous scroll. The page number follows you as you scroll. Enter a page number to jump, use **−** and **+** or pinch to zoom, and expand the drawer for more room. Select text to copy it or press **⌘F** or **Ctrl+F** in the reader to find text. Scanned pages need an embedded text layer for these actions.
- Click an embedded PDF link or focus it with Tab and press Enter. References within the document jump to the destination in Cafe Code at your current zoom. HTTP and HTTPS links open in your default browser on desktop. Plain text, PDF scripts and local file actions stay inactive.
- **Fit width** is the default. Choose **Actual size** for 100% or **Fit to window** for a whole page. Cafe remembers only that sizing choice across PDFs and chats on this device. Closing the preview clears the page position, temporary zoom and search.
- Supported images and videos open in the drawer. Archives and other binaries wait for **Download**. Transfers are limited to 64 MiB, text previews to 512 KiB and raster previews to 8 MiB.
- Existing chats use the saved assistant link and its chat’s registered workspace. A moved, replaced or deleted file can make a link unavailable. Reopen the link to read the latest version. Cafe never rewrites old messages or creates a missing workspace for a preview.
- Only an owner can fetch linked files. The server checks the saved message and workspace for each read. Full access includes ordinary hidden paths such as `.explorations/demo/index.html` and `.gitignore`. Parent traversal, symbolic links below the workspace, multiply linked files, repository internals such as `.git`, and common credential paths such as `.env.local` and `.ssh` remain excluded. Ordinary web links continue to open in the browser.

## Files and previews

All file extensions are accepted, including HTML, code, TeX, PDF, DOCX and unknown binary formats. Cafe uploads a snapshot to the selected environment, so the provider reads that copy even if the original file later changes. Existing workspace `@` references still point to workspace files.

- Up to **32 attachments per message**, counting files and images together.
- Files such as TeX, PDF and source code can be up to **100 MiB each**. Images can be up to 10 MiB each.
- The **250 MiB per-message limit** includes both files and images. For example, two 100 MiB documents and one 50 MiB archive fit.
- Provider limits still apply. AstreaAI accepts up to eight attachments, 10 MiB per file, 5 MiB per image and 16 MiB combined. Gemini and Muse allow 20 MiB of images per message.
- Uploading or failed files stay visible and block sending until completed or removed. A failed upload can be retried while the selected file is still available; after a reload, select the file again if its upload never finished.
- Click a file pill for a bounded plain-text preview, or its download icon to save the original. HTML, SVG, scripts, macros and embedded links are never executed by the preview.

Cafe streams ordinary files and large image batches into private storage, including over the encrypted relay. Images still reach the provider as images. Large image drafts may only be available in the current window until sent. It verifies the byte count and computes SHA-256 as the file arrives. Failed or interrupted uploads are cleaned up. Native AstreaAI attachments stay in their separate encrypted store. The optional PDF and DOCX text extractor still accepts up to 25 MiB. Larger documents are delivered as originals without automatic text extraction.

Codex and Claude receive a small attachment inventory with private copies they can read on demand. This does not paste entire documents into every prompt or grant broader filesystem permissions. PDF and DOCX files also receive a bounded text view where possible. PDF images, layout and scanned text are not OCR'd; DOCX headers, footers and embedded content are not part of its body-text view. The provider is told when extraction is partial or unavailable, and still has the original file. Accepting a binary file does not mean a model can understand every format.

Local OpenCode and Grok use the same file inventory. A separately hosted OpenCode server cannot read the Cafe backend's private files; Cafe reports that limitation instead of silently dropping those attachments.

Uploaded snapshots are private to the selected Cafe backend and bound to the exact thread. They survive transcript reverts because an unsent queue or draft can still refer to them. Moving a chat to Trash preserves its files for Restore and cancels queued follow-ups. Restoring the chat leaves those follow-ups cancelled. Permanently deleting the chat removes its stored files and derived text views. Removing a pill drops the reference. The stored snapshot can remain until cleanup.

## Editing queued messages

Use the pencil on an **unsent** queued message to bring it back into the composer. Edit its text, images or file pills, then choose **Save to queue** to replace that queued message, or **Cancel** to leave it unchanged. Both actions restore the draft you had open before editing. Saving an edit does not immediately send it.

A message already being sent or accepted as steering cannot be edited as if it were unsent. Send another steer to amend it. A previous steer waiting to be processed no longer prevents a second steer once its submission has been acknowledged; the short submission lock still prevents duplicate or overlapping sends.

Unsent queues retain bounded attachment metadata across reloads. If a reload happens during dispatch and delivery is uncertain, the recovered item requires an explicit action rather than automatically replaying a potentially accepted message.

## Parser verification

The default attachment tests verify prompt inventories, private copies, cache reuse, text-view metadata and unavailable outcomes. PDF prompt cases use controlled extraction results; separate child-boundary tests check deadline enforcement, output limits and fail-closed behavior. Run them with the repository-pinned Node and Yarn:

```sh
corepack yarn workspace @cafeai/cafe-code test src/provider/fileAttachmentPrompt.test.ts src/provider/fileAttachmentExtraction.test.ts
```

The real PDF parser qualification uses the same inert PDF bytes without substituting extraction results. It verifies native-file preservation, extracted text and cache reuse, visual-only/malformed handling, and the 200-page extraction bound. CI explicitly runs this command after the default suite on every supported host:

```sh
corepack yarn workspace @cafeai/cafe-code exec vitest run --config vitest.e2e.config.ts integration/FileAttachmentPdfExtraction.e2e.test.ts
```

This qualification retains the production 15-second child deadline and existing 20-second per-test budget, with no retries or skips. It creates only isolated temporary attachments and launches no provider or paid inference.
