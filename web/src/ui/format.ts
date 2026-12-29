/** Number formatting shared by every panel. Missing values read "n/a". */
export function fixed(value: number | null | undefined, digits = 2): string {
  return value === null || value === undefined || !Number.isFinite(value) ? "n/a" : value.toFixed(digits);
}
export const meters = (value: number | null | undefined, digits = 2) => {
  const text = fixed(value, digits);
  return text === "n/a" ? text : `${text} m`;
};
export const seconds = (value: number, digits = 1) => `${value.toFixed(digits)} s`;
export const degrees = (radians: number, digits = 1) => `${((radians * 180) / Math.PI).toFixed(digits)}\u00b0`;
