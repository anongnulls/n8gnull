import { makeSecretProviderDefinitionRegistry } from "@t3tools/secret-provider-core/shared/definition";

/**
 * n8gnull removes remote secret providers (1Password) in favor of the local encrypted vault.
 */
export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([]);
