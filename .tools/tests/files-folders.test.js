/* The Files window: each quotation once, under a name that says whose it is.
   Run: node .tools/tests/files-folders.test.js */
const fs = require("fs");
const src = fs.readFileSync(require("path").join(__dirname, "../../source/beta-template.html"), "utf8");
function grab(n) { const i = src.indexOf("\nfunction " + n + "("); if (i < 0) throw new Error(n); return src.slice(i + 1, src.indexOf("\n}\n", i) + 3); }
const X = new Function(["var HST = 0.13, ED = false; function isEditor() { return ED; }",
  ["bidShowOrder", "bidQuoteKey", "conKey", "jobCalc", "bidTotal", "bidOwnFiles", "money",
   "filesPad", "filesExt", "filesClean", "filesJobName", "filesTag", "filesQuoteKey", "filesShared", "filesQuotes", "filesMedia", "filesJobs", "filesContracts", "filesFind", "filesVendors"].map(grab).join("\n"),
  "var FILES_TAGS = { approved: \"Approved\", awarded: \"Awarded\", scheduled: \"Scheduled\", inprogress: \"In progress\", completed: \"Completed\" }; var state = { jobs: [] }, conState = { list: [] };",
  "return { filesJobName, filesQuotes, filesMedia, filesFind, filesVendors, setED: function (v) { ED = v; }, set: function (j, c) { state.jobs = j; conState.list = c || []; } };"].join("\n"))();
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
/* the search inside the window */
X.setED(false);
X.set([{ id: "a", no: 1, desc: "Second sump pump installation", bids: j.bids, updates: jm.updates },
  { id: "b", no: 2, desc: "Garage ramp crack repair", bids: [{ contractor: "Joint Seal", amount: 500, hst: true, files: [{ name: "js.pdf", path: "z" }] }] },
  { id: "x", no: 9, desc: "Old sump job", archived: true, bids: [] }],
  [{ id: "k", contractor: "KONE Elevators", title: "Maintenance agreement", files: [{ name: "kone.pdf", path: "k" }] }]);
let r = X.filesFind("sump");
is([r.folders.map((f) => f.name), r.files.length], [["01 – Second sump pump installation"], 0], "a word from the job finds its folder, not an archived job");
r = X.filesFind("joint seal");
is([r.folders.map((f) => f.id), r.files.map((f) => [f.name, f.cap, f.gi])],
  [["a", "b"], [["Quote – Joint Seal – $11,000.00.pdf", "01 – Second sump pump installation", 0], ["Quote – Joint Seal – $500.00.pdf", "02 – Garage ramp crack repair", 0]]],
  "a contractor finds every folder they quoted in and each of their quotations");
r = X.filesFind("scan0043");
is(r.files.map((f) => f.name), ["Quote – Joint Seal – $11,000.00.pdf"], "the name a file was uploaded under still finds it");
r = X.filesFind("kone");
is(r.files.map((f) => [f.cid, f.i, f.cap]), [["k", 0, "Contracts"]], "an agreement is found, with what is needed to open it");
is(X.filesFind("2026-11-28 video").files.map((f) => [f.name, f.cap]), [["2026-11-28 – Video 1.mp4", "01 – Second sump pump installation › Photos and videos"]], "a video is found by its date");
is(X.filesFind("private").files.length, 0, "an internal update's photo is not found by a reader");
is([X.filesFind("   ").folders.length, X.filesFind("zzzz").files.length], [0, 0], "nothing typed, nothing found");
/* one quotation that prices several jobs, attached to the first of them */
const pdf = { name: "JS-20212.pdf", path: "q/20212" };
const g1 = { id: "a", no: 50, desc: "Ramp crack", bids: [{ contractor: "Joint Seal", qno: "20212", amount: 900, hst: true, files: [pdf] }] };
const g2 = { id: "b", no: 52, desc: "Locker room crack", bids: [{ contractor: "Joint Seal ", qno: " 20212", amount: 450, hst: true, files: [] }] };
const g3 = { id: "c", no: 53, desc: "No number", bids: [{ contractor: "Joint Seal", qno: "", amount: 300, hst: true, files: [] }] };
const g4 = { id: "d", no: 54, desc: "Another quote", bids: [{ contractor: "Joint Seal", qno: "21229", amount: 300, hst: true, files: [] }] };
const g5 = { id: "e", no: 49, desc: "Archived holder", archived: true, bids: [{ contractor: "Joint Seal", qno: "21229", amount: 1, hst: true, files: [{ name: "old.pdf", path: "q/old" }] }] };
X.set([g1, g2, g3, g4, g5]);
is(X.filesQuotes(g2).map((q) => [q.name, q.f.path]), [["Quote – Joint Seal – $450.00.pdf", "q/20212"]], "the same quotation's paper shows in the other job, under that job's price");
is(X.filesQuotes(g1).length, 1, "the job that holds the paper shows it once");
is(X.filesQuotes(g3).length, 0, "no quote number: the contractor's name alone is not a match");
is(X.filesQuotes(g4).length, 0, "another quote number is another quotation, and an archived job lends nothing");
is(X.filesFind("locker").folders.map((f) => [f.name, f.q]), [["52 – Locker room crack", 1]], "the folder counts the shared quotation");
/* two rows of the quotation in the borrowing job: the paper once; and every page the holder has */
const h1 = { id: "h", no: 3, desc: "Holder", bids: [
  { contractor: "Acme", qno: "5", amount: 1, hst: true, files: [{ name: "main.pdf", path: "m" }], optOf: { opt: "A", okey: "a", nopt: 2, qid: "Q" } },
  { contractor: "Acme", qno: "5", amount: 2, hst: true, files: [{ name: "main.pdf", path: "m" }, { name: "addendum.pdf", path: "ad" }], optOf: { opt: "B", okey: "b", nopt: 2, qid: "Q" } }] };
const h2 = { id: "i", no: 8, desc: "Borrower", bids: [
  { contractor: "Acme", qno: "5", amount: 1, hst: true, files: [] }, { contractor: "Acme", qno: "5", amount: 2, hst: true, files: [] }] };
X.set([h1, h2]);
is(X.filesQuotes(h2).map((q) => q.f.path), ["m", "ad"], "borrowed once for the folder, with the option's own page");
/* where a job stands is marked on its folder, and found by the word */
X.set([{ id: "k", no: 7, desc: "Roof anchor", status: "completed", bids: [] }, { id: "l", no: 9, desc: "Roof drain", status: "inprogress", bids: [] },
  { id: "m", no: 12, desc: "Roof hatch", status: "approved", bids: [] }, { id: "n", no: 13, desc: "Roof vent", status: "quoted", bids: [] },
  { id: "o", no: 14, desc: "Roof cap", status: "rejected", bids: [] }]);
is(X.filesFind("roof").folders.map((f) => f.tag), ["completed", "inprogress", "approved", "", ""], "finished, under way and approved are flagged; quoted and rejected are not");
is(X.filesFind("completed").folders.map((f) => f.name), ["07 – Roof anchor"], "searching completed finds the finished jobs");
is(X.filesFind("in progress").folders.map((f) => f.name), ["09 – Roof drain"], "searching in progress finds those under way");
X.set([]);
/* arranged by vendor: one folder a contractor, A to Z, a shared paper once */
const vf = (c, q, amt, path) => ({ contractor: c, qno: q, amount: amt, hst: true, files: path ? [{ name: path + ".pdf", path: path }] : [] });
X.set([
  { id: "a", no: 1, desc: "Ramp", bids: [vf("Zed Paving", "9", 100, "z1"), vf("Acme & Sons", "5", 200, "a1")] },
  { id: "b", no: 2, desc: "Crack", bids: [vf("Acme and Sons", "5", 300, "")] },
  { id: "c", no: 3, desc: "Door", bids: [vf("acme & sons", "6", 400, "a2"), vf("", "", 50, "n1")] }],
  [{ id: "k1", contractor: "Zed Paving", title: "Snow", files: [{ name: "s.pdf", path: "c1" }] }]);
const vs = X.filesVendors();
is(vs.map((v) => v.name), ["Acme & Sons", "Zed Paving", "Contractor not named"], "vendor folders A to Z, the unnamed last");
is(vs[0].quotes.map((q) => [q.name, q.sub]), [["Quote – Acme & Sons – 2 jobs.pdf", "Jobs 01, 02"],
  ["Quote – acme & sons – $400.00.pdf", "in 03 – Door"]], "a quotation covering two jobs is listed once and says which");
is([vs[1].quotes.length, vs[1].contracts.map((c) => [c.name, c.cid, c.sub])], [1, [["Zed Paving – Snow.pdf", "k1", "Agreement"]]], "a vendor's agreement sits in their folder");
is(vs[0].quotes[1].group === vs[0].quotes && vs[0].quotes[1].gi === 1, true, "a file opens among the vendor's own files");
X.set([], []);

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
