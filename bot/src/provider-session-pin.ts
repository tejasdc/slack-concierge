import {db,type SessionRow} from './state';

/** Match both the current owner's provider choice and older explicit creation/model controls. */
export const PINNED_SQL=`(COALESCE(json_extract(session.native_metadata_json,'$.providerChosenBy'),'')='tejas'
  OR json_extract(session.native_metadata_json,'$.automaticProviderChoice') IS 0
  OR EXISTS (SELECT 1 FROM session_inputs made WHERE made.session_id=session.id AND made.kind='create' AND made.origin='human'
    AND (COALESCE(json_extract(made.payload_json,'$.provider'),'auto')<>'auto' OR json_extract(made.payload_json,'$.model') IS NOT NULL)))`;

export function pinned(session:SessionRow):boolean {
  return !!db.query(`SELECT 1 FROM sessions session WHERE session.id=? AND ${PINNED_SQL}`).get(session.id);
}
