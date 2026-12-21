/**
 * Pictures under the workspace open in thnkr.ing's file viewer (workspace-files.ts PICTURE_TYPES):
 * a png reads back as base64 with its media type, the bytes round-trip, `.svg` stays text, a
 * sensitive name stays refused, and a missing picture path is named to the posting agent.
 */
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readWorkspaceFile,unopenableLinks,WorkspaceFileError} from '../src/workspace-files';

function assert(condition:unknown,message:string):asserts condition{if(!condition)throw new Error(message);}

const root=mkdtempSync(join(tmpdir(),'picture-read-'));
mkdirSync(join(root,'project','shots'),{recursive:true});
const png=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5f1d6f30000000049454e44ae426082','hex');
writeFileSync(join(root,'project','shots','card.png'),png);
writeFileSync(join(root,'project','shots','icon.svg'),'<svg xmlns="http://www.w3.org/2000/svg"/>');
writeFileSync(join(root,'project','shots','credentials.png'),png);

const picture=readWorkspaceFile({machine:'local',workspaceRoot:root,path:join(root,'project','shots','card.png')});
assert(picture.kind==='image'&&picture.contentType==='image/png'&&picture.encoding==='base64','a png opens as a picture');
assert(Buffer.from(picture.content,'base64').equals(png),'the picture bytes round-trip');
assert(picture.size===png.length,'size is the file size');

const svg=readWorkspaceFile({machine:'local',workspaceRoot:root,path:join(root,'project','shots','icon.svg')});
assert(svg.kind==='text'&&svg.encoding===undefined&&svg.content.startsWith('<svg'),'svg stays text, never a picture');

let refused='';
try{readWorkspaceFile({machine:'local',workspaceRoot:root,path:join(root,'project','shots','credentials.png')});}
catch(error){refused=error instanceof WorkspaceFileError?error.code:'other';}
assert(refused==='FILE_TYPE_UNSUPPORTED','a sensitive name is refused even as a picture');

const links=unopenableLinks(`Here it is: ${join(root,'project','shots','card.png')} and ${join(root,'project','shots','gone.png')}`,root);
assert(links.length===1&&links[0]!.path.endsWith('gone.png')&&links[0]!.code==='FILE_UNAVAILABLE','only the missing picture is named to the agent');
console.log('picture file read fixture: ok');
