import { canonicalSql } from "./canonical-sql";

type TableShape = {
  columns: Record<string, string>;
  columnNames: Record<string, string>;
  constraints: string[];
  options: string;
};

const tableDefinition = /^create table\s+(?:"(?:[^"]|"")*"|'(?:[^']|'')*'|`[^`]*`|\[[^\]]*\]|[^\s(]+)\s*\(/i;
const tableConstraint = /^(?:constraint|primary|unique|check|foreign)\b/i;
const identifier = /^(?:"(?:[^"]|"")*"|'(?:[^']|'')*'|`[^`]*`|\[[^\]]*\]|[^\s]+)/;

export function migrationTableShape(sql: string): TableShape {
  // Skip quoted strings and comments before splitting on CREATE TABLE's outer commas.
  // An expression, generated column, quoted identifier or composite key can contain commas.
  const definition = sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|--[^\r\n]*|\/\*[\s\S]*?\*\//g,
    token => token.startsWith("--") || token.startsWith("/*") ? " " : token);
  const start = tableDefinition.exec(definition)?.[0].length;
  const columns: Record<string, string> = Object.create(null);
  const columnNames: Record<string, string> = Object.create(null);
  const constraints: string[] = [];
  // Virtual tables carry module and option semantics in their CREATE statement.
  if (!start) return { columns, columnNames, constraints, options: canonicalSql(definition) };

  let depth = 1;
  let clauseStart = start;
  const body = definition.slice(start);
  for (const match of body.matchAll(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[(),]/g)) {
    const token = match[0];
    if (depth === 1 && (token === "," || token === ")")) {
      const end = start + match.index;
      const clause = definition.slice(clauseStart, end).trim();
      if (tableConstraint.test(clause)) constraints.push(canonicalSql(clause));
      else {
        const name = identifier.exec(clause)?.[0];
        if (!name) throw new Error("Missing column in SQLite table definition");
        const spelling = unquoteIdentifier(name);
        const key = spelling.toLowerCase();
        columns[key] = canonicalSql(clause.slice(name.length));
        columnNames[key] = spelling;
      }
      if (token === ")") return { columns, columnNames, constraints, options: canonicalSql(definition.slice(end + 1)) };
      clauseStart = end + 1;
    }
    if (token === "(") depth++;
    if (token === ")") depth--;
  }
  throw new Error("Incomplete SQLite table definition");
}

function unquoteIdentifier(name: string) {
  if (name.startsWith("[")) return name.slice(1, -1);
  if (["\"", "'", "`"].includes(name[0]!)) return name.slice(1, -1).replaceAll(name[0]! + name[0]!, name[0]!);
  return name;
}

// These are the exact older definitions still supported by the owner. The first is
// the existing additive reaction migration. The second belongs to the retired Slack
// TODO conflict writer. Other changes to these constraints are still drift.
const legacyColumnDefinitions: Record<string, [string, string]> = {
  "deployment_turn_reactions.slack_message_ts": ["TEXT NOT NULL", "TEXT"],
  "todo_sync_conflict_notices.status": [
    "TEXT NOT NULL DEFAULT 'prepared' CHECK(status IN ('prepared', 'pending', 'sending', 'delivered', 'parked'))",
    "TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'sending', 'delivered', 'parked'))",
  ],
};

export function compareMigrationTable(name: string, wanted: TableShape, have: TableShape): string[] {
  const changes: string[] = [];
  if (wanted.options !== have.options || JSON.stringify(wanted.constraints) !== JSON.stringify(have.constraints))
    changes.push(`definition ${name}`);
  // Match column definitions by identity, because ALTER TABLE appends a column even
  // when the same column is declared earlier in the fresh schema. Retained old
  // columns remain supported, and cannot satisfy an expected column's constraints.
  for (const [column, definition] of Object.entries(wanted.columns)) {
    const present = have.columns[column];
    if (present === undefined) changes.push(`column ${name}.${column}`);
    // Schema initializers and Bun row consumers depend on the declared spelling.
    else if (have.columnNames[column] !== wanted.columnNames[column]) changes.push(`column spelling ${name}.${column}`);
    else if (present !== definition) {
      const legacy = legacyColumnDefinitions[`${name}.${column}`];
      if (!legacy || definition !== canonicalSql(legacy[0]) || present !== canonicalSql(legacy[1]))
        changes.push(`definition ${name}.${column}`);
    }
  }
  return changes;
}
