import path from 'node:path';
import fs from 'node:fs';

function normalize(s) {
  return s.toLowerCase().replace(/[\s\-_:：、，。！？]+/g, '').replace(/[^\w一-鿿]/g, '');
}

function cleanContent(content) {
  let c = content.trim();
  // strip outer ```markdown or ```md fence
  c = c.replace(/^```(?:markdown|md)\r?\n/, '').replace(/\r?\n```$/, '').trim();
  // strip ```yaml fence nested inside frontmatter delimiters
  c = c.replace(/^(---\r?\n)```ya?ml?\r?\n/, '$1');
  c = c.replace(/\n```(\r?\n---)/, '$1');
  return c;
}

// Every name a [[link]] can resolve to: the filename slug of each note, plus its
// frontmatter `aliases` (how Obsidian resolves [[Alias]] too) — so a link written
// against a note's other-language name or abbreviation isn't a dead link.
function listNoteSlugs(notesDir) {
  const slugs = new Set();
  if (!fs.existsSync(notesDir)) return slugs;
  for (const f of fs.readdirSync(notesDir).filter(f => f.endsWith('.md'))) {
    slugs.add(normalize(path.basename(f, '.md')));
    const fm = fs.readFileSync(path.join(notesDir, f), 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const aliases = fm?.[1].match(/^aliases:\s*(.+)$/m)?.[1];
    if (!aliases) continue;
    for (const a of aliases.replace(/^\[|\]$/g, '').split(',')) {
      const n = normalize(a.replace(/^\s*['"]|['"]\s*$/g, ''));
      if (n) slugs.add(n);
    }
  }
  return slugs;
}

// Strips typed links whose target note doesn't exist. The stripped links are
// returned too — they're the LLM's judgment that a note *should* exist, and
// saveNote records them in meta/wanted-notes.md instead of losing them.
function removeDeadLinks(content, notesDir) {
  const stripped = [];
  const existing = listNoteSlugs(notesDir);
  const cleaned = content.replace(/^([^\S\r\n]*\w[^:\n]*::\s*)\[\[([^\]|]+)(?:\|[^\]]*)?\]\](.*)/gm, (match, prefix, title) => {
    if (existing.has(normalize(title))) return match;
    stripped.push({ target: title.trim(), type: prefix.match(/(\w+)\s*::/)?.[1] || 'related' });
    return '';
  });
  return { content: cleaned, stripped };
}

// Sets the frontmatter `updated:` field to today on every write, so freshness
// metadata never depends on the LLM remembering to bump it.
function bumpUpdated(content) {
  const m = content.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
  if (!m) return content;
  const today = new Date().toISOString().slice(0, 10);
  const fm = m[2].replace(/^(updated:\s*).*$/m, `$1${today}`);
  return content.slice(0, m.index) + m[1] + fm + m[3] + content.slice(m.index + m[0].length);
}

const LEDGER_HEADER = `# Wanted Notes

Typed links the LLM tried to create to notes that don't exist yet, captured when the
links were stripped. A wishlist of notes worth creating. Rows are pruned automatically
once the target note exists.

| Date | Target | Link Type | Wanted By |
| --- | --- | --- | --- |
`;

function recordWantedNotes(wikiPath, fromSlug, stripped) {
  const ledgerPath = path.join(wikiPath, 'meta', 'wanted-notes.md');
  if (stripped.length === 0 && !fs.existsSync(ledgerPath)) return;
  const existing = listNoteSlugs(path.join(wikiPath, 'notes'));

  // key: normalized target + wanting note — re-saving a note never duplicates rows.
  const rows = new Map();
  if (fs.existsSync(ledgerPath)) {
    for (const line of fs.readFileSync(ledgerPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\|\s*(\d{4}-\d{2}-\d{2})\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/);
      if (!m) continue;
      const [, date, target, type, from] = m;
      if (existing.has(normalize(target))) continue; // target was created — prune
      rows.set(`${normalize(target)}|${from}`, { date, target, type, from });
    }
  }

  const today = new Date().toISOString().slice(0, 10);
  for (const { target, type } of stripped) {
    const key = `${normalize(target)}|${fromSlug}`;
    if (!rows.has(key)) rows.set(key, { date: today, target, type, from: fromSlug });
  }

  const body = [...rows.values()]
    .map(r => `| ${r.date} | ${r.target} | ${r.type} | ${r.from} |`)
    .join('\n');
  fs.writeFileSync(ledgerPath, LEDGER_HEADER + body + (body ? '\n' : ''));
}

// The authoritative note-naming rule: <domain>-<topic>-<title>, slugified with the
// repo's CJK-aware rule. Returns null when domain or topic is missing so the caller
// can fall back (saveNote -> title-only; renameToSchema -> skip + flag). Same slugify
// as saveNote/saveSource here, bin/wiki.js (slugToPath), and lint.js (applyLintOps).
export function schemaName({ domain, topic, title }) {
  if (!domain || !topic) return null;
  return `${domain}-${topic}-${title}`.replace(/[^a-zA-Z0-9一-鿿]+/g, '-').replace(/^-|-$/g, '');
}

// The Obsidian-navigable form of a reference to a file in sources/: a quoted
// wikilink, so the `source:` frontmatter property renders as a clickable link.
// Markdown sources link extensionless (Obsidian resolves [[name]] to name.md);
// non-md sources (PDF, txt, images, …) MUST carry the extension — [[paper]] would
// resolve to paper.md, never paper.pdf. Quotes because bare [[...]] is invalid YAML.
// `filename` is the source's basename WITH its extension (e.g. "paper.pdf", "x.md").
export function sourceWikilink(filename) {
  const ext = path.extname(filename);
  const target = ext.toLowerCase() === '.md' ? path.basename(filename, ext) : filename;
  return `"[[${target}]]"`;
}

// URL ingests cite the original address in literature-note frontmatter while still
// retaining a local sources/ snapshot for extraction, staleness checks, and ^[]
// citation markers. File ingests keep the existing Obsidian wikilink behavior.
export function sourceFrontmatterValue(filename, url = null) {
  return url ? JSON.stringify(url) : sourceWikilink(filename);
}

export function slugifyFileBase(title) {
  return String(title).replace(/[^a-zA-Z0-9一-鿿]+/g, '-').replace(/^-|-$/g, '');
}

// Plain YAML scalars break on ": ", " #", newlines, or a leading indicator
// character — quote those (JSON.stringify output is a valid YAML double-quoted
// scalar). Over-quoting is harmless; under-quoting corrupts frontmatter.
export function yamlScalar(value) {
  const s = String(value ?? '');
  if (s === '') return s;
  if (/[\r\n]|: |\s#|^\s|\s$|:$|^[-?:,\[\]{}#&*!|>'"%@`]/.test(s)) return JSON.stringify(s);
  return s;
}

function uniqueFilePath(dir, base, ext) {
  let filename = `${base}${ext}`;
  if (!fs.existsSync(path.join(dir, filename))) return path.join(dir, filename);
  let n = 2;
  while (fs.existsSync(path.join(dir, `${base}-${n}${ext}`))) n++;
  return path.join(dir, `${base}-${n}${ext}`);
}

export function saveSource(wikiPath, { title, question, content }) {
  const sourcesDir = path.join(wikiPath, 'sources');
  const fullPath = uniqueFilePath(sourcesDir, slugifyFileBase(title), '.md');
  const today = new Date().toISOString().slice(0, 10);
  const header = `---\ntitle: ${yamlScalar(title)}\nquestion: ${yamlScalar(question)}\ncreated: ${today}\n---\n\n`;
  fs.writeFileSync(fullPath, header + content);
  return fullPath;
}

export function saveFetchedSource(wikiPath, { title, url, content, sourceType = 'web' }) {
  const sourcesDir = path.join(wikiPath, 'sources');
  const fullPath = uniqueFilePath(sourcesDir, slugifyFileBase(title), '.md');
  const today = new Date().toISOString().slice(0, 10);
  const header = `---\ntitle: ${yamlScalar(title)}\nurl: ${yamlScalar(url)}\ntype: ${sourceType}\nfetched: ${today}\n---\n\n`;
  fs.writeFileSync(fullPath, header + content);
  return fullPath;
}

// Returns { path, renamed }. `renamed` is true when a slug collision forced a
// numeric suffix — callers should warn loudly and log it, since a suffixed slug
// can't be reached by title-derived links until a human renames or merges it.
// Operations whose job is overwriting (rewrite, ingest's note updates) pass
// allowOverwrite: true; ask and ingest's literature note must never silently
// replace an existing note (and its Human Insight), so they keep the default.
export function saveNote(wikiPath, { title, content, allowOverwrite = false, slug = null }) {
  const notesDir = path.join(wikiPath, 'notes');
  // `slug` (an existing filename basename) pins the target verbatim — used by the
  // in-place-overwrite callers (update, ingest fan-out, applyLintOps) so a re-save
  // never recomputes/double-prefixes the name. New notes derive the schema name from
  // the frontmatter domain/topic prefix + the title arg, falling back to title-only.
  // Frontmatter-anchored so a body line starting `domain:`/`topic:` can't hijack
  // the filename derivation.
  const fmBlock = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] || '';
  const domain = fmBlock.match(/^domain:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '');
  const topic = fmBlock.match(/^topic:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '');
  const base = slug != null
    ? slug
    : (schemaName({ domain, topic, title }) || title.replace(/[^a-zA-Z0-9一-鿿]+/g, '-').replace(/^-|-$/g, ''));
  let filename = base + '.md';
  let renamed = false;
  if (!allowOverwrite && fs.existsSync(path.join(notesDir, filename))) {
    let n = 2;
    while (fs.existsSync(path.join(notesDir, `${base}-${n}.md`))) n++;
    filename = `${base}-${n}.md`;
    renamed = true;
  }
  const fullPath = path.join(notesDir, filename);
  const { content: cleaned, stripped } = removeDeadLinks(cleanContent(content), notesDir);
  fs.writeFileSync(fullPath, bumpUpdated(cleaned));
  recordWantedNotes(wikiPath, path.basename(filename, '.md'), stripped);
  return { path: fullPath, renamed };
}

// Deterministically insert a line at the end of a `## <section>` block (before
// the next `## ` heading). Returns null when the section is missing.
export function appendToSection(content, section, line) {
  const heading = content.match(new RegExp(`^## ${section}\\s*$`, 'm'));
  if (!heading) return null;
  const sectionStart = heading.index + heading[0].length;
  const nextHeading = content.slice(sectionStart).search(/^## /m);
  const insertAt = nextHeading === -1 ? content.length : sectionStart + nextHeading;
  const before = content.slice(0, insertAt).replace(/\s*$/, '');
  const after = content.slice(insertAt);
  return `${before}\n${line}\n${after ? '\n' + after : ''}`;
}

// Bounded at the next ## heading so a section a human added after Human Insight
// is not captured (and later clobbered by restoreHumanInsight).
export function extractHumanInsight(content) {
  const match = content.match(/^## Human Insight\s*\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  if (!match) return null;
  const text = match[1].trim();
  return text.length > 0 ? text : null;
}

export function restoreHumanInsight(content, insight) {
  if (!insight) return content;
  // A rewrite that dropped the heading must not drop the insight with it —
  // append the section instead of silently losing the human's writing.
  if (!/^## Human Insight[^\S\r\n]*$/m.test(content)) {
    return `${content.trimEnd()}\n\n## Human Insight\n\n${insight}\n`;
  }
  return content
    .replace(/^## Human Insight[\s\S]*?(?=^## |(?![\s\S]))/m, `## Human Insight\n\n${insight}\n\n`)
    .replace(/\s+$/, '\n');
}
