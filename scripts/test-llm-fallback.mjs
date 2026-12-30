#!/usr/bin/env node
/**
 * Runs n8n/llm-fallback.js outside n8n. Like test-parser.mjs and
 * test-merge-feed.mjs, it wraps the Code node body in a Function with the
 * same free variables n8n provides ($json and $), so what passes here is
 * exactly what runs there.
 *
 *   node scripts/test-llm-fallback.mjs
 */

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");
const source = await readFile(join(ROOT, "n8n/llm-fallback.js"), "utf8");
// eslint-disable-next-line no-new-func
const body = new Function("$json", "$", source);
const apply = (llmResponse, original) => body(llmResponse, () => ({ item: { json: original } })).json;

let failures = 0;
function expect(label, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) console.log(`  ok    ${label}`);
  else {
    console.error(`  FAIL  ${label}\n          got  ${JSON.stringify(got)}\n          want ${JSON.stringify(want)}`);
    failures++;
  }
}

const unparsedRow = (over = {}) => ({
  status: "", status_label: "Needs Review", parsed: false, confidence: "low",
  company: "Acme Robotics", job_title: "Backend Engineer", job_platform: "Company Website",
  application_key: "acme robotics|backend engineer",
  subject: "Your application was sent to Acme Robotics",
  raw_text: "Your application for Backend Engineer was sent to Acme Robotics.",
  max_stage: 1,
  ...over,
});

// The Message an Agent node: structuredOutput is the schema-matched object,
// null when the agent ignored the output format; its JSON is then in text.
const agentReply = (structuredOutput, text = "") => ({ structuredOutput, text });
// The repo-generated HTTP node's OpenAI shape.
const chatReply = (content) => ({ choices: [{ message: { content } }] });

console.log("LLM fallback tests\n");

for (const [field, want] of Object.entries({
  status: "interview scheduled", status_label: "Interview", parsed: true, confidence: "medium",
})) {
  const got = apply(agentReply({ status: "interview scheduled", company: null, job_title: null, max_stage: 1 }), unparsedRow());
  expect(`structuredOutput status → ${field}`, got[field], want);
}

for (const [field, want] of Object.entries({
  status: "rejected", status_label: "Rejected", parsed: true, confidence: "medium",
})) {
  const got = apply(agentReply(null, JSON.stringify({ status: "rejected" })), unparsedRow());
  expect(`structuredOutput null, JSON in text → ${field}`, got[field], want);
}

// An offer outranks every other status in merge-feed.js and never moves
// again, so the model alone can't make one: a person confirms it.
for (const [field, want] of Object.entries(unparsedRow())) {
  const got = apply(agentReply({ status: "offer", company: null, job_title: null }), unparsedRow());
  expect(`LLM "offer" stays at Needs Review → ${field}`, got[field], want);
}

{
  const got = apply(chatReply(JSON.stringify({ status: "assessment" })), unparsedRow());
  expect("OpenAI choices shape still works → status", got.status, "assessment");
  expect("OpenAI choices shape still works → parsed", got.parsed, true);
}

for (const [field, want] of Object.entries(unparsedRow())) {
  const got = apply(agentReply(null, "not json"), unparsedRow());
  expect(`malformed text leaves row unchanged → ${field}`, got[field], want);
}

for (const [field, want] of Object.entries(unparsedRow())) {
  const got = apply(agentReply({ status: "maybe", company: null, job_title: null, max_stage: 1 }), unparsedRow());
  expect(`unrecognized status leaves row unchanged → ${field}`, got[field], want);
}

// The classifier Agent answers status:null for job alerts and newsletters,
// even when it names a company. That must stay in Needs Review.
for (const [field, want] of Object.entries(unparsedRow())) {
  const got = apply(agentReply({ status: null, company: "Acme Robotics", job_title: null, max_stage: 1 }), unparsedRow());
  expect(`null status leaves row unchanged → ${field}`, got[field], want);
}

for (const [field, want] of Object.entries(unparsedRow())) {
  const got = apply({ error: { message: "agent timed out" } }, unparsedRow());
  expect(`error passthrough leaves row unchanged → ${field}`, got[field], want);
}

{
  const alreadyParsed = unparsedRow({ status: "applied", status_label: "Applied", parsed: true, confidence: "high" });
  for (const [field, want] of Object.entries(alreadyParsed)) {
    const got = apply(agentReply({ status: "offer", company: "Other Co", job_title: null, max_stage: 5 }), alreadyParsed);
    expect(`already-parsed row is never overridden → ${field}`, got[field], want);
  }
}

{
  // The common Needs Review case: the rule parser had the title but not the
  // employer, so it could not build a key. The agent supplies the employer
  // named in the email and the key becomes complete.
  const row = unparsedRow({ company: "", application_key: "" });
  const got = apply(agentReply({ status: "applied", company: "Acme Robotics", job_title: null, max_stage: 1 }), row);
  expect("agent fills a company named in the email → key", got.application_key, "acme robotics|backend engineer");
  expect("agent fills a company named in the email → parsed", got.parsed, true);
  expect("agent fills a company named in the email → confidence", got.confidence, "medium");
}

{
  // The parser strips "(WFH)" from titles; a model's title must key the same row.
  const row = unparsedRow({ job_title: "", application_key: "", raw_text: "Thanks for applying: Data Engineer (WFH) at Acme Robotics." });
  const got = apply(agentReply({ status: "applied", company: "Acme Robotics", job_title: "Data Engineer (WFH)", max_stage: 1 }), row);
  expect("model title loses work-setup padding → key", got.application_key, "acme robotics|data engineer");
}

{
  const row = unparsedRow({
    company: "", application_key: "",
    subject: "Update on your application", raw_text: "We have received your application.",
  });
  const got = apply(agentReply({ status: "applied", company: "Globex", job_title: null, max_stage: 1 }), row);
  expect("invented company is rejected → key stays empty", got.application_key, "");
  expect("invented company is rejected → stays unparsed", got.parsed, false);
}

{
  const row = unparsedRow({
    company: "", application_key: "",
    subject: "Application sent", raw_text: "Your application was sent via LinkedIn.",
  });
  const got = apply(agentReply({ status: "applied", company: "LinkedIn", job_title: null, max_stage: 1 }), row);
  expect("job board as company is rejected → key stays empty", got.application_key, "");
  expect("job board as company is rejected → stays unparsed", got.parsed, false);
}

{
  const row = unparsedRow({
    company: "", application_key: "",
    subject: "Indeed Application: Backend Engineer", raw_text: "Indeed Apply\nYour application for Backend Engineer was submitted.",
  });
  const got = apply(chatReply(JSON.stringify({ status: "applied", company: "Indeed Apply" })), row);
  expect("board display name as company is rejected → stays unparsed", got.parsed, false);
}

{
  // The generated HTTP node's reply shape, on the company-fill path.
  const row = unparsedRow({ company: "", application_key: "" });
  const got = apply(chatReply(JSON.stringify({ status: "applied", company: "acme robotics" })), row);
  expect("OpenAI shape fills company in the email's spelling → company", got.company, "Acme Robotics");
  expect("OpenAI shape fills company → key", got.application_key, "acme robotics|backend engineer");
  expect("OpenAI shape fills company → parsed", got.parsed, true);
}

{
  const got = apply(agentReply({ status: "applied", company: null, job_title: null, max_stage: 4 }), unparsedRow());
  expect("model's max_stage can't exceed its status's stage", got.max_stage, 1);
}

{
  const got = apply(agentReply({ status: "in review", company: null, job_title: null, max_stage: 2 }), unparsedRow({ max_stage: 4 }));
  expect("max_stage never regresses", got.max_stage, 4);
}

{
  const got = apply(chatReply(JSON.stringify({ status: "interview scheduled" })), unparsedRow());
  expect("status alone credits its stage (interview → 4)", got.max_stage, 4);
}

{
  // No company means no `company|role` Feed key, so a job board alone is not
  // enough: the email stays at Needs Review, same rule as parse-email.js.
  const boardOnly = unparsedRow({ company: "", job_platform: "Indeed", application_key: "" });
  const got = apply(agentReply({ status: "applied", company: null, job_title: null, max_stage: 1 }), boardOnly);
  expect("job-board email without a company stays unparsed", got.parsed, false);
}

{
  // The live failure (execution 2361): the rules missed the employer, the
  // model found it in the body. The key must use the company, not the person.
  const row = unparsedRow({ company: "", job_title: "Junior Software Engineer", application_key: "",
    status: "rejected", contact_name: "Careers", contact_address: "careers@stayfinance.com.au",
    raw_text: "Thank you for applying to Stay Finance Pty Ltd. Unfortunately ..." });
  const got = apply(agentReply({ status: "rejected", company: "Stay Finance Pty Ltd", job_title: null, max_stage: 1 }), row);
  expect("model-found company → key uses the company", got.application_key, "stay finance pty ltd|junior software engineer");
  expect("model-found company → confidence medium", got.confidence, "medium");
}

{
  // "Send me your CV": no employer anywhere, so the person stands in for it.
  const row = unparsedRow({ company: "", job_title: "", application_key: "", job_platform: "Company Website",
    contact_name: "Jane Doe", contact_address: "jane.doe@gmail.com",
    subject: "Re: Virtual Assistant", raw_text: "Hi, send me your CV and I'll take a look." });
  const got = apply(agentReply({ status: "applied", company: null, job_title: null, max_stage: 1 }), row);
  expect("no company → company is the contact", got.company, "Jane Doe <jane.doe@gmail.com>");
  expect("no company, no title → title from the subject", got.job_title, "Virtual Assistant");
  expect("no company → key uses the address", got.application_key, "jane.doe@gmail.com|virtual assistant");
  expect("no company → parsed", got.parsed, true);
  expect("no company → confidence low", got.confidence, "low");
}

{
  // LinkedIn's "viewed" mail names no job. The subject is boilerplate, not a
  // title: keyed on it, this email once started its own Feed row.
  const row = unparsedRow({ company: "Emerson", job_title: "", application_key: "", job_platform: "LinkedIn",
    subject: "Your application was viewed by Emerson", raw_text: "Your application was viewed by Emerson" });
  const got = apply(agentReply({ status: "viewed by employer", company: "Emerson", job_title: null, max_stage: 2 }), row);
  expect("boilerplate subject is not used as the title", got.job_title, "");
  expect("boilerplate subject → stays at Needs Review", got.parsed, false);
}

{
  // The model can quote boilerplate from the email too ("Hi Joshua Klyne, the
  // Software Developer"); that is no title either.
  const row = unparsedRow({ company: "HaloCheck Sdn Bhd", job_title: "", application_key: "", job_platform: "JobStreet",
    subject: "Your application", raw_text: "Hi Joshua Klyne, the Software Developer role at HaloCheck Sdn Bhd" });
  const got = apply(agentReply({ status: "applied", company: null, job_title: "Hi Joshua Klyne, the Software Developer", max_stage: 1 }), row);
  expect("boilerplate model title is rejected", got.parsed, false);
}

{
  const row = unparsedRow({ company: "", application_key: "", job_platform: "Direct Email",
    contact_name: "", contact_address: "hiring.ph@gmail.com" });
  const got = apply(agentReply({ status: "applied", company: null, job_title: null, max_stage: 1 }), row);
  expect("contact without a name → bare address", got.company, "hiring.ph@gmail.com");
}

{
  // A newsletter: the model says it isn't job mail. A contact doesn't change that.
  const row = unparsedRow({ company: "", application_key: "", contact_name: "Jane", contact_address: "jane@gmail.com" });
  const got = apply(agentReply({ status: null, company: null, job_title: null, max_stage: 1 }), row);
  expect("status null with a contact stays unparsed", got.parsed, false);
}

{
  const boardOnly = unparsedRow({ company: "", job_platform: "Indeed", application_key: "",
    contact_name: "Indeed Apply", contact_address: "indeedapply@indeed.com" });
  const got = apply(agentReply({ status: "applied", company: null, job_title: null, max_stage: 1 }), boardOnly);
  expect("job-board email with a contact still stays unparsed", got.parsed, false);
}

{
  // Your own name is in every email you're greeted in, so the model can hand it
  // back as the job title. A person's name must never become the Feed key.
  const title = (over, guess) => apply(
    agentReply({ status: "interview scheduled", company: null, job_title: guess, max_stage: 1 }),
    unparsedRow({ job_title: "", application_key: "", contact_name: "Pat Lee", contact_address: "pat@example.com", ...over }),
  );
  const cases = [
    ["greeted name before the role in the subject", { subject: "Sam Cruz | Data Engineer Role Discussion", raw_text: "Hi Sam, let us talk." }, "Sam Cruz", "Data Engineer"],
    ["extra whitespace around the name", { subject: "Sam  Cruz  |  Data Engineer ", raw_text: "Hi   Sam,\nlet us talk." }, "  Sam  Cruz ", "Data Engineer"],
    ["contact's name, never greeted", { contact_name: "Sam Cruz | Recruiting", subject: "Data Engineer Role", raw_text: "Regards, Sam Cruz" }, "Sam Cruz", "Data Engineer"],
    ["name with regex characters", { contact_name: "Sam (Jr+", subject: "Data Engineer", raw_text: "Hello Sam (Jr+" }, "Sam (Jr+", "Data Engineer"],
    ["name the rules took for the title", { job_title: "Sam Cruz", subject: "Sam Cruz - Data Engineer", raw_text: "Dear Sam," }, null, "Data Engineer"],
    ["name only in the subject, model found nothing", { subject: "Sam Cruz | Data Engineer", raw_text: "Hi Sam," }, null, "Data Engineer"],
    ["name and no role anywhere", { subject: "Sam Cruz", raw_text: "Hi Sam," }, "Sam Cruz", ""],
    ["not greeted by name, name comes first", { subject: "Sam Cruz | Data Engineer Role Discussion", raw_text: "Good day Sam, let us talk." }, "Sam Cruz", "Data Engineer"],
    ["no greeting at all, model found nothing", { subject: "Sam Cruz | Data Engineer Role Discussion", raw_text: "" }, null, "Data Engineer"],
    // Real titles that must survive.
    ["role-less title before the company", { company: "Acme Marketing", job_title: "Virtual Receptionist", subject: "Virtual Receptionist | Acme Marketing", raw_text: "" }, null, "Virtual Receptionist"],
    ["one-word title before a team", { subject: "Bookkeeper | Finance", raw_text: "" }, "Bookkeeper", "Bookkeeper"],
    ["Hi Team is not a person", { subject: "Next steps", raw_text: "Hi Team, the Team Leader job" }, "Team Leader", "Team Leader"],
    ["boilerplate before a department", { subject: "Application received - Acme Support", raw_text: "" }, null, ""],
    ["no name: only the trailing words go", { subject: "Data Engineer Role", raw_text: "" }, null, "Data Engineer"],
    ["model title first in the subject", { subject: "Backend Engineer | Acme Robotics", raw_text: "Hi Sam, about Backend Engineer." }, "Backend Engineer", "Backend Engineer"],
    ["rule title first in the subject", { job_title: "Backend Engineer", subject: "Backend Engineer | Acme Robotics", raw_text: "Hi Sam," }, null, "Backend Engineer"],
    ["title greeted as a role", { subject: "Next steps", raw_text: "Dear Data Engineer applicant," }, "Data Engineer", "Data Engineer"],
    ["title partly matching the contact", { contact_name: "Bookkeeper Hub", subject: "Next steps", raw_text: "Hi Sam, the Bookkeeper job" }, "Bookkeeper", "Bookkeeper"],
    ["no contact name, title 0", { contact_name: "", subject: "Web Application Developer", raw_text: "" }, 0, "Web Application Developer"],
    ["contact name missing from the row", { contact_name: undefined, subject: "Data Engineer", raw_text: undefined }, "", "Data Engineer"],
  ];
  for (const [label, over, guess, want] of cases) expect(`person name: ${label} → title`, title(over, guess).job_title, want);

  const [, named, guess] = cases[0];
  expect("person name: key uses the role", title(named, guess).application_key, "acme robotics|data engineer");
  const none = cases.find(([l]) => l === "name and no role anywhere");
  expect("person name: no role → stays at Needs Review", title(none[1], none[2]).parsed, false);
}

console.log(failures ? `\n${failures} check(s) failed\n` : "\nAll LLM fallback checks passed\n");
process.exit(failures ? 1 : 0);
