import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

// Retired request fields must fail decoding. Silently dropping them would turn
// an older client's review description into an ordinary prompt.
export const RemovedCodexReviewField = Schema.optionalKey(
  Schema.Never.annotate({ message: "Native Codex review has been removed." }),
);

// Keep the original validation for targets already in the orchestration journal.
const ReviewGitReference = TrimmedNonEmptyString.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^[^\s\p{Cc}-][^\s\p{Cc}]*$/u),
);

export const LegacyCodexReviewTarget = Schema.Union([
  Schema.Struct({ type: Schema.Literal("uncommittedChanges") }),
  Schema.Struct({ type: Schema.Literal("baseBranch"), branch: ReviewGitReference }),
  Schema.Struct({
    type: Schema.Literal("commit"),
    sha: TrimmedNonEmptyString.check(Schema.isPattern(/^[a-fA-F0-9]{7,64}$/)),
  }),
  Schema.Struct({
    type: Schema.Literal("custom"),
    instructions: TrimmedNonEmptyString.check(Schema.isMaxLength(16_000)),
  }),
]);
