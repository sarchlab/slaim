import { Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import type { ReactNode } from "react";
import { ApiError } from "../api/client.ts";
import { DANGER } from "../theme.ts";

/** Asks before an action that cannot be undone. */
export function confirmDestructive({ title, message, confirmLabel, onConfirm }: { title: string; message: ReactNode; confirmLabel: string; onConfirm: () => void }): void {
  modals.openConfirmModal({
    title,
    centered: true,
    children: <Text size="sm">{message}</Text>,
    labels: { confirm: confirmLabel, cancel: "Go back" },
    confirmProps: { color: DANGER },
    onConfirm,
  });
}

/**
 * For a removal that the server refuses while tasks it has to kill may still
 * run, saying that `force` overrides it: asks whether to. True if `error` is
 * such a refusal.
 */
export function offerForce(error: Error, { title, onlyIf, onConfirm }: { title: string; onlyIf: string; onConfirm: () => void }): boolean {
  if (!(error instanceof ApiError && error.status === 409 && error.message.includes("force=true"))) return false;
  confirmDestructive({ title, message: `${error.message} Forcing gives up on killing those tasks: do it only if ${onlyIf}.`, confirmLabel: "Force remove", onConfirm });
  return true;
}
