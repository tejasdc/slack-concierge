import {thinkeringTurnRead} from './thesaurus-context';
import {log} from './log';

/**
 * Where Tejas is now, from thnkr.ing's "what is true about Tejas now" (GET /about-tejas there, built from his
 * trip checklists). Before every agent turn Concierge puts thnkr.ing's ready sentences beside the turn, so an
 * agent judging a booking or a reminder knows he is in Dallas and his New York routine does not apply.
 * Asked for on 2026-12-23 after an agent flagged his New York gym slot while he was away: "just store off set
 * of facts about me that any agent can access to know what's going on". Only the trip-checklist facts come over:
 * his standing vault facts are already matched into searches. The wording stays thnkr.ing's; a failed read adds
 * nothing, because a guessed place is worse than none.
 */
const HEADER = 'Where Tejas is now (thnkr.ing, his trip checklists):';
const MAX_LINES = 3;

export async function whereaboutsTurnContext():Promise<string|null>{
  const started=Date.now();
  try{
    const answer=JSON.parse(await thinkeringTurnRead('/about-tejas')) as {facts?:unknown};
    const lines=(Array.isArray(answer.facts)?answer.facts:[])
      .filter((fact):fact is {text:string;source:string}=>typeof fact==='object'&&fact!==null
        &&(fact as {source?:unknown}).source==='trip checklist'&&typeof (fact as {text?:unknown}).text==='string'
        &&!!(fact as {text:string}).text.trim())
      .slice(0,MAX_LINES).map(fact=>fact.text.trim());
    if(!lines.length)throw new Error('no trip checklist facts');
    log('info','whereabouts_turn_context',{lines:lines.length,ms:Date.now()-started});
    return `${HEADER} ${lines.join(' ')}`;
  }catch(error){
    log('warn','whereabouts_turn_context_unavailable',{ms:Date.now()-started,reason:error instanceof Error?error.message.slice(0,80):'failed'});
    return null;
  }
}
