import { testProject } from "./isolate";

const regression = "test/label.test.mjs";
const file = "src/label.mjs";

const test = `import {test} from "node:test";
import assert from "node:assert/strict";
import {existsSync} from "node:fs";
import {networkInterfaces} from "node:os";
import {label} from "../src/label.mjs";

test("isolation",()=>{
  assert.equal(process.env.FIXER_PRIVATE, undefined);
  assert.equal(existsSync("/home"),false);
  assert.equal(existsSync("/etc"),false);
  assert.equal(Object.keys(networkInterfaces()).some(name=>name!=="lo"),false);
});
test("missing record",()=>{
  assert.doesNotThrow(()=>label(null));
  assert.equal(label(null),"");
});`;

const signal = AbortSignal.timeout(45_000);

process.env.FIXER_PRIVATE = "fixture";

const before = await testProject(
  {
    [file]: "export const label=item=>item.name;",
    [regression]: test,
  },
  [regression],
  signal,
);

const after = await testProject(
  {
    [file]: 'export const label=item=>item?.name??"";',
    [regression]: test,
  },
  [regression],
  signal,
);

if (before !== "assertion-failed" || after !== "passed")
  throw new Error("Project isolation or reproduction check failed");

console.log("Isolation, failing reproduction and corrected test passed.");
