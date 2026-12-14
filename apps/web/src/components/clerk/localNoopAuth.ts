/* oxlint-disable t3code/no-hookless-use-function -- Zero-dep offline stub preserving @clerk/react hook signatures. */
import type { ReactNode } from "react";

/**
 * n8gnull zero-cloud local-only auth stub.
 * Completely replaces @clerk/react and @clerk/electron with a zero-dep offline stub.
 */

export interface ClerkProviderProps {
  readonly publishableKey?: string;
  readonly appearance?: unknown;
  readonly children?: ReactNode;
  readonly [key: string]: unknown;
}

export function useAuth(_options?: unknown) {
  return {
    isLoaded: true,
    isSignedIn: false,
    userId: null as string | null,
    sessionId: null as string | null,
    orgId: null as string | null,
    getToken: async (_options?: unknown): Promise<string | null> => null,
    signOut: async (): Promise<void> => {},
  };
}

export function useClerk() {
  return {
    loaded: true,
    status: "ready" as string,
    client: null,
    session: null as { readonly getToken: (opts?: unknown) => Promise<string | null> } | null,
    user: null,
    openSignIn: (_opts?: unknown) => {},
    openSignUp: (_opts?: unknown) => {},
    openUserProfile: (_opts?: unknown) => {},
    signOut: async (_opts?: unknown) => {},
    addListener: () => () => {},
  };
}

function UserButtonImpl(_props: Record<string, unknown>): null {
  return null;
}

UserButtonImpl.UserProfilePage = function UserProfilePage(_props: Record<string, unknown>): null {
  return null;
};

export const UserButton = UserButtonImpl;

export function ClerkProvider({ children }: ClerkProviderProps): ReactNode {
  return children ?? null;
}

export function passkeys() {
  return {};
}
