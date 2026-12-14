export declare class StatsigClient {
  loadingStatus: string;
  constructor(sdkKey?: string, user?: unknown, options?: unknown);
  initializeAsync(): Promise<{ success: boolean; duration: number; source: string }>;
  initializeSync(): { success: boolean; duration: number; source: string };
  updateUserAsync(user?: unknown): Promise<{ success: boolean; duration: number; source: string }>;
  updateUserSync(user?: unknown): { success: boolean; duration: number; source: string };
  checkGate(name: string): boolean;
  getFeatureGate(name: string): {
    name: string;
    value: boolean;
    ruleID: string;
    details: { reason: string };
  };
  getDynamicConfig(name: string): {
    name: string;
    value: Record<string, unknown>;
    get<T>(key: string, fallback: T): T;
    getValue<T>(key: string, fallback: T): T;
  };
  getExperiment(name: string): {
    name: string;
    value: Record<string, unknown>;
    get<T>(key: string, fallback: T): T;
    getValue<T>(key: string, fallback: T): T;
  };
  getLayer(name: string): {
    name: string;
    value: Record<string, unknown>;
    get<T>(key: string, fallback: T): T;
    getValue<T>(key: string, fallback: T): T;
  };
  getParameterStore(name: string): {
    name: string;
    value: Record<string, unknown>;
    get<T>(key: string, fallback: T): T;
    getValue<T>(key: string, fallback: T): T;
  };
  logEvent(eventName: string, value?: unknown, metadata?: unknown): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  on(event: string, listener: (...args: unknown[]) => void): void;
  off(event: string, listener: (...args: unknown[]) => void): void;
  dataAdapter: Record<string, unknown>;
}

export declare const LogLevel: Record<string, number>;
export declare const Log: Record<string, unknown>;
export declare function _getInstance(sdkKey?: string): StatsigClient;
