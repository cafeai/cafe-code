/** Opaque pane identities are local scheduling ownership, not wire authority. */
export type VisualizationPane = Readonly<object>;
export const createVisualizationPane = (): VisualizationPane => Object.freeze({});
