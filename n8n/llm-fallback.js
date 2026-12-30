// Body of the "Apply LLM Fallback" Code node (mode: runOnceForEachItem).
//
// This file is the source of truth. scripts/build-n8n.mjs inlines it into
// n8n/job-tracker-ingest.json, and scripts/verify.mjs fails the build if the
// two drift apart. Test it outside n8n with: node scripts/test-llm-fallback.mjs
//
// Contract: only reached when Parse Job Email's rules couldn't classify an
// email. Reads $json (the classifier node's reply) and
// $('Parse Job Email').item.json (the original row), returns { json } in the
// exact same shape parse-email.js produces. scripts/build-n8n.mjs generates
// "Classify With LLM" as a Message an Agent node, so the reply is
// { structuredOutput, text }. OpenAI's { choices[0].message.content } is
// still read, so going back to a plain HTTP Request node needs no change here.
// Change the node in build-n8n.mjs, never by hand in the n8n UI:
// check-live.mjs flags any live node that differs from the generated JSON.
//
// It never throws — a malformed reply, an unrecognized status, or an
// n8n error-passthrough object all fall through to the original, unchanged
// parsed:false row rather than guess. An LLM success can only improve a row,
// never regress one: it is capped at confidence:'medium' (never 'high', since
// it's inferred, not pattern-matched) and it never overrides an already-parsed
// row.

const original = $('Parse Job Email').item.json;

// Mirrors n8n/parse-email.js's STATUS_LABELS exactly — scripts/verify.mjs
// checks the two stay in sync.
const STATUS_LABELS = {
  'applied': 'Applied', 'viewed by employer': 'Viewed', 'in review': 'In Review',
  'assessment': 'Assessment', 'interview scheduled': 'Interview', 'offer': 'Offer',
  'rejected': 'Rejected', 'talent pool': 'Talent Pool',
};

// Mirrors parse-email.js's STAGE_OF_STATUS, also checked by verify.mjs. The
// status is the only stage evidence taken from the model: an "offer" is
// stage 5, and the model can't claim more than its status implies.
const STAGE_OF_STATUS = {
  'applied': 1, 'no response': 1, 'closed / expired': 1, 'rejected': 1,
  'viewed by employer': 2, 'in review': 2, 'talent pool': 2,
  'assessment': 3, 'interview scheduled': 4, 'interviewed': 4, 'offer': 5,
};

let status = original.status;
let status_label = original.status_label;
let parsed = original.parsed;
let confidence = original.confidence;
let company = original.company;
let job_title = original.job_title;
let application_key = original.application_key;
let max_stage = original.max_stage;

// Same normalization as parse-email.js, so an agent-filled key lands on the
// row a later rule-parsed email about the same job will target.
const norm = (s) => String(s).toLowerCase().replace(/\s+/g, ' ').replace(/ ?\| ?/g, '|').trim();
// Mirrors parse-email.js's BOILERPLATE_TITLE — scripts/verify.mjs checks the
// two are identical. Subject boilerplate is no job title, from the subject or
// from the model, and a key built on one starts a duplicate Feed row.
const BOILERPLATE_TITLE = /\b(?:your application|application (?:received|update|status)|new application|we(?:'ve| have)? (?:got|received)|keep track|survey|stay connected|complete your profile|successfully submitted|thank(?:s| you) for applying)\b|^(?:thank(?:s| you)|hi|hello|dear|join|update|and|you (?:have|are))\b/i;
const asTitle = (s) => (s && !BOILERPLATE_TITLE.test(s) ? s : '');
// Copy of parse-email.js's canonTitle (verify.mjs checks they match): a model's
// "Data Engineer (WFH)" must key the same row as the parser's "Data Engineer".
const canonTitle = (t) => {
  const PAD = /\b(?:remote|wfh|work[- ]from[- ]home|home[- ]?based|perm(?:anent)?|night[- ]?shift|day[- ]?shift|mid[- ]?shift|shifting|graveyard|hmo|weekends? off|up to|php ?\d[\d,.]*k?|\d+k|(?:au|us|uk) client|u\.?s\.? business hours|a-mgt)\b/i;
  let s = String(t).replace(/^job ad\s*:\s*/i, '').replace(/^\d{4}-\d{3,}\s+/, '');
  s = s.replace(/\s*[([](?:\d{4}-\d{3,}|[^()[\]]*)[)\]]/g, (m) => (/\d{4}-\d{3,}/.test(m) || PAD.test(m) ? '' : m));
  const parts = s.split(/\s+\|\s+/);
  const cut = parts.findIndex((p, i) => i > 0 && PAD.test(p));
  if (cut > 0 && !unbalancedParens(parts.slice(0, cut).join(' | '))) s = parts.slice(0, cut).join(' | ');
  // After the pipe cut: "Developer – Remote | Dayshift" leaves a dash tail behind.
  s = s.replace(/\s+[-–—]\s+([^-–—|]+)$/, (m, seg) => (PAD.test(seg) ? '' : m));
  return s.replace(/\s{2,}/g, ' ').trim();
};
const unbalancedParens = (s) => s.split('(').length !== s.split(')').length;
// Words that mark a phrase as a job, not a person's name.
// shortcut: a name containing one ("Ai Tanaka") is not caught; fix it when it happens.
const ROLE_WORD = /\b(?:engineer|engineering|developer|development|programmer|specialist|manager|management|analyst|analytics|designer|architect|admin(?:istrator)?|assistant|intern|internship|associate|consultant|coordinator|lead|leader|director|officer|executive|accountant|recruiter|writer|editor|technician|scientist|strategist|supervisor|representative|clerk|support|tester|qa|sre|devops|marketing|sales|operations|data|ai|ml|ui|ux|web|mobile|full[- ]?stack|front[- ]?end|back[- ]?end|product|project|program|account|finance|hr|software|systems|cloud|security|network|graphic|content|seo|customer|client|teacher|nurse|driver|store|laborer|staff)\b/i;
// Matches a board's display names too ("Indeed Apply", "LinkedIn Jobs").
const BOARD = /^(?:linkedin|indeed|jobstreet|kalibrr|onlinejobs(?:\.ph)?|torre)\b/i;

if (!parsed) {
  try {
    // structuredOutput is null when the agent node's output format wasn't
    // enforced, so its JSON may still be in text.
    const guess = $json?.structuredOutput && typeof $json.structuredOutput === 'object'
      ? $json.structuredOutput
      : JSON.parse($json?.text || $json?.choices?.[0]?.message?.content || '');
    const candidate = String(guess?.status || '').toLowerCase().trim();

    // Accept a company or title only if the email literally contains it, and
    // keep the email's own spelling so the key matches future emails. A guessed
    // employer would build a Feed key no later email can match.
    const hay = String((original.subject || '') + '\n' + (original.raw_text || ''));
    const shown = (v) => {
      const s = String(v || '').replace(/\s+/g, ' ').trim();
      if (!s || s.length >= 80) return '';
      const i = hay.toLowerCase().indexOf(s.toLowerCase());
      return i < 0 ? '' : hay.slice(i, i + s.length).replace(/\s+/g, ' ').trim();
    };

    company = original.company || shown(guess?.company);
    // A job board is never the employer, whatever the model says.
    if (BOARD.test(company)) company = original.company;
    // Last resort for the title: the subject line. Mail you send yourself, or
    // a hiring manager's "send me your CV", often names the role only there.
    const subjectTitle = String(original.subject || '')
      .replace(/^(?:\s*(?:re|fwd?)\s*:\s*)+/i, '').replace(/\s+/g, ' ').trim().slice(0, 80);
    // Your own name is in every email that greets you, so the model can hand it
    // back as the title. A person is whoever the email greets ("Hi Sam") or
    // comes from, or the name in a "<name> | <role>" subject, unless the words
    // name a role ("Dear Data Engineer applicant").
    const parts = subjectTitle.split(/\s+[|·—–-]\s+/);
    const rolePart = parts.find((s) => ROLE_WORD.test(s) && s.toLowerCase() !== String(company || '').toLowerCase());
    const subjectName = rolePart && asTitle(parts[0]).includes(' ') ? parts[0].toLowerCase() : '';
    const contactName = String(original.contact_name || '').split(/\s*[|,]\s*/)[0].trim().toLowerCase();
    const greeted = [...hay.matchAll(/\b(?:hi|hello|dear|hey)\s+([^\s,.!:;]+)/gi)].map((m) => m[1].toLowerCase());
    const isPerson = (v) => {
      const s = String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (!s || ROLE_WORD.test(s)) return false;
      const words = s.split(' ');
      return s === contactName || (words.length <= 4 && (s === subjectName || greeted.includes(words[0])));
    };
    const notPerson = (s) => (isPerson(s) ? '' : s);
    // "<name> | <role> Role Discussion": with a name in it, only the subject's
    // role part can be the title. No role part means Needs Review, not a guess.
    const subjectRole = asTitle(parts.some(isPerson) ? rolePart : subjectTitle)
      .replace(/(?:\s+(?:role|discussion|conversation|intro(?:ductory)?\s+(?:call|chat)|invitation|update|application))+$/i, '');
    job_title = canonTitle(notPerson(original.job_title) || notPerson(asTitle(shown(guess?.job_title))) || subjectRole);

    // No employer named anywhere: file it under the person instead
    // ("Jane Doe <jane@gmail.com>"). The key uses the address, which stays the
    // same when the display name doesn't. Never for job-board mail: every
    // Indeed application would collapse into one "noreply@indeed.com" row.
    const contact = String(original.contact_address || '');
    const direct = original.job_platform === 'Company Website' || original.job_platform === 'Direct Email';
    const byContact = !company && direct && /^[^@\s|]+@[^@\s|]+$/.test(contact);
    if (byContact) company = original.contact_name ? `${original.contact_name} <${contact}>` : contact;

    const key = norm(byContact ? contact : company) + '|' + norm(job_title);
    application_key = key.split('|').every(Boolean) ? key : '';

    // Same bar parse-email.js uses for `parsed`: a recognizable status and a
    // complete company|title key. Without both, the row stays at Needs Review.
    // Never "offer": it outranks every status in merge-feed.js and never moves
    // again, so a person confirms it from Needs Review instead.
    if (Object.prototype.hasOwnProperty.call(STATUS_LABELS, candidate) && candidate !== 'offer' && application_key) {
      status = candidate;
      status_label = STATUS_LABELS[status];
      parsed = true;
      // A person standing in for the employer is a weaker match than a name.
      confidence = byContact ? 'low' : 'medium';
      // The model's own max_stage is ignored. merge-feed.js never lowers a
      // stage, so a wrong high guess would inflate the funnel for good.
      max_stage = Math.max(Number(original.max_stage) || 1, STAGE_OF_STATUS[status] || 1);
    }
  } catch {
    // Malformed LLM output, an n8n error-passthrough object (onError:
    // continueRegularOutput), or an unrecognized status — leave the
    // rule-based result untouched rather than guess.
  }
}

return {
  json: { ...original, status, status_label, parsed, confidence, company, job_title, application_key, max_stage },
};
