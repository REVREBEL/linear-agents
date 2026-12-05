export function stripControlTags(text) {
  return String(text ?? '').replace(/<od-done[^>]*\/?>/gi, '').trim();
}

export function sanitizeForOpenDesign(text) {
  return stripControlTags(text)
    .replace(/- \[[ xX]\]/g, '-')
    .replace(/\b[Aa]cceptance [Cc]riteria\b/g, 'Target Requirements')
    .replace(/\b[Aa]cceptance [Rr]equirement\b/g, 'Target Requirement')
    .replace(/\b[Vv]erification [Cc]hecklist\b/g, 'Validation Notes')
    .replace(/\b[Cc]hecklist\b/g, 'Action List')
    .replace(/\b[Vv]erification\b/g, 'Validation')
    .replace(/\b[Vv]erified\b/g, 'Confirmed');
}

const REPLY_PREFIXES = {
  od: 'opendesign agent reply:',
  ch: 'openchamber agent reply:',
  oc: 'opencode agent reply:',
  chatgbt: 'chatgpt reply:',
};

export function formatRoutedMessage(fromAgentId, text) {
  const body = String(text ?? '').trim();
  const prefix = REPLY_PREFIXES[fromAgentId];
  if (!prefix || !body) return body;
  if (body.toLowerCase().startsWith(prefix.toLowerCase())) return body;
  return `${prefix}\n\n${body}`;
}
