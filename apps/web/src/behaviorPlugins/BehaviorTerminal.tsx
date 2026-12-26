import {
  BEHAVIOR_TERMINAL_COLUMNS,
  BEHAVIOR_TERMINAL_INPUT_LIMIT,
  BEHAVIOR_TERMINAL_ROWS,
  ThreadId,
  hasBehaviorTerminalGrant,
  terminalFrameLength,
  type BehaviorEntry,
  type BehaviorTerminalControl,
  type BehaviorTerminalEvent,
  type BehaviorTerminalOpen,
  type EnvironmentId,
} from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import type { Terminal } from "@xterm/xterm";
import { useLayoutEffect, useRef, useState } from "react";
import { useUiLocale } from "~/i18n";
import { Button } from "../components/ui/button";
import { readEnvironmentConnection } from "../environments/runtime";
import { useServerConfig } from "../rpc/serverState";
import type { WsRpcClient } from "../rpc/wsRpcClient";
import { useBehaviorView } from "./catalog";

type Status = "idle" | "starting" | "running" | "ended" | "failed";
type Command = BehaviorTerminalControl["command"];
type Dimensions = Pick<BehaviorTerminalOpen, "cols" | "rows">;

// A click, never a render or a reconnect, owns one xterm and one shell.
// Keep keystrokes and output outside React, logs, preferences and storage.
function start({
  node,
  server,
  target,
  current,
  status,
}: {
  node: HTMLDivElement;
  server: Pick<WsRpcClient["server"], "openBehaviorTerminal" | "controlBehaviorTerminal">;
  target: Omit<BehaviorTerminalOpen, "cols" | "rows">;
  current: () => boolean;
  status: (next: Status) => void;
}) {
  let terminal: Terminal | undefined;
  let sessionId: string | undefined;
  let retired = false;
  let unsubscribe: (() => void) | undefined;
  let sequence = 0;
  let output = 0;
  let writing = false;
  let sending = false;
  let input = "";
  let resize: Dimensions | undefined;
  let ack: number | undefined;
  let keepAlive = false;
  let heartbeat: number | undefined;
  let observer: ResizeObserver | undefined;
  let theme: MutationObserver | undefined;

  function stop(reason: "ended" | "failed", remote = false) {
    if (retired) return;
    retired = true;
    input = "";
    window.clearInterval(heartbeat);
    window.clearTimeout(deadline);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", onHide);
    observer?.disconnect();
    theme?.disconnect();
    if (sessionId && !remote) {
      void server
        .controlBehaviorTerminal({
          sessionId,
          sequence: ++sequence,
          command: { kind: "stop" },
        })
        .catch(() => {});
    }
    unsubscribe?.();
    terminal?.dispose();
    node.replaceChildren();
    status(reason);
  }
  const fail = () => stop("failed");
  const onHide = () => stop("ended");
  const onVisibility = () => {
    if (document.hidden) onHide();
  };
  const deadline = window.setTimeout(fail, 8_000);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onHide);

  // Serialize controls, coalesce resize bursts, and give output credit only
  // when xterm has parsed the previous frame. Never retry ambiguous writes.
  function flush() {
    if (retired || sending || !sessionId) return;
    if (!current() || document.hidden) return onHide();
    let command: Command;
    if (ack !== undefined) {
      command = { kind: "ack", output: ack };
      ack = undefined;
    } else if (resize) {
      command = { kind: "resize", ...resize };
      resize = undefined;
    } else if (input) {
      const end = terminalFrameLength(input, BEHAVIOR_TERMINAL_INPUT_LIMIT);
      command = { kind: "input", data: input.slice(0, end) };
      input = input.slice(end);
    } else if (keepAlive) {
      command = { kind: "keepAlive" };
    } else return;
    sending = true;
    keepAlive = false;
    void server.controlBehaviorTerminal({ sessionId, sequence: ++sequence, command }).then((ok) => {
      if (!ok) return fail();
      sending = false;
      flush();
    }, fail);
  }

  function receive(event: BehaviorTerminalEvent) {
    if (retired) return;
    if (event.kind === "closed") return stop(event.reason === "ended" ? "ended" : "failed", true);
    if (!terminal || !current() || document.hidden) return onHide();
    if (event.kind === "ready") {
      if (sessionId) return fail();
      window.clearTimeout(deadline);
      sessionId = event.sessionId;
      heartbeat = window.setInterval(() => {
        keepAlive = true;
        flush();
      }, 10_000);
      terminal.options.disableStdin = false;
      terminal.focus();
      status("running");
      flush();
      return;
    }
    if (!sessionId || writing || event.sequence !== output + 1) return fail();
    output = event.sequence;
    writing = true;
    terminal.write(event.data, () => {
      writing = false;
      ack = event.sequence;
      flush();
    });
  }

  async function mount() {
    const [{ Terminal }, { FitAddon }] = await Promise.all([
      import("@xterm/xterm"),
      import("@xterm/addon-fit"),
    ]);
    if (retired || !current() || document.hidden || !node.isConnected) return onHide();
    const xterm = new Terminal({
      disableStdin: true,
      cursorBlink: false,
      scrollback: 1000,
      logLevel: "off",
      minimumContrastRatio: 4.5,
      // Shell escape sequences never navigate the host or open new windows.
      linkHandler: { activate: () => {} },
    });
    terminal = xterm;
    const fit = new FitAddon();
    xterm.loadAddon(fit);
    xterm.open(node);
    const measure = () => {
      if (retired) return;
      const size = fit.proposeDimensions();
      if (size)
        xterm.resize(
          Math.min(size.cols, BEHAVIOR_TERMINAL_COLUMNS),
          Math.min(size.rows, BEHAVIOR_TERMINAL_ROWS),
        );
    };
    const updateTheme = () => {
      if (retired) return;
      const style = getComputedStyle(node);
      xterm.options.fontFamily = style.fontFamily;
      xterm.options.fontSize = Number.parseFloat(style.fontSize);
      xterm.options.theme = {
        foreground: style.color,
        background: style.backgroundColor,
        cursor: style.color,
      };
      measure();
    };
    updateTheme();
    observer = new ResizeObserver(measure);
    observer.observe(node);
    theme = new MutationObserver(updateTheme);
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });
    xterm.onResize((dimensions) => {
      resize = dimensions;
      flush();
    });
    xterm.onData((data) => {
      if (retired || !sessionId) return;
      if (data.length + input.length > 32 * 1024) return fail();
      input += data;
      flush();
    });
    unsubscribe = server.openBehaviorTerminal(
      { ...target, cols: xterm.cols, rows: xterm.rows },
      receive,
      () => stop("failed", true),
    );
    if (retired) unsubscribe();
  }
  void mount().catch(fail);
  return onHide;
}

export default function BehaviorTerminal({
  environmentId,
  threadId,
  entry,
  panelId,
  active,
}: {
  environmentId: EnvironmentId;
  threadId: string;
  entry: BehaviorEntry;
  panelId: string;
  active: boolean;
}) {
  const locale = useUiLocale();
  const config = useServerConfig(environmentId);
  const view = useBehaviorView(environmentId);
  const {
    activationId,
    digest,
    plugin: { id },
  } = entry;
  const platform = config?.environment.platform.os;
  const supported = platform === "darwin" || platform === "linux";
  const session = view?.session;
  const allowed =
    active &&
    supported &&
    config?.behaviorRuntime === 1 &&
    !!view?.live?.canManage &&
    !!activationId &&
    hasBehaviorTerminalGrant(view.live.catalog, { id, activationId, digest, panelId });
  const [status, setStatus] = useState<Status>("idle");
  const host = useRef<HTMLDivElement>(null);
  const stop = useRef<(() => void) | null>(null);
  const owner = useRef<Omit<BehaviorTerminalOpen, "cols" | "rows"> | null>(null);
  const latest = useRef(view);
  useLayoutEffect(() => {
    latest.current = view;
  }, [view]);
  useLayoutEffect(() => {
    if (!allowed || !session || !activationId) return;
    owner.current = {
      environmentId,
      threadId: ThreadId.make(threadId),
      id,
      activationId,
      digest,
      panelId,
    };
    return () => {
      owner.current = null;
      stop.current?.();
    };
  }, [allowed, environmentId, threadId, id, activationId, digest, panelId, session]);
  const opened = status === "starting" || status === "running";
  const launch = () => {
    const node = host.current;
    const target = owner.current;
    const client = readEnvironmentConnection(environmentId)?.client;
    if (!node || !client || !target || !view?.current() || stop.current || document.hidden) return;
    setStatus("starting");
    stop.current = start({
      node,
      server: client.server,
      target,
      current: () =>
        owner.current === target &&
        latest.current?.session === view.session &&
        !!latest.current.current() &&
        readEnvironmentConnection(environmentId)?.client === client,
      status: (next) => {
        if (next !== "running") stop.current = null;
        setStatus(next);
      },
    });
  };
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 basis-48 text-xs text-muted-foreground" role="status">
          {!supported
            ? uiText("Terminal panels require a Mac or Linux server.", undefined, undefined, locale)
            : !view?.live?.canManage
              ? uiText(
                  "Only the owner on this computer can start a terminal.",
                  undefined,
                  undefined,
                  locale,
                )
              : uiText(
                  "Runs as you in this chat’s folder. Leaving the panel stops the shell.",
                  undefined,
                  undefined,
                  locale,
                )}
        </p>
        {opened ? (
          <Button size="sm" variant="destructive-outline" onClick={() => stop.current?.()}>
            {uiText("Stop terminal", undefined, undefined, locale)}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={!allowed}
            onClick={(event) => {
              if (event.nativeEvent.isTrusted) launch();
            }}
          >
            {uiText("Start terminal", undefined, undefined, locale)}
          </Button>
        )}
      </div>
      {status === "failed" && allowed ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {uiText(
            "Terminal unavailable. Check the chat folder and try again.",
            undefined,
            undefined,
            locale,
          )}
        </p>
      ) : null}
      <div
        ref={host}
        className={
          opened
            ? "min-h-52 min-w-0 flex-1 overflow-hidden rounded-md bg-background font-mono text-ui text-foreground focus-within:ring-2 focus-within:ring-ring"
            : "hidden"
        }
      />
    </div>
  );
}
