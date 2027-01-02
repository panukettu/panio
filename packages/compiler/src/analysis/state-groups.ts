import {
  type BindingElement,
  type Node,
  SyntaxKind,
  isBindingElement,
  isIdentifier,
  isObjectBindingPattern,
  isPartOfTypeNode,
  isShorthandPropertyAssignment,
  isVariableDeclaration,
} from "tsrs/ast";

import { isConst, isMemberName, isMemberNode, outermost, writtenTarget } from "../ast.ts";
import type { Analysis } from "../types.ts";
import {
  accessKey,
  bindingElementRef,
  bindingSource,
  groupsState,
  isDeclaredConst,
  resolveRef,
} from "./refs.ts";
import { projectNodes } from "./resizes.ts";

/** `import { led }`, `export { led }`, `typeof led` and `typeof state.led` */
const NAMING = new Set([
  SyntaxKind.ImportSpecifier,
  SyntaxKind.ExportSpecifier,
  SyntaxKind.TypeQuery,
  SyntaxKind.QualifiedName,
]);

/** Whether `node` stands for a value there, unlike the name of a member, a declaration or a type. */
export function isRead(node: Node): boolean {
  const { parent } = node;
  if (NAMING.has(parent.kind) || isMemberName(node) || isPartOfTypeNode(node)) {
    return false;
  }
  const isDeclared = "name" in parent && parent.name === node;
  return !isDeclared || isShorthandPropertyAssignment(parent);
}

/** Whether a pattern puts a group in a variable: the rest of the fields, or one in a `let`. */
function bindsGroup(analysis: Analysis, node: BindingElement): boolean {
  const { name, dotDotDotToken } = node;
  if (dotDotDotToken !== undefined) {
    return groupsState(bindingSource(analysis, node));
  }
  const isVariable = name !== undefined && isIdentifier(name) && !isDeclaredConst(node);
  return isVariable && bindingElementRef(analysis, node)?.kind === "stateGroup";
}

function isGroup(analysis: Analysis, node: Node): boolean {
  if (isBindingElement(node)) {
    return bindsGroup(analysis, node);
  }
  const canBeGroup = isIdentifier(node) || isMemberNode(node);
  return canBeGroup && isRead(node) && resolveRef(analysis, node)?.kind === "stateGroup";
}

/** Whether the code around a group only reaches for its fields, or gives it another name. */
function isAccess(analysis: Analysis, node: Node): boolean {
  const outer = outermost(node);
  const { parent } = outer;
  const isField =
    isMemberNode(parent) &&
    parent.expression === outer &&
    accessKey(analysis, parent) !== undefined;
  return (
    isField ||
    (!isBindingElement(node) &&
      isVariableDeclaration(parent) &&
      (isConst(parent) || isObjectBindingPattern(parent.name)))
  );
}

/** Whether nothing needs a group of state fields as a value, which the device does not have. */
export function checkStateGroups(analysis: Analysis): boolean {
  const misused = projectNodes(analysis).filter(
    (node) => isGroup(analysis, node) && !isAccess(analysis, node),
  );
  for (const node of misused) {
    const name = `\`${node.getText()}\` is a group of state fields`;
    const message =
      writtenTarget(outermost(node).parent) === node
        ? `${name}, which cannot be replaced; assign its fields one by one`
        : `${name}, not a value; read its fields one by one`;
    analysis.reporter.error(node, "UNSUPPORTED", message);
  }
  return misused.length === 0;
}
