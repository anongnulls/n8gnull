import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { replaceForm } from "./wat-tools.ts";

for (const head of ["op+", "op(", "op)", "op[", "op*", "op?"]) {
  NodeTest.test(`replaceForm treats ${head} as a literal head`, () => {
    const prefix = `(op x) "(${head} quoted)" `;
    const code = `${prefix}(${head} (value 1)) (op other)`;
    const result = replaceForm(code, head, (inner, at) => {
      NodeAssert.equal(at, prefix.length);
      NodeAssert.equal(inner, " (value 1)");
      return "matched";
    });
    NodeAssert.equal(result, `${prefix}matched (op other)`);
  });
}

NodeTest.test(
  "replaceForm preserves quoted delimiters and resumes after every complete form",
  () => {
    const code = '(  i32.eqz(i32.const 0)) (i32.eqz ")" ;; )\n (value))';
    NodeAssert.equal(
      replaceForm(code, "i32.eqz", (inner) => inner),
      '(i32.const 0)  ")" ;; )\n (value)',
    );
    NodeAssert.throws(() => replaceForm("(i32.eqz (value)", "i32.eqz", () => ""), /Unterminated/);
  },
);
