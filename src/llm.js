import OpenAI from 'openai';
import { getContentPrompt, getFormatPrompt, getRefinePrompt, getSuggestionsPrompt, getRepairPrompt, getQueryPrompt, getSynthesisFrontmatterPrompt } from './prompts.js';
import { getProvider } from './provider.js';
import { validateNote } from './validator.js';
import { completeChat, parseJsonObject } from './llm-runtime.js';
import { yamlScalar } from './note.js';

async function chat(config, providerName, OpenAIClient, { system, user }, { json = false } = {}) {
  const { client, model } = getProvider(config, providerName, OpenAIClient);
  const payload = {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ]
  };
  if (json) payload.response_format = { type: 'json_object' };
  return completeChat(client, payload);
}

const FRONTMATTER_KEYS = ['title', 'type', 'source', 'domain', 'topic', 'tags', 'aliases', 'description', 'created', 'updated'];

// The format pass returns {frontmatter, body} as JSON and the YAML is rendered
// here, in code — the model never emits YAML, which eliminates the fence /
// localized-key / quoting error class at the source.
function renderNote(frontmatter, body) {
  const today = new Date().toISOString().slice(0, 10);
  const lines = [];
  for (const key of FRONTMATTER_KEYS) {
    let value = frontmatter[key] ?? '';
    if (key === 'tags') {
      const tags = Array.isArray(value) ? value : String(value).replace(/^\[|\]$/g, '').split(',');
      value = `[${tags.map(t => String(t).trim().replace(/\s+/g, '-')).filter(Boolean).join(', ')}]`;
    } else if (key === 'aliases') {
      // Alternative names a [[link]] may resolve through (e.g. the English name
      // of a Chinese-titled note). Unlike tags they keep their spaces.
      const aliases = Array.isArray(value) ? value : String(value).replace(/^\[|\]$/g, '').split(',');
      value = `[${aliases.map(a => String(a).trim()).filter(Boolean).join(', ')}]`;
    } else if ((key === 'created' || key === 'updated') && !value) {
      value = today;
    }
    // tags/aliases are already rendered flow sequences; every other scalar is
    // YAML-escaped so a colon/newline in a model-supplied title can't break parsing.
    lines.push(`${key}: ${(key === 'tags' || key === 'aliases') ? value : yamlScalar(value)}`);
  }
  return `---\n${lines.join('\n')}\n---\n\n${String(body).trim()}\n`;
}

// Parse a {frontmatter, body} JSON reply into rendered markdown; null when the
// model ignored the JSON instruction (caller falls back to treating the raw
// reply as a legacy markdown note — saveNote's cleaning still applies).
export function assembleNote(raw) {
  try {
    const parsed = parseJsonObject(raw);
    if (parsed.frontmatter && typeof parsed.frontmatter === 'object' && typeof parsed.body === 'string') {
      return renderNote(parsed.frontmatter, parsed.body);
    }
  } catch { /* fall through */ }
  return null;
}

// Dates are code's job: the prompts never ask the model for created/updated
// (renderNote stamps today when absent), so any rewrite of an existing note must
// restore its original created: in code. No-op when `source` has no created line.
// Frontmatter-anchored: a body line starting `created:` must never be touched.
export function carryCreated(source, note) {
  const srcFm = source.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
  const created = srcFm?.match(/^created:[^\S\r\n]*(\S.*)$/m)?.[1]?.trim();
  if (!created) return note;
  const m = note.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
  if (!m) return note;
  const fm = m[2].replace(/^created:.*$/m, `created: ${created}`);
  return note.slice(0, m.index) + m[1] + fm + m[3] + note.slice(m.index + m[0].length);
}

// Aliases are part of how links resolve to a note, so a rewrite that omits them
// must not silently drop them. No-op when the existing note has none, or when
// the rewrite carried its own non-empty list. Frontmatter-anchored like carryCreated.
export function carryAliases(source, note) {
  const srcFm = source.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
  const prior = srcFm?.match(/^aliases:[^\S\r\n]*(\S.*)$/m)?.[1]?.trim();
  if (!prior || prior === '[]') return note;
  const m = note.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
  if (!m) return note;
  const current = m[2].match(/^aliases:[^\S\r\n]*(.*)$/m)?.[1]?.trim();
  if (current && current !== '[]') return note;
  const fm = m[2].replace(/^aliases:.*$/m, `aliases: ${prior}`);
  return note.slice(0, m.index) + m[1] + fm + m[3] + note.slice(m.index + m[0].length);
}

// Validate → at most ONE corrective call → best-effort. A persistently invalid
// note is still saved (with a warning) rather than lost; worst case is 1 extra call.
export async function repairNote(config, { note, providerName = 'default' }, OpenAIClient = OpenAI) {
  const errors = validateNote(note);
  if (errors.length === 0) return note;

  const prompt = getRepairPrompt(note, errors, config.language || 'zh');
  const raw = await chat(config, providerName, OpenAIClient, prompt, { json: true });
  const repaired = carryCreated(note, assembleNote(raw) || raw);

  const remaining = validateNote(repaired);
  // Strictly-better only: on an error-count tie the repair may have swapped in
  // different (possibly worse) errors, so keep the original.
  const best = remaining.length < errors.length ? repaired : note;
  const bestErrors = Math.min(remaining.length, errors.length);
  if (bestErrors > 0) {
    console.warn(`Note saved with unresolved schema issues:\n  - ${validateNote(best).join('\n  - ')}`);
  }
  return best;
}

// Pass 1: free-form answer, no schema to juggle. personaText/structureText are
// optional pass-1-only guidance loaded from <vault>/templates/ (see templates.js).
export async function answerQuestion(config, { question, providerName = 'default', personaText, structureText }, OpenAIClient = OpenAI) {
  const prompt = getContentPrompt(question, config.language || 'zh', { personaText, structureText });
  return chat(config, providerName, OpenAIClient, prompt);
}

// Closed-world counterpart of answerQuestion (wiki query): answer from the
// provided vault notes only. Free-form output — printed, never saved.
export async function queryWiki(config, { question, notes, providerName = 'default' }, OpenAIClient = OpenAI) {
  const prompt = getQueryPrompt(question, notes, config.language || 'zh');
  return chat(config, providerName, OpenAIClient, prompt);
}

// Persist a closed-world query answer as a synthesis note. One LLM call for
// frontmatter only — the grounded answer is kept verbatim, and Connections are
// derived in code from the [[links]] the answer already cites (deduped). This is
// the same split as dates/markers: the model judged relevance once (inside the
// answer), code harvests it deterministically. removeDeadLinks at saveNote drops
// any [[link]] whose target isn't a real note, so unfounded links can't leak.
export async function synthesize(config, { question, answer, providerName = 'default' }, OpenAIClient = OpenAI) {
  const prompt = getSynthesisFrontmatterPrompt(question, answer, config.domains, config.language || 'zh');
  const raw = await chat(config, providerName, OpenAIClient, prompt, { json: true });
  let fm = {};
  try { fm = parseJsonObject(raw); } catch { /* leave empty; repair fills gaps */ }

  const cited = [...new Set([...String(answer).matchAll(/\[\[([^\]]+)\]\]/g)].map(m => m[1].trim()))];
  const connections = cited.map(n => `related:: [[${n}]]`).join('\n');

  const body = [
    `## Question\n${question}`,
    `## Answer\n${answer}`,
    `## Connections${connections ? '\n' + connections : ''}`,
    '## Open Questions',
    '## Human Insight'
  ].join('\n\n') + '\n';

  const note = renderNote({ ...fm, type: 'synthesis', source: fm.source || '' }, body);
  return repairNote(config, { note, providerName }, OpenAIClient);
}

// Interactive ask: revise/extend the free-form answer per a follow-up. Schema
// concerns (frontmatter, links, sections) belong to the single format pass at save.
// personaText/structureText keep the same pass-1 guidance applied across follow-ups.
export async function refineAnswer(config, { answer, followUp, providerName = 'default', personaText, structureText }, OpenAIClient = OpenAI) {
  const prompt = getRefinePrompt(answer, followUp, config.language || 'zh', { personaText, structureText });
  return chat(config, providerName, OpenAIClient, prompt);
}

// Interactive ask: propose related follow-up questions for the refine loop.
// Best-effort — a malformed reply yields no suggestions rather than throwing, so a
// failed suggestion call never blocks the user from typing their own follow-up.
export async function suggestQuestions(config, { answer, providerName = 'default', count = 3 }, OpenAIClient = OpenAI) {
  const prompt = getSuggestionsPrompt(answer, config.language || 'zh', count);
  const raw = await chat(config, providerName, OpenAIClient, prompt, { json: true });
  try {
    const parsed = parseJsonObject(raw);
    return Array.isArray(parsed.questions)
      ? parsed.questions.filter(q => typeof q === 'string' && q.trim()).map(q => q.trim())
      : [];
  } catch {
    return [];
  }
}

// Pass 2: reshape content into the note skeleton + frontmatter, then verify.
export async function formatNote(config, { content, candidates = [], forcedType = null, sourceTitle = null, providerName = 'default' }, OpenAIClient = OpenAI) {
  const prompt = getFormatPrompt(content, config.domains, candidates, forcedType, sourceTitle, config.language || 'zh');
  const raw = await chat(config, providerName, OpenAIClient, prompt, { json: true });
  const note = assembleNote(raw) || raw;
  return repairNote(config, { note, providerName }, OpenAIClient);
}

export async function generateNote(config, { question, content: rawContent, candidates = [], providerName = 'default', forcedType = null }, OpenAIClient = OpenAI) {
  let layer1Content = null;
  let contentResult = rawContent;

  if (!rawContent) {
    layer1Content = await answerQuestion(config, { question, providerName }, OpenAIClient);
    contentResult = layer1Content;
  }

  const note = await formatNote(config, { content: contentResult, candidates, forcedType, providerName }, OpenAIClient);
  return { note, source: layer1Content };
}
