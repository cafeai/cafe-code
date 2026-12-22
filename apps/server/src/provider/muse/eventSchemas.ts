import type { ProviderRuntimeEventBase, TurnId } from "@cafecode/contracts";
import * as Schema from "effect/Schema";

export const MuseId = Schema.NonEmptyString.check(
  Schema.isMaxLength(256),
  Schema.isTrimmed(),
  Schema.makeFilter((id) => !/[\p{Cc}\p{Bidi_Control}]/u.test(id)),
);

export interface MuseEventScope {
  readonly sessionId: string;
  readonly turnId: TurnId;
  readonly base: () => ProviderRuntimeEventBase;
}
