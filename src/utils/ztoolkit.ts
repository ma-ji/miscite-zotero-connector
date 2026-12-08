import {
  BasicTool,
  ProgressWindowHelper,
  makeHelperTool,
  unregister,
} from "zotero-plugin-toolkit";
import { config } from "../../package.json";

export { createZToolkit };

class MisciteToolkit extends BasicTool {
  ProgressWindow = makeHelperTool(ProgressWindowHelper, this);

  unregisterAll(): void {
    unregister(this);
  }
}

function createZToolkit() {
  const _ztoolkit = new MisciteToolkit();
  initZToolkit(_ztoolkit);
  return _ztoolkit;
}

function initZToolkit(_ztoolkit: MisciteToolkit) {
  const env = __env__;
  _ztoolkit.basicOptions.log.prefix = `[${config.addonName}]`;
  _ztoolkit.basicOptions.log.disableConsole = env === "production";
  _ztoolkit.basicOptions.api.pluginID = config.addonID;
  _ztoolkit.ProgressWindow.setIconURI(
    "default",
    `chrome://${config.addonRef}/content/icons/favicon.png`,
  );
}
