import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const fields = { id: 40, text: 2600, appliesTo: 320, source: 320, excerpt: 1800 };
export const RULE_BUDGET = 14_000;
const VERSION = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/;

export function validateReviewStandards(data) {
  if (typeof data?.version !== 'string' || !VERSION.test(data.version) || typeof data.notes !== 'string' || data.notes.length > 1000 || !Array.isArray(data.rules) || data.rules.length < 1 || data.rules.length > 180) throw new Error('Invalid standards metadata');
  const ids = new Set();
  const rules = data.rules.map(rule => {
    if (!rule || typeof rule.required !== 'boolean') throw new Error('Invalid rule');
    const clean = { required: rule.required };
    for (const [key, max] of Object.entries(fields)) {
      const value = rule[key];
      if (typeof value !== 'string' || (key !== 'excerpt' && !value.trim()) || value.length > max) throw new Error('Invalid rule field');
      clean[key] = value.trim();
    }
    if (!ID.test(clean.id) || ids.has(clean.id)) throw new Error('Invalid rule ID');
    ids.add(clean.id);
    return Object.freeze(clean);
  });
  const required = rules.filter(rule => rule.required);
  if (required.reduce((n, rule) => n + ruleCost(rule), 0) > RULE_BUDGET) throw new Error('Required rules exceed budget');
  return Object.freeze({ version: data.version, notes: data.notes.trim(), rules: Object.freeze(rules) });
}

export function readReviewStandards(path) {
  const max = 384 * 1024;
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > max) throw new Error('Standards file is not a bounded regular file');
    const buffer = Buffer.alloc(max + 1);
    let n = 0;
    while (n <= max) {
      const chunk = readSync(fd, buffer, n, buffer.length - n, null);
      if (!chunk) break;
      n += chunk;
    }
    if (n > max) throw new Error('Standards file too large');
    return validateReviewStandards(JSON.parse(buffer.subarray(0, n).toString('utf8')));
  } finally { closeSync(fd); }
}

const ruleCost = rule => JSON.stringify(rule).length + 2;
function tokens(text) {
  const words = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const result = new Set();
  for (const word of words) {
    if (/\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word);
      for (let i = 0; i + 1 < chars.length; i++) result.add(chars[i] + chars[i + 1]);
    } else if (word.length >= 2) result.add(word);
  }
  return result;
}

export function selectReviewStandards(standards, text, { hasImages = false } = {}) {
  const target = tokens(text);
  const required = standards.rules.filter(rule => rule.required);
  const relevant = standards.rules.filter(rule => !rule.required).map(rule => {
    const score = [...tokens(`${rule.text} ${rule.appliesTo} ${rule.excerpt}`)].reduce((n, word) => n + Number(target.has(word)), 0);
    return { rule, score };
  }).filter(item => item.score > 0 || hasImages).sort((a, b) => b.score - a.score);
  const selected = [...required];
  let remaining = RULE_BUDGET - required.reduce((n, rule) => n + ruleCost(rule), 0);
  for (const { rule } of relevant) {
    const cost = ruleCost(rule);
    if (cost <= remaining) { selected.push(rule); remaining -= cost; }
  }
  return { rules: selected, partial: selected.length < standards.rules.length };
}
