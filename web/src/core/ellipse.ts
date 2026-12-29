/** Nominal 95% threshold for a 2D Gaussian: chi-square, 2 degrees of freedom. */
export const CHI2_95_2D = 5.991464547107979;

export interface Ellipse {
  /** Semi-axes in meters, major first. */
  major: number;
  minor: number;
  /** Direction of the major axis, counterclockwise from world +x. */
  angle: number;
}

/** Ellipse of points whose squared Mahalanobis distance equals `threshold`. */
export function covarianceEllipse(p00: number, p01: number, p11: number, threshold = CHI2_95_2D): Ellipse {
  const mean = 0.5 * (p00 + p11);
  const spread = Math.hypot(0.5 * (p00 - p11), p01);
  return {
    major: Math.sqrt(Math.max(0, mean + spread) * threshold),
    minor: Math.sqrt(Math.max(0, mean - spread) * threshold),
    angle: 0.5 * Math.atan2(2 * p01, p00 - p11),
  };
}
