import { contextBridge, ipcRenderer } from "electron";

interface NotifyOptions {
  silent?: boolean;
}

interface OmniStudioDesktopAPI {
  readonly isDesktop: true;
  notify: (title: string, body: string, options?: NotifyOptions) => Promise<boolean>;
  openExternal: (url: string) => Promise<boolean>;
  getVersion: () => Promise<string>;
  onStartVoice: (callback: () => void) => () => void;
}

const desktopApi: OmniStudioDesktopAPI = {
  isDesktop: true,
  notify: (title: string, body: string, options?: NotifyOptions): Promise<boolean> =>
    ipcRenderer.invoke("omnistudio:notify", title, body, options),
  openExternal: (url: string): Promise<boolean> =>
    ipcRenderer.invoke("omnistudio:open-external", url),
  getVersion: (): Promise<string> => ipcRenderer.invoke("omnistudio:get-version"),
  onStartVoice: (callback: () => void): (() => void) => {
    const listener = (): void => {
      callback();
    };
    ipcRenderer.on("omnistudio:start-voice", listener);
    return () => {
      ipcRenderer.removeListener("omnistudio:start-voice", listener);
    };
  },
};

contextBridge.exposeInMainWorld("omnistudioDesktop", desktopApi);
