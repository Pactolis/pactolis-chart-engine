// @ts-check
// Finds engine code that reaches for the page itself. Everything the engine needs from a page
// (canvases, frames, sizes, events) comes through the surface boundary, so the same engine
// files run on the main thread and in a worker (CE #842).
import { parseSync } from "vite";

const PAGE_GLOBALS = new Set(["document", "window"]);
const PAGE_MEMBERS = new Set(["createElement", "createElementNS", "ownerDocument", "defaultView"]);
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/** @param {any} node @param {(child: any, key: string) => void} visit */
function eachChild(node, visit) {
  for (const key in node) {
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) if (child && typeof child.type === "string") visit(child, key);
    } else if (value && typeof value.type === "string") visit(value, key);
  }
}

/** Names a binding pattern introduces. @param {any} pattern @param {Set<string>} into */
function bindPattern(pattern, into) {
  if (!pattern) return;
  if (pattern.type === "Identifier") into.add(pattern.name);
  else if (pattern.type === "Property") bindPattern(pattern.value, into);
  else if (pattern.type === "AssignmentPattern") bindPattern(pattern.left, into);
  else if (pattern.type === "RestElement") bindPattern(pattern.argument, into);
  else if (pattern.type === "TSParameterProperty") bindPattern(pattern.parameter, into);
  else if (pattern.type === "ObjectPattern") for (const property of pattern.properties) bindPattern(property, into);
  else if (pattern.type === "ArrayPattern") for (const element of pattern.elements) bindPattern(element, into);
}

/** Names bound anywhere inside a function or program, without its nested functions. @param {any} scope */
function boundNames(scope) {
  /** @type {Set<string>} */
  const names = new Set();
  for (const param of scope.params ?? []) bindPattern(param, names);
  const walk = (/** @type {any} */ node) => {
    if (node.type === "VariableDeclarator") bindPattern(node.id, names);
    if (node.type === "ImportSpecifier" || node.type === "ImportDefaultSpecifier") names.add(node.local.name);
    eachChild(node, (child) => { if (!FUNCTIONS.has(child.type)) walk(child); });
  };
  walk(scope);
  return names;
}

/**
 * @param {string} file
 * @param {string} source
 * @returns {{ line: number, what: string }[]}
 */
export function pageAccesses(file, source) {
  const { program, errors } = parseSync(file, source);
  if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
  /** @type {{ line: number, what: string }[]} */
  const found = [];
  const report = (/** @type {any} */ node, /** @type {string} */ what) =>
    found.push({ line: source.slice(0, node.start).split("\n").length, what });

  /** @param {any} node @param {string} key @param {any} parent @param {Set<string>[]} scopes */
  const visit = (node, key, parent, scopes) => {
    // Type positions name DOM types; they vanish from the built code.
    if (node.type.startsWith("TS") && !["TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression", "TSTypeAssertion", "TSParameterProperty", "TSInstantiationExpression"].includes(node.type)) return;
    const inner = FUNCTIONS.has(node.type) || node.type === "Program" ? [...scopes, boundNames(node)] : scopes;
    if (node.type === "Identifier" && PAGE_GLOBALS.has(node.name)) {
      const isName = (parent.type === "MemberExpression" && key === "property" && !parent.computed)
        || ((parent.type === "Property" || parent.type === "PropertyDefinition" || parent.type === "MethodDefinition") && key === "key" && !parent.computed && !parent.shorthand);
      const onGlobal = parent.type === "MemberExpression" && key === "property" && parent.object.type === "Identifier"
        && ["globalThis", "self", "window"].includes(parent.object.name);
      if (onGlobal || (!isName && !inner.some((names) => names.has(node.name)))) report(node, node.name);
    }
    if (node.type === "MemberExpression" && !node.computed && PAGE_MEMBERS.has(node.property.name)) report(node.property, `.${node.property.name}`);
    if (node.type === "Literal" && PAGE_MEMBERS.has(node.value)) report(node, JSON.stringify(node.value));
    if (node.type === "ObjectPattern") {
      for (const property of node.properties) {
        if (property.type === "Property" && PAGE_MEMBERS.has(property.key.name)) report(property, `{ ${property.key.name} }`);
      }
    }
    eachChild(node, (child, childKey) => visit(child, childKey, node, inner));
  };
  visit(program, "", null, []);
  return found;
}
