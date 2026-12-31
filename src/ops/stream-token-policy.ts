/** Keep the legacy compatibility gate explicit: only exact `true` retires distribution. */
export function isLegacyStreamTokenDistributionDisabled(value: string | undefined): boolean {
  return value === "true"
}
