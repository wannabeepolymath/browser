import { version } from "../../package.json";

export function desktopVersion(app: { isPackaged: boolean; getVersion(): string }) {
  return app.isPackaged ? app.getVersion() : version;
}
