import {
  type NewExpression,
  type Node,
  type ObjectLiteralExpression,
  isIdentifier,
  isObjectLiteralExpression,
  isVariableDeclaration,
} from "tsrs/ast";

import { isMemberNode, outermost, unwrap } from "../ast.ts";
import type { Analysis } from "../types.ts";
import { findPrograms } from "./program.ts";
import {
  accessKey,
  configValue,
  declarationRef,
  programConfig,
  recordProperty,
  resolveRef,
} from "./refs.ts";
import { projectNodes } from "./resizes.ts";
import { isRead } from "./state-groups.ts";

export function initialStates(analysis: Analysis): ReadonlySet<ObjectLiteralExpression> {
  const programs = findPrograms(analysis);
  return new Set(programs.flatMap((program) => programConfig(analysis, program, "state") ?? []));
}

/** Whether `node` hands the state to its program or gives it another name, which is no use yet. */
function isHandedOver(analysis: Analysis, program: NewExpression, node: Node): boolean {
  const { parent } = outermost(node);
  const value = configValue(analysis, program, "state");
  const isRenamed =
    isVariableDeclaration(parent) &&
    isIdentifier(parent.name) &&
    declarationRef(analysis, parent)?.kind === "record";
  return isRenamed || (value !== undefined && unwrap(value) === node);
}

function initialUses(
  analysis: Analysis,
  program: NewExpression,
  fields: ObjectLiteralExpression,
): readonly Node[] {
  return projectNodes(analysis)
    .filter((node) => isIdentifier(node) || isMemberNode(node))
    .filter((node) => {
      const ref = isRead(node) ? resolveRef(analysis, node) : undefined;
      return ref?.kind === "record" && ref.node === fields;
    })
    .filter((node) => !isHandedOver(analysis, program, node));
}

/** The `.led.isOn` in `state.led.isOn` for the name `state`, as far as these are state fields. */
function memberPath(analysis: Analysis, node: Node, fields: ObjectLiteralExpression): string {
  const { parent } = outermost(node);
  const key = accessKey(analysis, parent) ?? "";
  const value = recordProperty(fields, key, analysis);
  if (value === undefined) {
    return "";
  }
  const group = unwrap(value);
  return `.${key}${isObjectLiteralExpression(group) ? memberPath(analysis, parent, group) : ""}`;
}

function programName(program: NewExpression): string {
  const { parent } = outermost(program);
  return isVariableDeclaration(parent) && isIdentifier(parent.name) ? parent.name.text : "program";
}

/** The object that a program starts with is not its state: the device only has the values in it. */
export function checkInitialState(analysis: Analysis): boolean {
  const [program, ...extra] = findPrograms(analysis);
  const fields = program && programConfig(analysis, program, "state");
  if (program === undefined || fields === undefined || extra.length > 0) {
    return true;
  }
  const uses = initialUses(analysis, program, fields);
  for (const node of uses) {
    const live = `${programName(program)}.state${memberPath(analysis, node, fields)}`;
    const message = `\`${node.getText()}\` only holds the initial values; use \`${live}\``;
    analysis.reporter.error(node, "STATE_TYPE", message);
  }
  return uses.length === 0;
}
