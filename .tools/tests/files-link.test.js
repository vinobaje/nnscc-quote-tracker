/* The #files address: the Files window opens by itself once the report is
   really on screen, once, and never over the passcode box.
   Run: node .tools/tests/files-link.test.js */
const fs = require("fs");
const src = fs.readFileSync(require("path").join(__dirname, "../../source/beta-template.html"), "utf8");
function grab(n) { const i = src.indexOf("\nfunction " + n + "("); if (i < 0) throw new Error(n); return src.slice(i + 1, src.indexOf("\n}\n", i) + 3); }
let pass = 0, fail = 0;
const is = (g, w, t) => { JSON.stringify(g) === JSON.stringify(w) ? pass++ : (fail++, console.log("FAIL  " + t + "\n      got  " + JSON.stringify(g) + "\n      want " + JSON.stringify(w))); };
function world(hash, o) {
  o = o || {};
  const w = { opened: 0, gate: !!o.gate, filesOpenNow: false, marks: 0 };
  const history = { state: null, replaceState: (st) => { history.state = st; w.marks++; } };
  const location = { hash: hash };
  const cloud = { on: o.on !== false };
  const state = { jobs: o.jobs === undefined ? [{ no: 1 }] : o.jobs };
  const document = { body: { dataset: { view: o.view || "report" } },
    querySelector: (s) => (s === "#viewGateOverlay.open" && w.gate ? {} : null),
    getElementById: (id) => (id === "filesOverlay" && w.filesOpenNow ? { classList: { contains: () => true } } : null) };
  const filesOpen = () => { w.opened++; w.filesOpenNow = true; };
  const X = new Function("location", "cloud", "state", "document", "filesOpen", "history",
    [grab("filesLinkAsked"), "var filesLinkWanted = filesLinkAsked(); var filesLinkReady = " + (o.ready === false ? "false" : "true") + ";", grab("filesLinkTry"),
      "return { asked: filesLinkAsked, go: filesLinkTry, ready: function (v) { filesLinkReady = v; }, cloud: cloud, state: state };"].join("\n"))(location, cloud, state, document, filesOpen, history);
  w.history = history;
  w.X = X; w.location = location; return w;
}
let w = world("#files"); w.X.go(); w.X.go();
is(w.opened, 1, "#files opens the window, once");
w = world(""); w.X.go(); is(w.opened, 0, "the plain address opens nothing");
is(["#Files", "#/files", "#files/", "#FILES"].map((h) => world(h).X.asked()), [true, true, true, true], "the spellings a person might type");
is(["#file", "#files2", "#job-3", "#"].map((h) => world(h).X.asked()), [false, false, false, false], "other anchors are not the bookmark");
w = world("#files", { gate: true, ready: false, jobs: [] }); w.X.go();
is(w.opened, 0, "not over the passcode box");
/* what submitViewGate does: the report, the gate down, ready */
w.gate = false; w.X.state.jobs = [{ no: 1 }]; w.X.ready(true); w.X.go();
is(w.opened, 1, "opens when the passcode has let her in");
w = world("#files", { ready: false }); w.X.go(); is(w.opened, 0, "not on a copy the browser only remembered");
w.X.ready(true); w.X.go(); is(w.opened, 1, "opens when the server's copy arrives");
is(w.history.state, { filesSeen: 1 }, "the visit is marked spent on its history entry");
w = world("#files", { ready: false, on: false }); w.X.go(); is(w.opened, 1, "a copy with no server behind it opens straight away");
w = world("#files", { jobs: [] }); w.X.go(); is(w.opened, 0, "not before the report has arrived");
w = world("#files", { view: "edit" }); w.X.go(); w.X.go(); is(w.opened, 0, "not on top of the editor");
w = world("#files"); w.filesOpenNow = true; w.X.go(); is(w.opened, 0, "an open window is left as it is");
console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
