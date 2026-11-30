/**
 * Which environments take orders (docs/order-entry.md).
 *
 * The owner's saved setting is the switch that turns production orders on (Kenning's decision 38): off by default; a saved on is read back
 * at start (fluffyfiesta's decision 15, cut 6); anything unclear is still a no. improvedbroccoli places orders only in production (Kenning's decision 24).
 */

/**
 * Whether an order may go to this environment: production only, and only while the owner's saved setting is exactly `true`. Fails
 * closed: any other environment (a run-time 'demo' included), or a setting that is not exactly `true`, is a no.
 */
export function ordersAllowedIn(environment: 'production', ownerSettingOn: boolean): boolean {
  const env: unknown = environment;
  if (env !== 'production') return false;
  return (ownerSettingOn as unknown) === true;
}
