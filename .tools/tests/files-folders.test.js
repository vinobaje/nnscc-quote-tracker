/* The Files window: each quotation once, under a name that says whose it is.
   Run: node .tools/tests/files-folders.test.js */
const fs = require("fs");
const src = fs.readFileSync(require("path").join(__dirname, "../../source/beta-template.html"), "utf8");
function grab(n) { const i = src.indexOf("\nfunction " + n + "("); if (i < 0) throw new Error(n); return src.slice(i + 1, src.indexOf("\n}\n", i) + 3); }
const X = new Function(["var HST = 0.13, ED = false; function isEditor() { return ED; }",
  ["bidShowOrder", "bidQuoteKey", "conKey", "jobCalc", "bidTotal", "bidOwnFiles", "money",
   "filesPad", "filesExt", "filesClean", "filesJobName", "filesQuotes", "filesMedia"].map(grab).join("\n"),
  "return { filesJobName, filesQuotes, filesMedia, setED: function (v) { ED = v; } };"].join("\n"))();
let pass = 0, fail = 0;
const is = (g, w, t) => { JSON.stringify(g) === JSON.stringify(w) ? pass++ : (fail++, console.log("FAIL  " + t + "\n      got  " + JSON.stringify(g) + "\n      want " + JSON.stringify(w))); };
is(X.filesJobName({ no: 1, desc: "Second sump pump installation" }), "01 – Second sump pump installation", "folder: number, then the job");
is(X.filesJobName({ no: 14, desc: "Waterproofing 560-COMA, A1/A2: units" }), "14 – Waterproofing 560-COMA, A1 A2 units", "no characters a folder name cannot hold");
const j = { bids: [
  { contractor: "Joint Seal", amount: 11000, hst: true, files: [{ name: "scan0043.PDF", path: "a" }] },
  { contractor: "Rooterworx", amount: 9000, hst: true, files: [{ name: "q1.pdf", path: "b" }, { name: "drawing.jpg", path: "c" }] },
  { contractor: "No File Co", amount: 5000, hst: true, files: [] }] };
is(X.filesQuotes(j).map((q) => q.name), ["Quote – Joint Seal – $11,000.00.pdf",
  "Quote – Rooterworx – $9,000.00 (1 of 2).pdf", "Quote – Rooterworx – $9,000.00 (2 of 2).jpg"], "named by contractor and price, extension kept");
const opt = (amt, label) => ({ contractor: "Firenza", qno: "1957", amount: amt, hst: true, files: [{ name: "1957.pdf", path: "p/f" }],
  optOf: { opt: label, okey: label.toLowerCase().replace(/[^a-z0-9]/g, ""), nopt: 2, qid: "QF" } });
is(X.filesQuotes({ bids: [opt(100, "Option #1"), opt(200, "Option #2")] }).map((q) => q.name),
  ["Quote – Firenza – 2 options.pdf"], "one quotation offering two options is one file");
const same = { bids: [{ contractor: "A", amount: 1, hst: true, files: [{ name: "x.pdf", path: "1" }] },
  { contractor: "A", amount: 1, hst: true, files: [{ name: "y.pdf", path: "2" }] }] };
is(new Set(X.filesQuotes(same).map((q) => q.name)).size, 2, "two files never share a name");
const jm = { updates: [
  { d: "2026-11-28", media: [{ name: "IMG_7514.mp4", url: "u1", type: "video" }, { name: "IMG_7505.jpg", url: "u2", type: "image" }] },
  { d: "2026-08-29", media: [{ name: "IMG_6476.jpg", url: "u3", type: "image" }] },
  { d: "2026-09-01", internal: true, media: [{ name: "private.jpg", url: "u4", type: "image" }] }] };
is(X.filesMedia(jm).map((q) => q.name), ["2026-08-29 – Photo 1.jpg", "2026-11-28 – Video 1.mp4", "2026-11-28 – Photo 1.jpg"], "media by date, oldest first; an internal update's photo is not shown");
X.setED(true);
is(X.filesMedia(jm).length, 4, "the manager sees the internal update's photo");
console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
