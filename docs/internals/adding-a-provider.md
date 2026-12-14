# Adding a provider

## Choose the integration shape

1. [Choose a protocol adapter](./03_providers.md#choose-the-integration-shape) and check
   the existing [driver registrations](../../apps/server/src/provider/builtInDrivers.ts).
2. Describe the provider's [capabilities and permissions](./03_providers.md#honest-capabilities-and-permissions).
   Test two instances with different settings, including a request the user declines.
3. Exercise [turn and session behavior](./03_providers.md#cross-provider-traps-and-testing)
   with safe fixtures. Include cancellation, provider exit and reconnect.
4. Review the [privacy audit](../../PRIVACY_AUDIT.md) for data and network changes.
   Document any new destination, purpose, trigger and data sent.
