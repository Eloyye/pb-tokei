import { createContext, useContext } from "react";

export const OpenSettingsContext = createContext<() => void>(() => {});

export function useOpenSettings(): () => void {
  return useContext(OpenSettingsContext);
}
