declare const __YANTU_API_BASE_URL__: string;
declare const __YANTU_WEB_BASE_URL__: string;

declare const __YANTU_SERVER_BUILD__: boolean;

export interface BuildConfig {
  serverBuild: boolean;
  apiBaseUrl: string;
  webBaseUrl: string;
}

export const buildConfig: BuildConfig = {
  serverBuild: typeof __YANTU_SERVER_BUILD__ !== "undefined" && __YANTU_SERVER_BUILD__,
  apiBaseUrl: typeof __YANTU_API_BASE_URL__ === "string" ? __YANTU_API_BASE_URL__ : "http://127.0.0.1:8090/api/v1",
  webBaseUrl: typeof __YANTU_WEB_BASE_URL__ === "string" ? __YANTU_WEB_BASE_URL__ : "http://127.0.0.1:5173",
};
