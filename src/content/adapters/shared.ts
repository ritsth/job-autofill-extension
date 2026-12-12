// Generic, site-agnostic field handling shared by all adapters: reading a
// field's human label, matching it to a profile value, and filling it in a way
// that React-based forms (Greenhouse, Lever) actually register.

import type { Profile } from '../../lib/profile';

// No <select>: "Fill this page" never autofills a dropdown (see
// applyStandardFills), so nothing downstream needs to handle one.
export type FillableField = HTMLInputElement | HTMLTextAreaElement;

// Zero-width characters that JS `\s` does NOT match: ZWSP, ZWNJ, ZWJ, word
// joiner, and the BOM / zero-width no-break space. They turn up in scraped
// label markup (line-break hints inside long identifiers, copy-pasted text).
const ZERO_WIDTH = '\\u200b-\\u200d\\u2060\\ufeff';
const SEPARATORS = new RegExp(`[\\s${ZERO_WIDTH}]+`, 'g');

/**
 * Canonicalises label text for rule matching: lowercase, all runs of separators
 * collapsed to one space, trimmed.
 *
 * Zero-width characters collapse to a space rather than being deleted, even
 * though they render as no gap at all. Deleting them would weld the surrounding
 * words together and destroy the `\b` boundary that most rules in `RULES` rely
 * on — "Email<ZWSP>Address" would become "emailaddress", which `/\be-?mail\b/`
 * no longer matches. Collapsing keeps every rule matching, and mirrors how `\s`
 * already treats the non-breaking space.
 */
export function normalize(s: string): string {
  return s.toLowerCase().replace(SEPARATORS, ' ').trim();
}

/**
 * Turns camelCase / snake_case / kebab identifiers into space-separated words,
 * so id-style attributes (e.g. Workday's data-automation-id="legalNameSection_
 * firstName") read like a label and match the standard rules.
 */
function humanizeId(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The label sources a human actually reads. Kept separate from the attribute
 * noise below because two callers want different things: rule matching wants
 * every scrap of text it can get, while the AI-answer feature wants the question
 * as written — not the question with a UUID glued to the end.
 */
function visibleLabelParts(el: FillableField): string[] {
  const parts: string[] = [];

  if (el.id) {
    const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    if (lbl?.textContent) parts.push(lbl.textContent);
  }
  const wrapping = el.closest('label');
  if (wrapping?.textContent) parts.push(wrapping.textContent);

  const labelledby = el.getAttribute('aria-labelledby');
  if (labelledby) {
    const references = labelledby.split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent)
      .filter((text): text is string => !!text?.trim());
    // Separate a heading from its location hint, but keep split instructions
    // ("State" + "why …" or "State which" + "state you live in") together.
    const hint = references.slice(1).join(' ');
    if (hint && /^state\s*\*?$/i.test(references[0].trim()) &&
        STATE_LOCATION_QUALIFIER.test(`state (${normalize(hint)})`)) {
      parts.push(references[0], hint);
    } else if (references.length) {
      parts.push(references.join(' '));
    }
  }

  const aria = el.getAttribute('aria-label');
  if (aria) parts.push(aria);

  return parts;
}

/**
 * The question as the applicant sees it, with none of the id/name/placeholder
 * text getLabelText folds in. That noise is fine for regex matching but ruins
 * anything that reads the label as prose: on Ashby the field id is a UUID, so
 * getLabelText yields "…do you most admire? b2a0a4af-ab88-43f6-…".
 */
export function getQuestionText(el: FillableField): string {
  return normalize(visibleLabelParts(el).join(' '));
}

/** Best-effort human label for a form control. */
export function getLabelText(el: FillableField): string {
  const parts = visibleLabelParts(el);

  parts.push(
    el.getAttribute('placeholder') ?? '',
    el.getAttribute('name') ?? '',
    el.id ?? '',
    // Workday and similar component frameworks identify fields here, not via
    // <label>. Humanize so "legalNameSection_firstName" → "first name" matches.
    humanizeId(el.getAttribute('data-automation-id') ?? ''),
    humanizeId(el.getAttribute('data-fkit-id') ?? ''),
  );

  return normalize(parts.join(' '));
}

/**
 * Sets an input/textarea value via the native prototype setter so React's
 * onChange fires, then dispatches input + change events.
 */
export function fillInput(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

interface Rule {
  test: Pick<RegExp, 'test'>;
  /** Returns the value to fill, or '' to skip. */
  value: (p: Profile) => string;
}

// Referral questions can list sites or "company website" as answer examples.
// Alternatives stay separate so adverb variants ("first hear"), more discovery
// verbs ("see" / "come across" / "discover"), and bare "referral source" labels
// stay readable (#468). Leading negative lookahead only - rules themselves
// keep matching genuine LinkedIn / GitHub / portfolio / current-employer fields.
const REFERRAL_QUESTION_CUES = [
  String.raw`(?:how|where)\s+did\s+you\s+(?:(?:first|originally|initially)\s+)?(?:(?:hear|learn)\s+(?:about|of)|find|see|discover|come\s+across)\b`,
  String.raw`how\s+were\s+you\s+referred\b`,
  String.raw`(?:referral\s+source|source\s+of\s+referral)\b`,
] as const;
const REFERRAL_QUESTION_GUARD = `^(?!.*(?:${REFERRAL_QUESTION_CUES.join('|')}))`;

// A state token can be a location or an instruction such as "state why".
// Classify individual words in one pass so page-controlled labels cannot cause
// backtracking.
type StateEvidence = 'location' | 'verb' | 'none';

const STATE_VERB_OBJECTS = new Set([
  'why', 'how', 'what', 'which', 'where', 'whether', 'your', 'a', 'an', 'reason', 'reasons',
  'expected', 'desired', 'notice', 'below', 'any', 'briefly', 'clearly',
]);
const STATE_VERB_PREFIXES = new Set(['please', 'kindly', 'briefly', 'clearly', 'also']);
const STATE_LOCATION_QUALIFIER =
  /^state\s*\(\s*(?:your\s+)?(?:(?:current|home|permanent|primary|legal)\s+)?(?:location|residence)\s*\)\s*\*?$/;

function isResidence(words: readonly string[], start: number): boolean {
  return words[start] === 'residence' ||
    (words[start + 1] === 'residence' && /^(?:current|home|permanent|primary|legal)$/.test(words[start]));
}

function stateEvidence(text: string): StateEvidence {
  const normalized = normalize(text);
  if (STATE_LOCATION_QUALIFIER.test(normalized)) return 'location';
  const words = normalized.match(/\b[a-z0-9_]+\b/g) ?? [];
  let foundLocation = false;
  let foundVerb = false;
  let explanation = false;

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === 'province' || word === 'region') {
      if (!explanation) foundLocation = true;
      continue;
    }
    if (word !== 'state') continue;

    const previous = words[i - 1];
    const next = words[i + 1];
    const following = words[i + 2];
    const afterFollowing = words[i + 3];
    // In "Please state your state of mind", the noun must not undo the
    // instruction. The explicit request for a state of residence still fills.
    if (foundVerb && next === 'of' && !isResidence(words, i + 2)) return 'verb';
    const ifLocation = next === 'if' && (
      following === 'in' || following === 'outside' || following === 'applicable' ||
      following === 'any' || following === 'us' || following === 'canada' ||
      (following === 'not' && afterFollowing === 'in') ||
      (following === 'you' && (afterFollowing === 'live' || afterFollowing === 'are') &&
        words[i + 4] === 'in')
    );
    // A short label can include help text in the same element.
    const whyHelp = i === 0 && next === 'why' && following === 'we' && afterFollowing === 'ask';
    const whenApplicable = next === 'when' && following === 'applicable';
    const timeOrWords = next === 'in' && (following === 'a' || following === 'one' || following === 'your');
    const codeHelp = next === 'the' && following === 'two' &&
      afterFollowing === 'letter' && words[i + 4] === 'code';
    const theInstruction = next === 'the' && !codeHelp;
    const whichOrWhat = next === 'which' || next === 'what';
    let requestedState = i + 2;
    if (following === 'us') requestedState += 1;
    else if (following === 'u' && afterFollowing === 's') requestedState += 2;
    const requestedLocation = whichOrWhat && (
      (words[requestedState] === 'state' &&
        (words[requestedState + 1] !== 'of' || isResidence(words, requestedState + 2))) ||
      following === 'province' || following === 'region' ||
      (following === 'your' && afterFollowing === 'state' &&
        words[i + 4] === 'of' && isResidence(words, i + 5))
    );
    const isVerb = !whyHelp && (
      STATE_VERB_PREFIXES.has(previous) || STATE_VERB_OBJECTS.has(next) ||
      (next === 'if' && !ifLocation) || (next === 'when' && !whenApplicable) ||
      timeOrWords || theInstruction
    );

    if (isVerb) {
      foundVerb = true;
      // An explanation about a location is not a request for that location.
      const explanationWord = (value: string | undefined) =>
        value === 'why' || value === 'how' || value === 'reason' || value === 'reasons';
      if (explanationWord(next) || (whichOrWhat && !requestedLocation) ||
          ((next === 'your' || next === 'a' || next === 'the' || next === 'briefly' ||
            next === 'clearly') && explanationWord(following)) ||
          (next === 'if' && !ifLocation) ||
          (theInstruction && following !== 'reason' && following !== 'reasons' &&
            words[i + 4] === 'of' && !isResidence(words, i + 5))) {
        explanation = true;
      }
    } else if (!explanation) {
      foundLocation = true;
    }
  }

  return foundLocation ? 'location' : foundVerb ? 'verb' : 'none';
}

const STATE_FIELD_RULE: Rule = {
  test: { test: (text) => stateEvidence(text) === 'location' },
  value: (p) => p.personal.state,
};

// Give state precedence for a standalone state-or-city relocation question.
// The broader city rule still handles prompts that ask for additional details.
const STATE_OR_CITY_FIELD_RULE: Rule = {
  test: {
    test: (text) => /^(?:(?:which|what) )?state or city(?: (?:are you willing to|would you(?: be willing to)?) relocate to)?\??(?:\s*\*)?$/.test(normalize(text)),
  },
  value: (p) => p.personal.state,
};

/** Prefer visible labels to attributes; conflicting visible instructions fail closed. */
export function matchesStateField(visible: string[], attributes: string[]): boolean {
  const labels = visible.map(stateEvidence);
  if (labels.includes('verb')) return false;
  if (labels.includes('location')) return true;
  const fallback = attributes.map(stateEvidence);
  return !fallback.includes('verb') && fallback.includes('location');
}

// Ordered: earlier, more specific rules win.
// Exported for tests: matchRule() needs a real element, so the rule table is the
// only way to exercise the regexes and their precedence under `environment: node`.
export const RULES: Rule[] = [
  { test: /\b(first|given)\s*name\b/, value: (p) => p.personal.firstName },
  { test: /\b(last|family|sur)\s*name\b/, value: (p) => p.personal.lastName },
  // `^name$` never fired in practice: getLabelText CONCATENATES the label with
  // the field's id/name/placeholder, so a plain "Name" field reads as
  // "name name name" (or "name _systemfield_name" on Ashby), never bare "name".
  // Anchor only the start, and exclude the qualifiers that make it a different
  // field entirely — "Name of School/Employer/Reference", "Name Prefix/Suffix".
  {
    test: /\bfull\s*name\b|^name\b(?!\s+(?:of|prefix|suffix|title)\b)/,
    value: (p) => `${p.personal.firstName} ${p.personal.lastName}`.trim(),
  },
  { test: /\be-?mail\b/, value: (p) => p.personal.email },
  // "Mobile app experience" asks about software, not for a phone number.
  // getLabelText appends the field name, id, and placeholder, so a software
  // question named "mobile" ends in a bare `mobile` token. Any `mobile`
  // followed by a software noun suppresses that later token. Bare "Mobile",
  // "Mobile number", and "Telephone" still fill. `(?:tele)?phone` covers
  // "phone" and "telephone", which `\btel\b` never reached.
  {
    test: /\b(?:tele)?phone\b|\btel\b|^(?!.*\bmobile\s+(?:apps?|applications?|development|developers?|engineering|engineers?|platforms?|devices?|experience|projects?|games?|products?|teams?|ui|ux)\b).*\bmobile\b/,
    value: (p) => p.personal.phone,
  },
  {
    test: new RegExp(String.raw`${REFERRAL_QUESTION_GUARD}.*\blinkedin\b`),
    value: (p) => p.personal.linkedin,
  },
  {
    test: new RegExp(String.raw`${REFERRAL_QUESTION_GUARD}.*\bgithub\b`),
    value: (p) => p.personal.github,
  },
  // "Describe A website... you admire" is asking about someone ELSE's site, not
  // requesting the applicant's own — the referent-flip failure #230 fixed for
  // company/title, recurring here under a different trigger word. "Do you have
  // a website?" must still fill: the indefinite article alone isn't the signal,
  // the opinion verb is.
  {
    test: new RegExp(String.raw`${REFERRAL_QUESTION_GUARD}(?!.*\b(?:admire|inspir\w*|like (?:the )?most)\b).*\b(portfolio|website|personal site)\b`),
    value: (p) => p.personal.portfolio,
  },
  // "Which city are you most excited to explore?" and "What city is our office
  // located in?" both ask about a city that ISN'T the applicant's own — a travel
  // wish or the employer's address. Two independent cues, since they don't share
  // a determiner the way #230's company/title pair did: a nearby travel verb, or
  // a possessive naming the employer's site rather than "your".
  STATE_OR_CITY_FIELD_RULE,
  {
    test: /^(?!.*\bcity\b[^.!?]{0,30}\b(?:explore|visit|travel)\b)(?!.*\b(?:our|the company.?s)\s+(?:office|headquarters|location)\b).*\bcity\b/,
    value: (p) => p.personal.city,
  },
  // Treat "Please state why" as an instruction to provide a written answer.
  STATE_FIELD_RULE,
  // "What is your favorite country to visit and why?" asks for a travel wish,
  // not a residence. "favorite" is the sole trigger — a plain "What is your
  // country?" carries none of it and must still fill.
  {
    test: /^(?!.*\bfavorite\b[^.!?]{0,15}\bcountry\b).*\bcountry\b/,
    value: (p) => p.personal.country,
  },
  // These two read the applicant's CURRENT employer/title, but their keywords
  // flip referent inside question prose: in "Why are you interested in this
  // position?" the position is the *employer's* job, and in "Why do you want to
  // work at our company?" the company is theirs too. Matching there both hid the
  // AI-answer button and typed the applicant's current job into an essay box.
  //
  // A trailing lookbehind isn't enough on its own: the regex engine retries the
  // whole pattern starting after the determiner, so "this current position"
  // matches "position" with "current " (not "this ") as its immediate prefix —
  // the very phrasing this rule exists to exclude. A leading negative lookahead
  // over the WHOLE determiner-phrase, scanned across the entire label rather
  // than anchored to one match attempt, closes that gap; "current" is optional
  // inside it for the same reason.
  {
    test: new RegExp(String.raw`${REFERRAL_QUESTION_GUARD}(?!.*\b(?:this|the|that|our|a|an)\s+(?:current\s+)?(?:company|employer)\b).*?\b(current\s*)?(company|employer)\b`),
    value: (p) => p.workHistory[0]?.company ?? '',
  },
  {
    test: /^(?!.*\b(?:this|the|that|our|a|an)\s+(?:current\s+)?(?:title|role|position)\b).*?\b(current\s*)?(title|role|position)\b/,
    value: (p) => p.workHistory[0]?.title ?? '',
  },
  // "If pay wasn't a factor, what would you do?" is a hypothetical about career
  // motivation, not a request for a number. Anchored to the START of the label:
  // the leading conditional is the specific cue, so "What is your expected
  // salary if hired?" — "if" appears, but not as the opening clause — must
  // still fill.
  {
    test: /^(?!\s*if\b[^.!?]{0,20}\b(?:pay|salary|compensation)\b[^.!?]{0,10}\b(?:wasn.?t|weren.?t|isn.?t|was not|were not)\b).*\b(salary|compensation|pay)\b/,
    value: (p) => p.preferences.salaryExpectation,
  },
  {
    // The authorization arms must consume the suffix before applying the final
    // boundary. A boundary immediately after the truncated `authoriz` stem can
    // never match "authorization" or "authorized" because the next character
    // is still a word character.
    test: /\b(work\s*authoriz(?:ation|ed)|authoriz(?:ation|ed).*work|legally.*work|eligible.*work)\b/,
    value: (p) => p.preferences.workAuthorization,
  },
  {
    // Likewise, consume the common sponsorship suffix instead of asking for a
    // word boundary in the middle of the word.
    test: /\b(sponsor(?:ship)?|visa\s*sponsor(?:ship)?|require.*sponsor(?:ship)?)\b/,
    value: (p) => p.preferences.requiresSponsorship,
  },
];

function matchRule(label: string, el: HTMLInputElement | HTMLTextAreaElement): Rule | undefined {
  // Standard rules fill short, known values (name, title, company…) into a plain
  // <input>. A <textarea> is always a free-text/essay question, so no standard
  // rule applies — e.g. "describe your role" must NOT be filled with the job
  // title. This also lets findOpenQuestions give every textarea an AI-answer
  // button. <select> and combobox-style <input> dropdowns are excluded by the
  // caller (applyStandardFills / findOpenQuestions), not here.
  if (el instanceof HTMLTextAreaElement) return undefined;
  const visible = visibleLabelParts(el).map(normalize).filter(Boolean);
  return RULES.find((rule) => {
    if (rule !== STATE_FIELD_RULE && rule !== STATE_OR_CITY_FIELD_RULE) return rule.test.test(label);
    const attributes = [
      el.getAttribute('placeholder') ?? '',
      el.getAttribute('name') ?? '',
      el.id ?? '',
      humanizeId(el.getAttribute('data-automation-id') ?? ''),
      humanizeId(el.getAttribute('data-fkit-id') ?? ''),
    ];
    if (rule === STATE_OR_CITY_FIELD_RULE &&
        !(visible.length ? visible : attributes).some((text) => rule.test.test(text))) return false;
    return matchesStateField(visible, attributes);
  });
}

export interface FillSummary {
  filled: number;
  total: number;
  /** Recognised fields left untouched because they already held a value. */
  alreadyFilled: number;
}

/**
 * Fills every recognised, empty field within `root`.
 *
 * Dropdowns are never touched — not a native <select>, and not an <input> that
 * is really a combobox widget. Their options include work-authorization,
 * citizenship and sponsorship, where an autofilled wrong answer is a false
 * statement on an application; the applicant picks from the list themselves.
 * A <select> is not even queried; a combobox <input> is filtered out below.
 */
export function applyStandardFills(profile: Profile, root: ParentNode = document): FillSummary {
  const fields = Array.from(
    root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea'),
  ).filter((el) => isFillable(el) && !(el instanceof HTMLInputElement && isCombobox(el)));

  let filled = 0;
  let total = 0;
  let alreadyFilled = 0;

  for (const el of fields) {
    const label = getLabelText(el);
    const rule = matchRule(label, el);
    if (!rule) continue;
    const value = rule.value(profile);
    if (!value) continue;
    total++;

    if (el.value.trim()) {
      alreadyFilled++;
      continue; // don't clobber existing input
    }
    fillInput(el, value);
    filled++;
  }

  return { filled, total, alreadyFilled };
}

function isFillable(el: FillableField): boolean {
  if (el instanceof HTMLInputElement) {
    const skip = ['hidden', 'file', 'submit', 'button', 'password', 'checkbox', 'radio'];
    if (skip.includes(el.type)) return false;
  }
  if (el.disabled || (el as HTMLInputElement).readOnly) return false;
  // Visible-ish check
  if (el.offsetParent === null && el.getClientRects().length === 0) return false;
  return true;
}

export interface OpenQuestion {
  el: HTMLTextAreaElement | HTMLInputElement;
  label: string;
}

/**
 * Input types that hold prose. Everything else an <input> can be (email, tel,
 * url, number, date…) is a structured value the AI has no business drafting,
 * even when the label reads like a question.
 */
const FREE_TEXT_INPUT_TYPES = new Set(['text', 'search']);

/** Words a non-question label needs before it counts as an essay prompt. */
const QUESTION_MIN_WORDS = 4;

/**
 * Attributes that mark an <input> as the text box of a dropdown widget rather
 * than a free-text field, on their PRESENCE alone. A native <select> is never a
 * candidate (it isn't in findOpenQuestions' selector), but a combobox library
 * renders a real <input type="text"> with a styled option list — and its label
 * is usually a question, so it would otherwise pass looksLikeQuestion.
 *
 * `list` is the native pairing with <datalist>; `aria-haspopup`/`aria-expanded`/
 * `aria-autocomplete`/`aria-controls` are the WAI-ARIA combobox pattern's own
 * "opening this reveals a list" signals. Deliberately NOT here:
 * `aria-owns`/`aria-activedescendant` — a genuinely free-text field can carry
 * either for an unrelated reason (e.g. spellcheck or mention-autocomplete
 * suggestions layered on top of normal typing), so presence alone over-matches;
 * referencesListboxRole() below only trusts them once the element they point AT
 * actually has a listbox-family role, not just their presence.
 */
const COMBOBOX_ATTRS = ['aria-haspopup', 'aria-autocomplete', 'aria-expanded', 'aria-controls', 'list'];

/**
 * Whether an input is really a dropdown in disguise. Pure so the rule is
 * testable without a DOM; isCombobox() below feeds it from a live element.
 *
 * An AI-drafted sentence is never a valid answer to a fixed option list, and
 * the button also lands on top of the control, so these get no button at all.
 */
export function isComboboxLike(el: {
  role: string | null;
  attributeNames: readonly string[];
  hasComboboxAncestor: boolean;
}): boolean {
  if (el.role === 'combobox' || el.role === 'listbox') return true;
  if (el.attributeNames.some((a) => COMBOBOX_ATTRS.includes(a.toLowerCase()))) return true;
  return el.hasComboboxAncestor;
}

/**
 * Element.closest(), but continuing across a shadow root boundary into its
 * host instead of stopping there. Many component libraries (Workday's
 * included, per a live report) render a form control's shadow tree separately
 * from the role that marks the whole widget as a combobox, which sits on a
 * light-DOM ancestor `closest()` can never see from inside the shadow tree —
 * `getRootNode()` returns the ShadowRoot itself, whose `.host` is the element
 * to keep walking from. A plain (non-shadow) tree behaves exactly like
 * `closest()`, since `getRootNode()` there is just `document`.
 */
function closestAcrossShadowRoots(start: Element, selector: string): Element | null {
  let node: Element | null = start;
  while (node) {
    if (node.matches(selector)) return node;
    const parentEl: Element | null = node.parentElement;
    if (parentEl) {
      node = parentEl;
      continue;
    }
    const root = node.getRootNode();
    node = root instanceof ShadowRoot ? root.host : null;
  }
  return null;
}

/**
 * True when `el`'s `aria-owns` or `aria-activedescendant` names an id that
 * resolves to a real element carrying a listbox-family role — the "validated
 * evidence" COMBOBOX_ATTRS' docblock promises instead of trusting either
 * attribute's bare presence. `aria-activedescendant` points at the highlighted
 * OPTION itself (role="option"), not the list; `aria-owns` more often points at
 * the list/popup container (role="listbox"/"combobox") but a widget that instead
 * owns individual options is covered by the `option` check too.
 */
function referencesListboxRole(el: HTMLInputElement): boolean {
  const ids = [
    ...(el.getAttribute('aria-owns') ?? '').split(/\s+/),
    ...(el.getAttribute('aria-activedescendant') ?? '').split(/\s+/),
  ].filter(Boolean);
  return ids.some((id) => {
    const ref = document.getElementById(id);
    return !!ref?.matches('[role="listbox"], [role="combobox"], [role="option"]');
  });
}

function isCombobox(el: HTMLInputElement): boolean {
  return (
    isComboboxLike({
      role: el.getAttribute('role'),
      attributeNames: el.getAttributeNames(),
      // Widgets that put the role on a wrapper instead of the input itself —
      // including one on the other side of a shadow root.
      hasComboboxAncestor:
        closestAcrossShadowRoots(el, '[role="combobox"], [role="listbox"]') !== null,
    }) || referencesListboxRole(el)
  );
}

/**
 * True when a label reads like a free-text question rather than a short data
 * field. Only consulted for <input>: a <textarea> is a question by definition.
 *
 * Must be given getQuestionText(), NOT getLabelText() — the latter appends the
 * id/name/placeholder, which inflates the word count enough that "Pronouns"
 * ("pronouns pronouns type here") would pass on padding alone.
 */
/**
 * Whether a click on the AI-answer button should ask before replacing what is
 * already in the field, instead of generating straight away.
 *
 * Writing into an empty field is harmless, so that stays a single click. Once
 * the field holds anything — the applicant's own draft, or an AI answer they
 * have since edited — generating would destroy it, and fillInput() assigns
 * through the native value setter, so the browser's undo stack cannot bring it
 * back. The second click is the only chance to notice.
 */
export function needsReplaceConfirm(currentValue: string, alreadyArmed: boolean): boolean {
  return !alreadyArmed && currentValue.trim() !== '';
}

export function looksLikeQuestion(question: string): boolean {
  if (question.includes('?')) return true;
  return question.split(' ').filter(Boolean).length >= QUESTION_MIN_WORDS;
}

/** Finds free-text questions that aren't covered by a standard rule. */
export function findOpenQuestions(root: ParentNode = document): OpenQuestion[] {
  const out: OpenQuestion[] = [];
  const fields = root.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>('textarea, input');

  for (const el of Array.from(fields)) {
    if (!isFillable(el)) continue;

    const isInput = el instanceof HTMLInputElement;
    if (isInput && !FREE_TEXT_INPUT_TYPES.has((el.getAttribute('type') || 'text').toLowerCase())) {
      continue;
    }
    // A dropdown's answer comes from its option list, never from the AI.
    if (isInput && isCombobox(el)) continue;

    const label = getLabelText(el);
    if (matchRule(label, el)) continue; // a standard field, not an essay question

    // A textarea is an essay box by definition. An input is only one when it
    // reads like a question — otherwise every "Pronouns" or "Referral code" box
    // would sprout a button.
    const question = getQuestionText(el);
    if (isInput && !looksLikeQuestion(question)) continue;

    // Prefer the clean question for the AI prompt; fall back to the matching
    // label on markup that exposes no real label at all.
    out.push({ el, label: question || label });
  }
  return out;
}
