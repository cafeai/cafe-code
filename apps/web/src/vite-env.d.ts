/// <reference types="vite/client" />

import type { DesktopBridge, LocalApi } from "@cafecode/contracts";
import type { CafeAndroidBridge } from "./environments/android/bridge";

interface ImportMetaEnv {
  readonly VITE_HTTP_URL: string;
  readonly VITE_WS_URL: string;
  readonly APP_VERSION: string;
  readonly CAFE_SOURCE_REVISION?: string | null;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare global {
  interface Window {
    nativeApi?: LocalApi;
    desktopBridge?: DesktopBridge;
    cafeAndroidBridge?: CafeAndroidBridge;
    __cafeAndroidHandleBack?: () => boolean;
  }
}
