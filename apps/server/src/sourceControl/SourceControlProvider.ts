import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type {
  SourceControlProviderError,
  SourceControlProviderKind,
  SourceControlRepositoryCloneUrls,
} from "@cafecode/contracts";

export interface SourceControlProviderShape {
  readonly kind: SourceControlProviderKind;
  readonly getRepositoryCloneUrls: (input: {
    readonly cwd: string;
    readonly repository: string;
  }) => Effect.Effect<SourceControlRepositoryCloneUrls, SourceControlProviderError>;
}

export class SourceControlProvider extends Context.Service<
  SourceControlProvider,
  SourceControlProviderShape
>()("cafecode/source-control/SourceControlProvider") {}
