import { uiText } from "@cafecode/shared/i18n";

export class PrimaryEnvironmentConflictError extends Error {
  constructor() {
    super(uiText("This server is already connected as your primary server."));
    this.name = "PrimaryEnvironmentConflictError";
  }
}
