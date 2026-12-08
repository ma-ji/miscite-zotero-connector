import { config } from "../package.json";
import hooks from "./hooks";
import { createZToolkit } from "./utils/ztoolkit";

export interface CancellableTimer {
  cancel(): void;
}

class Addon {
  public data: {
    alive: boolean;
    config: typeof config;
    env: "development" | "production";
    initialized?: boolean;
    ztoolkit: ZToolkit;
    locale?: {
      current: any;
    };
    syncTimer: CancellableTimer | number | null;
    startupTimer: CancellableTimer | number | null;
  };
  public hooks: typeof hooks;
  public api: object;

  constructor() {
    this.data = {
      alive: true,
      config,
      env: __env__,
      initialized: false,
      ztoolkit: createZToolkit(),
      syncTimer: null,
      startupTimer: null,
    };
    this.hooks = hooks;
    this.api = {};
  }
}

export default Addon;
