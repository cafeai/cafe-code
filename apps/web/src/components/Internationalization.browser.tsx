import "../index.css";

import { getUiLocale, setUiLocale, uiText } from "@cafecode/shared/i18n";
import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import { initializeUiLocale, UiMessage, useUiPresentation } from "../i18n";
import { Button } from "./ui/button";
import { ActivityHeatmap } from "./stats/ActivityHeatmap";
import { ComposerDictationButton } from "./chat/ComposerDictationButton";
import { ThreadStatusLabel } from "./ThreadStatusLabel";
import { getThreadStatusPill } from "./Sidebar.logic";

const originalLocale = getUiLocale();
const originalLang = document.documentElement.lang;
const originalDirection = document.documentElement.dir;
const workingStatus = getThreadStatusPill("Working");
const historicalModePresentation = {
  options: [
    {
      id: "default",
      get label() {
        return uiText("Full access");
      },
    },
    {
      id: "plan",
      get label() {
        return uiText("Plan");
      },
    },
  ],
};

// The parent props remain identical while the locale changes. Exercise actual
// memoized controls, the source-owned lazy table and the existing status helper
// rather than remounting synthetic translations on each change.
const MemoizedLanguageSurface = memo(function MemoizedLanguageSurface({
  onAction,
  onMount,
  onUnmount,
}: {
  onAction: () => void;
  onMount: () => void;
  onUnmount: () => void;
}) {
  const presentation = useUiPresentation(historicalModePresentation);
  const options = useMemo(() => presentation.options, [presentation]);
  const [draft, setDraft] = useState("/opaque/{name} draft 日本語 한국어");
  useEffect(() => {
    onMount();
    return onUnmount;
  }, [onMount, onUnmount]);
  return (
    <section data-testid="memoized-language-surface" data-owner-id="exact-synthetic-owner">
      <textarea
        aria-label="Synthetic editable draft"
        value={draft}
        onChange={(event) => setDraft(event.currentTarget.value)}
      />
      <ComposerDictationButton
        phase="recording"
        statusMessage="Opaque provider status"
        onToggle={onAction}
      />
      <ThreadStatusLabel status={workingStatus} />
      <select aria-label="Synthetic workflow options" defaultValue="plan">
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
      </select>
      <p data-testid="released-rich-copy">
        <UiMessage
          message="<slot1></slot1>Retrying…"
          slots={{
            slot1: (
              <Button data-action-id="exact-captured-action" onClick={onAction}>
                Opaque action
              </Button>
            ),
          }}
        />
      </p>
    </section>
  );
});

beforeEach(async () => {
  setUiLocale("en");
  initializeUiLocale(document);
  await page.viewport(1000, 800);
});

afterEach(() => {
  setUiLocale(originalLocale);
  document.documentElement.lang = originalLang;
  document.documentElement.dir = originalDirection;
});

describe("bundled interface formatting", () => {
  it("keeps hostile received strings inert instead of reparsing ICU, markup or attributes", async () => {
    const hostile = '<img src=x onerror="window.__i18nInjected=true"> {count, plural, other {bad}}';
    const screen = await render(
      <p data-testid="inert-value">
        <UiMessage message="Received: {name}" values={{ name: hostile }} />
      </p>,
    );
    try {
      await expect
        .element(screen.getByTestId("inert-value"))
        .toHaveTextContent(`Received: ${hostile}`);
      const element = screen.getByTestId("inert-value").element();
      expect(element.querySelector("img,script,iframe,a")).toBeNull();
      expect(element.children).toHaveLength(0);
      expect(Object.hasOwn(window, "__i18nInjected")).toBe(false);
    } finally {
      await screen.unmount();
    }
  });

  it("does not execute inherited values or accessors in the React adapter", async () => {
    const getter = vi.fn(() => "must not be read");
    const inheritedAction = vi.fn(() => <Button>Inherited action</Button>);
    const values = Object.create({ name: "Inherited name" }) as Record<string, string>;
    Object.defineProperty(values, "name", { get: getter, enumerable: true });
    const slots = Object.create({ action: inheritedAction }) as Record<string, ReactNode>;
    Object.defineProperty(slots, "action", { get: getter, enumerable: true });
    const screen = await render(
      <p data-testid="own-properties">
        <UiMessage message="Hello {name}. <action></action>" values={values} slots={slots} />
      </p>,
    );
    try {
      await expect
        .element(screen.getByTestId("own-properties"))
        .toHaveTextContent("Hello {name}. <action></action>");
      expect(getter).not.toHaveBeenCalled();
      expect(inheritedAction).not.toHaveBeenCalled();
      expect(screen.getByTestId("own-properties").element().querySelector("button")).toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("updates memoized direct, helper, table and rich copy without resetting draft or authority", async () => {
    const onAction = vi.fn();
    const onMount = vi.fn();
    const onUnmount = vi.fn();
    const screen = await render(
      <MemoizedLanguageSurface onAction={onAction} onMount={onMount} onUnmount={onUnmount} />,
    );
    try {
      const textarea = screen.getByRole("textbox", {
        name: "Synthetic editable draft",
        exact: true,
      });
      await textarea.fill("untouched command /plan --exact-owner 日本語 한국어");
      const originalTextarea = textarea.element();
      const control = document.querySelector('[data-composer-dictation="true"]');
      const status = document.querySelector('[data-status="Working"]');
      const option = screen.getByRole("option", { name: "Plan", exact: true }).element();
      const richAction = screen
        .getByRole("button", { name: "Opaque action", exact: true })
        .element();
      const originalIds = historicalModePresentation.options.map(({ id }) => id);
      for (const [locale, directLabel, helperLabel, optionLabel, richLabel] of [
        ["ja", "音声入力を停止", "作業中", "計画", "再試行中…"],
        ["ko", "받아쓰기 중지", "작업 중", "계획", "재시도 중…"],
        ["en", "Stop dictation", "Working", "Plan", "Retrying…"],
      ] as const) {
        setUiLocale(locale);
        await expect
          .element(screen.getByRole("button", { name: directLabel, exact: true }))
          .toBeVisible();
        await expect.element(page.elementLocator(status!)).toHaveAttribute("title", helperLabel);
        await expect
          .element(screen.getByRole("option", { name: optionLabel, exact: true }))
          .toHaveAttribute("value", "plan");
        await expect
          .element(screen.getByTestId("released-rich-copy"))
          .toHaveTextContent(`Opaque action${richLabel}`);
        expect(textarea.element()).toBe(originalTextarea);
        expect(document.querySelector('[data-composer-dictation="true"]')).toBe(control);
        expect(document.querySelector('[data-status="Working"]')).toBe(status);
        expect(screen.getByRole("option", { name: optionLabel, exact: true }).element()).toBe(
          option,
        );
        expect(screen.getByRole("button", { name: "Opaque action", exact: true }).element()).toBe(
          richAction,
        );
        await expect
          .element(textarea)
          .toHaveValue("untouched command /plan --exact-owner 日本語 한국어");
        expect(historicalModePresentation.options.map(({ id }) => id)).toEqual(originalIds);
        expect(control?.getAttribute("data-composer-dictation-phase")).toBe("recording");
        expect(control?.getAttribute("aria-pressed")).toBe("true");
        expect(onMount).toHaveBeenCalledTimes(1);
        expect(onUnmount).not.toHaveBeenCalled();
        expect(onAction).not.toHaveBeenCalled();
      }
      await screen.getByRole("button", { name: "Stop dictation", exact: true }).click();
      await screen.getByRole("button", { name: "Opaque action", exact: true }).click();
      expect(onAction).toHaveBeenCalledTimes(2);
      expect(richAction.getAttribute("data-action-id")).toBe("exact-captured-action");
    } finally {
      await screen.unmount();
    }
    expect(onUnmount).toHaveBeenCalledTimes(1);
  });

  it("refreshes mounted heatmap month, weekday and hovered duration caches on locale changes", async () => {
    const day = "2026-10-11";
    const screen = await render(
      <ActivityHeatmap
        bounds={{ startDay: "2026-10-01", endDay: day }}
        days={[
          {
            day,
            generatingMs: 60_000,
            inputTokens: 0,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
            userMessages: 0,
          },
        ]}
      />,
    );
    try {
      const cell = document.querySelector<HTMLElement>(`[data-activity-day="${day}"]`);
      expect(cell).not.toBeNull();
      await page.elementLocator(cell!).hover();
      // Presentation language does not replace the viewer-native calendar or
      // timezone policy. Assert the complete existing tooltip, not a partial
      // duration that would miss accidental date loss during a locale switch.
      const date = new Intl.DateTimeFormat(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      }).format(new Date(`${day}T00:00:00Z`));
      for (const [locale, month, weekday, duration] of [
        ["ja", "10月", "月", "生成時間 1分"],
        ["ko", "10월", "월", "1분 동안 생성"],
        ["en", "Oct", "Mon", "1m generating"],
      ] as const) {
        setUiLocale(locale);
        await expect.element(screen.getByText(month, { exact: true })).toBeInTheDocument();
        await expect.element(screen.getByText(weekday, { exact: true })).toBeInTheDocument();
        await expect.element(page.getByRole("tooltip")).toHaveTextContent(`${duration} · ${date}`);
        expect(document.querySelector(`[data-activity-day="${day}"]`)).toBe(cell);
        expect(cell?.getAttribute("data-activity-in-range")).toBe("true");
      }
    } finally {
      await screen.unmount();
    }
  });
});
