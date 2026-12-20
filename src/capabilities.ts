// What this browser supports right now, checked at run time and shown to the pilot, so a
// missing feature explains itself instead of a button that seems to do nothing.
export type Capability = "secure" | "cardAccess" | "ethosSwitch" | "offline" | "installable";
export interface CapabilityState { id: Capability; available: boolean }

export interface Environment {
  isSecureContext: boolean;
  showDirectoryPicker: boolean;
  hid: boolean;
  serviceWorker: boolean;
  /** Chromium announces an installable page with beforeinstallprompt; others have no such signal. */
  installPrompt: boolean;
  android: boolean;
}

export function environment(): Environment {
  return {
    isSecureContext: window.isSecureContext,
    showDirectoryPicker: typeof (window as any).showDirectoryPicker === "function",
    hid: typeof navigator.hid?.requestDevice === "function",
    serviceWorker: "serviceWorker" in navigator,
    installPrompt: "onbeforeinstallprompt" in window,
    android: /\bAndroid\b/.test(navigator.userAgent)
  };
}

export function capabilities(env: Environment): CapabilityState[] {
  return [
    { id: "secure", available: env.isSecureContext },
    { id: "cardAccess", available: env.isSecureContext && env.showDirectoryPicker },
    { id: "ethosSwitch", available: env.isSecureContext && env.hid },
    { id: "offline", available: env.isSecureContext && env.serviceWorker },
    { id: "installable", available: env.isSecureContext && env.serviceWorker && env.installPrompt }
  ];
}
