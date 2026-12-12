import ts from 'typescript';

/** The interactive read budget's own rule (storage-observation.ts): a collection read must end
 *  in LIMIT. A template placeholder counts as a bound only in the LIMIT position. */
const TRAILING_LIMIT=/\bLIMIT\s+(?:\?|\$[\w]+|[0-9]+|\$\{[^}]*\})(?:\s+OFFSET\s+(?:\?|[0-9]+|\$\{[^}]*\}))?\s*;?\s*$/i;
/** A collection read that a budgeted page can never execute says why, on its line or the one above. */
export const OUTSIDE_BUDGET_MARK='outside budgeted reads:';

/** Work started inside this call has left the read budget (storage-observation.ts). */
export const BUDGET_EXIT='outsideStorageReadBudget';
export const leavesBudget=(node:ts.Node)=>ts.isCallExpression(node)&&ts.isIdentifier(node.expression)&&node.expression.text===BUDGET_EXIT;

export type UnboundedCollection={file:string;line:number;method:string;sql:string};

/** Every `.query(<sql>).iterate()` (the budget refuses all iterators) and every `.query(<sql>).all()/.values()` or `.prepare(<sql>).all()/.values()` inside `node` whose SQL
 *  text, a literal or template, is a SELECT without a trailing LIMIT and is not marked. */
export function unboundedCollectionsIn(node:ts.Node,name:string):UnboundedCollection[] {
 const source=node.getSourceFile(),lines=source.text.split('\n'),found:UnboundedCollection[]=[];
 const sqlOf=(value:ts.Node):string|null=>{
  if(ts.isNoSubstitutionTemplateLiteral(value)||ts.isStringLiteral(value))return value.text;
  if(ts.isTemplateExpression(value))return value.head.text+value.templateSpans.map(span=>'${'+span.expression.getText(source)+'}'+span.literal.text).join('');
  return null;
 };
 const marked=(at:ts.Node)=>{const line=source.getLineAndCharacterOfPosition(at.getStart(source)).line;
  return [line,line-1].some(index=>(lines[index]??'').includes(OUTSIDE_BUDGET_MARK));};
 const visit=(child:ts.Node)=>{
  if(leavesBudget(child))return;
  if(ts.isCallExpression(child)&&ts.isPropertyAccessExpression(child.expression)&&['all','values','iterate'].includes(child.expression.name.text)){
   const target=child.expression.expression;
   if(ts.isCallExpression(target)&&ts.isPropertyAccessExpression(target.expression)&&['query','prepare'].includes(target.expression.name.text)&&target.arguments[0]){
    const sql=sqlOf(target.arguments[0]);
    if(sql!==null&&/^\s*(?:WITH|SELECT)\b/i.test(sql)&&(child.expression.name.text==='iterate'||!TRAILING_LIMIT.test(sql))&&!marked(child)&&!marked(target))
     found.push({file:name,line:source.getLineAndCharacterOfPosition(child.getStart(source)).line+1,method:child.expression.name.text,
      sql:sql.replace(/\s+/g,' ').trim().slice(0,160)});
   }
  }
  ts.forEachChild(child,visit);
 };
 visit(node);
 return found;
}
