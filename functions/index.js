const { onCall, HttpsError } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
admin.initializeApp();

const OWNER = "mvinobaje@gmail.com";
const AI_MODEL = "claude-haiku-4-5";
// A signed contract is read by a stronger model than the report narrative: it is
// the record the board relies on for renewal dates and money, it is read a
// handful of times a year, and a misread date is expensive.
const CONTRACT_MODEL = "claude-sonnet-5";

// A document already in the file store is read from there, by this function,
// with the project's own credentials. The browser used to download it, encode
// it as text and send it back up through the call — a third larger again — and
// was capped at 8 MB to fit, so a contract scan of 9 to 20 MB could be stored
// but never read. Now the browser sends the file's path and nothing else.
//
// Each mode names the one folder it reads from: the quote reader cannot be
// pointed at the signed contracts or the minute book, whatever path it is sent.
// The caller is already a verified editor (checked before any mode runs), and
// editors may read every one of these folders anyway, so this narrows rather
// than widens what anyone can reach.
// Above every folder's own upload ceiling (quotes 15 MB, contracts 20 MB, in
// storage.rules), so for a file that could be filed at all it never decides
// anything: it is here so that nothing unexpected is pulled into the function. Anthropic's own ceiling is far above it — 128 MB per request and
// 600 pages on Sonnet 5 (platform.claude.com/docs/en/build-with-claude/pdf-support).
const STORED_DOC_MAX = 25 * 1024 * 1024;
async function storedDocB64(path, prefix) {
  const p = String(path || "");
  /* Segments, not characters: "Contract with ABC Ltd..pdf" is an ordinary file
     name and has a ".." in it. Refusing any ".." refused every contractor whose
     name ends in "Ltd." or "Inc.". A file store has no directories to climb out
     of anyway; the prefix is what keeps a mode in its own folder, and an empty,
     "." or ".." segment is refused only because no path this app builds has one. */
  const rest = p.startsWith(prefix) ? p.slice(prefix.length) : "";
  if (!rest || rest.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new HttpsError("invalid-argument", "That document is not one this can read.");
  }
  const file = admin.storage().bucket(CONTRACT_BUCKET).file(p);
  let size = 0;
  try {
    const [meta] = await file.getMetadata();
    size = Number(meta.size) || 0;
  } catch (e) {
    throw new HttpsError("not-found", "That document is no longer in the file store.");
  }
  // asked before the download, so a file too large to send is never pulled in
  if (size > STORED_DOC_MAX) throw docTooLarge(size);
  const [buf] = await file.download();
  return buf.toString("base64");
}
function docTooLarge(bytes) {
  const mb = (n) => (Math.round(n / 1024 / 1024 * 10) / 10).toFixed(1);
  return new HttpsError("failed-precondition",
    "That document is " + mb(bytes) + " MB, and Claude can read up to " + mb(STORED_DOC_MAX) +
    " MB at once — attach a smaller copy (a black-and-white scan is usually a fraction of the size), " +
    "or fill the details in by hand.");
}
// The refusals a long scan can draw from Anthropic, said in the manager's terms
// rather than the API's. A page is up to ~4,500 tokens as text and image
// together, so a very long scan fills the context before it reaches the 600-page
// limit: both come back as "too many pages", which is what they mean to her.
function docRefusal(e) {
  const m = String((e && e.message) || "");
  if ((/page/i.test(m) && /(limit|maximum|exceed|too many)/i.test(m)) || /prompt is too long/i.test(m)) {
    return new HttpsError("failed-precondition",
      "That document has more pages than Claude can read at once — attach the signed pages only, " +
      "or fill the details in by hand.");
  }
  return e;
}

// One Claude structured-output call; returns the parsed JSON object.
async function callClaude(key, system, user, schema, maxTokens, model, effort) {
  // These models think before they answer, and the thinking is spent out of
  // max_tokens. A budget sized for the answer alone comes back cut off with
  // nothing readable in it, so every caller here leaves room for both, and the
  // ones that don't need deep deliberation ask for less of it.
  const out = { format: { type: "json_schema", schema } };
  if (effort) out.effort = effort;
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: model || AI_MODEL,
      max_tokens: maxTokens || 1200,
      system,
      messages: [{ role: "user", content: user }],
      output_config: out,
    }),
  });
  const j = await resp.json();
  if (!resp.ok) {
    const msg = (j.error && j.error.message) || "HTTP " + resp.status;
    throw new HttpsError(resp.status === 401 ? "failed-precondition" : "internal",
      resp.status === 401 ? "The saved API key was rejected — the owner should save a valid key." : msg);
  }
  let txt = "";
  (j.content || []).forEach((b) => { if (b.type === "text") txt += b.text; });
  // a model that declines answers 200 with no text: say that, not "could not be read back"
  if (j.stop_reason === "refusal") {
    console.error("Claude declined", { model: j.model, usage: j.usage });
    throw new HttpsError("failed-precondition",
      "Claude declined to read this one. Try again, or choose another model under Reading the quotes.");
  }
  try {
    return JSON.parse(txt);
  } catch (e) {
    console.error("Claude reply unreadable", { model: j.model, stop: j.stop_reason,
      usage: j.usage, head: txt.slice(0, 200) });
    throw new HttpsError("internal", j.stop_reason === "max_tokens"
      ? "The reply was longer than the room allowed and came back incomplete — try again, or take some items out."
      : "The reply could not be read back.");
  }
}

// Shared extraction prompt + schema for reading a contractor quote (pasted text
// or an uploaded PDF / Word file) into structured job fields.
// A contractor's estimate often prices several unrelated pieces of work at
// once — Rooterworx's #35607 priced five drains, an asphalt patch, a crack, a
// grinding job and a sewer pump on one page — and the report wants the price of
// ONE of them. Reading "the total" off such a page put $34,770.10 against a
// drain job whose line was $14,500.00. So the reader lists every priced line,
// is told which job it is reading for, and says which lines are that job.
const QUOTE_EXTRACT_SYSTEM =
  "You extract structured data from contractor quotes sent to a condominium property manager. " +
  "Extract only what the text actually says; leave unknown fields empty/null.\n" +
  "lines: every separately priced item on the quote, in order, as written — its short heading and " +
  "its amount as printed on that line, as a plain number. A quote that states one price for one " +
  "piece of work has one line. Do not list subtotal, tax or total rows as lines.\n" +
  "lines_include_hst: true only when the line amounts themselves include HST. Where the quote adds " +
  "HST underneath a subtotal, the lines are before tax and this is false.\n" +
  "for_this_job: you may be told the job the property manager is reading this quote for, and the " +
  "other jobs open in the same report. Mark true the lines that are that job's work, and false the " +
  "lines that are other work — including work that is plainly one of the other jobs listed. When no " +
  "job is named, mark every line true. Where it is genuinely unclear whether a line belongs, mark it " +
  "true and say so in line_note.\n" +
  "option: some quotes offer ALTERNATIVES for the same work — Option #1 or Option #2, repair or " +
  "replace, one unit or two — and the client buys ONE of them. Give each alternative's line its " +
  "label as the quote words it (\u201cOption #1\u201d, \u201cOption B\u201d, \u201cAlternate 2\u201d), and leave " +
  "option empty on every other line. A charge that applies whichever alternative is chosen has an " +
  "empty option. An optional extra bought on top of the work is not an alternative: its option is " +
  "empty. Alternatives are never added together — their sum is a price nobody quoted. On a line that " +
  "carries an option, description says in a few words what that alternative is (\u201csingle PRV\u201d, " +
  "\u201cdual PRV\u201d), not a heading the quote happens to print above the price such as \u201cPricing\u201d.\n" +
  "amount_cad: the sum of the lines marked for_this_job, on the same footing as the lines (so " +
  "hst_included equals lines_include_hst) — where some lines are alternatives, the lines with no " +
  "option plus the FIRST alternative only. NEVER give the quote's grand total as the price of one " +
  "job unless every line is that job — a total that quietly carries other work is the costliest " +
  "error this reading can make.\n" +
  "quote_date is ISO YYYY-MM-DD if a date is given or inferable, else empty. " +
  "high_priority is true only for urgent/safety/emergency work.";
const QUOTE_SCHEMA = {
  type: "object",
  properties: {
    job_description: { type: "string" },
    high_priority: { type: "boolean" },
    contractor: { type: "string" },
    quote_number: { type: "string" },
    amount_cad: { type: ["number", "null"] },
    hst_included: { type: "boolean" },
    scope_notes: { type: "string" },
    quote_date: { type: "string" },
    lines: {
      type: "array",
      items: {
        type: "object",
        properties: {
          description: { type: "string" },
          amount: { type: ["number", "null"] },
          for_this_job: { type: "boolean" },
          line_note: { type: "string" },
          option: { type: "string" },
        },
        required: ["description", "amount", "for_this_job", "line_note", "option"],
        additionalProperties: false,
      },
    },
    lines_include_hst: { type: "boolean" },
  },
  required: ["job_description", "high_priority", "contractor", "quote_number",
             "amount_cad", "hst_included", "scope_notes", "quote_date", "lines", "lines_include_hst"],
  additionalProperties: false,
};

// Reading a signed contract into the register + a summary the board can read.
// The board is elderly and reads this once, on a phone: the summary has to be
// plain sentences, not clauses. Nothing here is written anywhere on its own —
// the property manager confirms every field before it is saved.
const CONTRACT_SYSTEM =
  "You read signed service agreements between a contractor and a condominium corporation, " +
  "for a property manager who keeps a register of them for the board of directors.\n" +
  "Extract only what the document actually says. Leave a field empty (or null) when the " +
  "document does not say — never guess a date or an amount.\n" +
  "Dates are ISO YYYY-MM-DD. amount_cad is the recurring contract price as a plain number, " +
  "excluding one-off extras quoted separately; taxes excluded unless the document says otherwise. " +
  "period says how that amount is charged: month, year, visit, or fixed for a one-time total.\n" +
  "amount_cad and period are the price AS THE DOCUMENT STATES IT for the first period, never converted: " +
  "\u201c$8,688.00 Monthly ($104,256.00 annually) for the first year\u201d is 8688 with period month — not " +
  "104256, and not 8688 a year.\n" +
  "increase_pct: where the agreement raises the price by a fixed percentage each year (\u201cthe price will " +
  "increase 2.7% per annum\u201d), that percentage as a number (2.7); null where it sets no such increase " +
  "or ties it to something not stated (an index).\n" +
  "renew_years: where it renews automatically, the length of each renewal term in years (\u201crenewed for " +
  "consecutive periods equal to the initial term\u201d of three years is 3); null where it does not renew " +
  "automatically or the length is not stated. end is the end of the INITIAL term, as the document dates it.\n" +
  "notice_days is the number of days' written notice needed to stop it renewing, if stated.\n" +
  "board_summary is 90-130 words of plain English for a reader over 65 with no legal background: " +
  "who the contractor is, what they do and how often, what it costs a year, how long it runs, " +
  "and what happens at the end (renews automatically, notice by when). Short sentences, no " +
  "clause numbers, no legal jargon, no markdown, no bullet points, third person, no hype.\n" +
  "watch_out is one sentence naming the single thing the board should not miss — usually the " +
  "notice deadline or an automatic price increase. Empty if there is nothing of the sort.\n" +
  "unclear lists anything you could not read with confidence (a smudged date, a missing page), " +
  "in plain words, so the manager knows what to check by hand. Empty array if the document was clear.";
const CONTRACT_SCHEMA = {
  type: "object",
  properties: {
    contractor: { type: "string" },
    title: { type: "string" },
    start: { type: "string" },
    end: { type: "string" },
    auto_renew: { type: "boolean" },
    notice_days: { type: ["number", "null"] },
    amount_cad: { type: ["number", "null"] },
    period: { type: "string", enum: ["month", "year", "visit", "fixed", ""] },
    increase_pct: { type: ["number", "null"] },
    renew_years: { type: ["number", "null"] },
    board_summary: { type: "string" },
    watch_out: { type: "string" },
    unclear: { type: "array", items: { type: "string" } },
  },
  required: ["contractor", "title", "start", "end", "auto_renew", "notice_days",
             "amount_cad", "period", "increase_pct", "renew_years", "board_summary", "watch_out", "unclear"],
  additionalProperties: false,
};

// Dictated speech is not a record. It arrives without punctuation, doubles back
// on itself and trails off — read it in six months and half of it is gone. This
// tidies what was said into something that reads as a record, adding nothing.
const TIDY_SYSTEM =
  "You tidy a property manager's dictated note into a clear written record for a condominium's files.\n" +
  "Keep every fact, name, number, date, time and outcome exactly as given. Add nothing — no detail, no " +
  "inference, no politeness, no heading. Remove filler, false starts and repetition. Fix punctuation, " +
  "capitalisation and obvious mis-hearings of company names only where the intent is unmistakable.\n" +
  "Write it as one to four plain sentences in the past tense, third person or first person to match what " +
  "was said. Do not summarise away detail: a longer note stays long. Return only the tidied text.";
const TIDY_SCHEMA = {
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
  additionalProperties: false,
};

// One line of the property manager's day, filed. She says what she did or what
// is booked; this works out which of the four it is, who it was, and when —
// "Northern Generator did the monthly testing on Monday" becomes a completed
// visit dated to that Monday. Nothing is saved until she has seen the fields.
const JOURNAL_SYSTEM =
  "You file one line from a condominium property manager's day into fields for her weekly report " +
  "to the board.\n" +
  "kind: 'done' for work already carried out, 'scheduled' for work booked or expected, " +
  "'unit' for a problem in a specific unit, 'note' for anything else (a call, a meeting, an inspection " +
  "by an authority, an errand).\n" +
  "date is ISO YYYY-MM-DD. Resolve plain speech against the date given to you: 'Monday' and 'yesterday' " +
  "mean the most recent one for work already done, the next one for work booked. Empty if no date is " +
  "stated or implied.\n" +
  "contractor is the company named, exactly as said, else empty. work is the job in three to eight words, " +
  "capitalised like a title ('Monthly generator testing'). unit is a unit number if one is named, else empty. " +
  "note is anything else worth keeping — a building, a floor, a time, a condition — else empty.\n" +
  "Never invent a contractor, a date or a unit that was not said.";
const JOURNAL_SCHEMA = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["done", "scheduled", "unit", "note"] },
    date: { type: "string" },
    contractor: { type: "string" },
    work: { type: "string" },
    unit: { type: "string" },
    note: { type: "string" },
  },
  required: ["kind", "date", "contractor", "work", "unit", "note"],
  additionalProperties: false,
};

// The year's schedule as the contractor sends it — a letter or a table of
// visits — read into dated entries so nobody types twelve dates by hand.
const SCHEDULE_SYSTEM =
  "You read a contractor's schedule of visits to a condominium — an annual maintenance calendar, an " +
  "inspection notice, or a letter naming dates — into a list for the property manager's calendar.\n" +
  "One entry per visit. date is ISO YYYY-MM-DD; for a visit spanning days, set date to the first and " +
  "endDate to the last, otherwise leave endDate empty. Where a month is named without a day (e.g. " +
  "'monthly testing, first Monday'), work out the actual date if the document says enough to do so, " +
  "otherwise leave the date empty and say why in note.\n" +
  "work is the job in three to eight words, capitalised like a title. note carries the building, address, " +
  "floor, time of day or any condition stated. contractor is the company sending the schedule.\n" +
  "Extract only visits the document actually names. Never invent a date to fill a pattern.";
const SCHEDULE_SCHEMA = {
  type: "object",
  properties: {
    contractor: { type: "string" },
    visits: {
      type: "array",
      items: {
        type: "object",
        properties: {
          date: { type: "string" }, endDate: { type: "string" },
          work: { type: "string" }, note: { type: "string" },
        },
        required: ["date", "endDate", "work", "note"],
        additionalProperties: false,
      },
    },
    unclear: { type: "array", items: { type: "string" } },
  },
  required: ["contractor", "visits", "unclear"],
  additionalProperties: false,
};

// Reading a board meeting for the decisions it records about work on the
// building. Three rules make this safe enough to put in front of a director:
//   * the quote must be copied out of the page text word for word, because the
//     report finds it again in the PDF and highlights what it finds — a
//     paraphrase highlights nothing and is thrown away before she sees it;
//   * "I cannot place this" is a correct answer, not a failure. Fuzzy matching
//     of minute wording to job titles is confidently wrong: "Leak in unit
//     550-912" is not "Repairs unit 550-318", and a wrong citation shown to a
//     board is worse than no citation;
//   * nothing here changes a job. The reply is a list of proposals; the
// Writing the agenda for a board meeting from what the tracker already holds.
//
// The rule this whole file lives by applies here more than anywhere: the model
// chooses the WORDS and the data supplies the FACTS. So it is never told an
// amount, a contractor's name or a number of quotations — it cannot leak or
// mangle a figure it was never given. Where a motion needs one it writes a
// placeholder, and the page puts the real value in afterwards. A wrong price in
// a motion is not a typo; it is the board approving something else.
const AGENDA_SYSTEM =
  "You prepare agendas for the board of directors of an Ontario condominium corporation. " +
  "You are given the items already assembled from the corporation's own records. Write each one up " +
  "in the register of a board agenda: formal, plain, impersonal. No salesmanship, no adjectives of " +
  "praise, no exhortation, nothing a minute-taker would have to rewrite.\n\n" +
  "For every item you are given, return an object with these fields.\n\n" +
  "1. `id` — copied character-for-character from the item supplied. Never invent one.\n" +
  "2. `heading` — how the item should read on the agenda. Sentence case, under 80 characters, no " +
  "trailing full stop. Turn a working note into a heading: “power sweep parking lot” becomes " +
  "“Power sweeping of the parking lot”. Keep unit and building numbers, which identify the work. " +
  "Never include a price or a contractor's name.\n" +
  "3. `background` — ONE sentence of context a director needs in order to decide, drawn only from " +
  "the circumstances supplied with the item. Under 200 characters. If the circumstances do not " +
  "support a sentence, return an empty string; an invented reason is worse than none.\n\n" +
  "Never write a dollar figure, a contractor's name or a count of quotations anywhere. You have " +
  "not been told them, and a guess would be read out at a meeting as though it were true. The " +
  "corporation's own records supply those, and they are printed beside your words.\n\n" +
  "Do not draft a motion or propose what the board should resolve. What is put to the board is the " +
  "board's business and the secretary's; yours is to say plainly what each item is.\n\n" +
  "Also return `note`: two or three sentences the chair might read to open the meeting, saying what " +
  "this agenda is mostly about and what is most pressing on it. Same register. No figures.\n\n" +
  "Return one object per item supplied, in the same order, and nothing else.";
const AGENDA_SCHEMA = {
  type: "object",
  properties: {
    note: { type: "string" },
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          heading: { type: "string" },
          background: { type: "string" },
        },
        required: ["id", "heading", "background"],
        additionalProperties: false,
      },
    },
  },
  required: ["note", "items"],
  additionalProperties: false,
};

//     property manager accepts them one at a time.
const MINUTES_SYSTEM =
  "You read the minutes of a condominium board meeting and list the decisions the board recorded " +
  "about work on the building: quotes approved, work deferred or declined, contracts awarded, " +
  "expenditure authorised, work called off.\n\n" +
  "RULES, in order of importance:\n" +
  "1. `quote` MUST be copied from the supplied page text character for character — no paraphrase, no " +
  "tidying, no ellipsis, no correcting of spelling or punctuation. Copy the whole passage that records " +
  "the decision, including its numbered heading if it has one. If you cannot copy an exact passage, omit " +
  "the item entirely.\n" +
  "2. `page` is the page number the passage was printed on, as labelled in the supplied text.\n" +
  "3. `job_id` must be exactly one of the ids in the job list, or the empty string. Use an id ONLY when " +
  "the passage is plainly about that same job — the same location, the same equipment, the same " +
  "contractor, the same amount. Unit numbers, floor numbers and amounts must match, not merely " +
  "resemble each other. If two jobs could fit, or none clearly does, return \"\" and say why in " +
  "`why`. Returning \"\" is a correct, expected answer and is much better than a plausible guess.\n" +
  "4. `decision` is what the board did: approved, deferred, rejected, cancelled, discussed (raised but " +
  "not decided) or other.\n" +
  "5. `heading` is a short plain-English label for the item, in your own words — this one is not a quote.\n" +
  "6. `why` is one short sentence: why this passage belongs to that job, or why you could not place it.\n" +
  "Skip routine business that is not about work on the building — minutes approved, meeting adjourned, " +
  "elections, correspondence noted. List at most 40 items.";
const MINUTES_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          heading: { type: "string" },
          quote: { type: "string" },
          page: { type: ["number", "null"] },
          decision: { type: "string", enum: ["approved", "deferred", "rejected", "cancelled", "discussed", "other"] },
          job_id: { type: "string" },
          why: { type: "string" },
        },
        required: ["heading", "quote", "page", "decision", "job_id", "why"],
        additionalProperties: false,
      },
    },
  },
  required: ["items"],
  additionalProperties: false,
};

// Two prices for one job are not two prices for the same thing. One quote covers
// a single extinguisher, the next covers two and the cabinet; one carries ten
// years on a waterproofing membrane and the next says nothing. The report used to
// tick the smaller number and call it the lowest, which is true about the number
// and misleading about the job. This reads what each price actually buys — from
// the scope note and from the quote document itself — and says where they differ.
// It never awards anything: the board does that.
const COMPARE_SYSTEM =
  "You compare the quotes a condominium property manager has received for ONE job, for the board of " +
  "directors who must decide which to accept.\n" +
  "Never refer to a quote by its number (\u201cQuote 2\u201d) in difference, best_reason or cautions: the " +
  "board sees the quotes in another order. Name the contractor, and the option where it is one.\n" +
  "Read only what each quote itself says — its scope note and any document attached to it. Never carry " +
  "a detail from one quote onto another, and never add a detail no quote states.\n" +
  "Two quotes may be two alternatives priced in ONE quotation (the quote says which option it is). " +
  "Each is a quote in its own right at its own price, the board chooses between them, and they share " +
  "a document: read only the option that quote is for, and set an option against the other " +
  "contractors' matching option, never against the sum of a contractor's options.\n" +
  "covers: one line saying what that price buys, in the quote's own terms — what is supplied and " +
  "installed, not which line of the document it is and not the job's own title. Where a quote has no " +
  "scope note and no readable document, covers says exactly that and nothing more: you may not describe " +
  "it from the job title, from another quote, or from what the work would usually involve.\n" +
  "quantity and unit: a COUNT of the separate things this price buys, and nothing else. “2 -10 lb fire " +
  "extinguishers plus 1 cabinet” is quantity 2, unit “extinguisher”. A measurement is not a count: " +
  "square feet, linear feet, metres, hours, kilograms and percentages say how BIG the work is, not how " +
  "many of it there are. A proposal pricing 4 sq ft of concrete around one drain is quantity 1, unit " +
  "“drain” — never quantity 4, unit “sq ft”: $788.18 per square foot of one patch means nothing, and " +
  "set in a column beside another quote's price per drain it reads as half the cost when it is twice " +
  "it. The unit must be a thing a director could count standing on the site. Where the quote does not " +
  "say how many, quantity is null and unit is empty. Do not infer a quantity from the price.\n" +
  "warranty: the term the quote states, e.g. “10 years on the membrane”. Where the quote says nothing " +
  "about a warranty, write “not stated” — silence is not the absence of one, and must never be " +
  "reported as “no warranty”.\n" +
  "amount_note: which part of the document the price given corresponds to. Every price you are given " +
  "already has 13% HST added, so a line reading $1,000.00 in the document reaches you as $1,130.00 — " +
  "work in those terms before deciding whether a figure matches. Where a document prices several " +
  "locations, phases or line items and only one of them is this job, name the line the price matches: " +
  "\u201cthe $66,800.00 ramp waterproofing line, plus HST\u201d. Where it matches no line, or matches the " +
  "grand total for the whole document rather than the line for this job, report that finding and " +
  "add a caution. Show the working when you do: give the line figure, the total figure, and the price " +
  "you were given, so the reader can check the claim rather than take it on trust. Never state that a " +
  "price is a document total unless the arithmetic says so — a price that quietly carries work belonging to another job is the costliest error on " +
  "this page. Where the price you are given equals a document figure exactly and that figure is marked " +
  "plus HST, the tax has been left off the price as it was entered: say so plainly, give the figure " +
  "with HST added, and add a caution — it is a switch the manager can correct in one click, not a " +
  "mystery. Empty where there is no document, or where the document prices one thing only.\n" +
  "includes / excludes: at most four short items each, only what is written (permits, disposal, making " +
  "good, cabinet, tax). Empty arrays where the quote is silent.\n" +
  "comparable: true only where the quotes buy substantially the same thing, so that the prices can be " +
  "set against each other as they stand. False where one covers more equipment, more area, a longer " +
  "warranty, or work the others exclude.\n" +
  "Where quotes are options of one quotation (each says which option it is), judge comparable option " +
  "against matching option across contractors — single against single, dual against dual. A " +
  "contractor's own options always differ from each other; that is the choice the board is offered, " +
  "and it is never by itself a reason for comparable to be false. Comparable is true when every " +
  "option has a counterpart of the same scope from another contractor.\n" +
  "difference: one plain sentence a director can read on a phone, naming the contractors and what " +
  "differs between them. Empty string when they are comparable.\n" +
  "best_index: the quote that is the better value ON WHAT IS WRITTEN — weighing quantity, warranty and " +
  "what is included, not price alone. You may name one ONLY where at least one other quote buys " +
  "substantially the same thing, so that there is something for it to be better than. Quotes for " +
  "different work, for different places, or for different numbers of the same item are not a field to " +
  "pick a winner from: one drain priced against five drains has no better value in it, and a verdict " +
  "drawn anyway puts a saving in front of the board that does not exist. Then best_index is null, and " +
  "the difference you wrote is the whole answer. Where two or more quotes ARE for the same thing, name " +
  "the better of those even if a third covers something else or could not be read at all — and say so " +
  "in a caution. Being the most fully specified, or the only one whose arithmetic checks out, is a " +
  "finding for cautions and not a better value: it says the paperwork is better, not the price.\n" +
  "best_basis: what the quotes you weighed are both pricing, in a few words — “one drain”, “the " +
  "gym-side area drain”, “two extinguishers and the cabinet”. Required whenever best_index is not " +
  "null, and empty when it is null: a better value that cannot say what it is better AT is a guess.\n" +
  "best_reason: one sentence for that choice in the quotes' own terms, e.g. “covers two extinguishers " +
  "and the cabinet at $296.63 each against $508.50 for one”. Empty when best_index is null.\n" +
  "YOU ARE NOT AWARDING THE WORK. The board of directors awards it, and may award it to a contractor " +
  "you did not name for reasons no quote shows. Never write that a contractor should be given the job, " +
  "is recommended, has won, or is the one to go with. State what the quotes say and stop.\n" +
  "cautions: what the property manager should check by hand — a quote that reads as an estimate rather " +
  "than a fixed price, a page that appears to be missing, a quantity you were unsure of. Empty when " +
  "there is nothing.\n" +
  "Every amount you are given already includes 13% HST, so any per-unit figure you work out is on the " +
  "same footing. Plain sentences, no markdown, Canadian dollars with $ and thousands separators.";
const COMPARE_SCHEMA = {
  type: "object",
  properties: {
    quotes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          index: { type: "number" },
          covers: { type: "string" },
          amount_note: { type: "string" },
          quantity: { type: ["number", "null"] },
          unit: { type: "string" },
          warranty: { type: "string" },
          includes: { type: "array", items: { type: "string" } },
          excludes: { type: "array", items: { type: "string" } },
        },
        required: ["index", "covers", "amount_note", "quantity", "unit", "warranty", "includes", "excludes"],
        additionalProperties: false,
      },
    },
    comparable: { type: "boolean" },
    difference: { type: "string" },
    best_index: { type: ["number", "null"] },
    best_basis: { type: "string" },
    best_reason: { type: "string" },
    cautions: { type: "array", items: { type: "string" } },
  },
  required: ["quotes", "comparable", "difference", "best_index", "best_basis", "best_reason", "cautions"],
  additionalProperties: false,
};

// ---------------------------------------------------------------------------
// Reading the quotes with somebody else's model.
//
// The comparison is the one place where the model's accuracy is worth real
// money — it is what noticed that a $525 quote carried a $25 truck charge, and
// that a $75,484 price covered one location out of four. So it is also the one
// place worth putting a cheaper model on trial rather than assuming.
//
// All three providers are asked for the same JSON, against the same schema,
// from the same documents. What comes back is normalised to one shape, so the
// rest of the app neither knows nor cares which one answered.
const ENGINES = {
  // Opus 5.5 since 22 Nov 2026: the comparison is where accuracy is worth the
  // money, and the Max plan's monthly API credit pays for it.
  claude: { label: "Claude Opus 5.5", model: "claude-opus-5-5", keyField: "anthropicKey" },
  gemini: { label: "Gemini Flash-Lite", model: "gemini-3.5-flash-lite", keyField: "geminiKey" },
  openai: { label: "GPT-5.6 Luna", model: "gpt-5.6-luna", keyField: "openaiKey" },
};

// Google's Interactions API. Documents and images ride inline as base64.
async function callGemini(key, model, system, blocks, schema) {
  const input = blocks.map((b) => (b.text
    ? { type: "text", text: b.text }
    : { type: b.media === "application/pdf" ? "document" : "image", data: b.b64, mime_type: b.media }));
  const resp = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      model,
      /* the Interactions API takes this as a plain string — the {parts:[...]}
         shape belongs to the older generateContent endpoint and is rejected */
      system_instruction: system,
      input,
      response_format: { type: "text", mime_type: "application/json", schema },
    }),
  });
  const j = await resp.json();
  if (!resp.ok) {
    const msg = (j.error && j.error.message) || "HTTP " + resp.status;
    throw new HttpsError(resp.status === 400 || resp.status === 403 ? "failed-precondition" : "internal",
      "Gemini: " + msg);
  }
  let txt = j.output_text || "";
  if (!txt && Array.isArray(j.steps)) {
    const last = j.steps[j.steps.length - 1] || {};
    (last.content || []).forEach((c) => { if (c && c.text) txt += c.text; });
  }
  try {
    return JSON.parse(txt);
  } catch (e) {
    console.error("Gemini reply unreadable", { model, head: String(txt).slice(0, 200) });
    throw new HttpsError("internal", "Gemini answered with something that was not the JSON asked for.");
  }
}

// OpenAI's Responses API. A PDF goes as input_file with a data: URL; an image
// as input_image the same way.
async function callOpenAI(key, model, system, blocks, schema) {
  const content = blocks.map((b) => {
    if (b.text) return { type: "input_text", text: b.text };
    if (b.media === "application/pdf") {
      return { type: "input_file", filename: b.name || "quote.pdf",
        file_data: "data:application/pdf;base64," + b.b64 };
    }
    return { type: "input_image", image_url: "data:" + b.media + ";base64," + b.b64 };
  });
  const resp = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key },
    body: JSON.stringify({
      model,
      instructions: system,
      input: [{ role: "user", content }],
      text: { format: { type: "json_schema", name: "quote_comparison", schema, strict: true } },
    }),
  });
  const j = await resp.json();
  if (!resp.ok) {
    const msg = (j.error && j.error.message) || "HTTP " + resp.status;
    throw new HttpsError(resp.status === 401 || resp.status === 400 ? "failed-precondition" : "internal",
      "OpenAI: " + msg);
  }
  let txt = j.output_text || "";
  if (!txt && Array.isArray(j.output)) {
    j.output.forEach((o) => (o.content || []).forEach((c) => {
      if (c && (c.type === "output_text" || c.text)) txt += c.text || "";
    }));
  }
  try {
    return JSON.parse(txt);
  } catch (e) {
    console.error("OpenAI reply unreadable", { model, stop: j.status, head: String(txt).slice(0, 200) });
    throw new HttpsError("internal", "GPT answered with something that was not the JSON asked for.");
  }
}

// The week in the board's words. The figures and the tables are assembled from
// the data before this is called — what is wanted here is the paragraph a
// director reads first, and it must not contain a number the data did not give.
const WEEKLY_SYSTEM =
  "You write the opening of a weekly report from a condominium property manager to her board of " +
  "directors. The board is elderly and reads this once, on a phone.\n" +
  "summary: 3 to 5 short sentences covering what was carried out, what is booked, anything decided or " +
  "waiting on the board, and any money committed. Name contractors and jobs plainly. Every figure must " +
  "come from the data given.\n" +
  "attention: one or two sentences naming only what the board must act on or know before the next " +
  "meeting. Empty if there is nothing.\n" +
  "closing: one sentence inviting questions, in the manager's voice.\n" +
  "quoteChanges: one sentence for each entry in quoteChanges, in the same order and the same number — " +
  "what the quote tracker recorded, said the way a director would say it rather than the way a database " +
  "records it. Use only the fields that entry carries.\n" +
  "WHO THE WORK WENT TO: an entry names a contractor ONLY in its own contractor field. If that field is " +
  "empty, no company may appear in that sentence — not from another entry, not from a quote received for " +
  "the same job, not from anywhere. A board approving a job is not the same as awarding it to the company " +
  "that quoted lowest, and the corporation may award it to someone else entirely. So 'status changed' to " +
  "approved with no contractor reads as: the board approved that job — and nothing about who will carry it " +
  "out or for how much. With a contractor named, it reads as awarded to that company at that amount.\n" +
  "A quote received is a price now in hand from the contractor named on that entry, and says nothing about " +
  "who will get the work. Do not merge two entries, do not add one that is not there, and do not invent a " +
  "meeting, a date, a reason, an amount or a person.\n" +
  "Say what a change means, not what fields moved: write \"The board approved the tank replacement at 560\", " +
  "never \"moved from quoted to approved\". The previous state is worth a mention only where it changes the " +
  "meaning, as when work already approved has now been awarded to a company.\n" +
  "DATES: write them as a person speaks them — 17 August, or 17 August 2027 when the year is not this one. " +
  "Never print a date in the 2026-08-17 form anywhere.\n" +
  "The same rule governs the summary: it may not say who a job went to unless the data says so, and it " +
  "may not attach a quoted price to an approval as though it were the awarded price.\n" +
  "MONEY: an amount is only money where the data already shows it with a $ sign. Every other number is " +
  "an address, a building, a unit, a floor or a count — 550 and 560 are the two buildings of this " +
  "corporation, 560-905 is a unit, 11 is a floor. Never put a $ in front of a number that did not " +
  "already carry one, and never turn a building or unit number into an amount.\n" +
  "Plain sentences, no markdown, no bullet points, no headings, no first-person plural, no hype. " +
  "Canadian dollars with $ and thousands separators.";
const WEEKLY_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" }, attention: { type: "string" }, closing: { type: "string" },
    quoteChanges: { type: "array", items: { type: "string" } },
  },
  required: ["summary", "attention", "closing", "quoteChanges"],
  additionalProperties: false,
};

// AI helper for the NNSCC 292 quote tracker. Modes:
//  {check:true}          → is a key saved?
//  {parse:true, text}    → read a pasted quote email into structured job/bid fields
//  {contract:true, ...}  → read a signed contract into register fields + a board summary
//  {memo:true, stats}    → draft a cover memo to the board
//  {stats}               → (default) report narrative: summary + spendNote + openNote
// The Anthropic key lives in Firestore (nnsccQuoteTrackerConfig/main), unreadable by clients.
// 1 GiB: a 20 MB contract is held as bytes, then as base64 text a third
// larger, then inside the request body, and an instance takes up to 80 calls at
// once (the 2nd-gen default). Measured, each 20 MB read in flight adds about
// 80 MB, so 512 MiB fitted three and not much more; 1 GiB fits several with
// room, and costs next to nothing at a handful of reads a day. 300 s: Sonnet
// reading a long scan can run past two minutes, and the browser now waits 310 s
// for it (docReadCall), not the SDK's default 70 s, which gave up on reads that
// would have finished.
exports.nnsccTrackerAi = onCall(
  { region: "us-central1", memory: "1GiB", timeoutSeconds: 300, maxInstances: 3 },
  async (request) => {
    const auth = request.auth;
    if (!auth || !auth.token || !auth.token.email || auth.token.email_verified !== true) {
      throw new HttpsError("unauthenticated", "Sign in with an authorized account.");
    }
    const email = auth.token.email.toLowerCase();

    const cfgSnap = await admin.firestore().doc("nnsccQuoteTrackerConfig/main").get();
    const cfg = cfgSnap.exists ? cfgSnap.data() : {};
    const editors = (cfg.editors || []).map((e) => String(e).toLowerCase());
    if (email !== OWNER && !editors.includes(email)) {
      throw new HttpsError("permission-denied", "This account is not the property manager.");
    }
    // Key-status probe: tells editors whether a key exists, never the key itself.
    if (request.data && request.data.check === true) {
      return { keySet: !!cfg.anthropicKey };
    }

    const key = cfg.anthropicKey;
    if (!key) throw new HttpsError("failed-precondition", "No Anthropic API key has been saved yet.");

    // ----- mode: quote intake (parse a pasted quote email into fields) -----
    if (request.data && request.data.parse === true) {
      const text = String(request.data.text || "").slice(0, 20000);
      if (!text.trim()) throw new HttpsError("invalid-argument", "No quote text provided.");
      /* the lines are asked for here too, so a pasted email pricing three
         things is not entered as one job at the price of all three */
      return await callClaude(key, QUOTE_EXTRACT_SYSTEM,
        "No job has been named: this quote is being read to create a new job.\n\n" +
        "Contractor quote text:\n\n" + text, QUOTE_SCHEMA, 6000, CONTRACT_MODEL);
    }

    // ----- mode: quote intake from an uploaded FILE (PDF read natively; .docx text-extracted) -----
    if (request.data && request.data.parseFile === true) {
      /* an attached quote is read where it is filed; a file chosen for a new
         job, not yet filed anywhere, still arrives as text */
      const b64 = request.data.path
        ? await storedDocB64(request.data.path, "quoteAttachments/")
        : String(request.data.fileB64 || "");
      if (!b64) throw new HttpsError("invalid-argument", "No file was provided.");
      const media = String(request.data.mediaType || "");
      /* which job this quote is being read for, and what else is open — the
         difference between a line that is this work and one that is not */
      const forJob = String(request.data.jobDesc || "").trim().slice(0, 300);
      const others = (Array.isArray(request.data.otherJobs) ? request.data.otherJobs : [])
        .map((t) => String(t || "").trim().slice(0, 120)).filter(Boolean).slice(0, 80);
      const ctx = forJob
        ? "It is being read for this job: " + forJob + "\n" +
          (others.length ? "Other jobs open in the same report:\n- " + others.join("\n- ") + "\n" : "")
        : "No job has been named: this quote is being read to create a new job.\n";
      if (media === "application/pdf") {
        // Claude reads the PDF directly — works for digital and scanned quotes.
        // The stronger model, because the price it picks goes in front of the
        // board and a wrong line is worth thousands.
        return await callClaude(key, QUOTE_EXTRACT_SYSTEM, [
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } },
          { type: "text", text: "The attached PDF is a contractor's quote to a condominium property manager. " +
            ctx + "Extract the fields from it." },
        ], QUOTE_SCHEMA, 6000, CONTRACT_MODEL).catch((e) => { throw docRefusal(e); });
      }
      if (media === "docx") {
        let text = "";
        try {
          const mammoth = require("mammoth");
          const out = await mammoth.extractRawText({ buffer: Buffer.from(b64, "base64") });
          text = String((out && out.value) || "").slice(0, 20000);
        } catch (e) {
          throw new HttpsError("invalid-argument", "Could not read that Word document — try saving it as a PDF.");
        }
        if (!text.trim()) {
          throw new HttpsError("invalid-argument", "That document looks empty or image-only — save it as a PDF so Claude can read it.");
        }
        return await callClaude(key, QUOTE_EXTRACT_SYSTEM, ctx + "\nContractor quote text:\n\n" + text,
          QUOTE_SCHEMA, 6000, CONTRACT_MODEL);
      }
      throw new HttpsError("invalid-argument", "Unsupported file — upload a PDF or a Word .docx file.");
    }

    // ----- mode: the week's report to the board -----
    if (request.data && request.data.weekly === true) {
      const facts = request.data.facts;
      if (!facts || JSON.stringify(facts).length > 200000) {
        throw new HttpsError("invalid-argument", "Bad weekly payload.");
      }
      return await callClaude(key, WEEKLY_SYSTEM,
        "The corporation is " + String(request.data.buildings || "one building") + ". " +
        "The period is " + String(request.data.from || "") + " to " + String(request.data.to || "") +
        ".\n\nEverything known about it:\n" + JSON.stringify(facts) +
        "\n\nWrite the summary, the attention line, the closing, and a sentence for each change.",
        /* room for a sentence per change as well as the prose. The model's own
           reasoning is spent out of this same allowance — a quiet week already
           uses two thirds of 2500, and a truncated reply is not JSON at all. */
        WEEKLY_SCHEMA, 6000, CONTRACT_MODEL);
    }

    // ----- mode: tidy a dictated note into a record -----
    if (request.data && request.data.tidy === true) {
      const text = String(request.data.text || "").slice(0, 6000);
      if (!text.trim()) throw new HttpsError("invalid-argument", "Nothing to tidy.");
      const out = await callClaude(key, TIDY_SYSTEM, "Dictated:\n\n" + text, TIDY_SCHEMA, 900);
      return { text: out.text };
    }

    // ----- mode: file one spoken line of the day -----
    if (request.data && request.data.journal === true) {
      const text = String(request.data.text || "").slice(0, 4000);
      if (!text.trim()) throw new HttpsError("invalid-argument", "Nothing to file.");
      const today = /^\d{4}-\d{2}-\d{2}$/.test(String(request.data.today || ""))
        ? request.data.today : new Date().toISOString().slice(0, 10);
      return await callClaude(key, JOURNAL_SYSTEM,
        "Today is " + today + ". The property manager said:\n\n" + text, JOURNAL_SCHEMA, 400);
    }

    // ----- mode: read a contractor's schedule of visits -----
    if (request.data && request.data.schedule === true) {
      /* filed by the browser just long enough to be read (it removes it after) */
      const b64 = request.data.path
        ? await storedDocB64(request.data.path, "contractFiles/schedules/")
        : String(request.data.fileB64 || "");
      const media = String(request.data.mediaType || "");
      const ask = "Read every visit this schedule names, for the property manager's calendar. " +
        "Today is " + new Date().toISOString().slice(0, 10) + ".";
      if (b64 && media === "application/pdf") {
        return await callClaude(key, SCHEDULE_SYSTEM, [
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } },
          { type: "text", text: ask },
        ], SCHEDULE_SCHEMA, 2500, CONTRACT_MODEL).catch((e) => { throw docRefusal(e); });
      }
      if (b64 && media === "docx") {
        let text = "";
        try {
          const mammoth = require("mammoth");
          const out = await mammoth.extractRawText({ buffer: Buffer.from(b64, "base64") });
          text = String((out && out.value) || "").slice(0, 60000);
        } catch (e) {
          throw new HttpsError("invalid-argument", "Could not read that Word document — try saving it as a PDF.");
        }
        if (!text.trim()) throw new HttpsError("invalid-argument", "That document looks empty or image-only — save it as a PDF.");
        return await callClaude(key, SCHEDULE_SYSTEM, ask + "\n\nSchedule:\n\n" + text,
          SCHEDULE_SCHEMA, 2500, CONTRACT_MODEL);
      }
      const pasted = String(request.data.text || "").slice(0, 30000);
      if (!pasted.trim()) throw new HttpsError("invalid-argument", "Upload a PDF or paste the schedule.");
      return await callClaude(key, SCHEDULE_SYSTEM, ask + "\n\nSchedule:\n\n" + pasted,
        SCHEDULE_SCHEMA, 2500, CONTRACT_MODEL);
    }

    // ----- mode: read a signed contract (PDF or .docx) for the register -----
    if (request.data && request.data.contract === true) {
      const b64 = request.data.path
        ? await storedDocB64(request.data.path, "contractFiles/")
        : String(request.data.fileB64 || "");
      if (!b64) throw new HttpsError("invalid-argument", "No document was provided.");
      const media = String(request.data.mediaType || "");
      const ask = "The attached document is a signed service agreement between a contractor and a " +
        "condominium corporation. Read it for the register and write the board's summary.";
      if (media === "application/pdf") {
        // Room for the model to think as well as answer: a long scanned
        // agreement takes more deliberation than a two-page quote, and 1500
        // tokens left a long one to come back cut off and unreadable.
        return await callClaude(key, CONTRACT_SYSTEM, [
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } },
          { type: "text", text: ask },
        ], CONTRACT_SCHEMA, 6000, CONTRACT_MODEL).catch((e) => { throw docRefusal(e); });
      }
      if (media === "docx") {
        let text = "";
        try {
          const mammoth = require("mammoth");
          const out = await mammoth.extractRawText({ buffer: Buffer.from(b64, "base64") });
          text = String((out && out.value) || "").slice(0, 60000);
        } catch (e) {
          throw new HttpsError("invalid-argument", "Could not read that Word document — try saving it as a PDF.");
        }
        if (!text.trim()) {
          throw new HttpsError("invalid-argument", "That document looks empty or image-only — save it as a PDF so Claude can read it.");
        }
        return await callClaude(key, CONTRACT_SYSTEM, ask + "\n\nAgreement text:\n\n" + text,
          CONTRACT_SCHEMA, 6000, CONTRACT_MODEL);
      }
      throw new HttpsError("invalid-argument", "Unsupported file — a contract must be a PDF or a Word .docx file.");
    }

    // ----- mode: read a filed meeting for the decisions it records -----
    // The pages arrive as text the browser already pulled out of the PDF with
    // pdf.js — the very text layer the highlighter searches. Sending that
    // rather than the PDF means the model is quoting from the same copy the
    // highlight is found in, so a quote that comes back either matches or is
    // discarded before anyone sees it.
    // ----- mode: write up an assembled agenda -----
    if (request.data && request.data.agenda === true) {
      const items = Array.isArray(request.data.items) ? request.data.items : [];
      if (!items.length) throw new HttpsError("invalid-argument", "There is nothing on the agenda to write up.");
      if (items.length > 60) throw new HttpsError("invalid-argument", "That is more items than one agenda holds.");
      // Deliberately narrow: an id, what kind of item it is, the manager's own
      // words for it, and circumstances already reduced to phrases with no
      // numbers in them. No amounts. No contractor names. No counts.
      const safe = items.map((it) => ({
        id: String((it && it.id) || "").slice(0, 60),
        section: String((it && it.section) || "").slice(0, 40),
        description: String((it && it.description) || "").slice(0, 300),
        priority: (it && it.priority) === true,
        circumstances: (Array.isArray(it && it.circumstances) ? it.circumstances : [])
          .map((c) => String(c).replace(/[0-9$]/g, "").slice(0, 120)).filter(Boolean).slice(0, 6),
      })).filter((it) => it.id);
      if (!safe.length) throw new HttpsError("invalid-argument", "No usable items were sent.");
      const meeting = String(request.data.meetingKind || "meeting of the board of directors").slice(0, 80);
      // The agenda is written up a batch at a time, so no single reply can run
      // past its own ceiling however long the month has been. Only the first
      // batch is asked for the chair's note, and it is given a description of
      // the whole meeting to write it from rather than the dozen items it can
      // see — a note about the first twelve items is not a note about the
      // meeting.
      const wantNote = request.data.wantNote === true;
      const overview = String(request.data.overview || "").slice(0, 600);
      return await callClaude(key, AGENDA_SYSTEM,
        "This is the agenda for a " + meeting + ".\n\n" +
        (wantNote
          ? "The meeting as a whole: " + (overview || "as set out below") +
            "\n\nWrite the chair's note for that whole meeting, and write up each item below.\n\n"
          : "Write up each item below. Return an empty string for `note` — it has already been written.\n\n") +
        JSON.stringify(safe, null, 1).slice(0, 60000),
        AGENDA_SCHEMA, 8000, CONTRACT_MODEL);
    }

    if (request.data && request.data.minutes === true) {
      const pages = Array.isArray(request.data.pages) ? request.data.pages : [];
      if (!pages.length) throw new HttpsError("invalid-argument", "No pages were provided.");
      let body = "", used = 0;
      for (const pg of pages) {
        const t = String((pg && pg.text) || "").trim();
        if (!t) continue;
        const chunk = "\n\n===== PAGE " + (Number(pg.n) || used + 1) + " =====\n" + t;
        if (body.length + chunk.length > 140000) break;
        body += chunk; used++;
      }
      if (!body.trim()) {
        throw new HttpsError("invalid-argument",
          "There is no readable text in that PDF — it is a scan of a printed page. " +
          "Highlighting cannot work on a scan either, so file a copy saved from Word.");
      }
      const jobs = (Array.isArray(request.data.jobs) ? request.data.jobs : []).slice(0, 200);
      const jobList = jobs.length
        ? jobs.map((j) => "  " + String(j.id || "") + " | job " + String(j.no || "") + " | " +
            String(j.desc || "(untitled)") + " | now: " + String(j.status || "") +
            (j.who ? " | quoted by " + String(j.who) : "") +
            (j.amount ? " | " + String(j.amount) : "")).join("\n")
        : "  (no jobs are open)";
      return await callClaude(key, MINUTES_SYSTEM,
        "The meeting is " + String(request.data.label || "a board meeting") + ".\n\n" +
        "The jobs currently tracked, as `id | job no | description | status`:\n" + jobList +
        "\n\nThe minutes, page by page:" + body +
        "\n\nList the decisions this meeting recorded about work on the building. " +
        "Copy each passage word for word from the text above.",
        MINUTES_SCHEMA, 12000, CONTRACT_MODEL);
    }

    // ----- mode: compare the quotes on one job (what each price actually buys) -----
    if (request.data && request.data.compare === true) {
      const eng = ENGINES[String(request.data.engine || "claude")] || ENGINES.claude;
      const engKey = cfg[eng.keyField];
      if (!engKey) {
        throw new HttpsError("failed-precondition",
          "No API key has been saved for " + eng.label + " — the owner saves it on the Settings page, under “Keys and sending address”.");
      }
      const engModel = String(request.data.model || "").trim() || eng.model;
      const job = request.data.job || {};
      const allBids = Array.isArray(job.bids) ? job.bids : [];
      // each option of a quotation is a row of its own now, so three contractors
      // with three options each is nine: the old cap of eight left the last row
      // unread while the page showed the comparison as complete
      if (allBids.filter((b) => b && b.total != null).length > 16) {
        throw new HttpsError("invalid-argument",
          "This job has more than 16 priced quotes — too many to compare in one reading. Remove the ones no longer in play and try again.");
      }
      const bids = allBids.slice(0, 40);
      const priced = bids.filter((b) => b && b.total != null);
      if (priced.length < 2) {
        throw new HttpsError("invalid-argument", "Two priced quotes are needed before there is anything to compare.");
      }
      const lines = ["Job: " + String(job.desc || "").slice(0, 400),
        "", "The quotes received (every amount includes 13% HST):"];
      bids.forEach((b) => {
        if (b.total == null) return;
        lines.push("");
        lines.push("Quote " + b.i + " — " + (String(b.contractor || "").trim() || "unnamed contractor"));
        lines.push("  price: $" + Number(b.total).toFixed(2));
        if (b.qno) lines.push("  quote number: " + String(b.qno).slice(0, 60));
        if (b.date) lines.push("  quoted: " + String(b.date).slice(0, 20));
        if (b.part) lines.push("  this price is: " + String(b.part).slice(0, 240));
        /* it may be hers or it may be what the uploaded quotation said — either
           way it is one line on a row, and the document itself is attached */
        lines.push("  scope note on the row: " +
          (String(b.scope || "").trim().slice(0, 1200) || "(nothing typed)"));
      });
      const blocks = [{ text: lines.join("\n") }];

      // The quote documents themselves — the scope note is the manager's
      // shorthand, the attachment is what the contractor actually wrote.
      let budget = 14 * 1024 * 1024, taken = 0;
      // Two options from one quotation are two rows holding the same file:
      // it is sent once, and the second row is told where it already went.
      const sentAs = new Map();
      for (const b of bids) {
        if (b.total == null) continue;
        const files = Array.isArray(b.files) ? b.files.slice(0, 2) : [];
        for (const f of files) {
          if (!f || !f.path) continue;
          const path = String(f.path);
          if (!path.startsWith("quoteAttachments/")) continue;   // only ever a quote attachment
          // said before the cap: it costs nothing, and a row past the sixth
          // file still needs telling that its document is already here
          if (sentAs.has(path)) {
            blocks.push({ text: "Quote " + b.i + "'s document is the one already attached to quote " +
              sentAs.get(path) + " (" + String(f.name || "") + ")." });
            continue;
          }
          if (taken >= 6) continue;
          const name = String(f.name || "");
          const ext = name.toLowerCase().split(".").pop();
          const media = ext === "pdf" ? "application/pdf"
            : ext === "png" ? "image/png"
            : (ext === "jpg" || ext === "jpeg") ? "image/jpeg"
            : ext === "webp" ? "image/webp" : "";
          if (!media) continue;                                   // .docx/.heic and the rest: scope note only
          let buf;
          try {
            [buf] = await admin.storage().bucket(CONTRACT_BUCKET).file(path).download();
          } catch (e) { continue; }                               // a missing file is not a failed comparison
          if (buf.length > 6 * 1024 * 1024 || buf.length > budget) continue;
          budget -= buf.length; taken++;
          sentAs.set(path, b.i);
          blocks.push({ text: "Attached to quote " + b.i + " (" +
            (String(b.contractor || "").trim() || "unnamed contractor") + "): " + name });
          blocks.push({ media: media, b64: buf.toString("base64"), name: name });
        }
      }
      blocks.push({ text: "Compare these quotes now. Report only what they say." });

      let out;
      if (eng === ENGINES.gemini) {
        out = await callGemini(engKey, engModel, COMPARE_SYSTEM, blocks, COMPARE_SCHEMA);
      } else if (eng === ENGINES.openai) {
        out = await callOpenAI(engKey, engModel, COMPARE_SYSTEM, blocks, COMPARE_SCHEMA);
      } else {
        /* Anthropic wants its own block shapes */
        const content = blocks.map((b) => (b.text
          ? { type: "text", text: b.text }
          : { type: b.media === "application/pdf" ? "document" : "image",
              source: { type: "base64", media_type: b.media, data: b.b64 } }));
        out = await callClaude(engKey, COMPARE_SYSTEM, content, COMPARE_SCHEMA,
          12000, engModel, "medium");
      }
      return { ok: true, read: taken, engine: eng.label, model: engModel, compare: out };
    }

    // ----- shared stats validation for memo + narrative -----
    const stats = request.data && request.data.stats;
    if (!stats || JSON.stringify(stats).length > 200000) {
      throw new HttpsError("invalid-argument", "Bad stats payload.");
    }

    // ----- mode: board memo (cover note for the board package) -----
    if (request.data && request.data.memo === true) {
      const out = await callClaude(key,
        "You draft a short cover memo from a condominium superintendent/property manager to the Board of Directors, " +
        "accompanying a contractor-quote report. Professional, plain, warm-neutral tone. " +
        "Structure: subject line, one-paragraph overview with the key totals, a short bulleted list of items " +
        "needing a board decision, and a closing line inviting questions. Canadian dollars with $ and thousands " +
        "separators. Every figure must come from the data. 150-250 words. Plain text only (no markdown).",
        "Report data (all amounts include 13% HST):\n" + JSON.stringify(stats) +
        "\n\nDraft the memo now.",
        {
          type: "object",
          properties: { memo: { type: "string" } },
          required: ["memo"],
          additionalProperties: false,
        }, 900);
      return { memo: out.memo };
    }

    // ----- default mode: report narrative -----
    const out = await callClaude(key,
      "You write concise, professional narrative text for a condominium board of directors' " +
      "contractor-quote report. Plain, factual, board-appropriate tone; no hype, no first person. " +
      "Canadian dollars with $ and thousands separators. Refer to notable jobs by name. " +
      "All figures you cite must come from the data provided.",
      "Data for the report (all amounts include 13% HST):\n" + JSON.stringify(stats) +
      "\n\nWrite three pieces of text:\n" +
      "- summary: an executive summary paragraph (3–5 sentences) covering total committed spend, " +
      "the high-priority slate, savings achieved through competitive bidding, and outstanding bids.\n" +
      "- spendNote: 1–2 sentences interpreting the spend-by-contractor breakdown (concentration, largest programs).\n" +
      "- openNote: 1–2 sentences framing what needs the board's attention.",
      {
        type: "object",
        properties: {
          summary: { type: "string" },
          spendNote: { type: "string" },
          openNote: { type: "string" },
        },
        required: ["summary", "spendNote", "openNote"],
        additionalProperties: false,
      }, 1200);
    return { summary: out.summary, spendNote: out.spendNote, openNote: out.openNote };
  }
);

// ---- RFC 3161 trusted timestamping ----------------------------------------
// When a board vote closes, we bind the resolution fingerprint (SHA-256 of the
// resolution text) to a neutral, independently verifiable UTC time by asking a
// public Time-Stamping Authority to sign it. This runs server-side because TSAs
// don't send CORS headers, so a browser can't call them directly.
const crypto = require("crypto");
const TSA_URL = "https://freetsa.org/tsr";

// Minimal DER (ASN.1) helpers — enough to build a TimeStampReq and read a reply.
function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const b = [];
  while (n > 0) { b.unshift(n & 0xff); n = Math.floor(n / 256); }
  return Buffer.from([0x80 | b.length, ...b]);
}
function tlv(tag, body) {
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}
function readTLV(buf, off) {
  let len = buf[off + 1], hdr = 2;
  if (len & 0x80) {
    const n = len & 0x7f; len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[off + 2 + i];
    hdr = 2 + n;
  }
  return { tag: buf[off], hdr, len, start: off + hdr, end: off + hdr + len };
}
// TimeStampReq over a SHA-256 hash: version, messageImprint(sha256, hash), nonce, certReq=TRUE.
function buildTimeStampReq(hashHex) {
  const sha256Oid = Buffer.from([0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01]);
  const nullParam = Buffer.from([0x05, 0x00]);
  const version = tlv(0x02, Buffer.from([0x01]));
  const algId = tlv(0x30, Buffer.concat([sha256Oid, nullParam]));
  const digest = tlv(0x04, Buffer.from(hashHex, "hex"));
  const messageImprint = tlv(0x30, Buffer.concat([algId, digest]));
  let nonce = crypto.randomBytes(8);
  if (nonce[0] & 0x80) nonce = Buffer.concat([Buffer.from([0x00]), nonce]); // keep INTEGER positive
  const nonceTlv = tlv(0x02, nonce);
  const certReq = tlv(0x01, Buffer.from([0xff])); // embed the TSA cert in the token
  return tlv(0x30, Buffer.concat([version, messageImprint, nonceTlv, certReq]));
}
// Extract genTime (GeneralizedTime) from the TSTInfo inside a timestamp token.
function tokenGenTime(token) {
  const oid = Buffer.from([0x06, 0x0B, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x09, 0x10, 0x01, 0x04]); // id-ct-TSTInfo
  let i = token.indexOf(oid);
  if (i < 0) return null;
  let t = readTLV(token, i + oid.length);
  if (t.tag === 0xA0) t = readTLV(token, t.start); // [0] eContent
  if (t.tag === 0x04) t = readTLV(token, t.start); // OCTET STRING -> TSTInfo
  if (t.tag !== 0x30) return null;                 // TSTInfo SEQUENCE
  let p = t.start;
  while (p < t.end) {
    const c = readTLV(token, p);
    if (c.tag === 0x18) { // GeneralizedTime, e.g. 20260722153000Z
      const g = token.slice(c.start, c.end).toString("ascii");
      const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(g);
      return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : g;
    }
    p = c.end;
  }
  return null;
}

// Trusted-timestamp a resolution hash. Editor-only. Returns { ok, tsa, genTime, token }.
exports.nnsccStamp = onCall(
  { region: "us-central1", memory: "256MiB", timeoutSeconds: 30, maxInstances: 3 },
  async (request) => {
    const auth = request.auth;
    if (!auth || !auth.token || !auth.token.email || auth.token.email_verified !== true) {
      throw new HttpsError("unauthenticated", "Sign in with an authorized account.");
    }
    const email = auth.token.email.toLowerCase();
    const cfgSnap = await admin.firestore().doc("nnsccQuoteTrackerConfig/main").get();
    const editors = ((cfgSnap.exists ? cfgSnap.data().editors : []) || []).map((e) => String(e).toLowerCase());
    if (email !== OWNER && !editors.includes(email)) {
      throw new HttpsError("permission-denied", "Only the property manager can timestamp a resolution.");
    }
    const hash = String((request.data && request.data.hash) || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      throw new HttpsError("invalid-argument", "Expected a 64-character SHA-256 hex hash.");
    }
    let resp;
    try {
      resp = await fetch(TSA_URL, {
        method: "POST",
        headers: { "content-type": "application/timestamp-query" },
        body: buildTimeStampReq(hash),
      });
    } catch (e) {
      throw new HttpsError("unavailable", "Could not reach the time-stamping authority.");
    }
    if (!resp.ok) throw new HttpsError("unavailable", "Time-stamping authority returned HTTP " + resp.status + ".");
    const der = Buffer.from(await resp.arrayBuffer());
    // TimeStampResp ::= SEQUENCE { status PKIStatusInfo, timeStampToken ContentInfo OPTIONAL }
    const outer = readTLV(der, 0);
    const statusInfo = readTLV(der, outer.start);     // PKIStatusInfo SEQUENCE
    const statusInt = readTLV(der, statusInfo.start); // PKIStatus INTEGER (0 granted, 1 grantedWithMods)
    const status = der[statusInt.start];
    if (status !== 0 && status !== 1) {
      throw new HttpsError("internal", "Time-stamp request was not granted (status " + status + ").");
    }
    if (statusInfo.end >= outer.end) {
      throw new HttpsError("internal", "Authority returned no timestamp token.");
    }
    const tokenTlv = readTLV(der, statusInfo.end);    // the timeStampToken (ContentInfo)
    const tokenBuf = der.slice(statusInfo.end, tokenTlv.end);
    return {
      ok: true,
      tsa: "freetsa.org",
      genTime: tokenGenTime(tokenBuf) || null,
      token: tokenBuf.toString("base64"),
    };
  }
);

// ---- Shared-passcode view gate ---------------------------------------------
// Lets an unauthenticated viewer read the current report only after entering a
// shared passcode. The passcode is stored as a salted scrypt hash (never in
// plaintext, never client-readable — the config doc is `allow read: if false`)
// and verified server-side, with throttling to blunt brute-force attempts.
// One grant for the HVAC archive: good for two minutes, good once. The archive
// records the nonce it has spent and refuses a replay, so a link that is
// forwarded is dead on arrival rather than an open door.
function hvacMintGrant(secret) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { v: 1, iat: now, exp: now + 120, aud: "mcm.web.app",
                    nonce: crypto.randomBytes(16).toString("hex") };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  // ASCII over the transmitted string, and the secret as its own characters
  const sig = crypto.createHmac("sha256", secret).update(body, "ascii").digest("base64url");
  return body + "." + sig;
}
const GATE_REPORT = { live: "nnsccQuoteTracker/main", beta: "nnsccQuoteTrackerBeta/main" };
// The contract register travels with the report: a board member reading with the
// passcode sees the agreements alongside the quotes, the same as every other
// card. The signed PDFs stay behind the same passcode — they are handed out by
// this function (below), never by a public link.
const GATE_CONTRACTS = { live: "nnsccQuoteTracker/contracts", beta: "nnsccQuoteTrackerBeta/contracts" };
const CONTRACT_BUCKET = (process.env.GCLOUD_PROJECT || "") + ".firebasestorage.app";
function gateFields(beta) {
  return beta
    ? { hash: "viewHashBeta", salt: "viewSaltBeta", fails: "viewFailsBeta", until: "viewLockBeta" }
    : { hash: "viewHash", salt: "viewSalt", fails: "viewFails", until: "viewLock" };
}
// A second, independent passcode for the same report. The building's own
// passcode is set by its property manager; this one is set across every
// building so a manager or director can open any report with one phrase.
// Stored the same way — salted scrypt hash, never plaintext, never readable
// by a client — and it shares the primary's rate limiter.
function masterFields(beta) {
  return beta
    ? { hash: "masterHashBeta", salt: "masterSaltBeta" }
    : { hash: "masterHash", salt: "masterSalt" };
}
function scryptHex(passcode, saltHex) {
  return crypto.scryptSync(String(passcode), Buffer.from(saltHex, "hex"), 32).toString("hex");
}

// Check a passcode against this building's own and the all-buildings one, with
// one rate limiter behind both. Returns the config on success; throws otherwise.
async function gateVerify(cfgRef, beta, pass) {
  const f = gateFields(beta), mv = masterFields(beta);
  // The limiter used to read the count, check, then write: sixty guesses sent
  // at the same moment all read the same count, all were checked, and the lock
  // never came down.
  const matches = (c, hash, salt) => c[hash] && c[salt] && pass.length > 0 &&
    crypto.timingSafeEqual(Buffer.from(scryptHex(pass, c[salt]), "hex"), Buffer.from(c[hash], "hex"));
  // Checked INSIDE the transaction, so the count and the answer cannot be
  // pulled apart: a wrong guess is counted before anything else can read the
  // count, and a right passcode is never counted at all (a reader opening five
  // documents at once is five right answers, not five attempts).
  const out = await cfgRef.firestore.runTransaction(async (tx) => {
    const snap = await tx.get(cfgRef);
    const c = snap.exists ? snap.data() : {};
    if (!c[f.hash] && !c[mv.hash]) return { err: ["failed-precondition", "Viewing isn’t protected yet — ask the manager to set a passcode."] };
    const now = Date.now();
    if ((c[f.until] || 0) > now) return { err: ["resource-exhausted", "Too many attempts — try again in a minute."] };
    if (matches(c, f.hash, f.salt) || matches(c, mv.hash, mv.salt)) {
      if (c[f.fails] || c[f.until]) tx.set(cfgRef, { [f.fails]: 0, [f.until]: 0 }, { merge: true });
      return { cfg: c };
    }
    const fails = (c[f.fails] || 0) + 1;
    const upd = { [f.fails]: fails };
    if (fails >= 5) { upd[f.until] = now + 60 * 1000; upd[f.fails] = 0; }   // 5 wrong tries → 60s lock
    tx.set(cfgRef, upd, { merge: true });
    return { err: ["permission-denied", "That passcode isn’t right."] };
  });
  if (out.err) throw new HttpsError(out.err[0], out.err[1]);
  return out.cfg;
}

exports.nnsccGate = onCall(
  { region: "us-central1", memory: "512MiB", timeoutSeconds: 60, maxInstances: 5 },
  async (request) => {
    const db = admin.firestore();
    const cfgRef = db.doc("nnsccQuoteTrackerConfig/main");
    const data = request.data || {};
    const beta = data.beta === true;
    const f = gateFields(beta);

    // ----- editor-only: check status, set, or clear the passcode -----
    if (data.set === true || data.check === true) {
      const auth = request.auth;
      if (!auth || !auth.token || auth.token.email_verified !== true || !auth.token.email) {
        throw new HttpsError("unauthenticated", "Sign in as the property manager.");
      }
      const email = auth.token.email.toLowerCase();
      const cfgSnap = await cfgRef.get();
      const cfg = cfgSnap.exists ? cfgSnap.data() : {};
      const editors = (cfg.editors || []).map((e) => String(e).toLowerCase());
      if (email !== OWNER && !editors.includes(email)) {
        throw new HttpsError("permission-denied", "Only the property manager can set the view passcode.");
      }
      const m = masterFields(beta);
      /* the manager should not have to guess whether the archive's credentials
         are stored; nothing is returned but whether each exists */
      if (data.check === true) return { set: !!cfg[f.hash], master: !!cfg[m.hash],
        hvac: !!cfg.hvacEmbedCode, hvacSigning: !!cfg.hvacSignSecret };
      // {master:true} sets the all-buildings passcode instead of this one's
      const t = data.master === true ? m : f;
      const pass = String(data.passcode || "");
      if (!pass.length) { // clear that passcode
        await cfgRef.set({ [t.hash]: admin.firestore.FieldValue.delete(),
          [t.salt]: admin.firestore.FieldValue.delete() }, { merge: true });
        return { set: false };
      }
      if (pass.length < 6) throw new HttpsError("invalid-argument", "Use at least 6 characters — a short phrase is best.");
      const salt = crypto.randomBytes(16).toString("hex");
      await cfgRef.set({ [t.salt]: salt, [t.hash]: scryptHex(pass, salt), [f.fails]: 0, [f.until]: 0 }, { merge: true });
      return { set: true };
    }

    // ----- public: verify passcode and return the report data -----
    if (data.view === true) {
      await gateVerify(cfgRef, beta, String(data.passcode || ""));
      const [rep, con] = await Promise.all([
        db.doc(beta ? GATE_REPORT.beta : GATE_REPORT.live).get(),
        db.doc(beta ? GATE_CONTRACTS.beta : GATE_CONTRACTS.live).get(),
      ]);
      const d = rep.exists ? rep.data() : {};
      const cl = con.exists && Array.isArray(con.data().list) ? con.data().list : [];
      // The HVAC archive's own embed code, handed over with the report because
      // the caller has just proved the same right to read it. It never sits in
      // the tracker's JavaScript: a reader who cannot answer this gate cannot
      // get it, and it is not the code the board types at that site directly.
      // Only what the page shows a reader: the day windows for its own list of
      // dates. Not who the alert emails go to, and not the archive's permanent
      // embed code — the page opens the archive with a two-minute grant
      // (hvacGrant below), so nothing durable needs to leave here.
      const al = (con.exists && con.data().alerts) || {};
      return {
        ok: true,
        report: { jobs: d.jobs || [], meta: d.meta || null, ai: d.ai || null, reportName: d.reportName || null },
        contracts: cl,
        alertSettings: { contractDays: al.contractDays || null, insuranceDays: al.insuranceDays || null,
                         quoteDays: al.quoteDays || null },
      };
    }

    // ----- a signed grant for the HVAC archive -----
    // Preferred over handing out the static embed code: a grant is dead in two
    // minutes and cannot be spent twice, so nothing durable is ever in
    // circulation. Their spec, exactly: the signature covers the base64url
    // payload STRING as transmitted, not the raw JSON, so the two projects
    // cannot fall out over key order or whitespace; and the secret is signed as
    // its own characters, not hex-decoded.
    if (data.hvacGrant === true) {
      const cfgG = (await cfgRef.get()).data() || {};
      const secret = String(cfgG.hvacSignSecret || "");
      if (!secret) throw new HttpsError("failed-precondition", "No signing secret has been saved.");
      // the same right to read the report, proved either way
      if (request.auth && request.auth.token && request.auth.token.email_verified === true &&
          request.auth.token.email) {
        const emG = request.auth.token.email.toLowerCase();
        const edG = (cfgG.editors || []).map((e) => String(e).toLowerCase());
        let okG = emG === OWNER || edG.includes(emG);
        if (!okG) {
          const bdG = await db.doc(beta ? "nnsccQuoteTrackerBeta/board" : "nnsccQuoteTracker/board").get();
          const mem = (bdG.exists && bdG.data().members) || [];
          okG = mem.map((m) => String(m).toLowerCase()).includes(emG);
        }
        if (!okG) throw new HttpsError("permission-denied", "This account cannot read the service records.");
      } else {
        await gateVerify(cfgRef, beta, String(data.passcode || ""));
      }
      return { grant: hvacMintGrant(secret) };
    }

    // ----- signed in: the same code, for a reader who never met the gate -----
    // Editors and board members read the report straight out of Firestore and
    // so never call `view`. They still need the archive's code, and it still
    // must not be in the bundle, so it is asked for here and the caller's right
    // to it is checked against the same two lists the rules use.
    if (data.hvacCode === true) {
      const auth = request.auth;
      if (!auth || !auth.token || auth.token.email_verified !== true || !auth.token.email) {
        throw new HttpsError("unauthenticated", "Sign in to open the service records.");
      }
      const email = auth.token.email.toLowerCase();
      const cfgSnap2 = await cfgRef.get();
      const cfg2 = cfgSnap2.exists ? cfgSnap2.data() : {};
      const eds = (cfg2.editors || []).map((e) => String(e).toLowerCase());
      let allowed = email === OWNER || eds.includes(email);
      if (!allowed) {
        const bd = await db.doc(beta ? "nnsccQuoteTrackerBeta/board" : "nnsccQuoteTracker/board").get();
        const members = (bd.exists && bd.data().members) || [];
        allowed = members.map((m) => String(m).toLowerCase()).includes(email);
      }
      if (!allowed) throw new HttpsError("permission-denied", "This account cannot read the service records.");
      return { code: String(cfg2.hvacEmbedCode || "") };
    }

    // ----- editor: store the archive's embed code -----
    // Pasted in the app rather than typed into the Firestore console, for the
    // same reason the API keys are: the console can read a value back and put
    // it on a screen, and this one is meant to be write-only from here on.
    if (data.setHvac === true) {
      const auth3 = request.auth;
      if (!auth3 || !auth3.token || auth3.token.email_verified !== true || !auth3.token.email) {
        throw new HttpsError("unauthenticated", "Sign in as the property manager.");
      }
      const em3 = auth3.token.email.toLowerCase();
      const c3 = (await cfgRef.get()).data() || {};
      const ed3 = (c3.editors || []).map((e) => String(e).toLowerCase());
      if (em3 !== OWNER && !ed3.includes(em3)) {
        throw new HttpsError("permission-denied", "Only the property manager can set this.");
      }
      const patch = {};
      if (typeof data.code === "string") patch.hvacEmbedCode = String(data.code);
      if (typeof data.secret === "string") patch.hvacSignSecret = String(data.secret);
      if (!Object.keys(patch).length) throw new HttpsError("invalid-argument", "Nothing to save.");
      await cfgRef.set(patch, { merge: true });
      const after = (await cfgRef.get()).data() || {};
      return { set: !!after.hvacEmbedCode, signing: !!after.hvacSignSecret };
    }

    // ----- public: hand over one signed contract, passcode first -----
    // The file is fetched here with the project's own credentials and sent on,
    // so nothing in Storage is ever public and no shareable link exists. Only a
    // path the register itself lists can be asked for, which stops the passcode
    // from being used to walk the bucket.
    if (data.doc === true) {
      const path = String(data.path || "");
      if (!path) throw new HttpsError("invalid-argument", "No document was named.");
      await gateVerify(cfgRef, beta, String(data.passcode || ""));
      const con = await db.doc(beta ? GATE_CONTRACTS.beta : GATE_CONTRACTS.live).get();
      const list = con.exists && Array.isArray(con.data().list) ? con.data().list : [];
      let named = null;
      list.forEach((c) => (c.files || []).forEach((fl) => { if (fl && fl.path === path) named = fl; }));
      if (!named) throw new HttpsError("not-found", "That document is not on any contract in the register.");
      let buf;
      try {
        [buf] = await admin.storage().bucket(CONTRACT_BUCKET).file(path).download();
      } catch (e) {
        throw new HttpsError("not-found", "That document is no longer in the file store.");
      }
      // the register takes documents up to 20 MB, so a board member who came in
      // with the passcode can open any of them (it was 9 MB: a 12 MB scan
      // attached and read, and then could not be opened by the board)
      if (buf.length > 20 * 1024 * 1024) {
        throw new HttpsError("failed-precondition", "That document is too large to open this way — sign in to read it.");
      }
      return { ok: true, name: named.name || "contract.pdf", b64: buf.toString("base64") };
    }

    throw new HttpsError("invalid-argument", "Unknown request.");
  }
);

// ---------------------------------------------------------------------------
// Arrears letters — render to PDF (nnscc-arrears at nnscc292.web.app)
//
// The browser can print a letter but cannot hand the resulting PDF back to the
// page, and a PDF is exactly what has to be attached to an email. So the same
// letter HTML the app prints is rendered here by headless Chrome. Rendering the
// identical markup, with preferCSSPageSize so the page's own @page rule governs,
// is what keeps the emailed PDF byte-identical to the printed one — a second
// layout engine would drift from it the first time anyone edited a template.
// ---------------------------------------------------------------------------

async function requireArrearsEditor(request) {
  const auth = request.auth;
  if (!auth || !auth.token || !auth.token.email || auth.token.email_verified !== true) {
    throw new HttpsError("unauthenticated", "Sign in with an authorized account.");
  }
  const email = auth.token.email.toLowerCase();
  const cfgSnap = await admin.firestore().doc("nnsccQuoteTrackerConfig/main").get();
  const editors = ((cfgSnap.exists ? cfgSnap.data().editors : []) || []).map((e) => String(e).toLowerCase());
  if (email !== OWNER && !editors.includes(email)) {
    throw new HttpsError("permission-denied", "Only the property manager can produce arrears letters.");
  }
  return email;
}

exports.nnsccArrearsPdf = onCall(
  { region: "us-central1", memory: "1GiB", timeoutSeconds: 180, maxInstances: 2, concurrency: 1 },
  async (request) => {
    await requireArrearsEditor(request);

    const html = String((request.data && request.data.html) || "");
    if (!html) throw new HttpsError("invalid-argument", "No letter markup was sent.");
    if (html.length > 4000000) {
      throw new HttpsError("invalid-argument", "That batch is too large to render in one go — split it.");
    }

    // A single-unit letter says which unit it is for, and the caller says which unit
    // it asked for. If those ever disagree, the wrong owner is about to be sent
    // another resident's arrears — so refuse rather than render. Checked on this
    // side of the wire too, so a client-side bug cannot talk its way past it.
    const expectUnit = String((request.data && request.data.expectUnit) || "");
    if (expectUnit) {
      if (!/^[\w\- ]{1,20}$/.test(expectUnit)) {
        throw new HttpsError("invalid-argument", "That is not a unit number.");
      }
      if (html.indexOf(expectUnit) < 0) {
        throw new HttpsError("failed-precondition",
          "Refusing to render: the letter does not mention unit " + expectUnit + ".");
      }
      // And it must not carry somebody else's unit as well. The lookahead is
      // essential: the Corporation's own address is "550-560 North Service Road",
      // which otherwise reads as unit 550-560 and rejects every real letter.
      const others = (html.match(/\b5[56]0-[A-Za-z0-9]{1,6}\b(?!\s+North\b)/g) || [])
        .filter((u) => u !== expectUnit);
      if (others.length) {
        throw new HttpsError("failed-precondition",
          "Refusing to render: the letter for unit " + expectUnit +
          " also mentions " + [...new Set(others)].join(", ") + ".");
      }
    }

    // puppeteer-core + @sparticuz/chromium rather than full puppeteer: the normal
    // package downloads a Chromium for whatever machine ran `npm install`, which
    // on a Mac means an arm64 binary that cannot execute on Cloud Run's linux/x64.
    const chromium = require("@sparticuz/chromium");
    const puppeteer = require("puppeteer-core");
    let browser;
    try {
      browser = await puppeteer.launch({
        headless: true,
        args: [...chromium.args, "--font-render-hinting=none"],
        defaultViewport: { width: 1100, height: 1400 },
        executablePath: await chromium.executablePath(),
      });
      const page = await browser.newPage();

      // The markup comes from our own client, but it is still content arriving
      // over the wire: no scripts run, and nothing may be fetched except the
      // data: URIs the letterhead logo is embedded as.
      await page.setJavaScriptEnabled(false);
      await page.setRequestInterception(true);
      page.on("request", (req) => {
        const u = req.url();
        if (u.startsWith("data:") || u === "about:blank") req.continue();
        else req.abort();
      });

      await page.setContent(html, { waitUntil: "load", timeout: 30000 });
      await page.emulateMediaType("print");
      const pdf = await page.pdf({
        format: "letter",
        printBackground: true,
        preferCSSPageSize: true,   // the letter's own @page rule wins
      });
      // echo the unit back so the caller can confirm it got the PDF it asked for
      return { pdf: Buffer.from(pdf).toString("base64"), unit: expectUnit };
    } catch (e) {
      if (e instanceof HttpsError) throw e;
      throw new HttpsError("internal", "Could not render the letter: " + ((e && e.message) || "unknown error"));
    } finally {
      if (browser) { try { await browser.close(); } catch (_) { /* nothing to do */ } }
    }
  }
);

// NOTE: The multi-tenant CondoQuote SaaS functions (saas*) live in the
// separate SAAS repo (github.com/vinobaje/SAAS), functions codebase "saas".
// Do not add SaaS code here.

// ---------------------------------------------------------------------------
// Renewal and expiry alerts
//
// Two dates in this system quietly cost money when they pass unnoticed: the
// last day notice can be given on a contract that renews itself, and the day a
// contractor's quoted price stops being good. Nobody opens a report to check
// for either. So the dates are checked here once a day and mailed out, and the
// same list is drawn at the top of the report for whoever opens it.
//
// The rules live in one place and are shared with the page, so what the board
// reads on screen and what lands in the property manager's inbox cannot drift.
// ---------------------------------------------------------------------------
const { onSchedule } = require("firebase-functions/v2/scheduler");

// The settings ride along in the contract register, which every reader of the
// report already receives — so the page can draw the same list with the same
// windows without a second document and a second permission to go with it.
const ALERT_PATHS = {
  report: "nnsccQuoteTracker/main",
  contracts: "nnsccQuoteTracker/contracts",
  directory: "nnsccQuoteTracker/contractors",
  state: "nnsccQuoteTracker/alertState",
};
const ALERT_DEFAULTS = {
  contractDays: 90,      // a renewal or an ending contract, this far ahead
  insuranceDays: 60,     // a contractor's cover running out
  quoteDays: 7,          // a quoted price about to stop being good
  recipients: [],        // filled from settings; the owner is always included
  from: "Waterview Quote Report <onboarding@resend.dev>",
  reportUrl: "https://quote-report.web.app",
  enabled: true,
};

// today's date in Toronto, winter and summer (a fixed four hours was an hour out half the year)
function torontoToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function alertDaysUntil(iso, todayMs) {
  const s = String(iso || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const p = s.split("-");
  return Math.round((Date.UTC(+p[0], +p[1] - 1, +p[2]) - todayMs) / 86400000);
}
function alertDate(iso) {
  const s = String(iso || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const p = s.split("-");
  const m = ["January", "February", "March", "April", "May", "June", "July",
             "August", "September", "October", "November", "December"][+p[1] - 1];
  return m + " " + +p[2] + ", " + p[0];
}
function alertMoney(n) {
  return "$" + Number(n || 0).toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
// The end of the term a contract is in now. One that renews automatically runs
// on, term after term, so its first end date is long gone and means nothing —
// M.C. Mechanical's HVAC agreement "ended" in 2025 and renewed to 2028.
// the same as the page's conNum / conAddMonths / conTermEnd, so the emails and
// the register never disagree on a date
function alertNum(v) {
  let t = String(v == null ? "" : v).trim();
  if (t.indexOf(",") >= 0 && t.indexOf(".") < 0) t = t.replace(",", ".");
  // the first number typed, exactly as the page reads it: "60 or 90 days" is 60
  const m = t.match(/-?(?:\d+(?:\.\d+)?|\.\d+)/);
  const n = m ? parseFloat(m[0]) : NaN;
  return isFinite(n) ? n : 0;
}
function alertAddMonths(iso, months) {
  const p = iso.split("-");
  let y = +p[0], m = +p[1] - 1 + months;
  y += Math.floor(m / 12); m = ((m % 12) + 12) % 12;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(), d = Math.min(+p[2], last);
  return y + "-" + String(m + 1).padStart(2, "0") + "-" + String(d).padStart(2, "0");
}
function alertTermEnd(c, today) {
  const e = String(c.end || "").slice(0, 10);
  const months = Math.round(alertNum(c.renewYears) * 12);
  if (!c.renew || !(months > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(e)) return e;
  let t = e, n = 0, guard = 0;
  while (alertDaysUntil(t, today) < 0 && guard++ < 600) { n += months; t = alertAddMonths(e, n); }
  return t;
}
// the last day notice can be given before a contract renews itself
function alertNoticeBy(c, today) {
  if (!c.renew || !c.end || !(alertNum(c.noticeDays) > 0)) return "";
  // only in the term it was signed for: after a renewal no deadline is invented (as on the page)
  if (alertTermEnd(c, today) !== String(c.end).slice(0, 10)) return "";
  const p = alertTermEnd(c, today).split("-");
  if (p.length !== 3) return "";
  const d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]));
  d.setUTCDate(d.getUTCDate() - Math.round(alertNum(c.noticeDays)));
  return d.toISOString().slice(0, 10);
}
function alertWhen(days) {
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days < 0) return Math.abs(days) + " day" + (days === -1 ? "" : "s") + " ago";
  return "in " + days + " days";
}

// Every date worth watching, in one list. `audience` says who it concerns:
// "all" is anyone reading the report, "manager" is housekeeping the board has
// no use for. Each item carries a key that changes when its date does, so a
// rescheduled deadline is announced again and an unchanged one is not.
function buildAlerts(data, cfg, todayISO) {
  const p = String(todayISO).split("-");
  const today = Date.UTC(+p[0], +p[1] - 1, +p[2]);
  const out = [];
  const contracts = Array.isArray(data.contracts) ? data.contracts : [];
  const directory = Array.isArray(data.directory) ? data.directory : [];
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];

  contracts.forEach((c) => {
    const who = (c.contractor || "").trim() || "Contractor not named";
    const what = (c.title || "").trim();
    const label = who + (what ? " — " + what : "");
    const notice = alertNoticeBy(c, today);
    const termEnd = alertTermEnd(c, today);
    const endDays = alertDaysUntil(termEnd, today);
    if (notice) {
      const nd = alertDaysUntil(notice, today);
      /* a deadline that went by months ago is history, not news — the register
         still shows it, but it stops arriving in the post every Monday */
      if (nd != null && nd <= cfg.contractDays && nd > -60) {
        out.push({
          key: "con-notice-" + c.id + "-" + notice,
          kind: "contract", audience: "all",
          severity: nd < 0 ? "passed" : (nd <= 14 ? "urgent" : "soon"),
          days: nd, when: alertDate(notice),
          title: label,
          detail: nd < 0
            ? "The deadline to give notice passed " + alertWhen(nd) + " (" + alertDate(notice) +
              ") — this agreement renews for another term."
            : "Notice to end this agreement must be given by " + alertDate(notice) + " (" + alertWhen(nd) +
              "), otherwise it renews automatically" +
              (termEnd ? " on " + alertDate(termEnd) : "") + ".",
        });
      }
    } else if (c.renew && endDays != null && endDays < 0) {
      // renews automatically and its first term is over: renewed, not ended
      if (endDays > -60) out.push({
        key: "con-norenewlen-" + c.id + "-" + termEnd,
        kind: "housekeeping", audience: "manager", severity: "info", days: null, when: "",
        title: label,
        detail: "This agreement renewed on " + alertDate(termEnd) +
          "; how long each renewal runs is not recorded — add it to the register.",
      });
    } else if (endDays != null && endDays <= cfg.contractDays && endDays > -60) {
      out.push({
        key: "con-end-" + c.id + "-" + termEnd,
        kind: "contract", audience: "all",
        severity: endDays < 0 ? "passed" : (endDays <= 14 ? "urgent" : "soon"),
        days: endDays, when: alertDate(termEnd),
        title: label,
        detail: endDays < 0
          ? "This agreement ended " + alertWhen(endDays) + " (" + alertDate(termEnd) + ")."
          : "This agreement ends " + alertDate(termEnd) + " (" + alertWhen(endDays) + ")" +
            (c.renew ? " and renews automatically." : " and does not renew on its own."),
      });
    }
    if (!(c.files || []).length) {
      out.push({
        key: "con-nodoc-" + c.id,
        kind: "housekeeping", audience: "manager", severity: "info", days: null, when: "",
        title: label, detail: "No signed copy of this agreement is attached to the register.",
      });
    }
  });

  // cover on a contractor who currently holds a live agreement
  const holders = {};
  contracts.forEach((c) => {
    const nm = (c.contractor || "").trim();
    if (!nm) return;
    const endDays = alertDaysUntil(c.end, today);
    if (c.end && endDays != null && endDays < 0 && !c.renew) return;   // finished
    holders[nm.toLowerCase()] = nm;
  });
  directory.forEach((r) => {
    const nm = (r.name || "").trim();
    if (!nm || !holders[nm.toLowerCase()] || !r.insuranceExp) return;
    const d = alertDaysUntil(r.insuranceExp, today);
    if (d == null || d > cfg.insuranceDays) return;
    out.push({
      key: "ins-" + nm.toLowerCase() + "-" + String(r.insuranceExp).slice(0, 10),
      kind: "insurance", audience: "all",
      severity: d < 0 ? "passed" : (d <= 14 ? "urgent" : "soon"),
      days: d, when: alertDate(r.insuranceExp),
      title: nm,
      detail: d < 0
        ? "Their insurance certificate expired " + alertWhen(d) + " (" + alertDate(r.insuranceExp) +
          ") — no new work should be awarded until it is renewed."
        : "Their insurance certificate expires " + alertDate(r.insuranceExp) + " (" + alertWhen(d) + ").",
    });
  });

  // a quoted price stops being good; the board decides on figures that hold
  jobs.forEach((j) => {
    // on work already approved, finished or cancelled a lapsed quote is history
    const jst = (j && j.status) || "quoted";
    if (j && (j.archived || (jst !== "quoted" && jst !== "deferred"))) return;
    (j.bids || []).forEach((b, bi) => {
      if (!b || !b.qdate || b.amount == null || b.amount === "") return;
      const days = +b.validDays > 0 ? Math.round(+b.validDays) : 60;
      const q = String(b.qdate).slice(0, 10).split("-");
      if (q.length !== 3) return;
      const exp = new Date(Date.UTC(+q[0], +q[1] - 1, +q[2]));
      exp.setUTCDate(exp.getUTCDate() + days);
      const expISO = exp.toISOString().slice(0, 10);
      const d = alertDaysUntil(expISO, today);
      /* long-lapsed quotes are a fact of the report, not something to chase */
      if (d == null || d > cfg.quoteDays || d < -30) return;
      out.push({
        key: "bid-" + j.id + "-" + bi + "-" + expISO,
        kind: "quote", audience: "all",
        severity: d < 0 ? "passed" : (d <= 2 ? "urgent" : "soon"),
        days: d, when: alertDate(expISO),
        title: "Job " + (j.no || "?") + " — " + ((j.desc || "").trim() || "untitled") +
               " · " + ((b.contractor || "").trim() || "contractor not named") +
               " · " + alertMoney(b.amount),
        detail: d < 0
          ? "This quote was only good for " + days + " days and lapsed " + alertWhen(d) +
            " — ask the contractor to re-confirm the price."
          : "This quote is only good until " + alertDate(expISO) + " (" + alertWhen(d) +
            ") — get the decision made or ask for it to be held.",
      });
    });
  });

  const rank = { passed: 0, urgent: 1, soon: 2, info: 3 };
  out.sort((a, b) => (rank[a.severity] - rank[b.severity]) ||
    ((a.days == null ? 9999 : a.days) - (b.days == null ? 9999 : b.days)));
  return out;
}

const ALERT_KIND_LABEL = {
  contract: "Contracts", insurance: "Contractor insurance",
  quote: "Quotes about to lapse", housekeeping: "For the property manager",
};
function alertEmailHTML(items, cfg, todayISO, isDigest) {
  const esc = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const colour = { passed: "#A03636", urgent: "#A03636", soon: "#8A6410", info: "#4A5866" };
  const groups = {};
  items.forEach((i) => { (groups[i.kind] = groups[i.kind] || []).push(i); });
  let h = '<div style="font:16px/1.6 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#1B2A3B;max-width:640px">';
  h += '<p style="font-size:15px;color:#4A5866;margin:0 0 4px">Waterview Condominium · NNSCC No. 292</p>';
  h += '<h1 style="font:700 22px/1.3 Georgia,serif;margin:0 0 14px">' +
       (isDigest ? "Dates coming up" : "Something needs attention") + "</h1>";
  ["contract", "insurance", "quote", "housekeeping"].forEach((k) => {
    if (!groups[k]) return;
    h += '<h2 style="font:700 13px/1.4 sans-serif;text-transform:uppercase;letter-spacing:.06em;color:#4A5866;' +
         'margin:22px 0 8px;border-bottom:1px solid #E8ECEF;padding-bottom:5px">' + ALERT_KIND_LABEL[k] + "</h2>";
    groups[k].forEach((i) => {
      h += '<div style="margin:0 0 14px;padding-left:12px;border-left:3px solid ' + colour[i.severity] + '">' +
        '<div style="font-weight:700">' + esc(i.title) + "</div>" +
        '<div style="color:#3C4A5A">' + esc(i.detail) + "</div></div>";
    });
  });
  h += '<p style="margin:26px 0 0"><a href="' + esc(cfg.reportUrl) +
       '" style="background:#24466B;color:#fff;text-decoration:none;padding:11px 18px;border-radius:8px;' +
       'font-weight:700;display:inline-block">Open the report</a></p>';
  h += '<p style="font-size:13px;color:#7A8794;margin:22px 0 0;border-top:1px solid #E8ECEF;padding-top:10px">' +
       "Sent by the contractor quote report on " + alertDate(todayISO) + ". " +
       (isDigest ? "This is the weekly summary of everything outstanding."
                 : "You are told once per date; the weekly summary on Monday repeats what is still open.") +
       "</p></div>";
  return h;
}

async function sendAlertEmail(key, cfg, to, subject, html) {
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key },
    body: JSON.stringify({ from: cfg.from, to: to, subject: subject, html: html }),
  });
  const body = await resp.text();
  if (!resp.ok) throw new Error("Resend returned HTTP " + resp.status + ": " + body.slice(0, 300));
  return body;
}

// Read everything the rules are computed from.
async function alertGather() {
  const db = admin.firestore();
  const [rep, con, dir, cfgSnap, st] = await Promise.all([
    db.doc(ALERT_PATHS.report).get(),
    db.doc(ALERT_PATHS.contracts).get(),
    db.doc(ALERT_PATHS.directory).get(),
    db.doc("nnsccQuoteTrackerConfig/main").get(),
    db.doc(ALERT_PATHS.state).get(),
  ]);
  const settings = (con.exists && con.data().alerts) || {};
  const cfg = Object.assign({}, ALERT_DEFAULTS, {
    contractDays: +settings.contractDays > 0 ? +settings.contractDays : ALERT_DEFAULTS.contractDays,
    insuranceDays: +settings.insuranceDays > 0 ? +settings.insuranceDays : ALERT_DEFAULTS.insuranceDays,
    quoteDays: +settings.quoteDays > 0 ? +settings.quoteDays : ALERT_DEFAULTS.quoteDays,
    recipients: Array.isArray(settings.recipients) ? settings.recipients : [],
    from: settings.from || ALERT_DEFAULTS.from,
    enabled: settings.enabled !== false,
  });
  return {
    cfg,
    data: {
      jobs: (rep.exists && rep.data().jobs) || [],
      contracts: (con.exists && con.data().list) || [],
      directory: (dir.exists && dir.data().list) || [],
    },
    resendKey: (cfgSnap.exists && cfgSnap.data().resendKey) || "",
    state: st.exists ? st.data() : {},
  };
}

// The daily run. Nothing is sent when nothing has changed: an item is mailed
// the first day it appears, and after that only in Monday's summary, so a
// deadline three months out does not arrive ninety times.
async function alertRun(todayISO, force) {
  const { cfg, data, resendKey, state } = await alertGather();
  const items = buildAlerts(data, cfg, todayISO);
  const to = [OWNER].concat(cfg.recipients.map((e) => String(e).trim().toLowerCase()))
    .filter((e, i, a) => e && a.indexOf(e) === i);
  const monday = new Date(todayISO + "T12:00:00Z").getUTCDay() === 1;
  const sent = state.sent || {};
  const fresh = items.filter((i) => !sent[i.key]);
  const digest = force || (monday && items.length > 0);
  const result = { items: items.length, fresh: fresh.length, digest: digest, sent: false, to: to };

  if (!cfg.enabled) { result.skipped = "alerts are switched off"; return result; }
  if (!items.length && !force) { result.skipped = "nothing to report"; return result; }
  if (!fresh.length && !digest) { result.skipped = "nothing new since the last message"; return result; }
  if (!resendKey) { result.skipped = "no Resend API key has been saved"; return result; }

  const show = digest ? items : fresh;
  const urgent = show.filter((i) => i.severity === "passed" || i.severity === "urgent").length;
  const subject = "Waterview: " + show.length + " item" + (show.length === 1 ? "" : "s") +
    " need" + (show.length === 1 ? "s" : "") + " attention" + (urgent ? " (" + urgent + " overdue or urgent)" : "");
  await sendAlertEmail(resendKey, cfg, to, subject, alertEmailHTML(show, cfg, todayISO, digest));

  const keep = {};
  items.forEach((i) => { keep[i.key] = sent[i.key] || todayISO; });
  await admin.firestore().doc(ALERT_PATHS.state).set(
    { sent: keep, lastRun: todayISO, lastSent: todayISO, lastCount: show.length }, { merge: true });
  result.sent = true;
  return result;
}

exports.nnsccAlerts = onSchedule(
  { schedule: "0 8 * * *", timeZone: "America/Toronto", region: "us-central1",
    memory: "256MiB", timeoutSeconds: 120 },
  async () => {
    const today = torontoToday();
    const r = await alertRun(today, false);
    console.log("alerts:", JSON.stringify(r));
  }
);

// The property manager's "send it to me now" button, and what the Settings
// panel uses to show what today's message would say.
exports.nnsccAlertNow = onCall(
  { region: "us-central1", memory: "256MiB", timeoutSeconds: 120, maxInstances: 3 },
  async (request) => {
    const auth = request.auth;
    if (!auth || !auth.token || !auth.token.email || auth.token.email_verified !== true) {
      throw new HttpsError("unauthenticated", "Sign in with an authorized account.");
    }
    const email = auth.token.email.toLowerCase();
    const cfgSnap = await admin.firestore().doc("nnsccQuoteTrackerConfig/main").get();
    const editors = ((cfgSnap.exists ? cfgSnap.data().editors : []) || []).map((e) => String(e).toLowerCase());
    if (email !== OWNER && !editors.includes(email)) {
      throw new HttpsError("permission-denied", "This account is not the property manager.");
    }
    const today = torontoToday();
    if (request.data && request.data.preview === true) {
      const { cfg, data, resendKey } = await alertGather();
      const items = buildAlerts(data, cfg, today);
      return { items: items, keySet: !!resendKey, cfg: { contractDays: cfg.contractDays,
        insuranceDays: cfg.insuranceDays, quoteDays: cfg.quoteDays, recipients: cfg.recipients,
        from: cfg.from, enabled: cfg.enabled } };
    }
    try {
      return await alertRun(today, true);
    } catch (e) {
      throw new HttpsError("internal", (e && e.message) || "Could not send the message.");
    }
  }
);

// ---------------------------------------------------------------------------
// The weekly report to the board, as one document
//
// The manager's report is written in the browser; the superintendent's own
// weekly highlights arrive as a PDF he generates elsewhere. Until now those
// were joined by screenshotting his six pages into a Word file. Here the report
// is printed by the same headless Chrome the arrears letters use, and his pages
// are appended whole — full quality, selectable text, one document.
// ---------------------------------------------------------------------------
exports.nnsccWeeklyPdf = onCall(
  { region: "us-central1", memory: "1GiB", timeoutSeconds: 240, maxInstances: 2, concurrency: 1 },
  async (request) => {
    await requireArrearsEditor(request);          // same editor test as the letters
    const html = String((request.data && request.data.html) || "");
    if (!html) throw new HttpsError("invalid-argument", "No report markup was sent.");
    if (html.length > 4000000) throw new HttpsError("invalid-argument", "That report is too large to render.");
    /* his own reports — the weekly highlights, the month-end one, whatever else
       belongs behind hers — appended in the order she put them in */
    const appends = Array.isArray(request.data && request.data.appendB64s)
      ? request.data.appendB64s.map((x) => String(x || "")).filter(Boolean)
      : (request.data && request.data.appendB64 ? [String(request.data.appendB64)] : []);

    const chromium = require("@sparticuz/chromium");
    const puppeteer = require("puppeteer-core");
    let browser, ours;
    try {
      browser = await puppeteer.launch({
        headless: true,
        args: [...chromium.args, "--font-render-hinting=none"],
        defaultViewport: { width: 1100, height: 1400 },
        executablePath: await chromium.executablePath(),
      });
      const page = await browser.newPage();
      /* our own markup, but still content over the wire: no scripts, and
         nothing fetched except the data: URIs the logo and photos ride in */
      await page.setJavaScriptEnabled(false);
      await page.setRequestInterception(true);
      page.on("request", (req) => {
        const u = req.url();
        if (u.startsWith("data:") || u === "about:blank") req.continue(); else req.abort();
      });
      await page.setContent(html, { waitUntil: "load", timeout: 45000 });
      await page.emulateMediaType("print");
      /* a running foot on the pages we print: which corporation, which period,
         and where you are in it — his own pages keep whatever footer they came
         with, which is how a reader tells the two reports apart */
      const foot = String((request.data && request.data.footer) || "");
      ours = await page.pdf({
        format: "letter", printBackground: true, preferCSSPageSize: true,
        displayHeaderFooter: !!foot,
        headerTemplate: "<span></span>",
        footerTemplate: foot
          ? '<div style="width:100%;font:8.5px -apple-system,Segoe UI,Helvetica,Arial,sans-serif;' +
            'color:#8894A3;padding:0 12mm;display:flex;justify-content:space-between">' +
            "<span>" + foot.replace(/[<>]/g, "") + "</span>" +
            '<span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>'
          : "<span></span>",
      });
    } catch (e) {
      if (e instanceof HttpsError) throw e;
      throw new HttpsError("internal", "Could not render the report: " + ((e && e.message) || "unknown error"));
    } finally {
      if (browser) { try { await browser.close(); } catch (_) { /* nothing to do */ } }
    }

    if (!appends.length) return { pdf: Buffer.from(ours).toString("base64"), pages: null, joined: 0 };

    const { PDFDocument } = require("pdf-lib");
    const out = await PDFDocument.load(ours);
    let joined = 0;
    for (let i = 0; i < appends.length; i++) {
      try {
        const theirs = await PDFDocument.load(Buffer.from(appends[i], "base64"));
        const copied = await out.copyPages(theirs, theirs.getPageIndices());
        copied.forEach((p) => out.addPage(p));
        joined++;
      } catch (e) {
        throw new HttpsError("invalid-argument",
          "The report was produced, but attachment " + (i + 1) + " could not be joined to it (" +
          ((e && e.message) || "unreadable") + ").");
      }
    }
    const merged = await out.save();
    return { pdf: Buffer.from(merged).toString("base64"), pages: out.getPageCount(), joined: joined };
  }
);

// Send the finished report to the board, with the PDF attached.
exports.nnsccWeeklySend = onCall(
  { region: "us-central1", memory: "512MiB", timeoutSeconds: 120, maxInstances: 2 },
  async (request) => {
    await requireArrearsEditor(request);
    const db = admin.firestore();
    /* The board list is per copy of the report. It has only ever been asked for
       the live one because only the live weekly report was ever sent; the
       agenda is trialled on beta first, and sending a beta document to the
       directors named in the live list would be a quiet cross-wiring. */
    const boardPath = (request.data && request.data.beta === true)
      ? "nnsccQuoteTrackerBeta/board" : "nnsccQuoteTracker/board";
    const [cfgSnap, boardSnap, conSnap] = await Promise.all([
      db.doc("nnsccQuoteTrackerConfig/main").get(),
      db.doc(boardPath).get(),
      db.doc(ALERT_PATHS.contracts).get(),
    ]);
    const key = cfgSnap.exists && cfgSnap.data().resendKey;
    if (!key) throw new HttpsError("failed-precondition", "No Resend API key has been saved yet.");
    const settings = (conSnap.exists && conSnap.data().alerts) || {};
    const from = settings.from || ALERT_DEFAULTS.from;
    const members = ((boardSnap.exists && boardSnap.data().members) || []).map((e) => String(e).toLowerCase());
    const extra = Array.isArray(request.data && request.data.to)
      ? request.data.to.map((e) => String(e).trim().toLowerCase()) : [];
    const to = members.concat(extra).filter((e, i, a) => e && a.indexOf(e) === i);
    if (!to.length) throw new HttpsError("failed-precondition", "No board members are listed to send to.");
    const pdf = String((request.data && request.data.pdfB64) || "");
    const noPdf = request.data && request.data.noAttachment === true;
    if (!pdf && !noPdf) throw new HttpsError("invalid-argument", "No report was attached.");
    const subject = String((request.data && request.data.subject) || "Weekly report");
    const body = String((request.data && request.data.html) || "<p>The weekly report is attached.</p>");
    const name = String((request.data && request.data.filename) || "weekly-report.pdf")
      .replace(/[^\w.\-]+/g, "-");
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify(Object.assign({ from: from, to: to, subject: subject, html: body },
        pdf ? { attachments: [{ filename: name, content: pdf }] } : {})),
    });
    const text = await resp.text();
    if (!resp.ok) throw new HttpsError("internal", "Resend returned HTTP " + resp.status + ": " + text.slice(0, 300));
    return { ok: true, to: to };
  }
);
