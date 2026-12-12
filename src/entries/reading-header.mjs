const marker = "<!-- READING_ACTIONS -->";

export function addReadingAction(html, action) {
  if (html.includes(marker)) return html.replace(marker, () => action + marker);
  // Older standalone templates have no marker. Ignore header markup inside the appearance script.
  return html.replace(/(<body\b[^>]*>[\s\S]*?)<\/header>/i, (_, body) => body + action + "</header>");
}
