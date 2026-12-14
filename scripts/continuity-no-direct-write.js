const protectedModels = new Set([
  "fact", "factRevision", "factPossibleDuplicate", "decision", "decisionRevision", "task", "taskRevision",
  "commitment", "convention", "conventionRevision", "artifact", "knowledgeFolder",
  "vectorRecord", "eventLog", "workingState", "workingStateRevision"
]);

const mutations = new Set(["create", "createMany", "update", "updateMany", "upsert",
  "delete", "deleteMany"]);

const protectedTables = /\b(?:facts|fact_revisions|fact_possible_duplicates|decisions|decision_revisions|tasks|task_revisions|commitments|conventions|convention_revisions|artifacts|knowledge_folders|vector_records|event_log|working_state|working_state_revisions)\b/i;
const sqlMutation = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE|COPY)\b/i;

function propertyName(node) {
  if (!node || node.type !== "MemberExpression") return null;
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.property.type === "Literal" && typeof node.property.value === "string") return node.property.value;
  return null;
}

function sqlText(node) {
  if (!node) return null;
  if (node.type === "TemplateLiteral") return node.quasis.map((part) => part.value.raw).join(" ");
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return null;
}

export const noDirectContinuityWrite = {
  meta: { type: "problem", schema: [], messages: {
    boundary: "Continuity table writes must go through packages/continuity-writes."
  } },
  create(context) {
    function checkRaw(node, member, argument) {
      const method = propertyName(member);
      if (method !== "$executeRaw" && method !== "$executeRawUnsafe" && method !== "$queryRawUnsafe"
        && method !== "$queryRaw") return;
      const sql = sqlText(argument);
      if (sql === null || sqlMutation.test(sql) && protectedTables.test(sql)) {
        context.report({ node, messageId: "boundary" });
      }
    }
    return {
      CallExpression(node) {
        const method = propertyName(node.callee);
        const model = propertyName(node.callee.object);
        if (mutations.has(method) && protectedModels.has(model)) {
          context.report({ node, messageId: "boundary" });
        }
        checkRaw(node, node.callee, node.arguments[0]);
      },
      TaggedTemplateExpression(node) {
        checkRaw(node, node.tag, node.quasi);
      }
    };
  }
};
