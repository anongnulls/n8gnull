// Zero-dependency Statsig telemetry no-op override for @statsig/js-client and @statsig/client-core.
// Prevents any Statsig SDK telemetry or network traffic from shipping or executing.

class NoopConfig {
  constructor(name = "") {
    this.name = name;
    this.value = {};
    this.ruleID = "";
    this.details = { reason: "Noop" };
  }
  get(_key, fallback) {
    return fallback;
  }
  getValue(_key, fallback) {
    return fallback;
  }
}

export class StatsigClient {
  constructor(_sdkKey, _user, _options) {
    this.loadingStatus = "Ready";
  }
  async initializeAsync() {
    return { success: true, duration: 0, source: "Noop" };
  }
  initializeSync() {
    return { success: true, duration: 0, source: "Noop" };
  }
  async updateUserAsync() {
    return { success: true, duration: 0, source: "Noop" };
  }
  updateUserSync() {
    return { success: true, duration: 0, source: "Noop" };
  }
  checkGate() {
    return false;
  }
  getFeatureGate(name) {
    return { name, value: false, ruleID: "", details: { reason: "Noop" } };
  }
  getDynamicConfig(name) {
    return new NoopConfig(name);
  }
  getExperiment(name) {
    return new NoopConfig(name);
  }
  getLayer(name) {
    return new NoopConfig(name);
  }
  getParameterStore(name) {
    return new NoopConfig(name);
  }
  logEvent() {}
  async flush() {}
  async shutdown() {}
  on() {}
  off() {}
  dataAdapter = {
    attach() {},
    setData() {},
    getDataSync() {
      return null;
    },
    async getDataAsync() {
      return null;
    },
  };
}

export const LogLevel = {
  None: 0,
  Error: 1,
  Warn: 2,
  Info: 3,
  Debug: 4,
};

export const Log = {
  level: 0,
  debug() {},
  info() {},
  warn() {},
  error() {},
};

export function _getInstance() {
  return new StatsigClient();
}

export default {
  StatsigClient,
  LogLevel,
  Log,
  _getInstance,
};
