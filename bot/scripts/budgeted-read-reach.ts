import ts from 'typescript';
import {cpSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,relative,resolve} from 'node:path';
import {PRESENTATION_READERS} from '../src/presentation-reader-contracts';
import {leavesBudget,unboundedCollectionsIn,type UnboundedCollection} from './budgeted-collection-scan';

/**
 * Every budgeted presentation read is one branch of the owner's request dispatch. This finds each
 * contract's branch, follows every call it makes through the type checker into this codebase, and
 * reports each collection read in reached code that the read budget refuses at runtime (a SELECT
 * .all()/.values() without a trailing LIMIT). Growth fixtures only run the branches their data
 * reaches; the Dec 8 share lookup ran only for threads holding an iPhone or Reader share, so it
 * passed every check and then refused 20 of his thread opens. Work a read starts and leaves
 * (outsideStorageReadBudget) is not followed: it does not run on the read's budget.
 */
export type ReachFinding=UnboundedCollection&{reader:string;path:string[]};
export function budgetedReadReach(src:string){
 const files=readdirSync(src).filter(name=>name.endsWith('.ts')).map(name=>join(src,name));
 const program=ts.createProgram(files,{target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.ESNext,
  moduleResolution:ts.ModuleResolutionKind.Bundler,noEmit:true,skipLibCheck:true,types:[]});
 const checker=program.getTypeChecker();
 const owner=program.getSourceFile(join(src,'session-owner.ts'));
 if(!owner)throw new Error('The owner dispatch (session-owner.ts) was not found.');
 const conditions:{text:string;then:ts.Statement}[]=[];
 const collect=(node:ts.Node)=>{
  if(ts.isIfStatement(node))conditions.push({text:node.expression.getText(owner).replace(/\s+/g,''),then:node.thenStatement});
  ts.forEachChild(node,collect);
 };
 collect(owner);
 // A contract's branch tests each literal segment of its route at its position, and its length
 // when the condition names one; every contract must find at least one branch.
 const branches:{reader:string;node:ts.Statement}[]=[],unmatched:string[]=[];
 for(const [reader,contract] of Object.entries(PRESENTATION_READERS)){
  const segments=contract.route.replace(/^GET \/sessions\/v1\//,'').split('/');
  const tests=segments.flatMap((segment,index)=>segment.startsWith(':')?[]:[`parts[${index}]==='${segment}'`]);
  const found=conditions.filter(item=>tests.every(test=>item.text.includes(test))
   &&(!/parts\.length===/.test(item.text)||item.text.includes(`parts.length===${segments.length}`)));
  if(!found.length)unmatched.push(`${reader} (${contract.route})`);
  for(const item of found)branches.push({reader,node:item.then});
 }
 const seen=new Set<ts.Node>(),reached:{reader:string;node:ts.Node}[]=[],parent=new Map<ts.Node,ts.Node|null>();
 const enter=(reader:string,start:ts.Node,from:ts.Node|null)=>{
  if(seen.has(start))return;
  seen.add(start);parent.set(start,from);reached.push({reader,node:start});
  const visit=(child:ts.Node)=>{
   if(leavesBudget(child))return;
   if(ts.isCallExpression(child)||ts.isNewExpression(child)){
    const callee=ts.isPropertyAccessExpression(child.expression)?child.expression.name:child.expression;
    let symbol=checker.getSymbolAtLocation(callee);
    if(symbol&&symbol.flags&ts.SymbolFlags.Alias)symbol=checker.getAliasedSymbol(symbol);
    for(const declaration of symbol?.declarations??[]){
     if(!resolve(declaration.getSourceFile().fileName).startsWith(src+'/'))continue;
     if((ts.isFunctionDeclaration(declaration)||ts.isMethodDeclaration(declaration)||ts.isConstructorDeclaration(declaration))&&declaration.body)
      enter(reader,declaration,start);
     else if(ts.isVariableDeclaration(declaration)&&declaration.initializer
      &&(ts.isArrowFunction(declaration.initializer)||ts.isFunctionExpression(declaration.initializer)))enter(reader,declaration.initializer,start);
    }
   }
   ts.forEachChild(child,visit);
  };
  visit(start);
 };
 for(const branch of branches)enter(branch.reader,branch.node,null);
 const label=(node:ts.Node)=>{
  const name=(node as {name?:ts.Node}).name?.getText()??(ts.isVariableDeclaration(node.parent)?node.parent.name.getText():null);
  return `${relative(src,node.getSourceFile().fileName)}:${node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line+1}${name?' '+name:''}`;
 };
 const pathOf=(node:ts.Node)=>{const chain:string[]=[];for(let at:ts.Node|null|undefined=node;at;at=parent.get(at))chain.unshift(label(at));return chain;};
 const findings=new Map<string,ReachFinding>();
 for(const {reader,node} of reached)for(const item of unboundedCollectionsIn(node,relative(src,node.getSourceFile().fileName)))
  if(!findings.has(`${item.file}:${item.line}`))findings.set(`${item.file}:${item.line}`,{...item,reader,path:pathOf(node)});
 return {branches:branches.length,functions:reached.length,unmatched,findings:[...findings.values()]};
}

/** The Dec 7 share lookup (a311b74c), placed back into the Inbox display path, must be found. */
function provesTheOriginalIsRefused(src:string){
 const copy=mkdtempSync(join(tmpdir(),'budgeted-read-reach-'));
 try{
  cpSync(src,copy,{recursive:true});
  const path=join(copy,'session-message-author.ts');
  const text=Bun.file(path).text();
  return text.then(body=>{
   const bounded="FROM session_inputs WHERE id IN (${captureIds.map(()=>\"?\").join(\",\")}) LIMIT ?`)\n      .all(...captureIds, captureIds.length)";
   if(!body.includes(bounded))throw new Error('The bounded share lookup moved; update this self-test to the current shape.');
   writeFileSync(path,body.replace(bounded,"FROM session_inputs WHERE id IN (${captureIds.map(()=>\"?\").join(\",\")})`)\n      .all(...captureIds)"));
   const result=budgetedReadReach(copy);
   const caught=result.findings.filter(item=>item.file==='session-message-author.ts'&&item.sql.includes("'$.capture.source'"));
   if(!caught.length)throw new Error('The reach check did not find the original unbounded share lookup.');
   return caught.map(item=>({at:`${item.file}:${item.line}`,reader:item.reader,path:item.path}));
  }).finally(()=>rmSync(copy,{recursive:true,force:true}));
 }catch(error){rmSync(copy,{recursive:true,force:true});throw error;}
}

if(import.meta.main){
 const src=resolve(import.meta.dir,'..','src'),started=performance.now();
 const result=budgetedReadReach(src);
 const original=await provesTheOriginalIsRefused(src);
 const summary={check:'budgeted-read-reach',ms:Math.round(performance.now()-started),branches:result.branches,functions:result.functions,
  unmatched:result.unmatched,unbounded:result.findings.map(item=>({at:`${item.file}:${item.line}`,reader:item.reader,sql:item.sql,path:item.path})),
  originalShareLookupFound:original};
 console.log(JSON.stringify(summary));
 if(result.unmatched.length||result.findings.length){
  for(const item of result.findings)console.error(`Unbounded collection read reachable from budgeted read ${item.reader}: ${item.file}:${item.line}\n  ${item.sql}\n  via ${item.path.join(' > ')}\n  Add a LIMIT the page bounds, move the work outside the read (outsideStorageReadBudget), or mark the line "outside budgeted reads: <why>".`);
  for(const reader of result.unmatched)console.error(`No owner dispatch branch found for budgeted read ${reader}.`);
  process.exit(1);
 }
}
