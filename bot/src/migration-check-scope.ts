import {Database} from 'bun:sqlite';

type SchemaEntry={type:string;name:string;tbl_name:string;rootpage:number;sql:string|null};

export function migrationSchemaSnapshot(database:Database) {
  const version=(database.query('PRAGMA schema_version').get() as {schema_version:number}).schema_version;
  const entries=database.query("SELECT type,name,tbl_name,rootpage,sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')")
    .all() as SchemaEntry[];
  return {version,entries:new Map(entries.map(entry=>[`${entry.type}:${entry.name}`,entry]))};
}

/** Use the committed schema, not the preflight plan: a table rebuild may keep its columns. */
export function changedTables(before:ReturnType<typeof migrationSchemaSnapshot>,after:ReturnType<typeof migrationSchemaSnapshot>):string[]|null {
  const tables=new Set<string>();
  for(const key of new Set([...before.entries.keys(),...after.entries.keys()])) {
    const old=before.entries.get(key),current=after.entries.get(key);
    if(old?.type===current?.type&&old?.tbl_name===current?.tbl_name&&old?.rootpage===current?.rootpage&&old?.sql===current?.sql)continue;
    if(old?.type==='view'||current?.type==='view')return null;
    if(old?.type==='table'&&!current)return null;
    // A rebuilt parent can invalidate references declared by unchanged child tables.
    if(old?.type==='table'&&current?.type==='table'&&old.rootpage!==current.rootpage)return null;
    for(const entry of [old,current])if(entry)tables.add(entry.tbl_name);
  }
  if(before.version!==after.version&&!tables.size)return null;
  return [...tables].sort();
}
