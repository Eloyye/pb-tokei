export type NavigationDecision =
  | { readonly kind: "allow" }
  | { readonly kind: "open_external"; readonly url: string }
  | { readonly kind: "deny" };

export const SECURE_WEB_PREFERENCES = {
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
} as const;

export function decideNavigation(targetUrl: string, appOrigin: string): NavigationDecision {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return { kind: "deny" };
  }

  if (parsed.origin !== "null" && parsed.origin === appOrigin) {
    return { kind: "allow" };
  }

  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return { kind: "open_external", url: parsed.toString() };
  }

  return { kind: "deny" };
}
