import type {CodexAppServerClientLike,CodexRequestOptions} from "./codex-app-server-client";

/** Explicit stock-native observations. Unknown methods cannot bypass a custody hold. */
const observations=new Set(['initialize','initialized','thread/read','thread/list','thread/loaded/list',
  'thread/turns/list','thread/items/list','thread/search','thread/searchOccurrences','thread/queue/list',
  'thread/goal/get','thread/backgroundTerminals/list','model/list','account/read','account/rateLimits/read',
  'config/read','configRequirements/read','skills/list','app/list','experimentalFeature/list','mcpServerStatus/list']);

export function isCodexNativeObservation(method:string):boolean{return observations.has(method);}

/** Complete provider history pages, with no provider submission or resume. */
export async function readCodexNativePages(client:CodexAppServerClientLike,method:'thread/turns/list'|'thread/items/list',params:Record<string,unknown>,options?:CodexRequestOptions):Promise<any[]> {
  const all:any[]=[],seen=new Set<string>();let cursor:string|null=null;
  do {
    const page=await client.request(method,{...params,cursor,limit:100,sortDirection:"asc"},options);
    if(!Array.isArray(page?.data)||!(page.nextCursor===null||typeof page.nextCursor==="string"))
      throw new Error("Native observation returned no complete page.");
    all.push(...page.data);
    cursor=page.nextCursor;
    if(cursor!==null&&(typeof cursor!=="string"||!cursor||seen.has(cursor)))throw new Error("Native observation repeated an invalid cursor.");
    if(cursor)seen.add(cursor);
  }while(cursor);
  return all;
}
