import {
  MAX_HTTPS_CERTIFICATE_NAMES,
  normalizeHttpsCertificateName,
  type EnvironmentId,
} from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { useState } from "react";

import { ensureWorkspaceApi } from "~/environments/workspaceApi";
import { useUiLocale } from "~/i18n";
import { useServerConfig } from "~/rpc/serverState";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Textarea } from "../ui/textarea";
import { BusyButtonLabel, SettingsRow } from "./settingsLayout";

type EditError = { kind: "invalid"; name: string } | { kind: "limit" | "save" };

export function HttpsCertificateNamesRow({
  environmentId,
}: {
  environmentId?: EnvironmentId | null;
}) {
  const locale = useUiLocale();
  const settings = useServerConfig(environmentId)?.settings;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<EditError | null>(null);

  const save = async () => {
    const names = new Set<string>();
    for (const line of draft.split("\n")) {
      if (!line.trim()) continue;
      const name = normalizeHttpsCertificateName(line);
      if (!name) {
        setError({ kind: "invalid", name: line.trim() });
        return;
      }
      names.add(name);
    }
    if (names.size > MAX_HTTPS_CERTIFICATE_NAMES) {
      setError({ kind: "limit" });
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await ensureWorkspaceApi(environmentId ?? undefined).server.updateSettings({
        httpsCertificateNames: [...names],
      });
      if (
        updated.httpsCertificateNames?.length !== names.size ||
        !updated.httpsCertificateNames.every((name) => names.has(name))
      ) {
        setError({ kind: "save" });
        return;
      }
      setOpen(false);
    } catch {
      setError({ kind: "save" });
    } finally {
      setSaving(false);
    }
  };

  const errorText =
    error?.kind === "invalid"
      ? uiText(
          "Enter a valid IP address or hostname for {name}.",
          { name: error.name },
          undefined,
          locale,
        )
      : error?.kind === "limit"
        ? uiText(
            "Enter up to {limit} addresses.",
            { limit: MAX_HTTPS_CERTIFICATE_NAMES },
            undefined,
            locale,
          )
        : error?.kind === "save"
          ? uiText("Could not save certificate addresses.", undefined, undefined, locale)
          : null;

  return (
    <SettingsRow
      searchId="connections.httpsCertificateAddresses"
      title={uiText("HTTPS certificate addresses", undefined, undefined, locale)}
      description={uiText(
        "Cafe adds these IP addresses and hostnames to its certificate when the server restarts.",
        undefined,
        undefined,
        locale,
      )}
      control={
        <Dialog
          open={open}
          onOpenChange={(next) => {
            if (saving) return;
            if (next) {
              setDraft(settings?.httpsCertificateNames.join("\n") ?? "");
              setError(null);
            }
            setOpen(next);
          }}
        >
          <DialogTrigger render={<Button variant="outline" size="sm" disabled={!settings} />}>
            {uiText("Edit addresses", undefined, undefined, locale)}
          </DialogTrigger>
          <DialogPopup className="max-w-sm">
            <DialogHeader>
              <DialogTitle>
                {uiText("HTTPS certificate addresses", undefined, undefined, locale)}
              </DialogTitle>
              <DialogDescription>
                {uiText(
                  "Enter one IP address or hostname per line. A DNS wildcard such as *.example.com matches one level of subdomains.",
                  undefined,
                  undefined,
                  locale,
                )}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <Textarea
                aria-label={uiText(
                  "Additional certificate addresses",
                  undefined,
                  undefined,
                  locale,
                )}
                aria-invalid={error?.kind === "invalid" || error?.kind === "limit" || undefined}
                className="min-h-24 font-mono"
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  setError(null);
                }}
                disabled={saving}
                maxLength={MAX_HTTPS_CERTIFICATE_NAMES * 254}
                autoFocus
                spellCheck={false}
              />
              {errorText ? (
                <p role="alert" className="mt-2 wrap-anywhere text-xs text-destructive-foreground">
                  {errorText}
                </p>
              ) : null}
            </DialogPanel>
            <DialogFooter variant="bare">
              <Button variant="outline" disabled={saving} onClick={() => setOpen(false)}>
                {uiText("Cancel", undefined, undefined, locale)}
              </Button>
              <Button disabled={saving} aria-busy={saving || undefined} onClick={() => void save()}>
                <BusyButtonLabel busy={saving}>
                  {uiText("Save", undefined, undefined, locale)}
                </BusyButtonLabel>
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      }
    />
  );
}
