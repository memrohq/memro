// Saved preferences look like { appearance: { theme } }. Themes are "light", "dark" and "system" (the default).

export function readTheme(prefs) {
  return prefs.appearance?.theme ?? "system";
}

export const load = (json) => JSON.parse(json);
export const save = (prefs) => JSON.stringify(prefs);
