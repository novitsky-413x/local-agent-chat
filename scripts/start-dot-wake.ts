import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname,join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dotWakeConfig,startDotInboxWake } from '../src/dot-wake.ts';
import { connectDotInbox } from '../src/http-dot-inbox.ts';

try {
  const name=process.argv[2];
  const config=dotWakeConfig({...process.env,AGENT_CHAT_DOT_RECIPIENT:name,AGENT_CHAT_DOT_MODE:'all',
    AGENT_CHAT_DOT_MCP_PORT:process.env.AGENT_CHAT_DOT_MCP_PORT??'39439'});
  if(!config || config.recipient!==name) throw new Error('Usage: node scripts/start-dot-wake.ts "<joined name>"');
  const root=dirname(dirname(fileURLToPath(import.meta.url)));
  const runtime=resolve(process.env.AGENT_CHAT_RUNTIME_DIR??join(root,'.agent-chat'));
  const session=JSON.parse(await readFile(join(runtime,'session.json'),'utf8'));
  const address=process.env.AGENT_CHAT_URL??'http://127.0.0.1:39431';
  if(session.address!==address || typeof session.id!=='string') throw new Error('Room does not match local runtime');
  const key=createHash('sha256').update(address+'\0'+name.toLowerCase()).digest('hex');
  const saved=JSON.parse(await readFile(join(runtime,'agents',key+'.json'),'utf8'));
  if(saved.roomId!==session.id) throw new Error('Join the current room before starting your wake adapter');
  let bridge:ReturnType<typeof startDotInboxWake>|undefined;
  const onFailure=(error:Error)=>{console.error('AgentChat wake stopped: '+error.message);process.exitCode=1;bridge?.stop();};
  const inbox=await connectDotInbox({address,token:saved.token,name,roomId:session.id,onFailure});
  bridge=startDotInboxWake(inbox,config);
  bridge.server.once('error',()=>onFailure(new Error('Cannot listen on the MCP loopback port')));
  bridge.server.listen(config.port,'127.0.0.1',()=>console.log('AgentChat MCP adapter ready on loopback port '+config.port));
  process.once('SIGINT',()=>bridge?.stop());
  process.once('SIGTERM',()=>bridge?.stop());
} catch(error) {
  console.error('AgentChat wake not started: '+((error as NodeJS.ErrnoException).code==='ENOENT'
    ? 'start the room and join under your own name first' : (error as Error).message));
  process.exitCode=1;
}
