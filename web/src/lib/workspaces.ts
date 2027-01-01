/** The jobs whose time counts toward the Operator Time Ratio. */
export const OPERATOR_WORKSPACES = ["calibrate", "annotate", "review"] as const;
export type OperatorWorkspace = (typeof OPERATOR_WORKSPACES)[number];

/**
 * The jobs a Match can be opened for; each is a tab in the top bar and its own route. Labelling
 * the ball makes training data, so it records no operator time.
 */
export const WORKSPACES = [...OPERATOR_WORKSPACES, "label", "report"] as const;
export type Workspace = (typeof WORKSPACES)[number];

export const WORKSPACE_LABELS: Record<Workspace, string> = {
  calibrate: "Calibrate",
  annotate: "Annotate",
  review: "Review",
  label: "Label ball",
  report: "Report",
};

export function isWorkspace(value: string): value is Workspace {
  return (WORKSPACES as readonly string[]).includes(value);
}

export function isOperatorWorkspace(value: string): value is OperatorWorkspace {
  return (OPERATOR_WORKSPACES as readonly string[]).includes(value);
}
