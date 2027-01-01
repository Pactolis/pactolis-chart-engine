// CE #856: AST-based ratchets detect non-null assertions, `as unknown as` double casts, and
// file line ceiling violations while ignoring comments, string literals, `!x`, and `!==`.
import test from "node:test";
import assert from "node:assert/strict";
import { analyzeTypeScriptSource, countLines, evaluateRatchets } from "../scripts/check-ratchets.mjs";

test("CE #856: AST counter counts TSNonNullExpression and `as unknown as` while ignoring comments and strings", () => {
  const source = [
    "// expr! foo as unknown as string",
    "/* bar! baz as unknown as number */",
    'const text = "qux! alpha as unknown as boolean";',
    "const negated = !flag;",
    "const unequal = a !== b;",
    "const value = obj!.nested!.id;",
    "const casted = (input as unknown as Target);",
    "const single = input as Target;",
    "export { text, negated, unequal, value, casted, single };",
    "",
  ].join("\n");

  const metrics = analyzeTypeScriptSource(source, "sample.ts");
  assert.equal(metrics.nonNullAssertions, 2);
  assert.equal(metrics.doubleUnknownCasts, 1);
  assert.equal(metrics.lines, 9);
});

test("CE #856: countLines matches across LF and CRLF line endings", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("a\nb\n"), 2);
  assert.equal(countLines("a\r\nb\r\n"), 2);
  assert.equal(countLines("a\nb"), 2);
});

test("CE #856: evaluateRatchets flags increases and unlisted large files while allowing decreases", () => {
  const ceilings = {
    maxNonNullAssertions: 5,
    maxDoubleUnknownCasts: 2,
    largeFileThreshold: 500,
    fileLineCeilings: { "src/big.ts": 700 },
  };

  assert.deepEqual(
    evaluateRatchets({
      nonNullAssertions: 4,
      doubleUnknownCasts: 2,
      fileLines: { "src/big.ts": 650, "src/small.ts": 500 },
    }, ceilings),
    [],
  );

  const problems = evaluateRatchets({
    nonNullAssertions: 6,
    doubleUnknownCasts: 3,
    fileLines: { "src/big.ts": 701, "src/newBig.ts": 501 },
  }, ceilings);

  assert.equal(problems.length, 4);
  assert.match(problems[0], /TSNonNullExpression/);
  assert.match(problems[1], /as unknown as/);
  assert.match(problems[2], /src\/big\.ts: 701 lines > ceiling 700/);
  assert.match(problems[3], /src\/newBig\.ts: 501 lines > 500-line limit/);
});
