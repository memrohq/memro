export function setTheme(prefs, theme) {
  return { ...prefs, appearance: { ...prefs.appearance, theme } };
}
