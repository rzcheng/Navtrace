import type { PathId } from "../core/contract.ts";

/** One name and one color per path, everywhere on the site. */
export interface PathIdentity {
  id: PathId;
  name: string;
  short: string;
  /** For white panels. Mirrors --dr, --ekf and --gated in tokens.css. */
  onPaper: string;
  /** For the dark tarmac stage. */
  onTarmac: string;
  /** Second cue beside color: SVG stroke-dasharray for charts. */
  dash: string;
}

export const IDENTITY: Record<PathId, PathIdentity> = {
  truth: { id: "truth", name: "Truth", short: "Truth", onPaper: "#17181a", onTarmac: "#ffffff", dash: "" },
  dr: { id: "dr", name: "Dead reckoning", short: "DR", onPaper: "#c76a00", onTarmac: "#e08320", dash: "2 4" },
  ekf: { id: "ekf", name: "Basic EKF", short: "EKF", onPaper: "#2468d8", onTarmac: "#4b97f5", dash: "" },
  gated: { id: "gated", name: "Gated EKF", short: "Gated", onPaper: "#c0267e", onTarmac: "#e0489a", dash: "7 3" },
};
