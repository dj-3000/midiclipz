#!/usr/bin/env python3 false
/* coverage.js — measure REAL line/branch coverage of the purchasing logic in app.js.
 *
 * app.js runs inside a jsdom vm context, which c8/V8 coverage can't see, so the harness
 * instruments the source with istanbul (when COVERAGE=1) and the instrumented code records
 * into dom.window.__coverage__. This runner executes the full acceptance suite, then reports
 * coverage for app.js — overall and for the named PURCHASING functions specifically.
 *
 * Run:  COVERAGE=1 node tests/coverage.js
 */
process.env.COVERAGE = "1";
const path = require("path");
const libCoverage = require("istanbul-lib-coverage");
const { dom, runAll } = require("./run.js");
const { coverageOf } = require("./harness.js");

// the functions that ARE the purchasing logic — coverage of these must be full.
const PURCHASING = [
  "add", "buyNow", "checkout", "_openCheckout", "redeemCredits", "payWallet",
  "paySolana", "payEth", "_recordProof", "getProduct", "getMid", "getWav", "_download", "getMp3",
  "buyCreditsCard", "useCredit", "redeemCode", "connectWallet",
  "renderCheckout", "_hasSolanaWallet", "_hasEvmWallet",
  // top-level functions:
  "dlFormat", "isSample", "dlButtonsHTML",
  "creditSplit", "checkoutItems", "effPrice", "byIdAny", "mp3Url",
  "grantCardCredits", "handlePayPopup", "claimCardReturn",
];

(async () => {
  const failed = await runAll();
  const cov = coverageOf(dom);
  if (!cov) {
    console.error("\nNo coverage collected — is COVERAGE=1 set and istanbul instrumenting?");
    process.exit(1);
  }
  const map = libCoverage.createCoverageMap(cov);
  const appFile = Object.keys(map.data).find((f) => f.endsWith("app.js"));
  const fc = map.fileCoverageFor(appFile);
  const srcLines = require("fs").readFileSync(appFile, "utf8").split("\n");

  // derive a function name from its declaration line: `name: function` | `function name(`
  function declName(line1) {
    const t = srcLines[line1 - 1] || "";
    let m = t.match(/(\w+)\s*:\s*function/) || t.match(/function\s+(\w+)\s*\(/);
    return m ? m[1] : null;
  }

  // build name -> {ranges:[[start,end]], hits} from fnMap
  const fnRanges = {};
  for (const key of Object.keys(fc.fnMap)) {
    const fn = fc.fnMap[key];
    const name = declName(fn.decl.start.line);
    if (!name) continue;
    (fnRanges[name] = fnRanges[name] || { ranges: [], hits: 0 });
    fnRanges[name].ranges.push([fn.loc.start.line, fn.loc.end.line]);
    fnRanges[name].hits += fc.f[key] || 0;
  }

  // statement coverage WITHIN a set of line ranges
  function coverInRanges(ranges) {
    let total = 0,
      covered = 0;
    const missLines = new Set();
    for (const sk of Object.keys(fc.statementMap)) {
      const ln = fc.statementMap[sk].start.line;
      if (ranges.some(([a, b]) => ln >= a && ln <= b)) {
        total++;
        if (fc.s[sk] > 0) covered++;
        else missLines.add(ln);
      }
    }
    return { total, covered, missLines: [...missLines].sort((a, b) => a - b) };
  }

  console.log("\n===== PURCHASING-LOGIC coverage (per function) =====");
  let pTotal = 0,
    pCov = 0;
  const notFound = [],
    gaps = [];
  for (const name of PURCHASING) {
    const fr = fnRanges[name];
    if (!fr) {
      notFound.push(name);
      console.log(`  \x1b[33m?\x1b[0m ${name.padEnd(16)} (not located)`);
      continue;
    }
    const c = coverInRanges(fr.ranges);
    pTotal += c.total;
    pCov += c.covered;
    const pct = c.total ? (100 * c.covered) / c.total : 100;
    const mark = pct === 100 ? "\x1b[32m✓\x1b[0m" : "\x1b[31m✗\x1b[0m";
    console.log(
      `  ${mark} ${name.padEnd(16)} ${pct.toFixed(0).padStart(3)}%  (${c.covered}/${c.total})` +
        (c.missLines.length ? `  miss: ${c.missLines.join(",")}` : ""),
    );
    if (pct < 100) gaps.push(name + " [" + c.missLines.join(",") + "]");
  }

  const pPct = pTotal ? (100 * pCov) / pTotal : 100;
  console.log(`\n  PURCHASING-LOGIC statements: ${pPct.toFixed(2)}%  (${pCov}/${pTotal})`);
  console.log(
    `\nSUITE: ${failed ? failed + " FAILED" : "all green"} | ` +
      `purchasing coverage ${pPct.toFixed(1)}% | gaps: ${gaps.length}` +
      (notFound.length ? ` | not-located: ${notFound.join(",")}` : ""),
  );
  const full = !failed && pPct === 100 && notFound.length === 0;
  if (!full && gaps.length) console.log("GAPS:\n  " + gaps.join("\n  "));
  process.exit(full ? 0 : 1);
})();
