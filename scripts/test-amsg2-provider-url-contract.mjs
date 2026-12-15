import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [guard, runner, profileRoute] = await Promise.all([
  readFile("lib/server/amsg2-provider-url.ts", "utf8"),
  readFile("app/api/amsg2/runner/route.ts", "utf8"),
  readFile("app/api/amsg2/provider-profile/route.ts", "utf8"),
]);

assert.match(guard, /dnsLookup\(hostname, \{ all: true, verbatim: true \}\)/);
assert.match(guard, /records\.some\(record => !isPublicAddress\(record\.address\)\)/);
assert.match(guard, /AMSG2 provider DNS lookup timed out/);
assert.match(guard, /ipv4IsPublic/);
assert.match(guard, /ipv6IsPublic/);
assert.match(guard, /value >> 96n/);
assert.match(guard, /value >> 112n/);
assert.match(guard, /new Agent\(\{ connect: \{ lookup: pinnedLookup \} \}\)/);
assert.match(guard, /dispatcher,/);
assert.match(guard, /redirect: "error"/);
assert.match(guard, /4 \* 1024 \* 1024/);
assert.match(guard, /queryEntries\[0\]\[0\] === "key"/);
assert.match(runner, /fetchAmsg2Provider\(providerRequest\.url/);
assert.doesNotMatch(runner, /await fetch\(providerRequest\.url/);
assert.match(runner, /split\(providerApiKey\)\.join\("\[redacted\]"\)/);
assert.doesNotMatch(runner, /responseText\.slice\(0, 700\)/);
assert.match(profileRoute, /parsed\.protocol !== "https:"/);
assert.match(profileRoute, /host\.endsWith\("\.internal"\)/);

console.log("AMSG2 provider URL security contract checks passed.");
